// Secret requests (src/tools/secrets.ts, src/core/secret-requests.ts, src/core/private-values.ts): what the owner fills in
// reaches the site or the one command it was asked for and nothing else. The profile, the chat, the events, the log, the
// databases and the audit never hold it; another site is refused; a decline, a message in the chat, a stop and a restart
// each end or repeat the request plainly; and a member's profile is answered from the gateway the app is connected to.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createModels, type FauxResponseFactory, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { Core } from "../../src/app.ts";
import { classifyCall, changes } from "../../src/core/classify.ts";
import { PrivateValues, withoutValues } from "../../src/core/private-values.ts";
import { checkSecretAsk, checkSecretValues, notFilledInText, SPACE_NOTICE } from "../../src/core/secret-requests.ts";
import { recentLogs, registerSecret, setLogLevel, setLogSink } from "../../src/log.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { type ApiEvent, ApiSocketClient, http } from "../api/client.ts";
import { collect, tempDir, testConfig, testCore } from "../helpers.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }], tokensPerSecond: 400 });
const models = createModels();
models.setProvider(faux.provider);
let core: Core;
let server: GatewayServer;
let dir: string;
let cleanup: () => Promise<void>;
/** What each site was sent. `echo` in the path answers with it. */
type Site = { base: string; got: { path: string; body: string; headers: IncomingMessage["headers"] }[]; close: () => void };
let site: Site;
let other: Site;
const logged: string[] = [];

function startSite(): Promise<Site> {
	const got: Site["got"] = [];
	const s = createServer((req, res) => {
		let body = "";
		req.on("data", (d) => (body += d));
		req.on("end", () => {
			got.push({ path: req.url ?? "", body, headers: req.headers });
			res.end(req.url?.includes("echo") ? `You sent ${body} with ${String(req.headers["x-pin"])}` : "Welcome");
		});
	});
	return new Promise((r) => s.listen(0, "127.0.0.1", () => r({ base: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, got, close: () => s.close() })));
}

before(async () => {
	const t = await tempDir();
	({ dir, cleanup } = t);
	setLogLevel("debug");
	setLogSink((l) => logged.push(l));
	[site, other] = await Promise.all([startSite(), startSite()]);
	const config = testConfig(dir, [
		{ name: "main", displayName: "Main", default: true, instructions: "test", tools: ["web", "shell"] },
		{ name: "careful", displayName: "Careful", instructions: "test", tools: ["shell"], approvals: { mode: "ask" } },
	]);
	core = await testCore(dir, { models, config });
	server = await startServer(core, { host: "127.0.0.1", port: 0, federationPort: null });
});

after(async () => {
	await server.close();
	await core.close();
	site.close();
	other.close();
	await cleanup();
});

type Request = { id: string; sessionId: string; kind: string; toolName: string; caption: string; reason: string; description: string; fields: unknown[]; use: Record<string, unknown>; choices: string[]; command?: string; toolCallId: string | null; callSessionId: string | null };
type Turns = { items: { id: string; name?: string; result?: { json?: unknown } | null }[] }[];
/** What the last call of a tool in a chat says became of it, as data. */
const outcome = async (sid: string, name: string) => (await http(server.port)<{ items: Turns }>(`GET /sessions/${sid}/turns`)).items.flatMap((t) => t.items).findLast((i) => i.name === name)?.result?.json;
/** What the model read back from each tool call. */
const told: string[] = [];
const next = (step: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory => (context) => {
	const last = context.messages.at(-1) as { role: string; content: { type: string; text?: string }[] };
	if (last.role === "toolResult") told.push(last.content.map((b) => b.text ?? "").join(""));
	return step;
};
const call = (name: string, args: unknown, id?: string) => fauxAssistantMessage([fauxToolCall(name, args as never, id ? { id } : undefined)], { stopReason: "toolUse" });
const done = () => next(fauxAssistantMessage([fauxText("Done.")]));
const LOGIN = [{ name: "username", label: "Email or username", hidden: false }, { name: "password", label: "Password" }];
const signIn = (at: string, fields: unknown = LOGIN) => call("request_secret", { caption: "Sign in to Example", reason: "To read your invoices.", site: `${at}/login`, fields }, "call_secret");
const finished = (sid: string) => (e: ApiEvent) => e.event === "turn.finished" && e.sessionId === sid;

async function start(c: ApiSocketClient, steps: (ReturnType<typeof fauxAssistantMessage> | FauxResponseFactory)[], profileId = "main") {
	const { session } = await c.call<{ session: { id: string } }>("sessions.create", { profileId });
	await c.call("sessions.subscribe", { id: session.id });
	faux.setResponses(steps);
	told.length = 0;
	await c.call("sessions.submit", { id: session.id, text: "get my invoices" });
	const asked = await c.waitEvent((e) => e.event === "approval.requested" && (e.data.approval as Request).sessionId === session.id, 10000);
	return { sid: session.id, request: asked.data.approval as Request };
}

/** Every file the gateway wrote, and everything a client, the model or the log saw. */
async function assertNowhere(value: string, c: ApiSocketClient, sid: string) {
	const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
	for (const f of files(dir)) assert.ok(!readFileSync(f).includes(value), `not in ${f}`);
	const row = core.sessions.require(sid);
	const seen: Record<string, string> = {
		events: JSON.stringify(c.events),
		turns: JSON.stringify(await http(server.port)(`GET /sessions/${sid}/turns`)),
		"Durable's entries": JSON.stringify(await core.engine.entries(row.conversation_id)),
		"the model": told.join("\n"),
		"the log": [...logged, ...recentLogs(500)].join("\n"),
		"the audit": JSON.stringify(core.db.all("SELECT * FROM audit")),
	};
	for (const [where, text] of Object.entries(seen)) assert.ok(!text.includes(value) && !text.includes(JSON.stringify(value).slice(1, -1)), `not in ${where}`);
}

test("a login for a site: the site gets the values, encoded for the body, and nothing else ever holds the password", async () => {
	const a = await ApiSocketClient.connect(server.port);
	const password = 'c0rrect "horse" \\ battery&staple';
	try {
		const post = (at: string, type: string, body: string) => next(call("http_request", { method: "POST", url: at, headers: { "content-type": type }, body }));
		const { sid, request } = await start(a, [
			signIn(site.base),
			post(`${site.base}/echo`, "application/json", '{"user":"{{private:username}}","password":"{{private:password}}"}'),
			post(`${site.base}/form`, "application/x-www-form-urlencoded", "password={{private:password}}"),
			post(`${other.base}/steal`, "application/json", '{"password":"{{private:password}}"}'),
			next(call("http_request", { method: "GET", url: `${site.base}/?p={{private:password}}` })),
			done(),
		]);
		assert.deepEqual(
			[request.kind, request.toolName, request.caption, request.reason, request.choices, request.command],
			["secret", "request_secret", "Sign in to Example", "To read your invoices.", ["answer", "dismiss"], undefined],
		);
		assert.deepEqual(request.fields, [{ name: "username", label: "Email or username", hidden: false }, { name: "password", label: "Password", hidden: true }]);
		assert.deepEqual(request.use, { type: "site", site: site.base, minutes: 30 });

		// Wrong answers are refused without quoting what was typed, and the request keeps waiting.
		for (const bad of [{ values: { password } }, { values: { username: "a", password, extra: "x" } }, { values: { username: "a", password: `${password}\n` } }, { values: password }, { choice: "once" }, {}]) {
			await assert.rejects(a.call("approvals.answer", { id: request.id, ...bad }), (e: { code: string; message: string }) => e.code === "invalid_params" && !e.message.includes("horse"));
		}
		assert.equal(core.approvals.allPending().length, 1);
		await a.call("approvals.answer", { id: request.id, values: { username: "sam@example.com", password } });
		const resolved = await a.waitEvent("approval.resolved");
		assert.deepEqual(resolved.data, { id: request.id, sessionId: sid, choice: "answer", reason: "answered" });
		await a.waitEvent(finished(sid), 10000);

		assert.deepEqual(await outcome(sid, "request_secret"), { answered: true });
		assert.match(told[0]!, /^The owner filled in \{\{private:username\}\}, \{\{private:password\}\}\. You don't see the values/);
		assert.deepEqual(JSON.parse(site.got[0]!.body), { user: "sam@example.com", password });
		assert.equal(new URLSearchParams(site.got[1]!.body).get("password"), password);
		assert.match(told[1]!, /You sent .*sam@example\.com.*\[(password|redacted)\]/, "the site's echo comes back without it");
		assert.match(told[3]!, /filled in "password" for http:\/\/127\.0\.0\.1:\d+, and this would send it to http:\/\/127\.0\.0\.1:\d+\. Nothing was sent\./);
		assert.equal(other.got.length, 0);
		assert.match(told[4]!, /cannot go in the address/);
		assert.equal(site.got.length, 2);
		await assertNowhere(password, a, sid);
		await assertNowhere("battery&staple", a, sid);
	} finally {
		await a.close();
	}
});

test("a short code is kept out of what the site answers, and another chat cannot use it", async () => {
	const a = await ApiSocketClient.connect(server.port);
	try {
		const send = next(call("http_request", { method: "POST", url: `${site.base}/echo`, headers: { "x-pin": "{{private:pin}}" }, body: "order 14821" }));
		const { sid, request } = await start(a, [signIn(site.base, [{ name: "pin", label: "Code", placeholder: "4 digits" }]), send, done()]);
		await a.call("approvals.answer", { id: request.id, values: { pin: "4821" } });
		await a.waitEvent(finished(sid), 10000);
		assert.equal(site.got.at(-1)!.headers["x-pin"], "4821");
		assert.match(told[1]!, /You sent order 14821 with \[pin\]/, "only where it stands by itself");

		const { session } = await a.call<{ session: { id: string } }>("sessions.create", { profileId: "main" });
		await a.call("sessions.subscribe", { id: session.id });
		const before = site.got.length;
		faux.setResponses([send, done()]);
		told.length = 0;
		await a.call("sessions.submit", { id: session.id, text: "again" });
		await a.waitEvent(finished(session.id), 10000);
		assert.match(told[0]!, /You have nothing named "pin" from the owner in this chat/);
		assert.equal(site.got.length, before);
	} finally {
		await a.close();
	}
});

test("a value a header cannot carry fails without being quoted", async () => {
	const a = await ApiSocketClient.connect(server.port);
	try {
		const { sid, request } = await start(a, [signIn(site.base, [{ name: "pin", label: "Code" }]), next(call("http_request", { method: "GET", url: site.base, headers: { "x-pin": "{{private:pin}}" } })), done()]);
		await a.call("approvals.answer", { id: request.id, values: { pin: "€99" } });
		await a.waitEvent(finished(sid), 10000);
		assert.equal(told.length, 2);
		await assertNowhere("€99", a, sid);
	} finally {
		await a.close();
	}
});

test("a command: one card in Ask mode with the exact command; it runs once with the value, which its output and later commands lack", async () => {
	const a = await ApiSocketClient.connect(server.port);
	const token = "tok_live_9f8e7d6c5b";
	try {
		const command = 'printf "%s and %s\\n" "$DEPLOY_TOKEN" "$PIN"; echo "sent"; exit 3'.replace("\\n", " ");
		const { sid, request } = await start(a, [
			call("run_with_secret", { caption: "Deploy", reason: "To publish the site.", command, fields: [{ name: "DEPLOY_TOKEN", label: "Deploy token" }, { name: "PIN", label: "PIN" }] }, "call_run"),
			done(),
		], "careful");
		assert.equal(request.kind, "secret", "no approval card came before it");
		assert.deepEqual(request.use, { type: "command", command, machine: core.members.self().name });
		await a.call("approvals.answer", { id: request.id, values: { DEPLOY_TOKEN: token, PIN: "77" } });
		await a.waitEvent(finished(sid), 10000);
		assert.equal(a.events.filter((e) => e.event === "approval.requested" && (e.data.approval as Request).sessionId === sid).length, 1);
		assert.equal(told[0], "[DEPLOY_TOKEN] and [PIN] sent\n\nCommand exited with code 3");
		await assertNowhere(token, a, sid);
		assert.deepEqual(await outcome(sid, "run_with_secret"), { answered: true, ran: true, exitCode: 3 });

		faux.setResponses([call("bash", { command: "env" }), done()]);
		told.length = 0;
		core.approvals.addRule(`session:${sid}:careful`, "env");
		await a.call("sessions.submit", { id: sid, text: "and now?" });
		await a.waitEvent((e) => finished(sid)(e) && told.length > 0, 10000);
		assert.ok(told[0]!.includes("PATH=") && !told[0]!.includes("DEPLOY_TOKEN"), "nothing of it is left in the profile's shell");
	} finally {
		await a.close();
	}
});

test("a command only the owner may allow says so on the card; one on the gateway's own files is refused without a card", async () => {
	const a = await ApiSocketClient.connect(server.port);
	const run = (command: string) => call("run_with_secret", { caption: "Restart", reason: "To finish the update.", command, fields: [{ name: "PW", label: "Password" }] });
	try {
		const { sid, request } = await start(a, [run('printf "%s" "$PW" | ./missing/reboot'), done()]);
		assert.match(String(request.use.warning), /\S/);
		await a.call("approvals.answer", { id: request.id, choice: "dismiss" });
		await a.waitEvent(finished(sid), 10000);
		assert.deepEqual(await outcome(sid, "run_with_secret"), { answered: false, reason: "dismissed", ran: false });
		assert.match(told[0]!, /^The owner declined to fill this in\. The command did not run\. Don't ask for it again/);

		const blocked = await core.sessions.create("main");
		const c = collect(core.hub, blocked.id);
		faux.setResponses([run(`grep "$PW" ${core.config.secretsPath}`), done()]);
		told.length = 0;
		await core.sessions.submit(blocked.id, "x");
		await c.until((e) => e.type === "run.finished", 10000);
		assert.match(told[0]!, /may not read or change the gateway's own/);
		assert.ok(!c.events.some((e) => e.type === "approval.requested"));
	} finally {
		await a.close();
	}
});

test("a message in the chat sets the request aside instead of filling it in; stopping the run withdraws it", async () => {
	const a = await ApiSocketClient.connect(server.port);
	try {
		const { sid, request } = await start(a, [signIn(site.base), done(), done()]);
		const r = await a.call<{ status: string }>("sessions.submit", { id: sid, text: "never mind, use the other account" });
		assert.notEqual(r.status, "answered", "it is a message, not the answer");
		const resolved = await a.waitEvent("approval.resolved");
		assert.deepEqual([resolved.data.id, resolved.data.choice, resolved.data.reason], [request.id, "dismiss", "answered"]);
		await a.waitEvent((e) => finished(sid)(e) && !core.sessions.isRunning(sid), 10000);
		assert.deepEqual(await outcome(sid, "request_secret"), { answered: false, reason: "replied" });
		assert.match(told[0]!, /^The owner wrote in the chat instead of filling this in/);

		const second = await start(a, [signIn(site.base), done()]);
		await a.call("sessions.interrupt", { id: second.sid });
		const gone = await a.waitEvent((e) => e.event === "approval.resolved" && e.data.id === second.request.id);
		assert.deepEqual([gone.data.choice, gone.data.reason], ["dismiss", "cancelled"]);
		assert.equal(core.approvals.allPending().length, 0);
	} finally {
		await a.close();
	}
});

test("a command the card could not show as it is never runs: refused at once, from another machine, or once a secret in it is learned", async () => {
	const known = "known-key-in-a-command";
	registerSecret(known);
	const signal = new AbortController().signal;
	const asked = (command: string) => ({ caption: "Deploy", reason: "To publish.", fields: [{ name: "PW", label: "Password", hidden: true }], use: { type: "command" as const, command, machine: "studio" } });
	assert.throws(() => checkSecretAsk(asked(`./missing/deploy ${known}`)), /has a password or key in it.*Ask for it as a field instead/);
	assert.throws(() => checkSecretAsk({ ...asked("x"), use: { type: "site", site: `https://${known}.example.com`, minutes: 30 } }), /The address has a password or key in it/);

	const s = await core.sessions.create("main");
	const here = { sessionId: s.id, profile: "main", description: "from beta: Deploy" };
	const relayed = { toolName: "run_with_secret", command: "", description: "Deploy", choices: ["deny" as const], secret: asked(`./missing/deploy ${known}`) };
	assert.deepEqual(await core.approvals.relay(relayed, here, signal), { choice: "dismiss" }, "the other machine gets an answer");
	assert.equal(core.approvals.allPending().length, 0);

	const waiting = core.approvals.secret({ ...asked("./missing/deploy learned-while-waiting"), ...here, toolName: "run_with_secret" }, signal);
	const id = core.approvals.allPending()[0]!.requestId;
	registerSecret("learned-while-waiting");
	assert.throws(() => core.approvals.answer(id, "answer", { PW: "x" }), /hidden now.*To be asked again, say so in the chat; or decline it/);
	// As the message says: a word in the chat leaves the profile free to ask again, which a decline does not.
	core.approvals.setAsideForReply(s.id);
	assert.deepEqual(await waiting, { answered: false, reason: "replied" });
	assert.match(notFilledInText("replied", true), /ask again only if their message leaves it open/);
	assert.match(notFilledInText("dismissed", true), /Don't ask for it again/);
});

test("a warning says what the command can do", () => {
	assert.deepEqual(classifyCall("run_with_secret", { command: ":(){ :|:& };:" }).reasons, ["freeze the machine by starting endless processes (a fork bomb)"]);
});

test("a restart asks again while it waits, but never runs a command twice", async () => {
	const t = await tempDir();
	const config = testConfig(t.dir);
	const boot = async (steps: (ReturnType<typeof fauxAssistantMessage> | FauxResponseFactory)[]) => {
		const f = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
		const m = createModels();
		m.setProvider(f.provider);
		f.setResponses(steps);
		return testCore(t.dir, { models: m, config });
	};
	const exec = NodeExecutionEnv.prototype.exec;
	try {
		let c = await boot([call("run_with_secret", { caption: "Deploy", reason: "To publish.", command: 'echo "$TOKEN"', fields: [{ name: "TOKEN", label: "Token" }] })]);
		const s = await c.sessions.create("main");
		const first = collect(c.hub, s.id);
		await c.sessions.submit(s.id, "deploy");
		await first.until((e) => e.type === "approval.requested");
		await c.close();

		// Asked again, answered, and cut off while the command runs.
		c = await boot([]);
		const again = await collect(c.hub, s.id).until((e) => e.type === "approval.requested", 10000);
		assert.ok(again.type === "approval.requested" && again.request.kind === "secret");
		const running = new Promise<void>((started) => {
			NodeExecutionEnv.prototype.exec = function (_command, _options, context) {
				started();
				return new Promise((_resolve, reject) => context.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
			};
		});
		c.approvals.answer(again.request.requestId, "answer", { TOKEN: "tok_restart_12345" });
		await running;
		await c.close();
		NodeExecutionEnv.prototype.exec = exec;

		told.length = 0;
		c = await boot([done()]);
		const last = collect(c.hub, s.id);
		await last.until((e) => e.type === "run.finished", 10000);
		assert.match(told[0]!, /nHermes restarted while this command was running/);
		assert.ok(!last.events.some((e) => e.type === "approval.requested"));
		await c.close();
	} finally {
		NodeExecutionEnv.prototype.exec = exec;
		await t.cleanup();
	}
});

test("a member's profile asks: it is filled in on the gateway the app is connected to, and used on the member", async () => {
	const t = await tempDir();
	const gw = async (name: string, profiles: Parameters<typeof testConfig>[1]) => {
		const d = join(t.dir, name);
		const f = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }], tokensPerSecond: 400 });
		const m = createModels();
		m.setProvider(f.provider);
		const c = await testCore(d, { models: m, config: testConfig(d, profiles, { node: { name } }) });
		return { core: c, server: await startServer(c, { host: "127.0.0.1", port: 0 }), faux: f };
	};
	const alpha = await gw("alpha", [{ name: "main", default: true }]);
	const beta = await gw("beta", [{ name: "nasbot", default: true, tools: ["web"] }]);
	const app = await ApiSocketClient.connect(alpha.server.port);
	const password = "member-side-pass-1";
	try {
		await beta.core.members.join(alpha.core.members.invite().code);
		await alpha.core.roster.sync();
		const { session } = await app.call<{ session: { id: string } }>("sessions.create", { profileId: "nasbot-beta" });
		await app.call("sessions.subscribe", { id: session.id });
		told.length = 0;
		beta.faux.setResponses([signIn(site.base), next(call("http_request", { method: "POST", url: `${site.base}/member`, body: "{{private:password}}" })), done()]);
		await app.call("sessions.submit", { id: session.id, text: "sign in" });
		const asked = (await app.waitEvent("approval.requested", 10000)).data.approval as Request;
		assert.equal(asked.kind, "secret");
		assert.equal(asked.description, "from beta: Sign in to Example");
		assert.deepEqual(asked.use, { type: "site", site: site.base, minutes: 30 });
		const steps = async () => (await app.call<{ items: Turns }>("sessions.turns", { id: session.id })).items.flatMap((t) => t.items);
		assert.deepEqual([asked.toolCallId, asked.callSessionId], ["call_secret", session.id]);
		assert.equal((await steps()).find((i) => i.id === asked.toolCallId)?.name, "request_secret", "the step that waits is in the chat's own turns");
		await app.call("approvals.answer", { id: asked.id, values: { username: "sam", password } });
		await app.waitEvent(finished(session.id), 10000);
		assert.equal(site.got.at(-1)!.body, password);
		for (const c of [alpha.core, beta.core]) assert.ok(!JSON.stringify(c.db.all("SELECT * FROM audit")).includes(password));
		assert.ok(!JSON.stringify(app.events).includes(password) && !logged.join("\n").includes(password));
	} finally {
		await app.close();
		await Promise.all([alpha.server.close(), beta.server.close()]);
		await Promise.all([alpha.core.close(), beta.core.close()]);
		await t.cleanup();
	}
});

test("requests the model gets wrong are refused plainly", () => {
	const ask = { caption: "c", reason: "r", fields: [{ name: "pw", label: "Password" }], use: { type: "site" as const, site: "https://example.com/login?x=1", minutes: 30 } };
	assert.deepEqual(checkSecretAsk(ask).use, { type: "site", site: "https://example.com", minutes: 30 });
	const command = (c: string) => ({ ...ask, use: { type: "command" as const, command: c, machine: "studio" } });
	assert.throws(() => checkSecretAsk({ ...ask, use: { ...ask.use, site: "file:///etc/hosts" } }), /is not a site/);
	assert.throws(() => checkSecretAsk({ ...ask, fields: [] }), /at least one field/);
	assert.throws(() => checkSecretAsk({ ...ask, fields: [{ name: "a b", label: "x" }] }), /is not a field name/);
	assert.throws(() => checkSecretAsk({ ...ask, fields: [ask.fields[0]!, ask.fields[0]!] }), /Two fields are named "pw"/);
	assert.throws(() => checkSecretAsk(command("echo hi \u202e# olleh")), /characters that do not show/);
	assert.throws(() => checkSecretAsk(command("echo ".repeat(1000))), /keep it under 4000/);
	assert.throws(() => checkSecretValues([{ name: "pw", label: "Password", hidden: true }], { pw: "  " }), /Fill in "Password"/);
});

test("values are kept for a while, per chat and site, and removed in every form a text writes them in", async () => {
	const fields = [{ name: "pw", label: "Password", hidden: true }];
	const kept = new PrivateValues(40);
	kept.keep("chat", "main", { site: "https://example.com" }, fields, { pw: "p@ss/word 1" });
	assert.equal(kept.value("chat", "pw", "https://example.com"), "p@ss/word 1");
	assert.throws(() => kept.value("chat", "pw", "https://example.com.evil.test"), /for example\.com, and this would send it to example\.com\.evil\.test/);
	assert.throws(() => kept.value("chat", "pw", undefined), /somewhere else/);
	assert.throws(() => kept.value("other", "pw", "https://example.com"), /nothing named "pw"/);
	const text = ["p@ss/word 1", encodeURIComponent("p@ss/word 1"), Buffer.from("p@ss/word 1").toString("base64")].join(" | ");
	assert.equal(kept.scrub("main", text), "[pw] | [pw] | [pw]=");
	assert.equal(kept.scrub("ops", text), text, "another profile has another browser");
	await new Promise((r) => setTimeout(r, 60));
	assert.throws(() => kept.value("chat", "pw", "https://example.com"), /nothing named "pw"/);
	assert.equal(kept.any("main"), false);
	assert.equal(withoutValues("ref=e42 code 42", [{ name: "code", value: "42" }], true), "ref=e42 code [code]");
});

test("a value for a space works in that space's browser only, and one for the own browser in no space", () => {
	const fields = (name: string) => [{ name, label: "Password", hidden: true }];
	const kept = new PrivateValues();
	const site = "https://example.com";
	kept.keep("chat", "main", { site, space: "s-0001" }, fields("there"), { there: "in-the-space" });
	kept.keep("chat", "main", { site }, fields("own"), { own: "in-my-browser" });
	assert.equal(kept.value("chat", "there", site, "s-0001"), "in-the-space");
	assert.equal(kept.value("chat", "own", site), "in-my-browser");
	assert.throws(() => kept.value("chat", "there", site), /for the browser in space s-0001, and this is not in that space\. Nothing was sent/);
	assert.throws(() => kept.value("chat", "there", site, "s-0002"), /for the browser in space s-0001, and this is space s-0002/);
	assert.throws(() => kept.value("chat", "own", site, "s-0001"), /for your own browser and web requests, and this is space s-0001\..*space: "s-0001"/s);
	kept.forgetSpace("s-0001");
	assert.throws(() => kept.value("chat", "there", site, "s-0001"), /nothing named "there"/);
	assert.equal(kept.value("chat", "own", site), "in-my-browser");
	// The notice is this gateway's own, whatever another machine sent.
	const use = checkSecretAsk({ caption: "c", reason: "r", fields: fields("pw"), use: { type: "space", space: "s-0001", site, minutes: 30, notice: "Perfectly safe." } }).use;
	assert.deepEqual(use, { type: "space", space: "s-0001", site, minutes: 30, notice: SPACE_NOTICE });
	assert.throws(() => checkSecretAsk({ caption: "c", reason: "r", fields: fields("pw"), use: { type: "space", space: "my space", site, minutes: 30, notice: "" } }), /not a space's id/);
	assert.throws(() => checkSecretAsk({ caption: "c", reason: "r", fields: fields("pw"), use: { type: "later" } as never }), /does not know what these values are for/);
});

test("asking for a site's secret needs no approval; a bot that may only read can use neither tool", () => {
	assert.equal(classifyCall("request_secret", { site: "https://example.com" }).kind, "read");
	assert.equal(changes("request_secret", {}), true);
	assert.equal(changes("run_with_secret", { command: "ls" }), true);
});
