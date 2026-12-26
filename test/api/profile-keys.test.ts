// Keys, who may use them and where (src/core/profile-keys.ts): given from Keys (keys.setProfiles) or a profile's settings
// (profiles.update secrets), listed on each key and offered in a profile's editor, never for nHermes's own keys; a profile or
// bot that names a key it lacks, or would send one to a new site, asks the owner, in every mode, whose answer holds from then on.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { type Core, createCore } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { collect, fauxModels, TOKEN, tempDir } from "../helpers.ts";
import { ApiCallError, ApiSocketClient, http } from "./client.ts";

type Obj = Record<string, any>;

const VALUE = "unifi-key-value-0123456789abcdef";

async function gateway(dir: string) {
	process.env.NHERMES_TOKEN = TOKEN;
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "config.yaml");
	writeFileSync(
		path,
		`server:\n  host: 127.0.0.1\n  port: 0\nnode:\n  name: alpha\npi:\n  modelsPath: ${join(dir, "models.json")}\n  authPath: ${join(dir, "auth.json")}\ndefaults:\n  model: faux/faux-1\n  approvals: yolo\nprofiles:\n` +
			"  - name: main\n    default: true\n    displayName: Main\n" +
			"  - name: ops\n    displayName: Ops\n    tools: [web]\n" +
			// A list from before: an own key already named keeps working; only adding one is refused.
			"  - name: old\n    tools: [web]\n    secrets: [NEURALWATT_API_KEY]\n",
	);
	// A model provider's key named in models.json, which the gateway reads for itself.
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { local: { baseUrl: "http://10.0.0.5/v1", apiKey: "$LOCAL_MODELS_KEY_T", models: [] } } }));
	const { models, faux } = fauxModels();
	const core = await createCore(loadConfig(path), { models });
	const server = await startServer(core, { host: "127.0.0.1", port: 0 });
	return { core, server, faux, api: http(server.port), path };
}

const fails = async (p: Promise<unknown>, code: string, message?: RegExp) => {
	await assert.rejects(p, (e: unknown) => e instanceof ApiCallError && e.code === code && (message === undefined || message.test(e.message)));
};

const keyOf = async (g: { api: ReturnType<typeof http> }, name: string) => (await g.api<{ items: Obj[] }>("GET /keys")).items.find((k) => k.name === name);

test("keys are given to profiles from Keys and from a profile's settings, never nHermes's own", async () => {
	const { dir, cleanup } = await tempDir();
	const g = await gateway(dir);
	try {
		assert.ok((await g.api<Obj>("GET /")).features.includes("keys.profiles"));
		await g.api("PUT /keys/UNIFI_API_KEY", { value: VALUE });
		let key = await keyOf(g, "UNIFI_API_KEY");
		assert.deepEqual([key!.profileIds, key!.forProfiles], [[], true]);
		assert.equal((await keyOf(g, "NHERMES_TOKEN"))!.forProfiles, false);

		// From Keys: exactly these profiles, then none.
		key = (await g.api<{ key: Obj }>("PUT /keys/UNIFI_API_KEY/profiles", { profileIds: ["ops", "main"] })).key;
		assert.deepEqual(key.profileIds, ["main", "ops"]);
		assert.deepEqual(g.core.config.profiles.find((b) => b.name === "ops")!.secrets, ["UNIFI_API_KEY"]);
		assert.match(readFileSync(g.path, "utf8"), /secrets:\n\s+- UNIFI_API_KEY/);
		key = (await g.api<{ key: Obj }>("PUT /keys/UNIFI_API_KEY/profiles", { profileIds: ["ops"] })).key;
		assert.deepEqual(key.profileIds, ["ops"]);
		assert.equal(g.core.config.profiles.find((b) => b.name === "main")!.secrets, undefined, "an emptied list leaves the config");

		// nHermes's own keys: the gateway token, a model provider's (a catalog's and one in models.json), set or not.
		for (const own of ["NHERMES_TOKEN", "NEURALWATT_API_KEY", "LOCAL_MODELS_KEY_T"]) {
			await fails(g.api(`PUT /keys/${own}/profiles`, { profileIds: ["ops"] }), "invalid_params", /nHermes's own keys/);
			await fails(g.api("PATCH /profiles/ops", { secrets: ["UNIFI_API_KEY", own] }), "invalid_params", /can't be given/);
		}
		await fails(g.api("POST /profiles", { name: "fresh", secrets: ["NHERMES_TOKEN"] }), "invalid_params", /can't be given/);
		await fails(g.api("PUT /keys/UNIFI_API_KEY/profiles", { profileIds: ["nobody"] }), "profile_not_found");
		await fails(g.api("PUT /keys/UNIFI_API_KEY/profiles", {}), "invalid_params", /Give profileIds, botIds or both/);
		await fails(g.api("PUT /keys/bad-name/profiles", { profileIds: [] }), "invalid_params");
		// A list that already names an own key keeps it through other edits; taking keys away is always allowed.
		await g.api("PATCH /profiles/old", { secrets: ["NEURALWATT_API_KEY", "UNIFI_API_KEY"] });
		await g.api("PUT /keys/NEURALWATT_API_KEY/profiles", { profileIds: [] });
		assert.deepEqual(g.core.config.profiles.find((b) => b.name === "old")!.secrets, ["UNIFI_API_KEY"]);

		// From a profile's settings: the keys it can be given, and its list.
		const settings = await g.api<Obj>("GET /profiles/ops/settings");
		const offered = settings.choices.keys.map((k: Obj) => k.name);
		assert.ok(offered.includes("UNIFI_API_KEY"));
		assert.ok(!offered.includes("NHERMES_TOKEN") && !offered.includes("NEURALWATT_API_KEY"));
		assert.ok(settings.editableKeys.includes("secrets"));
		await g.api("PATCH /profiles/main", { secrets: ["UNIFI_API_KEY"] });
		assert.deepEqual((await keyOf(g, "UNIFI_API_KEY"))!.profileIds, ["main", "ops", "old"]);
		assert.ok(!JSON.stringify(await g.api("GET /keys")).includes(VALUE), "never a value");
	} finally {
		await g.server.close();
		await g.core.close();
		await cleanup();
	}
});

test("a profile that names a key from Keys it lacks asks the owner, even in YOLO; Allow gives it the key for good", async () => {
	const { dir, cleanup } = await tempDir();
	const g = await gateway(dir);
	let seen: string | undefined;
	const site = createServer((req, res) => {
		seen = req.headers["x-api-key"] as string | undefined;
		res.writeHead(200, { "content-type": "application/json" });
		res.end('{"sites":1}');
	});
	await new Promise<void>((r) => site.listen(0, "127.0.0.1", () => r()));
	const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/sites`;
	const request = (key: string) => fauxToolCall("http_request", { method: "GET", url, headers: { "X-API-KEY": `{{secret:${key}}}` } });
	const c = await ApiSocketClient.connect(g.server.port);
	try {
		await g.api("PUT /keys/UNIFI_API_KEY", { value: VALUE });
		const { session } = await c.call<{ session: { id: string } }>("sessions.create", { profileId: "ops" });
		await c.call("sessions.subscribe", { id: session.id });
		const finished = (n: number) => c.waitEvent((e) => e.event === "turn.finished" && c.events.filter((x) => x.event === "turn.finished").length === n, 15000);

		// Denied: nothing is given and nothing is sent.
		g.faux.setResponses([fauxAssistantMessage([request("UNIFI_API_KEY")], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("ok")])]);
		await c.call("sessions.submit", { id: session.id, text: "list sites" });
		let card = (await c.waitEvent("approval.requested")).data.approval as Obj;
		assert.deepEqual([card.kind, card.choices, card.keys, card.chatLabel], ["approval", ["once", "deny"], [], null]);
		assert.equal(card.allowLabel, `Let Ops use UNIFI_API_KEY with ${new URL(url).origin}`);
		assert.match(card.description, /^let Ops use the key UNIFI_API_KEY with http:\/\/127\.0\.0\.1:\d+ in its web requests \(from now on; you can take that back in Keys\)$/);
		assert.equal(card.command, `http_request GET ${url} with UNIFI_API_KEY`);
		await c.call("approvals.answer", { id: card.id, choice: "deny" });
		await finished(1);
		assert.equal(seen, undefined);
		assert.equal(g.core.config.profiles.find((b) => b.name === "ops")!.secrets, undefined);

		// Allowed: the profile keeps the key, this request goes out with it, and the next one asks nothing.
		g.faux.setResponses([
			fauxAssistantMessage([request("UNIFI_API_KEY")], { stopReason: "toolUse" }),
			fauxAssistantMessage([request("UNIFI_API_KEY")], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("two sites")]),
		]);
		await c.call("sessions.submit", { id: session.id, text: "again" });
		card = (await c.waitEvent((e) => e.event === "approval.requested" && (e.data.approval as Obj).id !== card.id)).data.approval as Obj;
		await c.call("approvals.answer", { id: card.id, choice: "once" });
		await finished(2);
		assert.equal(seen, VALUE);
		assert.deepEqual(g.core.config.profiles.find((b) => b.name === "ops")!.secrets, ["UNIFI_API_KEY"]);
		assert.equal(c.events.filter((e) => e.event === "approval.requested").length, 2, "one card for the key, none after");

		// Never offered: nHermes's own keys and names not in Keys. The tool says why instead.
		process.env.NOT_IN_KEYS_T = "only-in-the-environment-123456";
		g.faux.setResponses([
			fauxAssistantMessage([request("NHERMES_TOKEN")], { stopReason: "toolUse" }),
			fauxAssistantMessage([request("NOT_IN_KEYS_T")], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("no")]),
		]);
		await c.call("sessions.submit", { id: session.id, text: "try others" });
		await finished(3);
		assert.equal(c.events.filter((e) => e.event === "approval.requested").length, 2);
		const { items } = await c.call<{ items: Obj[] }>("sessions.turns", { id: session.id });
		const tools = items.at(-1)!.items.filter((i: Obj) => i.type === "tool");
		assert.equal(tools.length, 2);
		for (const t of tools) assert.match(JSON.stringify(t), /not available to you: the owner can give it to you in Keys/);
		assert.ok(!JSON.stringify(items).includes(VALUE));
	} finally {
		delete process.env.NOT_IN_KEYS_T;
		c.close();
		site.close();
		await g.server.close();
		await g.core.close();
		await cleanup();
	}
});

/** A gateway with somewhere to send requests: two sites, which say what key they were sent. */
async function withSites(run: (g: Awaited<ReturnType<typeof gateway>> & { sites: string[]; got: string[][]; cards: Obj[]; answer: (choice: "once" | "deny") => void; go: (sessionId: string, ...steps: Obj[]) => Promise<string[]> }) => Promise<void>) {
	const { dir, cleanup } = await tempDir();
	const g = await gateway(dir);
	const got: string[][] = [[], []];
	const servers = got.map((seen) =>
		createServer((req, res) => {
			seen.push(String(req.headers["x-api-key"] ?? ""));
			res.end("ok");
		}),
	);
	for (const s of servers) await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
	const cards: Obj[] = [];
	let choice: "once" | "deny" = "once";
	const off = g.core.hub.subscribeAll((_sid, e) => {
		if (e.type !== "approval.requested") return;
		cards.push(e.request);
		queueMicrotask(() => g.core.approvals.answer(e.request.requestId, choice));
	});
	const go = async (sessionId: string, ...steps: Obj[]) => {
		g.faux.setResponses([...steps.map((args) => fauxAssistantMessage([fauxToolCall("http_request", args)], { stopReason: "toolUse" })), fauxAssistantMessage([fauxText("done")])]);
		const c = collect(g.core.hub, sessionId);
		await g.core.sessions.submit(sessionId, "go");
		await c.until((e) => e.type === "run.finished");
		c.off();
		return (c.events.filter((e) => e.type === "tool.finished") as { resultText: string }[]).map((e) => e.resultText);
	};
	try {
		await run({ ...g, sites: servers.map((s) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`), got, cards, answer: (c) => (choice = c), go });
	} finally {
		off();
		for (const s of servers) s.close();
		await g.server.close();
		await g.core.close();
		await cleanup();
	}
}
const keyed = (url: string, key = "UNIFI_API_KEY") => ({ method: "GET", url, headers: { "X-API-KEY": `{{secret:${key}}}` } });

test("a key goes only to the sites the owner allowed: a new one asks once, in YOLO too, and reading with it stays reading", async () => {
	await withSites(async ({ api, core, sites, got, cards, answer, go }) => {
		await api("PUT /keys/UNIFI_API_KEY", { value: VALUE });
		// Given in Keys: the first use of each site still asks.
		await api("PUT /keys/UNIFI_API_KEY/profiles", { profileIds: ["ops"] });
		const chat = await core.sessions.create("ops");
		core.sessions.setMode(chat.id, "ask");
		await go(chat.id, keyed(`${sites[0]}/a`), keyed(`${sites[0]}/b`));
		assert.deepEqual([cards.length, got[0]!.length], [1, 2], "asked once for the site; then a read is a read, also in Ask");
		assert.equal(cards[0]!.allowLabel, `Let Ops use UNIFI_API_KEY with ${sites[0]}`);
		core.sessions.setMode(chat.id, "yolo");
		answer("deny");
		const denied = await go(chat.id, keyed(`${sites[1]}/steal`));
		assert.match(denied[0]!, /the owner did not approve this/);
		assert.deepEqual([cards.length, got[1]], [2, []], "another site is asked about, and gets nothing without a yes");
		assert.deepEqual((await keyOf({ api }, "UNIFI_API_KEY"))!.sites, [sites[0]]);

		// Taken back in Keys: asked again. A key in the address itself is judged by where the request really goes.
		const { key } = await api<{ key: Obj }>("PUT /keys/UNIFI_API_KEY/sites", { sites: [] });
		assert.deepEqual(key.sites, []);
		await go(chat.id, keyed(`${sites[0]}/a`));
		await api("PUT /keys/HOOK_URL", { value: `${sites[1]}/hook-0123456789` });
		await api("PUT /keys/HOOK_URL/profiles", { profileIds: ["ops"] });
		await go(chat.id, { method: "GET", url: "{{secret:HOOK_URL}}" });
		assert.deepEqual([cards.length, cards[3]!.allowLabel, got[1]], [4, `Let Ops use HOOK_URL with ${sites[1]}`, []]);
		await fails(api("PUT /keys/UNIFI_API_KEY/sites", { sites: ["not a site"] }), "invalid_params", /is not a site/);
		assert.deepEqual((await api<{ key: Obj }>("PUT /keys/UNIFI_API_KEY/sites", { sites: ["api.example.com", "https://api.example.com/v1"] })).key.sites, ["https://api.example.com"]);
	});
});

test("a read-only bot uses the keys it was given and no others: never its profile's, and its card gives the key to the bot", async () => {
	await withSites(async ({ api, core, sites, got, cards, answer, go }) => {
		await api("PUT /keys/UNIFI_API_KEY", { value: VALUE });
		await api("PUT /keys/WEATHER_API_KEY", { value: `${VALUE}-weather` });
		await api("PUT /keys/UNIFI_API_KEY/profiles", { profileIds: ["ops"] });
		core.profileKeys.setSites("UNIFI_API_KEY", [sites[0]!]);
		const id = core.bots.create({ profile: "ops", name: "Pip", builtin: core.bots.access.checkBuiltin([{ name: "web", allowOutside: true }]) }).row.id;
		const chat = (await core.bots.ensureChat(id)).id;
		const profileKeys = () => core.config.profiles.find((b) => b.name === "ops")!.secrets;

		answer("deny");
		await go(chat, keyed(sites[0]!));
		assert.deepEqual([cards.length, got[0]], [1, []], "its profile's key is not the bot's");
		answer("once");
		await go(chat, keyed(sites[0]!, "WEATHER_API_KEY"), keyed(sites[0]!, "WEATHER_API_KEY"));
		assert.deepEqual([cards.length, cards[1]!.allowLabel, got[0]!.length], [2, `Let Pip use WEATHER_API_KEY with ${sites[0]}`, 2], "given once, then it reads with it");
		assert.deepEqual(profileKeys(), ["UNIFI_API_KEY"], "the profile is as it was");
		assert.deepEqual([(await keyOf({ api }, "WEATHER_API_KEY"))!.botIds, (await keyOf({ api }, "WEATHER_API_KEY"))!.profileIds], [[id], []]);
		// In a look of its own the same key works without a card; it still changes nothing.
		core.bots.update(id, { enabled: true });
		core.bots.reflectNow(id);
		await core.bots.idle();
		const work = core.sessions.require(core.bots.store.get(id)!.work_session!);
		assert.equal(await core.bots.refuse(core.sessions.require(chat), "http_request", keyed(sites[0]!, "WEATHER_API_KEY")), undefined);
		assert.match((await core.bots.refuse(core.sessions.require(chat), "http_request", { ...keyed(sites[0]!, "WEATHER_API_KEY"), method: "POST" }))!, /lets you only read/);
		assert.deepEqual(core.sessions.profileOf(work.conversation_id)!.config.secrets, ["WEATHER_API_KEY"]);

		// Given and taken in Keys, where a profile's keys are left alone.
		const { key } = await api<{ key: Obj }>("PUT /keys/WEATHER_API_KEY/profiles", { botIds: [] });
		assert.deepEqual([key.botIds, key.profileIds], [[], []]);
		await api("PUT /keys/UNIFI_API_KEY/profiles", { botIds: [id] });
		assert.deepEqual([core.profileKeys.botsWith("UNIFI_API_KEY"), profileKeys()], [[id], ["UNIFI_API_KEY"]]);
		await fails(api("PUT /keys/NHERMES_TOKEN/profiles", { botIds: [id] }), "invalid_params", /can't be given/);
		await fails(api("PUT /keys/UNIFI_API_KEY/profiles", { botIds: ["nobody"] }), "invalid_params", /no bot/);
	});
});

test("deleting a key takes it from everyone: another one set later under its name starts with nobody", async () => {
	await withSites(async ({ api, core, sites }) => {
		await api("PUT /keys/UNIFI_API_KEY", { value: VALUE });
		const id = core.bots.create({ profile: "main", name: "Pip" }).row.id;
		await api("PUT /keys/UNIFI_API_KEY/profiles", { profileIds: ["ops"], botIds: [id] });
		core.profileKeys.setSites("UNIFI_API_KEY", [sites[0]!]);
		await api("PUT /keys/UNIFI_API_KEY", { value: `${VALUE}-new` });
		assert.deepEqual((await keyOf({ api }, "UNIFI_API_KEY"))!.profileIds, ["ops"], "a new value for the same key changes nothing else");
		await api("DELETE /keys/UNIFI_API_KEY");
		const { key } = await api<{ key: Obj }>("PUT /keys/UNIFI_API_KEY", { value: "another-service-0123456789" });
		assert.deepEqual([key.profileIds, key.botIds, key.sites], [[], [], []]);
	});
});

test("work another machine started gives a profile no key unless this machine lets other machines manage it", async () => {
	const { dir, cleanup } = await tempDir();
	const g = await gateway(dir);
	const cards: Obj[] = [];
	const off = g.core.hub.subscribeAll((_sid, e) => {
		if (e.type === "approval.requested" && e.request.kind === "approval") {
			cards.push(e.request);
			g.core.approvals.answer(e.request.requestId, "once");
		}
	});
	const run = async () => {
		const s = await g.core.sessions.create("ops", { source: "member:abc:owner" });
		const c = collect(g.core.hub, s.id);
		g.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("http_request", { method: "GET", url: "http://127.0.0.1:9/x", timeout_s: 2, headers: { "X-API-KEY": "{{secret:UNIFI_API_KEY}}" } })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("done")]),
		]);
		await g.core.sessions.submit(s.id, "go");
		await c.until((e) => e.type === "run.finished");
		return (c.events.filter((e) => e.type === "tool.finished") as { resultText: string }[])[0]!.resultText;
	};
	try {
		await g.api("PUT /keys/UNIFI_API_KEY", { value: VALUE });
		assert.match(await run(), /work another machine started cannot change that/);
		assert.equal(cards.length, 0);
		assert.equal(g.core.config.profiles.find((b) => b.name === "ops")!.secrets, undefined);
		g.core.members.setManaged(true);
		await run();
		assert.deepEqual(cards.map((c) => c.allowLabel), ["Let Ops use UNIFI_API_KEY with http://127.0.0.1:9"]);
		assert.deepEqual(g.core.config.profiles.find((b) => b.name === "ops")!.secrets, ["UNIFI_API_KEY"]);
	} finally {
		off();
		await g.server.close();
		await g.core.close();
		await cleanup();
	}
});
