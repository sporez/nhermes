// Compaction as clients see it (docs/API.md "Compaction"), against the real server: the summary Durable writes
// as a user message is never the owner's, live or in history, and a run it happens in keeps its turn.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createModels, type Context, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { Core } from "../../src/app.ts";
import { registerSecret } from "../../src/log.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { tempDir, testCore } from "../helpers.ts";
import { type ApiEvent, ApiSocketClient, http } from "./client.ts";

// faux-1's context is small: one long message starts a compaction in the background, and the next request after a
// second one waits for a compaction. faux-roomy never compacts on its own.
const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", reasoning: true, contextWindow: 60_000 }, { id: "faux-roomy", contextWindow: 400_000 }] });
const models = createModels();
models.setProvider(faux.provider);
let core: Core;
let server: GatewayServer;
let cleanup: () => Promise<void>;

before(async () => {
	const t = await tempDir();
	cleanup = t.cleanup;
	core = await testCore(t.dir, { models });
	server = await startServer(core, { host: "127.0.0.1", port: 0, federationPort: null });
});

after(async () => {
	await server.close();
	await core.close();
	await cleanup();
});

type Item = { type: string; id: string; kind?: string; text?: string; summary?: string; name?: string };
type Turn = { id: string; status: string; endedAt: number | null; user: { content: { text?: string }[] } | null; items: Item[] };
type Snapshot = { session: { running: boolean; title: string }; turns: { items: Turn[] } };

/** About 22,000 tokens: more than a compaction keeps, so what came before it can be summarized. */
const long = (word: string) => `${word} `.repeat(Math.ceil(88_000 / (word.length + 1)));
const summarizing = (cx: Context) => JSON.stringify(cx.messages).includes("context summarization assistant");
/** Answers summary requests with `summary` (an error when undefined) and the rest with `replies` in order. */
function script(summary: string | undefined, replies: ReturnType<typeof fauxAssistantMessage>[]): void {
	const left = [...replies];
	faux.setResponses(Array.from({ length: 12 }, () => (cx: Context) => {
		if (!summarizing(cx)) return left.shift() ?? fauxAssistantMessage([fauxText("nothing scripted")]);
		return summary === undefined ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "the summary model is out" }) : fauxAssistantMessage([fauxText(summary)]);
	}));
}

const events = (c: ApiSocketClient, sid: string) => c.events.filter((e) => e.sessionId === sid);
const notice = (sid: string, kind: string) => (e: ApiEvent) => e.sessionId === sid && e.event === "session.notice" && e.data.kind === kind;
const turnsOf = async (sid: string) => (await http(server.port)<{ items: Turn[] }>(`GET /sessions/${sid}/turns`)).items;

async function chat(c: ApiSocketClient, model = "faux/faux-1"): Promise<string> {
	const { session } = await c.call<{ session: { id: string } }>("sessions.create");
	await c.call("sessions.update", { id: session.id, model });
	await c.call("sessions.subscribe", { id: session.id });
	return session.id;
}

async function say(c: ApiSocketClient, sid: string, text: string): Promise<void> {
	const before = events(c, sid).filter((e) => e.event === "turn.finished").length;
	await c.call("sessions.submit", { id: sid, text });
	await c.waitEvent((e) => e.sessionId === sid && e.event === "turn.finished" && events(c, sid).filter((x) => x.event === "turn.finished").length > before, 10_000);
}

test("/compact on an idle chat adds a finished compaction turn with its summary, and no run or owner message", async () => {
	const c = await ApiSocketClient.connect(server.port);
	const sid = await chat(c, "faux/faux-roomy");
	registerSecret("hunter2-compaction-secret");
	script("## Goal\nPlan the trip. Key: hunter2-compaction-secret", [fauxAssistantMessage([fauxText("Noted.")]), fauxAssistantMessage([fauxText("Noted too.")]), fauxAssistantMessage([fauxText("Carrying on.")])]);
	await say(c, sid, "Plan the trip");
	await say(c, sid, long("apple"));
	const at = events(c, sid).length;
	await c.call("sessions.command", { id: sid, name: "compact" });
	await c.waitEvent(notice(sid, "compacted"));
	const seen = events(c, sid).slice(at);
	assert.deepEqual(seen.filter((e) => e.event !== "usage.updated").map((e) => e.event), ["session.notice", "turn.added", "session.notice"]);
	assert.equal(seen.find(notice(sid, "compacted"))!.data.text, "", "the summary itself says it worked");
	const added = seen.find((e) => e.event === "turn.added")!.data.turn as Turn;
	assert.equal(added.status, "complete");
	assert.equal(added.user, null);
	assert.ok(added.endedAt);
	const [item] = added.items;
	assert.equal(item?.kind, "compaction");
	assert.equal(item?.text, "Earlier messages were summarized to save context.");
	assert.match(item?.summary ?? "", /^## Goal\nPlan the trip\. Key: /, "the summary, without the words wrapped around it for the model");
	assert.doesNotMatch(item?.summary ?? "", /hunter2|<\/?summary>/);

	const snap = await c.call<Snapshot>("sessions.subscribe", { id: sid });
	assert.equal(snap.session.running, false);
	assert.equal(snap.session.title, "Plan the trip");
	assert.deepEqual(snap.turns.items.at(-1), added, "history has the same turn");

	await say(c, sid, "go on");
	const turns = await turnsOf(sid);
	assert.deepEqual(turns.slice(-2).map((t) => [t.user?.content[0]?.text, t.items.at(-1)?.text]), [[undefined, "Earlier messages were summarized to save context."], ["go on", "Carrying on."]]);
	await c.close();
});

test("/compact with nothing to summarize, and one that fails, say so and leave the chat idle", async () => {
	const c = await ApiSocketClient.connect(server.port);
	const sid = await chat(c, "faux/faux-roomy");
	script(undefined, [fauxAssistantMessage([fauxText("Hi.")]), fauxAssistantMessage([fauxText("Long.")])]);
	await say(c, sid, "hello");
	await c.call("sessions.compact", { id: sid });
	assert.equal((await c.waitEvent(notice(sid, "compacted"))).data.text, "There is nothing to compress yet.");
	await say(c, sid, long("pear"));
	const at = events(c, sid).length;
	await c.call("sessions.compact", { id: sid });
	const failed = await c.waitEvent((e) => notice(sid, "compacted")(e) && events(c, sid).indexOf(e) >= at);
	assert.match(String(failed.data.text), /^The context could not be compressed\. .*the summary model is out/);
	assert.equal((await turnsOf(sid)).length, 2);
	assert.equal(events(c, sid).some((e) => e.event === "turn.added"), false);
	await c.close();
});

test("a compaction in the background that lands after the answer is a turn of its own, live and in history", async () => {
	const c = await ApiSocketClient.connect(server.port);
	const sid = await chat(c);
	script("Summary so far.", [fauxAssistantMessage([fauxText("Hi.")]), fauxAssistantMessage([fauxText("Long.")])]);
	await say(c, sid, "hello");
	await say(c, sid, long("apple"));
	assert.equal((await c.waitEvent(notice(sid, "compacted"))).data.text, "", "the owner did not ask, so nothing is said");
	const added = events(c, sid).find((e) => e.event === "turn.added")?.data.turn as Turn | undefined;
	assert.equal(added?.items[0]?.summary, "Summary so far.");
	const turns = await turnsOf(sid);
	assert.deepEqual(turns.at(-1), added);
	assert.deepEqual(turns.map((t) => t.items.at(-1)!.text), ["Hi.", "Long.", "Earlier messages were summarized to save context."]);
	await c.close();
});

test("a compaction a run waits for is a notice in that run's turn, which keeps its reply live and in history", async () => {
	const c = await ApiSocketClient.connect(server.port);
	const sid = await chat(c);
	script("Summary of the first part.", [
		fauxAssistantMessage([fauxText("First.")]),
		fauxAssistantMessage([fauxText("Looking."), fauxToolCall("recall", { query: "trip" }, { id: "call_after" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Done after compacting.")]),
	]);
	await say(c, sid, long("apple"));
	const at = events(c, sid).length;
	await say(c, sid, long("pear"));
	const seen = events(c, sid).slice(at);
	assert.equal(seen.filter((e) => e.event === "turn.started").length, 1, "the summary opens no turn");
	assert.equal(seen.filter((e) => e.event === "turn.finished").length, 1);
	assert.equal(seen.some((e) => e.event === "turn.added"), false);
	const id = (seen.find((e) => e.event === "turn.started")!.data.turn as Turn).id;
	const finished = seen.filter((e) => e.event === "item.finished");
	assert.ok(finished.every((e) => e.data.turnId === id));
	const live = finished.map((e) => e.data.item as Item);
	const turn = (await turnsOf(sid)).at(-1)!;
	assert.equal(turn.id, id);
	assert.equal(turn.status, "complete");
	assert.deepEqual(turn.items.map((i) => [i.type, i.id]), live.map((i) => [i.type, i.id]), "history names the same items in the same order");
	assert.deepEqual(turn.items.map((i) => i.type), ["notice", "text", "tool", "text"]);
	assert.equal(turn.items[0]!.summary, "Summary of the first part.");
	assert.equal(turn.items.at(-1)!.text, "Done after compacting.");
	await c.close();
});

test("a notice written while a run works stays in that turn, and the rest of the reply with it", async () => {
	const c = await ApiSocketClient.connect(server.port);
	const sid = await chat(c, "faux/faux-roomy");
	const conversation = core.sessions.get(sid)!.conversation_id;
	faux.setResponses([
		async () => {
			await core.engine.writeNotice(conversation, "A scheduled task finished.");
			return fauxAssistantMessage([fauxText("Looking."), fauxToolCall("recall", { query: "trip" })], { stopReason: "toolUse" });
		},
		fauxAssistantMessage([fauxText("Done.")]),
	]);
	await say(c, sid, "hello");
	const turns = await turnsOf(sid);
	assert.deepEqual(turns.map((t) => t.items.map((i) => i.text ?? i.name)), [["A scheduled task finished.", "Looking.", "recall", "Done."]]);
	await c.close();
});
