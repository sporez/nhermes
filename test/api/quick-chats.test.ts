// Quick chats on the client API: a chat that is not kept (ephemeral) is reachable by id and nowhere else, its
// profile writes no memory, Keep makes it an ordinary chat; a chat with memory off gets none of the owner's memory
// or past chats; both options travel with a chat on a member's profile, and the member enforces them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { EPHEMERAL_IDLE_S } from "../../src/core/sessions.ts";
import { ApiSocketClient } from "./client.ts";
import { code, type Gateway, gateways } from "./network.ts";

type Obj = Record<string, any>;
type Session = { id: string; title: string; source: string; ephemeral: boolean; context: boolean };

const MEMORY_WRITES = ["remember", "memory_update", "forget"];
const MEMORY_READS = ["recall", "memory_list", "chat_search", "chat_read"];

const toolsOf = async (g: Gateway, id: string) => (await g.core.engine.agentModel(g.core.sessions.require(id).conversation_id)).tools;
const finished = (sid: string) => (e: { event: string; sessionId?: string }) => e.event === "turn.finished" && e.sessionId === sid;

async function ask(g: Gateway, app: ApiSocketClient, id: string, text: string, answer: string): Promise<void> {
	g.faux.setResponses([fauxAssistantMessage([fauxText(answer)])]);
	const before = app.eventsOf("turn.finished", id).length;
	await app.call("sessions.submit", { id, text });
	await app.waitEvent((e) => finished(id)(e) && app.eventsOf("turn.finished", id).length > before, 10_000);
}

test("an ephemeral quick chat: reachable by id only, hidden from lists, recaps, search and other clients; Keep makes it ordinary", async () => {
	const n = await gateways(["alpha"]);
	const g = n.list[0]!;
	const app = await ApiSocketClient.connect(g.port);
	const other = await ApiSocketClient.connect(g.port);
	try {
		assert.ok((await g.api<Obj>("GET /")).features.includes("sessions.quick"));
		const ordinary = (await app.call<{ session: Session }>("sessions.create", {})).session;
		assert.deepEqual([ordinary.ephemeral, ordinary.context], [false, true], "an ordinary chat is kept and has memory");
		await app.call("sessions.subscribe", { id: ordinary.id });
		await ask(g, app, ordinary.id, "help me plan the garage shelves", "Use 2x4 uprights.");

		const quick = (await app.call<{ session: Session }>("sessions.create", { source: "quick", ephemeral: true })).session;
		assert.deepEqual([quick.source, quick.ephemeral, quick.context], ["quick", true, true]);
		await app.call("sessions.subscribe", { id: quick.id });
		await ask(g, app, quick.id, "what is the wifi password for the shed", "It is on the router label.");
		// The app following the chat hears of its changes; another client does not, so it never lists it.
		await app.waitEvent((e) => e.event === "session.updated" && (e.data.session as Session).id === quick.id);
		await g.api(`PATCH /sessions/${ordinary.id}`, { pinned: true });
		await other.waitEvent((e) => e.event === "session.updated" && (e.data.session as Session).id === ordinary.id);
		assert.ok(!other.events.some((e) => e.event === "session.updated" && (e.data.session as Session).id === quick.id), "another client never hears of it");

		// Reachable by id; nowhere listed, not even searched for, by kind, by source or with an approval waiting.
		const got = (await g.api<{ session: Session & { preview: string } }>(`GET /sessions/${quick.id}`)).session;
		assert.equal(got.title, "", "no title: it is not named unless kept");
		const listed = async (params: Obj = {}) => ((await g.api<{ items: Session[] }>("GET /sessions", params)).items).map((s) => s.id);
		assert.deepEqual(await listed(), [ordinary.id]);
		assert.deepEqual(await listed({ q: "wifi" }), []);
		assert.deepEqual(await listed({ kinds: "chat", archived: "include" }), [ordinary.id]);
		assert.deepEqual(await listed({ source: "quick" }), []);
		assert.deepEqual(g.core.sessions.list(undefined, { limit: 50, offset: 0, archived: "include", order: "recent" }).rows.map((r) => r.id), [ordinary.id], "the panel and usage list it nowhere either");

		// Its profile reads memory (context is on) but writes none.
		const tools = await toolsOf(g, quick.id);
		for (const t of MEMORY_WRITES) assert.ok(!tools.includes(t), `${t} not offered`);
		for (const t of MEMORY_READS) assert.ok(tools.includes(t), `${t} offered`);
		const main = g.core.profiles.require("alphamain");
		const prompt = async (id: string) => (await Promise.all(g.core.deps.promptParts.map((p) => p(main, id)))).join("\n");
		assert.match(await prompt(quick.id), /this chat is not kept/);
		assert.match(await prompt(quick.id), /garage shelves/, "it sees the recent chats");

		// No other chat sees it: not in a new chat's recap, chat_search or chat_read.
		const later = (await app.call<{ session: Session }>("sessions.create", {})).session;
		await app.call("sessions.subscribe", { id: later.id });
		await ask(g, app, later.id, "anything new?", "No.");
		assert.doesNotMatch(await prompt(later.id), /wifi/);
		assert.equal(g.core.chatIndex.chats({ profiles: ["alphamain"] }, { limit: 10, search: "wifi" }).length, 0);
		assert.equal(g.core.sessions.ownerChat("alphamain", quick.id), undefined, "chat_read cannot open it");

		// What cannot change: it stays out of projects, a kept chat is not made temporary, memory is set at the start.
		const { project } = await g.api<Obj>("POST /projects", { name: "Workshop" });
		assert.equal(await code(g.api(`PATCH /sessions/${quick.id}`, { projectId: project.id })), "not_allowed");
		assert.equal(await code(g.api("POST /sessions", { ephemeral: true, projectId: project.id })), "not_allowed");
		assert.equal(await code(g.api("POST /sessions", { context: false, projectId: project.id })), "not_allowed");
		assert.equal(await code(g.api(`PATCH /sessions/${ordinary.id}`, { ephemeral: true })), "not_allowed");
		assert.equal(await code(g.api(`PATCH /sessions/${quick.id}`, { context: false })), "invalid_params");
		assert.equal(await code(g.api(`PATCH /sessions/${quick.id}`, { context: true, ephemeral: true })), "ok", "no change asked");

		// Keep: an ordinary chat from now on, named from its first message, listed, and seen by later chats.
		const kept = (await g.api<{ session: Session }>(`PATCH /sessions/${quick.id}`, { ephemeral: false })).session;
		assert.deepEqual([kept.ephemeral, kept.title], [false, "what is the wifi password for the shed"]);
		await other.waitEvent((e) => e.event === "session.updated" && (e.data.session as Session).id === quick.id);
		assert.deepEqual(await listed({ source: "quick" }), [quick.id]);
		assert.ok((await listed()).includes(quick.id));
		for (const t of MEMORY_WRITES) assert.ok((await toolsOf(g, quick.id)).includes(t), `${t} offered once kept`);
		assert.equal(g.core.chatIndex.chats({ profiles: ["alphamain"] }, { limit: 10, search: "wifi" }).length, 1);
		assert.equal(await code(g.api(`PATCH /sessions/${quick.id}`, { projectId: project.id })), "ok", "a kept chat may join a project");
	} finally {
		await app.close();
		await other.close();
		await n.close();
	}
});

test("source filters the chat list across profiles; an ephemeral chat idle for a day is deleted, one in use is not", async () => {
	const n = await gateways(["alpha"], { profiles: [{ name: "main", default: true }, { name: "ops" }] });
	const g = n.list[0]!;
	try {
		const create = async (params: Obj) => (await g.api<{ session: Session }>("POST /sessions", params)).session.id;
		const kept = await create({ source: "quick" });
		const keptOps = await create({ source: "quick", profileId: "ops" });
		await create({});
		const idle = await create({ source: "quick", ephemeral: true });
		const fresh = await create({ source: "quick", ephemeral: true, context: false });
		const ids = async (params: Obj) => ((await g.api<{ items: Session[] }>("GET /sessions", params)).items).map((s) => s.id);
		assert.deepEqual((await ids({ source: "quick", order: "created" })).sort(), [kept, keptOps].sort(), "both profiles, never an ephemeral one");
		assert.deepEqual(await ids({ source: "quick", profileId: "ops" }), [keptOps]);

		const now = Date.now() / 1000;
		g.core.db.run("UPDATE sessions SET last_active = ? WHERE id = ?", now - EPHEMERAL_IDLE_S - 60, idle);
		g.core.db.run("UPDATE sessions SET last_active = ? WHERE id = ?", now - EPHEMERAL_IDLE_S - 60, kept);
		assert.deepEqual(await g.core.sessions.expireEphemeral(now), [idle]);
		assert.equal(await code(g.api(`GET /sessions/${idle}`)), "session_not_found");
		assert.equal(g.core.db.get<{ deleted: number }>("SELECT deleted FROM sessions WHERE id = ?", idle)?.deleted, 1, "the ordinary delete: hidden, not purged");
		assert.equal(await code(g.api(`GET /sessions/${fresh}`)), "ok");
		assert.equal(await code(g.api(`GET /sessions/${kept}`)), "ok", "a kept chat is never swept");
		assert.deepEqual(await g.core.sessions.expireEphemeral(now + EPHEMERAL_IDLE_S + 60), [fresh]);
	} finally {
		await n.close();
	}
});

test("a quick chat with a member's profile: the member keeps both options and enforces them, Keep and delete reach it", async () => {
	const n = await gateways(["alpha", "beta"]);
	const [a, b] = [n.list[0]!, n.list[1]!];
	const app = await ApiSocketClient.connect(a.port);
	try {
		b.core.memory.add(b.core.profiles.require("betamain"), { body: "The NAS is in the attic.", pinned: true });
		const quick = (await app.call<{ session: Session }>("sessions.create", { profileId: "betamain-beta", source: "quick", ephemeral: true, context: false })).session;
		assert.deepEqual([quick.ephemeral, quick.context], [true, false]);
		const there = b.core.sessions.require(quick.id);
		assert.deepEqual([there.ephemeral, there.context, there.source], [1, 0, `member:${a.core.members.self().id}:owner`]);
		const tools = await toolsOf(b, quick.id);
		for (const t of [...MEMORY_WRITES, ...MEMORY_READS]) assert.ok(!tools.includes(t), `${t} not offered on the member`);
		const prompt = (await Promise.all(b.core.deps.promptParts.map((p) => p(b.core.profiles.require("betamain"), quick.id)))).join("\n");
		assert.doesNotMatch(prompt, /attic/, "no pinned memory on the member");

		await app.call("sessions.subscribe", { id: quick.id });
		await ask(b, app, quick.id, "how big is a petabyte", "A million gigabytes.");
		assert.deepEqual((await a.api<{ items: Session[] }>("GET /sessions")).items.map((s) => s.id), [], "not listed on alpha");
		assert.equal(b.core.sessions.list(undefined, { limit: 50, offset: 0, archived: "include", order: "recent" }).rows.length, 0, "nor on beta");
		assert.equal(b.core.sessions.require(quick.id).title, "", "beta does not name it");

		const kept = (await a.api<{ session: Session }>(`PATCH /sessions/${quick.id}`, { ephemeral: false })).session;
		assert.equal(kept.ephemeral, false);
		assert.equal(b.core.sessions.require(quick.id).ephemeral, 0, "kept on the member too");
		assert.equal(b.core.sessions.require(quick.id).title, "how big is a petabyte");
		assert.equal(b.core.sessions.require(quick.id).context, 0, "memory stays off");
		assert.deepEqual((await a.api<{ items: Session[] }>("GET /sessions", { source: "quick" })).items.map((s) => s.id), [quick.id]);

		// An ephemeral one swept on alpha is deleted on beta too.
		const other = (await app.call<{ session: Session }>("sessions.create", { profileId: "betamain-beta", ephemeral: true })).session;
		assert.deepEqual(await a.core.sessions.expireEphemeral(Date.now() / 1000 + EPHEMERAL_IDLE_S + 60), [other.id]);
		assert.equal(b.core.sessions.get(other.id), undefined);
	} finally {
		await app.close();
		await n.close();
	}
});
