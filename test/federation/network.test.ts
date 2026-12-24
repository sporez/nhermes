// The network's profiles: a member's shareable profiles appear on the others as `<profile>-<node>`, delegation
// reaches them over the encrypted port (TLS-PSK keyed by the pair secret), approvals are asked in the chat that
// started the work, which runs there no looser than the sender's mode or that machine's profile, a member's WebSocket
// stays within its own chats, and an offline member is reported as offline.
import assert from "node:assert/strict";
import { createConnection, createServer, type Socket as NetSocket } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import WebSocket from "ws";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { Core } from "../../src/app.ts";
import type { ProfileConfig } from "../../src/config.ts";
import { federationAdminRoutes } from "../../src/federation/routes.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { ApiClient, setPeerHeartbeat } from "../../src/remote/api-client.ts";
import { ApiSocketClient } from "../api/client.ts";
import { collect, pngBytes, TOKEN, tempDir, testConfig, testCore } from "../helpers.ts";
import { DEFAULT_TOOL_GROUPS } from "../../src/core/profiles.ts";

type Gw = { core: Core; server: GatewayServer; faux: ReturnType<typeof fauxProvider>; port: number };

async function gateway(dir: string, name: string, profiles: ProfileConfig[]): Promise<Gw> {
	const d = join(dir, name);
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }], tokensPerSecond: 500 });
	const models = createModels();
	models.setProvider(faux.provider);
	const core = await testCore(d, { models, config: testConfig(d, profiles, { node: { name } }) });
	const server = await startServer(core, { host: "127.0.0.1", port: 0, extraRouters: [federationAdminRoutes(core)] });
	return { core, server, faux, port: server.port };
}

async function link(a: Gw, b: Gw): Promise<void> {
	const { code } = a.core.members.invite();
	await b.core.members.join(code);
	await Promise.all([a.core.roster.sync(), b.core.roster.sync()]);
}

test("a member's profiles are delegated to with approvals in the caller's chat and no trust carried over", async () => {
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", [{ name: "main", default: true, description: "Home assistant" }]);
	const b = await gateway(dir, "beta", [
		{ name: "nasbot", default: true, description: "Runs on the NAS", tools: [...DEFAULT_TOOL_GROUPS, "gateway"] },
		{ name: "vault", description: "Keeps secrets", audience: "me" },
	]);
	for (const g of [a, b]) g.core.config.defaults.approvals = "smart";
	try {
		await link(a, b);
		assert.deepEqual(a.core.profiles.names(), ["main", "nasbot-beta"]);
		assert.deepEqual(b.core.profiles.names(), ["nasbot", "vault", "main-alpha"]);
		const remote = a.core.profiles.get("nasbot-beta")!;
		assert.equal(remote.displayName, "Nasbot (beta)");
		assert.deepEqual(remote.remote, { nodeId: b.core.members.self().id, node: "beta", profile: "nasbot", reachable: true });
		await assert.rejects(a.core.sessions.create("nasbot-beta"), /another machine/);

		const s = await a.core.sessions.create("main");
		const ev = collect(a.core.hub, s.id);
		let prompt = "";
		a.faux.setResponses([
			(context) => {
				prompt = JSON.stringify(context.messages);
				return fauxAssistantMessage([fauxToolCall("delegate", { profile: "nasbot-beta", task: "Install cowsay on the NAS" })], { stopReason: "toolUse" });
			},
			fauxAssistantMessage([fauxText("The NAS profile was not allowed to install it.")]),
		]);
		// Smart on both machines with no Jev here: sudo asks, in the chat on alpha that started the work.
		b.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "sudo apt-get install -y cowsay" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("I was not allowed to install cowsay.")]),
		]);
		await a.core.sessions.submit(s.id, "@nasbot-beta install cowsay");
		const asked = await ev.until((e) => e.type === "approval.requested", 15000);
		if (asked.type !== "approval.requested") return;
		assert.equal(asked.request.sessionId, s.id, "asked in the chat on alpha");
		assert.equal(asked.request.profile, "nasbot-beta");
		a.core.approvals.answer(asked.request.requestId, "deny");
		const done = await ev.until((e) => e.type === "run.finished", 20000);
		if (done.type !== "run.finished") return;
		assert.equal(done.text, "The NAS profile was not allowed to install it.");
		const tool = ev.events.find((e) => e.type === "tool.finished" && e.name === "delegate");
		assert.ok(tool?.type === "tool.finished" && /nasbot-beta answered \(on beta/.test(tool.resultText), JSON.stringify(tool));

		assert.ok(prompt.includes(JSON.stringify('- nasbot-beta: "Runs on the NAS" (on the machine "beta")').slice(1, -1)), prompt);
		assert.match(prompt, /addresses one of them with @name/);
		assert.doesNotMatch(prompt, /vault/);

		const onB = b.core.sessions.list("nasbot", { limit: 10, offset: 0, archived: "include", order: "recent" });
		assert.equal(onB.total, 1);
		assert.equal(onB.rows[0]!.source, `member:${a.core.members.self().id}`);
	} finally {
		for (const g of [a, b]) {
			await g.server.close();
			await g.core.close();
		}
		await cleanup();
	}
});

test("the mode travels with work sent to another machine: it runs in the stricter of the sender's and its own profile's", async () => {
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", [{ name: "main", default: true }]);
	const b = await gateway(dir, "beta", [
		{ name: "loose", default: true, approvals: { mode: "yolo" } },
		{ name: "strict", approvals: { mode: "ask" } },
	]);
	try {
		await link(a, b);
		const handOff = async (chatMode: "ask" | "yolo", profile: string) => {
			const s = await a.core.sessions.create("main");
			a.core.sessions.setMode(s.id, chatMode);
			const ev = collect(a.core.hub, s.id);
			let seen = "";
			a.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("delegate", { profile: `${profile}-beta`, task: "Leave a note" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("Handed over.")]),
			]);
			b.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("bash", { command: "touch note.txt && echo made" })], { stopReason: "toolUse" }),
				(context) => {
					seen = JSON.stringify(context.messages);
					return fauxAssistantMessage([fauxText("Done.")]);
				},
			]);
			await a.core.sessions.submit(s.id, "leave a note");
			return { s, ev, seen: () => seen };
		};
		const sentModes = () => b.core.sessions.list(undefined, { limit: 10, offset: 0, archived: "include", order: "recent" }).rows.map((r) => [r.profile, r.mode]);

		// An Ask chat handing work to a YOLO profile on another machine still asks, in the chat that started it.
		for (const [chatMode, profile] of [["ask", "loose"], ["yolo", "strict"]] as const) {
			const { s, ev } = await handOff(chatMode, profile);
			const asked = await ev.until((e) => e.type === "approval.requested", 15000);
			assert.ok(asked.type === "approval.requested");
			assert.equal(asked.request.sessionId, s.id, `${chatMode} → ${profile}: asked in the chat on alpha`);
			a.core.approvals.answer(asked.request.requestId, "deny");
			await ev.until((e) => e.type === "run.finished", 20000);
		}

		// YOLO on both sides runs without a card: the travelling mode does not make everything ask.
		const { ev, seen } = await handOff("yolo", "loose");
		await ev.until((e) => e.type === "run.finished", 20000);
		assert.equal(ev.events.filter((e) => e.type === "approval.requested").length, 0);
		assert.match(seen(), /made/);
		assert.deepEqual(sentModes().sort(), [["loose", "ask"], ["loose", "yolo"], ["strict", "yolo"]]);
	} finally {
		for (const g of [a, b]) {
			await g.server.close();
			await g.core.close();
		}
		await cleanup();
	}
});

test("a member's WebSocket reaches only shareable profiles and its own chats; offline members are reported", async () => {
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", [{ name: "main", default: true }]);
	const b = await gateway(dir, "beta", [
		{ name: "nasbot", default: true },
		{ name: "vault", audience: "me" },
	]);
	let ws: ApiClient | undefined;
	try {
		await link(a, b);
		const ownerChat = await b.core.sessions.create("nasbot");
		const m = a.core.members.byName("beta")!;
		// Member headers on the main port's WebSocket open nothing: members come in on the encrypted port only.
		const memberHeaders = { "x-nhermes-node": a.core.members.self().id, "x-nhermes-member-secret": m.secret };
		const closeCodeOf = async (headers: Record<string, string>) => {
			const plain = new WebSocket(`ws://127.0.0.1:${b.port}/api/v1/ws`, { headers });
			plain.on("error", () => undefined);
			return new Promise<number>((r) => plain.once("close", r));
		};
		assert.equal(await closeCodeOf(memberHeaders), 4401);
		const t = a.core.members.target(m.node_id)!;
		ws = await ApiClient.open(t, "beta");
		const profiles = await ws.call<{ items: { id: string }[] }>("profiles.list", {});
		assert.deepEqual(profiles.items.map((p) => p.id), ["nasbot"]);
		await assert.rejects(ws.call("sessions.create", { profileId: "vault" }), (e: { code: string }) => e.code === "profile_not_found");
		await assert.rejects(ws.call("sessions.get", { id: ownerChat.id }), (e: { code: string }) => e.code === "session_not_found");
		await assert.rejects(ws.call("sessions.list", {}), (e: { code: string }) => e.code === "unknown_op");
		const { session: mine } = await ws.call<{ session: { id: string } }>("sessions.create", { profileId: "nasbot" });
		await assert.rejects(ws.call("sessions.update", { id: mine.id, mode: "yolo" }), (e: { code: string }) => e.code === "not_allowed");
		// Uploads only into its own chats.
		const png = pngBytes(2, 2).toString("base64");
		await assert.rejects(ws.call("sessions.attach", { id: ownerChat.id, data: png }), (e: { code: string }) => e.code === "session_not_found");
		const up = await ws.call<{ attachment: { id: string } }>("sessions.attach", { id: mine.id, data: png, name: "a.png" });
		assert.ok(b.core.attachments.get(mine.id, up.attachment.id), "kept in its own chat");
		const resumed = await ws.call<{ session: { id: string } }>("sessions.get", { id: mine.id });
		assert.equal(resumed.session.id, mine.id);
		ws.close();
		ws = undefined;
		// A wrong secret is refused: in the handshake on the encrypted port, like a wrong token on the main one.
		await assert.rejects(ApiClient.open({ ...t, tls: { ...t.tls, pskCallback: () => ({ identity: `m:${a.core.members.self().id}:000000000000`, psk: Buffer.alloc(32) }) } }, "beta"));
		assert.equal(await closeCodeOf({ ...memberHeaders, "x-nhermes-member-secret": "nope-nope-nope-nope" }), 4401);

		// beta goes offline: its profiles stay listed, marked offline, and delegating says so at once.
		await b.server.close();
		await a.core.roster.sync();
		assert.equal(a.core.profiles.get("nasbot-beta")!.remote!.reachable, false);
		const s = await a.core.sessions.create("main");
		const ev = collect(a.core.hub, s.id);
		a.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", { profile: "nasbot-beta", task: "check the pool" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("beta is offline.")]),
		]);
		await a.core.sessions.submit(s.id, "ask the nas");
		await ev.until((e) => e.type === "run.finished", 15000);
		const tool = ev.events.find((e) => e.type === "tool.finished");
		assert.ok(tool?.type === "tool.finished" && tool.isError && /beta is offline/.test(tool.resultText), JSON.stringify(tool));
	} finally {
		ws?.close();
		await a.server.close();
		await a.core.close();
		await b.core.close();
		await cleanup();
	}
});

test("removing a member closes its open connections", async () => {
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", [{ name: "main", default: true }]);
	const b = await gateway(dir, "beta", [{ name: "nasbot", default: true }]);
	let ws: ApiClient | undefined;
	try {
		await link(a, b);
		const t = a.core.members.target(b.core.members.self().id)!;
		ws = await ApiClient.open(t, "beta");
		const { session: mine } = await ws.call<{ session: { id: string } }>("sessions.create", { profileId: "nasbot" });
		assert.ok(mine.id);

		// beta removes alpha: the connection alpha already had open is closed, and nothing more is accepted on it.
		const closed = new Promise<number>((r) => ws!.onClose(r));
		await b.core.members.remove("alpha");
		assert.equal(await closed, 4401);
		await assert.rejects(ws.call("sessions.submit", { id: mine.id, text: "hello" }), (e: { code: string }) => e.code === "offline");
		assert.equal(b.core.sessions.isRunning(mine.id), false);
		assert.deepEqual(b.core.members.list(), []);
		ws = undefined;
	} finally {
		ws?.close();
		for (const g of [a, b]) {
			await g.server.close();
			await g.core.close();
		}
		await cleanup();
	}
});

test("wait: false to a member's profile returns at once; the answer arrives later as a new message", async () => {
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", [{ name: "main", default: true }]);
	const b = await gateway(dir, "beta", [{ name: "nasbot", default: true }]);
	try {
		await link(a, b);
		const s = await a.core.sessions.create("main");
		const ev = collect(a.core.hub, s.id);
		a.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", { profile: "nasbot-beta", task: "Scrub the pool and report", wait: false })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("I asked the NAS profile; I'll tell you when it reports.")]),
			fauxAssistantMessage([fauxText("The NAS profile says the scrub is clean.")]),
		]);
		// beta takes its time: the caller's turn must not wait for it.
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		b.faux.setResponses([async () => (await gate, fauxAssistantMessage([fauxText("Scrub finished: 0 errors.")]))]);
		await a.core.sessions.submit(s.id, "have the NAS profile scrub the pool");
		const first = await ev.until((e) => e.type === "run.finished", 15000);
		if (first.type !== "run.finished") return;
		assert.equal(first.text, "I asked the NAS profile; I'll tell you when it reports.");
		const tool = ev.events.find((e) => e.type === "tool.finished" && e.name === "delegate");
		assert.ok(tool?.type === "tool.finished" && !tool.isError && /answer will arrive as a new message/.test(tool.resultText), JSON.stringify(tool));

		release();
		const second = await ev.until((e) => e.type === "run.started" && e.prompt.startsWith('[Result from profile "nasbot-beta"'), 20000);
		if (second.type !== "run.started") return;
		assert.match(second.prompt, /Scrub finished: 0 errors\./);
		await ev.until((e) => e.type === "run.finished" && e !== first, 15000);
		const report = (await a.core.sessions.turns(s.id)).turns.find((t) => t.user?.from);
		assert.deepEqual(report?.user?.from, { kind: "delegate", profile: "nasbot-beta", task: "Scrub the pool and report", call: tool?.type === "tool.finished" ? tool.callId : "" });
		assert.deepEqual(report?.user?.content, [{ type: "text", text: "Scrub finished: 0 errors." }]);
		const onB = b.core.sessions.list("nasbot", { limit: 10, offset: 0, archived: "include", order: "recent" });
		assert.equal(onB.total, 1);
		assert.equal((await b.core.sessions.rows(onB.rows[0]!.id)).filter((r) => r.role === "user").length, 1, "submitted once");
	} finally {
		for (const g of [a, b]) {
			await g.server.close();
			await g.core.close();
		}
		await cleanup();
	}
});

test("Stop in the calling chat stops a background task on the member too", async () => {
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", [{ name: "main", default: true }]);
	const b = await gateway(dir, "beta", [{ name: "nasbot", default: true }]);
	try {
		await link(a, b);
		const s = await a.core.sessions.create("main");
		const ev = collect(a.core.hub, s.id);
		a.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", { profile: "nasbot-beta", task: "Scrub the pool and report", wait: false })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("I asked the NAS profile.")]),
		]);
		// beta works until it is stopped.
		let started!: () => void;
		const working = new Promise<void>((r) => (started = r));
		b.faux.setResponses([
			(_ctx, options) => {
				started();
				return new Promise<never>((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
			},
		]);
		await a.core.sessions.submit(s.id, "have the NAS profile scrub the pool");
		await ev.until((e) => e.type === "run.finished", 15000);
		await working;
		const onB = b.core.sessions.list("nasbot", { limit: 10, offset: 0, archived: "include", order: "recent" }).rows[0]!;
		assert.equal(await b.core.engine.isBusy(onB.conversation_id), true);

		await a.core.sessions.interrupt(s.id);
		await b.core.engine.waitForIdle(onB.conversation_id);
		await a.core.engine.waitForIdle(a.core.sessions.require(s.id).conversation_id);
		const turns = (await a.core.sessions.turns(s.id)).turns;
		assert.equal(turns.filter((t) => t.user).length, 1, "no report started another run");
		assert.ok(turns.some((t) => t.items.some((i) => i.type === "notice" && i.call)), "the chat says the task was stopped");
	} finally {
		for (const g of [a, b]) {
			await g.server.close();
			await g.core.close();
		}
		await cleanup();
	}
});

test("Stop while the calling profile waits for a member's profile stops the work there too", async () => {
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", [{ name: "main", default: true }]);
	const b = await gateway(dir, "beta", [{ name: "nasbot", default: true }]);
	try {
		await link(a, b);
		const s = await a.core.sessions.create("main");
		a.faux.setResponses([fauxAssistantMessage([fauxToolCall("delegate", { profile: "nasbot-beta", task: "Scrub the pool and report", wait: true })], { stopReason: "toolUse" })]);
		let started!: () => void;
		const working = new Promise<void>((r) => (started = r));
		b.faux.setResponses([
			(_ctx, options) => {
				started();
				return new Promise<never>((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
			},
		]);
		await a.core.sessions.submit(s.id, "have the NAS profile scrub the pool");
		await working;
		const onB = b.core.sessions.list("nasbot", { limit: 10, offset: 0, archived: "include", order: "recent" }).rows[0]!;

		const evB = collect(b.core.hub, onB.id);

		assert.equal(await a.core.sessions.interrupt(s.id), true);
		const end = await evB.until((e) => e.type === "run.finished", 15000);
		assert.equal(end.type === "run.finished" && end.status, "interrupted");
		assert.equal((await a.core.sessions.turns(s.id)).turns.length, 1, "nothing came back to start another run");
	} finally {
		for (const g of [a, b]) {
			await g.server.close();
			await g.core.close();
		}
		await cleanup();
	}
});

for (const wait of [true, false]) {
	test(`one task a member's profile works on ${wait ? "while the caller waits" : "in the background"} is stopped there, and the caller's run goes on`, async () => {
		const { dir, cleanup } = await tempDir();
		const a = await gateway(dir, "alpha", [{ name: "main", default: true }]);
		const b = await gateway(dir, "beta", [{ name: "nasbot", default: true }]);
		try {
			await link(a, b);
			const s = await a.core.sessions.create("main");
			const ev = collect(a.core.hub, s.id);
			a.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("delegate", { profile: "nasbot-beta", task: "Scrub the pool and report", wait }, { id: "call_scrub" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("Going on.")]),
			]);
			let started!: () => void;
			const working = new Promise<void>((r) => (started = r));
			b.faux.setResponses([
				(_ctx, options) => {
					started();
					return new Promise<never>((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
				},
			]);
			await a.core.sessions.submit(s.id, "have the NAS profile scrub the pool");
			await working;
			const evB = collect(b.core.hub, b.core.sessions.list("nasbot", { limit: 10, offset: 0, archived: "include", order: "recent" }).rows[0]!.id);

			// As the app calls it.
			const stop = () => fetch(`http://127.0.0.1:${a.server.port}/api/v1/sessions/${s.id}/tasks/call_scrub/stop`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } });
			const answer = await stop();
			assert.deepEqual([answer.status, await answer.json()], [200, { stopped: true }]);
			const end = await evB.until((e) => e.type === "run.finished", 15000);
			assert.equal(end.type === "run.finished" && end.status, "interrupted");
			const done = await ev.until((e) => e.type === "run.finished", 15000);
			assert.deepEqual(done.type === "run.finished" && [done.status, done.text], ["complete", "Going on."]);
			await a.core.engine.waitForIdle(s.conversation_id);
			const turns = (await a.core.sessions.turns(s.id)).turns;
			assert.equal(turns.filter((t) => t.user).length, 1, "no report started another run");
			assert.ok(turns.some((t) => t.items.some((i) => i.type === "notice" && i.call === "call_scrub")), "the chat says the task was stopped");
			assert.equal((await stop()).status, 404, "nothing left to stop");
		} finally {
			for (const g of [a, b]) {
				await g.server.close();
				await g.core.close();
			}
			await cleanup();
		}
	});
}

test("a restart of the calling gateway while its profile waits does not stop the member's work: the same answer comes back", async () => {
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", [{ name: "main", default: true }]);
	const b = await gateway(dir, "beta", [{ name: "nasbot", default: true }]);
	let a2: Core | undefined;
	try {
		await link(a, b);
		const s = await a.core.sessions.create("main");
		a.faux.setResponses([fauxAssistantMessage([fauxToolCall("delegate", { profile: "nasbot-beta", task: "Long job", wait: true })], { stopReason: "toolUse" })]);
		let started!: () => void;
		const working = new Promise<void>((r) => (started = r));
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		b.faux.setResponses([async () => (started(), await gate, fauxAssistantMessage([fauxText("Long job done.")]))]);
		await a.core.sessions.submit(s.id, "do the long job");
		await working;
		await a.server.close();
		await a.core.close();

		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }], tokensPerSecond: 500 });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([fauxAssistantMessage([fauxText("The long job is done.")])]);
		a2 = await testCore(join(dir, "alpha"), { models, config: testConfig(join(dir, "alpha"), [{ name: "main", default: true }], { node: { name: "alpha" } }) });
		await a2.roster.sync();
		await a2.sessions.live(s.id);
		release();
		await a2.engine.waitForIdle(a2.sessions.require(s.id).conversation_id);
		const call = (await a2.sessions.turns(s.id)).turns[0]?.items.find((i) => i.type === "tool");
		assert.match(call?.type === "tool" ? (call.result ?? "") : "", /Long job done\./);
		const onB = b.core.sessions.list("nasbot", { limit: 10, offset: 0, archived: "include", order: "recent" });
		assert.equal(onB.total, 1, "one chat on beta");
		assert.equal((await b.core.sessions.turns(onB.rows[0]!.id)).turns.at(-1)?.status, "complete");
	} finally {
		await a2?.close();
		await b.server.close();
		await b.core.close();
		await cleanup();
	}
});

test("a background task to a member's profile survives a restart of the calling gateway", async () => {
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", [{ name: "main", default: true }]);
	const b = await gateway(dir, "beta", [{ name: "nasbot", default: true }]);
	let a2: Core | undefined;
	try {
		await link(a, b);
		const s = await a.core.sessions.create("main");
		const ev = collect(a.core.hub, s.id);
		a.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", { profile: "nasbot-beta", task: "Long job", wait: false })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Started.")]),
		]);
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		b.faux.setResponses([async () => (await gate, fauxAssistantMessage([fauxText("Long job done.")]))]);
		await a.core.sessions.submit(s.id, "start the long job");
		await ev.until((e) => e.type === "run.finished", 15000);
		// Wait until beta has the task, then stop alpha while beta is still working.
		for (let i = 0; i < 100 && !b.core.sessions.list("nasbot", { limit: 1, offset: 0, archived: "include", order: "recent" }).rows.some((r) => b.core.sessions.isRunning(r.id)); i++) await new Promise((r) => setTimeout(r, 50));
		await a.server.close();
		await a.core.close();

		const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }], tokensPerSecond: 500 });
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([fauxAssistantMessage([fauxText("The long job is done.")])]);
		a2 = await testCore(join(dir, "alpha"), { models, config: testConfig(join(dir, "alpha"), [{ name: "main", default: true }], { node: { name: "alpha" } }) });
		await a2.roster.sync();
		const ev2 = collect(a2.hub, s.id);
		await a2.sessions.live(s.id);
		release();
		const reported = await ev2.until((e) => e.type === "run.started" && e.prompt.startsWith('[Result from profile "nasbot-beta"'), 30000);
		if (reported.type !== "run.started") return;
		assert.match(reported.prompt, /Long job done\./);
		const onB = b.core.sessions.list("nasbot", { limit: 10, offset: 0, archived: "include", order: "recent" });
		assert.equal(onB.total, 1, "one chat on beta");
		assert.equal((await b.core.sessions.rows(onB.rows[0]!.id)).filter((r) => r.role === "user").length, 1, "the task was sent once");
	} finally {
		await a2?.close();
		await b.server.close();
		await b.core.close();
		await cleanup();
	}
});

test("a member that freezes mid-task is noticed, and a task it lost is reported instead of waited on", async () => {
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", [{ name: "main", default: true }]);
	const b = await gateway(dir, "beta", [{ name: "nasbot", default: true }]);
	// A relay between alpha and beta that can freeze its connections without closing them.
	const pairs: [NetSocket, NetSocket][] = [];
	const relay = createServer((down) => {
		const up = createConnection(b.server.pskPort!, "127.0.0.1");
		down.pipe(up);
		up.pipe(down);
		pairs.push([down, up]);
	});
	await new Promise<void>((r) => relay.listen(0, "127.0.0.1", () => r()));
	const relayPort = (relay.address() as { port: number }).port;
	setPeerHeartbeat(300);
	let releaseB = () => {};
	try {
		await link(a, b);
		a.core.db.run("UPDATE members SET psk_port = ? WHERE name = 'beta'", relayPort);
		const s = await a.core.sessions.create("main");
		const ev = collect(a.core.hub, s.id);
		a.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", { profile: "nasbot-beta", task: "Long job", wait: false })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Started.")]),
			fauxAssistantMessage([fauxText("The NAS lost the job.")]),
		]);
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		releaseB = () => release();
		b.faux.setResponses([async () => (await gate, fauxAssistantMessage([fauxText("too late")]))]);
		await a.core.sessions.submit(s.id, "start the long job");
		await ev.until((e) => e.type === "run.finished", 15000);
		let remote: string | undefined;
		for (let i = 0; i < 100 && !remote; i++) {
			remote = b.core.sessions.list("nasbot", { limit: 1, offset: 0, archived: "include", order: "recent" }).rows.find((r) => b.core.sessions.isRunning(r.id))?.id;
			if (!remote) await new Promise((r) => setTimeout(r, 50));
		}
		assert.ok(remote, "beta is working on it");
		// beta freezes (connections stay open, nothing moves) and comes back without the chat.
		for (const [down, up] of pairs) {
			down.unpipe(up);
			up.unpipe(down);
			down.pause();
			up.pause();
		}
		b.core.db.run("UPDATE sessions SET deleted = 1 WHERE id = ?", remote);
		const reported = await ev.until((e) => e.type === "run.started" && e.prompt.startsWith("[nasbot-beta could not finish"), 20000);
		if (reported.type !== "run.started") return;
		assert.match(reported.prompt, /no longer has this task.*nothing was sent again/);
	} finally {
		setPeerHeartbeat(30_000);
		releaseB();
		for (const [down, up] of pairs) (down.destroy(), up.destroy());
		relay.close();
		for (const g of [a, b]) {
			await g.server.close();
			await g.core.close();
		}
		await cleanup();
	}
});

test("the member hosting an owner chat names it once and a late topic reaches the connected gateway's sidebar", async () => {
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", [{ name: "main", default: true }]);
	const b = await gateway(dir, "beta", [{ name: "helper", default: true }]);
	const gate = Promise.withResolvers<void>();
	let app: ApiSocketClient | undefined;
	try {
		await link(a, b);
		a.core.config.chatTitles.enabled = b.core.config.chatTitles.enabled = true;
		let here = 0;
		let there = 0;
		a.core.models.completeSimple = async () => { here++; return fauxAssistantMessage([fauxText("Unexpected")]); };
		b.core.models.completeSimple = async () => {
			there++;
			await gate.promise;
			return fauxAssistantMessage([fauxText("Greenhouse temperature")]);
		};
		b.faux.setResponses([fauxAssistantMessage([fauxText("18 degrees.")])]);
		app = await ApiSocketClient.connect(a.port);
		const { session: { id } } = await app.call<{ session: { id: string } }>("sessions.create", { profileId: "helper-beta" });
		await app.call("sessions.subscribe", { id });
		await app.call("sessions.submit", { id, text: "How warm is it in the greenhouse?" });
		await app.waitEvent("turn.finished");
		await app.call("sessions.unsubscribe", { id });
		gate.resolve();
		await app.waitEvent((e) => e.event === "session.updated" && (e.data.session as { title: string }).title === "Greenhouse temperature");
		assert.equal(a.core.sessions.require(id).title, "Greenhouse temperature");
		assert.equal(b.core.sessions.require(id).title, "Greenhouse temperature");
		assert.deepEqual([here, there], [0, 1]);
	} finally {
		gate.resolve();
		await app?.close();
		for (const g of [b, a]) {
			await g.server.close();
			await g.core.close();
		}
		await cleanup();
	}
});
