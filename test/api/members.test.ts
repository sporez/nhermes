// Chats with a member's profile on the client API: the app on alpha talks to beta's profile through alpha. Calls and
// events pass through with alpha's ids, beta's approvals are asked on alpha, uploads land on beta, a dropped
// link tells the app to subscribe again, and an offline member is reported.
import assert from "node:assert/strict";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, type FauxResponseFactory, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { Core } from "../../src/app.ts";
import type { ProfileConfig } from "../../src/config.ts";
import { ApiClient } from "../../src/remote/api-client.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { pngBytes, TOKEN, tempDir, testConfig, testCore } from "../helpers.ts";
import { ApiSocketClient, http } from "./client.ts";

type Gw = { core: Core; server: GatewayServer; faux: ReturnType<typeof fauxProvider>; port: number };

async function gateway(dir: string, name: string, profiles: ProfileConfig[], modelIds = ["faux-1"]): Promise<Gw> {
	const d = join(dir, name);
	const faux = fauxProvider({ provider: "faux", models: modelIds.map((id) => ({ id, reasoning: true })), tokensPerSecond: 400 });
	const models = createModels();
	models.setProvider(faux.provider);
	const core = await testCore(d, { models, config: testConfig(d, profiles, { node: { name } }) });
	const server = await startServer(core, { host: "127.0.0.1", port: 0 });
	return { core, server, faux, port: server.port };
}

async function network(nasbot: Partial<ProfileConfig> = {}, betaModels?: string[]) {
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", [{ name: "main", default: true }]);
	const b = await gateway(dir, "beta", [{ name: "nasbot", default: true, description: "Runs on the NAS", ...nasbot }], betaModels);
	const { code } = a.core.members.invite();
	await b.core.members.join(code);
	await a.core.roster.sync();
	return {
		a,
		b,
		close: async () => {
			for (const g of [a, b]) {
				await g.server.close();
				await g.core.close();
			}
			await cleanup();
		},
	};
}

type Session = { id: string; profileId: string; title: string; pinned: boolean; running: boolean };
type Turn = { id: string; status: string; user: { content: { type: string; text?: string; attachment?: { id: string } }[] }; items: { type: string; text?: string; status?: string }[] };
const finished = (sid: string) => (e: { event: string; sessionId?: string }) => e.event === "turn.finished" && e.sessionId === sid;

test("the app on alpha chats with beta's profile: calls, events, approvals and history go through alpha", async () => {
	const n = await network();
	for (const g of [n.a, n.b]) g.core.config.defaults.approvals = "smart";
	const app = await ApiSocketClient.connect(n.a.port);
	try {
		const { items: profiles } = await http(n.a.port)<{ items: { id: string; name: string; displayName: string; kind: string; node: { name: string; online: boolean } | null }[] }>("GET /profiles");
		const nas = profiles.find((x) => x.id === "nasbot-beta")!;
		assert.deepEqual([nas.name, nas.displayName, nas.kind, nas.node?.name, nas.node?.online], ["nasbot", "Nasbot", "member", "beta", true]);

		const { session } = await app.call<{ session: Session }>("sessions.create", { profileId: "nasbot-beta" });
		const sid = session.id;
		assert.equal(session.profileId, "nasbot-beta");
		assert.equal(n.b.core.sessions.get(sid)?.source, `member:${n.a.core.members.self().id}:owner`, "beta keeps it as the owner's relayed chat");
		assert.equal(n.a.core.sessions.get(sid)?.remote_node, n.b.core.members.self().id);
		const snap = await app.call<{ session: Session; seq: number; turns: { items: Turn[] } }>("sessions.subscribe", { id: sid });
		assert.equal(snap.session.profileId, "nasbot-beta");

		n.b.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "mkdir cowsay" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("I did not install cowsay. The pool is healthy.")]),
		]);
		await app.call("sessions.submit", { id: sid, text: "Install cowsay and check the pool" });
		const ask = await app.waitEvent("approval.requested", 10000);
		const approval = ask.data.approval as { id: string; sessionId: string; profileId: string; description: string };
		assert.equal(approval.sessionId, sid);
		assert.equal(approval.profileId, "nasbot-beta");
		assert.match(approval.description, /^from beta: /);
		await app.call("approvals.answer", { id: approval.id, choice: "deny" });
		const done = await app.waitEvent(finished(sid), 20000);
		assert.equal(done.data.status, "complete");
		const text = app.events.filter((e) => e.sessionId === sid && e.event === "item.delta").map((e) => e.data.text).join("");
		assert.equal(text, "I did not install cowsay. The pool is healthy.", "beta's reply streamed to the app through alpha");
		assert.equal(n.b.core.approvals.allPending().length, 0, "beta got the answer");

		const turns = await http(n.a.port)<{ items: Turn[] }>(`GET /sessions/${sid}/turns`);
		const turn = turns.items.at(-1)!;
		assert.deepEqual(turn.items.map((i) => [i.type, i.status ?? ""]), [["tool", "blocked"], ["text", ""]]);
		const listed = await http(n.a.port)<{ items: Session[] }>("GET /sessions", { profileId: "nasbot-beta" });
		const row = listed.items.find((s) => s.id === sid)!;
		assert.equal(row.title, "Install cowsay and check the pool");
		assert.equal(row.running, false);
		const models = await http(n.a.port)<{ current: { provider: string } }>("GET /models", { profileId: "nasbot-beta" });
		assert.equal(models.current.provider, "faux");

		// Pins are alpha's; the title goes to both; Bypass is beta's to refuse.
		const { session: renamed } = await http(n.a.port)<{ session: Session }>(`PATCH /sessions/${sid}`, { title: "NAS check", pinned: true });
		assert.deepEqual([renamed.title, renamed.pinned], ["NAS check", true]);
		assert.equal(n.b.core.sessions.get(sid)?.title, "NAS check");
		await assert.rejects(http(n.a.port)(`PATCH /sessions/${sid}`, { mode: "yolo" }), (e: { code: string }) => e.code === "not_allowed");

		await http(n.a.port)(`DELETE /sessions/${sid}`);
		assert.equal(n.a.core.sessions.get(sid), undefined);
		await new Promise<void>((resolve) => {
			const check = () => (n.b.core.sessions.get(sid) === undefined ? resolve() : setImmediate(check));
			check();
		});
	} finally {
		await app.close();
		await n.close();
	}
});

test("a chat with beta's profile shows beta's reasoning and model, and a change made from alpha sticks", async () => {
	const n = await network({ thinking: "high", fast: true }, ["faux-1", "faux-nas"]);
	const app = await ApiSocketClient.connect(n.a.port);
	type Chat = Session & { model: { provider: string; id: string }; thinking: string; fast: boolean };
	try {
		const { items: profiles } = await http(n.a.port)<{ items: { id: string; thinking: string; fast: boolean }[] }>("GET /profiles");
		assert.equal(profiles.find((x) => x.id === "nasbot-beta")?.thinking, "high", "beta's profile keeps its own level, not alpha's default");
		assert.equal(profiles.find((x) => x.id === "nasbot-beta")?.fast, true);
		const { session } = await app.call<{ session: Chat }>("sessions.create", { profileId: "nasbot-beta" });
		assert.deepEqual([session.thinking, session.fast], ["high", true]);
		const sid = session.id;

		const { session: changed } = await http(n.a.port)<{ session: Chat }>(`PATCH /sessions/${sid}`, { thinking: "low", fast: false, model: { provider: "faux", id: "faux-nas" } });
		assert.deepEqual([changed.thinking, changed.fast, changed.model.id], ["low", false, "faux-nas"], "a model only beta has is beta's to accept");
		const onBeta = await n.b.core.engine.agentModel(n.b.core.sessions.require(sid).conversation_id);
		assert.equal(n.b.core.sessions.fast(n.b.core.sessions.require(sid)), false, "beta runs it at normal speed");
		assert.deepEqual([onBeta.thinking, onBeta.model?.modelId], ["low", "faux-nas"]);
		const { session: got } = await http(n.a.port)<{ session: Chat }>(`GET /sessions/${sid}`);
		assert.deepEqual([got.thinking, got.model.id], ["low", "faux-nas"]);
		const listed = await http(n.a.port)<{ items: Chat[] }>("GET /sessions", { profileId: "nasbot-beta" });
		assert.deepEqual([listed.items.find((s) => s.id === sid)?.thinking, listed.items.find((s) => s.id === sid)?.fast], ["low", false]);
		const snap = await app.call<{ session: Chat }>("sessions.subscribe", { id: sid });
		assert.deepEqual([snap.session.thinking, snap.session.model.id], ["low", "faux-nas"]);
	} finally {
		await app.close();
		await n.close();
	}
});

test("uploads into a chat with beta's profile are kept on beta and open through alpha", async () => {
	const n = await network();
	const app = await ApiSocketClient.connect(n.a.port);
	try {
		const { session } = await app.call<{ session: Session }>("sessions.create", { profileId: "nasbot-beta" });
		await app.call("sessions.subscribe", { id: session.id });
		const png = pngBytes(10, 10);
		const up = await fetch(`http://127.0.0.1:${n.a.port}/api/v1/sessions/${session.id}/attachments`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "x-filename": "pool.png" }, body: new Uint8Array(png) });
		const { attachment } = (await up.json()) as { attachment: { id: string; kind: string } };
		assert.equal(attachment.kind, "image");
		const seen: string[] = [];
		const recording: FauxResponseFactory = (context) => {
			const last = context.messages.at(-1);
			if (last?.role === "user" && Array.isArray(last.content)) for (const p of last.content) seen.push(p.type);
			return fauxAssistantMessage("A grey square.");
		};
		n.b.faux.setResponses([recording]);
		await app.call("sessions.submit", { id: session.id, content: [{ type: "text", text: "what is it?" }, { type: "attachment", id: attachment.id }] });
		await app.waitEvent(finished(session.id), 20000);
		assert.ok(seen.includes("image"), "beta's model saw the picture");
		const down = await fetch(`http://127.0.0.1:${n.a.port}/api/v1/sessions/${session.id}/attachments/${attachment.id}/content`, { headers: { authorization: `Bearer ${TOKEN}` } });
		assert.equal(down.status, 200);
		assert.deepEqual(Buffer.from(await down.arrayBuffer()), png);
	} finally {
		await app.close();
		await n.close();
	}
});

/** Resolves once alpha says whether the chat with beta's profile is running, as the app's list would show it. */
function runningOnAlpha(g: Gw, sid: string, want: boolean): Promise<void> {
	return new Promise((resolve) => {
		if (g.core.sessions.isRunning(sid) === want) return resolve();
		const off = g.core.hub.onGlobal((e) => {
			if (e.type !== "sessions.changed" || e.sessionId !== sid || g.core.sessions.isRunning(sid) !== want) return;
			off();
			resolve();
		});
	});
}

test("a reply in a chat with beta's profile ends on alpha after the app that started it has left", async () => {
	const n = await network();
	for (const g of [n.a, n.b]) g.core.config.defaults.approvals = "smart";
	const phone = await ApiSocketClient.connect(n.a.port);
	const mac = await ApiSocketClient.connect(n.a.port);
	try {
		const { session } = await phone.call<{ session: Session }>("sessions.create", { profileId: "nasbot-beta" });
		const sid = session.id;
		await phone.call("sessions.subscribe", { id: sid });
		n.b.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "mkdir cowsay" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Left cowsay alone.")]),
		]);
		await phone.call("sessions.submit", { id: sid, text: "Install cowsay" });
		const ask = await mac.waitEvent("approval.requested", 10000);
		await runningOnAlpha(n.a, sid, true);

		// The phone goes to the background mid-reply: nothing on alpha follows the chat any more.
		await phone.close();
		await mac.call("approvals.answer", { id: (ask.data.approval as { id: string }).id, choice: "deny" });
		await runningOnAlpha(n.a, sid, false);
		const row = n.a.core.sessions.get(sid)!;
		assert.equal(row.preview, "Left cowsay alone.", "the reply that ended unseen is the chat's preview");
	} finally {
		await phone.close().catch(() => undefined);
		await mac.close();
		await n.close();
	}
});

test("alpha learns that a reply in a chat with beta's profile ended even when it missed the turn's end", async () => {
	const n = await network();
	for (const g of [n.a, n.b]) g.core.config.defaults.approvals = "smart";
	const app = await ApiSocketClient.connect(n.a.port);
	try {
		const { session } = await app.call<{ session: Session }>("sessions.create", { profileId: "nasbot-beta" });
		const sid = session.id;
		n.b.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "mkdir cowsay" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Left cowsay alone.")]),
		]);
		await app.call("sessions.submit", { id: sid, text: "Install cowsay" });
		const ask = await app.waitEvent("approval.requested", 10000);
		await runningOnAlpha(n.a, sid, true);
		// Beta stops sending the chat's events to alpha, as when a subscription is lost: only its session updates remain.
		await n.a.core.memberChats.forward(n.a.core.sessions.require(sid), "sessions.unsubscribe", {});
		await app.call("approvals.answer", { id: (ask.data.approval as { id: string }).id, choice: "deny" });
		await runningOnAlpha(n.a, sid, false);
	} finally {
		await app.close();
		await n.close();
	}
});

test("a dropped link tells the app to subscribe again; an offline member is reported", async () => {
	const n = await network();
	const app = await ApiSocketClient.connect(n.a.port);
	try {
		const { session } = await app.call<{ session: Session }>("sessions.create", { profileId: "nasbot-beta" });
		await app.call("sessions.subscribe", { id: session.id });
		n.b.server.dropConnections();
		const stale = await app.waitEvent((e) => e.event === "session.stale" && e.sessionId === session.id, 10000);
		assert.equal(stale.sessionId, session.id);
		const again = await app.call<{ session: Session }>("sessions.subscribe", { id: session.id });
		assert.equal(again.session.id, session.id);

		await n.b.server.close();
		await assert.rejects(app.call("sessions.submit", { id: session.id, text: "hello?" }), (e: { code: string }) => e.code === "member_offline");
	} finally {
		await app.close();
		await n.close().catch(() => undefined);
	}
});

test("a member on the encrypted port reaches only member operations, this machine's shareable profiles and its own chats", async () => {
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", [{ name: "main", default: true }, { name: "secret", audience: "me" }]);
	const b = await gateway(dir, "beta", [{ name: "nasbot", default: true }]);
	const { code } = a.core.members.invite();
	await b.core.members.join(code);
	const target = b.core.members.target(a.core.members.self().id)!;
	const asMember = await ApiClient.open(target, "alpha");
	try {
		assert.deepEqual((asMember.hello.caller as { kind: string }).kind, "member");
		const { items } = await asMember.call<{ items: { id: string }[] }>("profiles.list", {});
		assert.deepEqual(items.map((x) => x.id), ["main"], "a private profile is not shared");
		await assert.rejects(asMember.call("profiles.get", { id: "secret" }), (e: { code: string }) => e.code === "profile_not_found");
		await assert.rejects(asMember.call("sessions.list", {}), (e: { code: string }) => e.code === "unknown_op");
		const owners = await http(a.port)<{ session: Session }>("POST /sessions", {});
		await assert.rejects(asMember.call("sessions.subscribe", { id: owners.session.id }), (e: { code: string }) => e.code === "session_not_found");
		await assert.rejects(asMember.call("sessions.submit", { id: owners.session.id, text: "hi" }), (e: { code: string }) => e.code === "session_not_found");
		const mine = await asMember.call<{ session: Session & { source: string } }>("sessions.create", {});
		assert.equal(mine.session.source, `member:${b.core.members.self().id}`, "work a member started is never trusted");
		await assert.rejects(asMember.call("sessions.update", { id: mine.session.id, mode: "yolo" }), (e: { code: string }) => e.code === "not_allowed");
		// The owner's API is not on the encrypted port.
		const res = await new Promise<number>((resolve) => {
			const req = httpsRequest({ host: "127.0.0.1", port: a.server.pskPort!, path: "/api/v1/sessions", ...target.tls }, (r) => resolve(r.statusCode ?? 0));
			req.on("error", () => resolve(0));
			req.end();
		});
		assert.equal(res, 404);
	} finally {
		asMember.close();
		for (const g of [a, b]) {
			await g.server.close();
			await g.core.close();
		}
		await cleanup();
	}
});

test("a wake-up set by beta's profile shows on alpha's chat, and alpha cancels it on beta", async () => {
	const n = await network();
	const app = await ApiSocketClient.connect(n.a.port);
	const wakesOnAlpha = (sid: string, count: number) =>
		new Promise<void>((resolve) => {
			if (n.a.core.memberChats.wakeUps(sid).length === count) return resolve();
			const off = n.a.core.hub.onGlobal((e) => {
				if (e.type !== "sessions.changed" || e.sessionId !== sid || n.a.core.memberChats.wakeUps(sid).length !== count) return;
				off();
				resolve();
			});
		});
	try {
		const { session } = await app.call<{ session: Session }>("sessions.create", { profileId: "nasbot-beta" });
		const sid = session.id;
		n.b.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("wake_me", { in: "1h", note: "Check the scrub again." })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("I'll look in an hour.")]),
		]);
		await app.call("sessions.submit", { id: sid, text: "Watch the disk scrub" });
		await wakesOnAlpha(sid, 1);
		const { session: row } = await http(n.a.port)<{ session: { wakeUps: { id: string; note: string }[] } }>(`GET /sessions/${sid}`);
		assert.equal(row.wakeUps[0]?.note, "Check the scrub again.");
		assert.deepEqual(await app.call("sessions.cancelWakeUp", { id: sid, wakeId: row.wakeUps[0]!.id }), { cancelled: true });
		await wakesOnAlpha(sid, 0);
		assert.deepEqual(n.b.core.wakeUps.list(sid), [], "cancelled on beta, where it was set");
	} finally {
		await app.close();
		await n.close();
	}
});

test("a suggested reply for a member's profile comes from the member, on its own setting and model", async () => {
	const n = await network();
	const app = await ApiSocketClient.connect(n.a.port);
	try {
		let here = 0;
		n.a.core.models.completeSimple = async () => (here++, fauxAssistantMessage([fauxText("Unexpected")]));
		n.b.core.models.completeSimple = async () => fauxAssistantMessage([fauxText("Check the backups too")]);
		const { session: { id } } = await app.call<{ session: Session }>("sessions.create", { profileId: "nasbot-beta" });
		await app.call("sessions.subscribe", { id });
		n.b.faux.setResponses([fauxAssistantMessage([fauxText("The pool is healthy.")])]);
		await app.call("sessions.submit", { id, text: "Check the pool" });
		await app.waitEvent(finished(id));
		type Answer = { suggestion: { turnId: string; text: string } | null };
		n.a.core.config.replySuggestions.enabled = true;
		assert.deepEqual(await app.call<Answer>("sessions.suggestReply", { id }), { suggestion: null }, "off on the member");
		n.b.core.config.replySuggestions.enabled = true;
		const { items } = await http(n.a.port)<{ items: Turn[] }>(`GET /sessions/${id}/turns`);
		const want = { suggestion: { turnId: items.at(-1)!.id, text: "Check the backups too" } };
		assert.deepEqual(await app.call<Answer>("sessions.suggestReply", { id }), want);
		assert.deepEqual(await http(n.a.port)<Answer>(`POST /sessions/${id}/suggestion`), want);
		assert.equal(here, 0);
	} finally {
		await app.close();
		await n.close();
	}
});
