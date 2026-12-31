// Page the same synthetic SQLite transcript the full projector sees. Only one Harness owns it at a time.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, type EntryDraft, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { projectTurns, type Turn, turnId } from "../../src/core/turns.ts";
import type { EntryRecord } from "../../src/engine/engine.ts";
import { registerSecret } from "../../src/log.ts";
import { fauxModels, tempDir, testCore } from "../helpers.ts";

type Append = (entry: EntryDraft) => Promise<EntryRecord>;

async function seeded(t: TestContext, write: (append: Append) => Promise<void>) {
	const { dir, cleanup } = await tempDir();
	const durablePath = join(dir, "history.sqlite");
	const { models } = fauxModels();
	const ctx = BACKGROUND_CONTEXT;
	const harness = await Harness.open(await openNodeSqliteStorage(durablePath), { registry: createRegistry(), models }, ctx);
	let convId: number;
	try {
		const conv = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" } } }, ctx);
		convId = conv.id;
		await harness.commit((tx) => write((entry) => tx.appendEntry(conv.id, entry)), ctx);
	} finally {
		await harness.close(ctx);
	}
	const core = await testCore(dir, { models, durablePath });
	t.after(async () => {
		await core.close();
		await cleanup();
	});
	const { id } = core.sessions.register(convId, "main");
	const page = (limit: number, cursor?: string) => core.sessions.turnsPage(id, cursor, limit);
	return { core, convId, page };
}

function expected(turns: Turn[], end: number, limit: number) {
	const start = Math.max(0, end - limit);
	return { turns: turns.slice(start, end), nextCursor: start ? turns[start]!.id : null };
}

const user = (timestamp: number): EntryDraft => ({ kind: "pi.user", model: [{ role: "user", content: `question ${timestamp}`, timestamp }] });
const answer = (timestamp: number): EntryDraft => ({ kind: "pi.assistant", model: [fauxAssistantMessage("answer", { timestamp })] });

test("every visible cursor and page size agrees with the full projection across tools, notices, compactions and late run records", async (t) => {
	const secret = "private-test-value";
	registerSecret(secret);
	const invalid: string[] = [];
	const { core, convId, page } = await seeded(t, async (append) => {
		await append({ kind: "nh.notice", data: { text: "before any user" } });
		invalid.push(`n${(await append({ kind: "nh.notice", data: { text: "" } })).id}`);
		await append(user(1));
		await append(answer(2));
		await append({ kind: "nh.notice", data: { text: "after the answer" } });
		const rich = await append({ ...user(3), kind: "nh.user", data: { requestId: "first", from: { kind: "schedule", job: "j", name: "News" } } });
		const compaction: EntryDraft = { kind: "pi.compaction", model: [{ role: "user", content: `<summary>\n${secret}\n</summary>`, timestamp: 4 }] };
		const summary = await append(compaction);
		invalid.push(`n${summary.id}`, `t${summary.id}`);
		const notice = await append({ kind: "nh.notice", data: { text: "during the run", call: "c" } });
		invalid.push(`n${notice.id}`);
		for (let i = 0; i < 12; i++) {
			const toolCallId = `call-${i}`;
			const toolName = i === 0 ? "show" : "probe";
			const call = fauxToolCall(toolName, { query: secret }, { id: toolCallId });
			const message = fauxAssistantMessage([fauxThinking("thinking"), fauxText("looking"), call], { stopReason: "toolUse", timestamp: 5 + i });
			await append({ kind: "pi.assistant", model: [message] });
			const details: EntryDraft["data"] = i === 0 ? { card: { kind: "list", caption: "Places", data: { items: [] } } } : { structured: { value: secret } };
			await append({ kind: "pi.tool-result", model: [{ role: "toolResult", toolName, toolCallId, content: [fauxText(secret)], details, timestamp: 10 + i, durationMs: 5, isError: false }] });
		}
		await append(answer(30));
		await append(compaction);
		const interrupted = await append(user(40));
		await append({ kind: "pi.assistant", model: [fauxAssistantMessage([], { stopReason: "aborted" })] });
		const failed = await append(user(50));
		await append({ kind: "nh.run", data: { turn: turnId(interrupted.id), status: "interrupted", endedAt: 45 } });
		await append({ kind: "nh.run", data: { turn: turnId(failed.id), status: "error", error: secret, endedAt: 60 } });
		await append({ kind: "nh.notice", data: { text: "after an error" } });
		await append(user(70));
		const reply = await append(answer(80));
		invalid.push(`t${reply.id}`, `n${reply.id}`);
		await append({ kind: "nh.run", data: { turn: turnId(rich.id), status: "complete", endedAt: 31 } });
	});
	const turns = projectTurns(await core.engine.entries(convId));
	assert.ok(turns.some((turn) => turn.items.some((item) => item.type === "card")));
	assert.ok(!JSON.stringify(turns).includes(secret));
	for (const limit of [1, 2, 3, 5, turns.length, 500]) {
		for (let end = turns.length; end >= 0; end--) {
			assert.deepEqual(await page(limit, turns[end]?.id), expected(turns, end, limit));
		}
	}
	assert.deepEqual(await page(2, ""), expected(turns, turns.length, 2));
	for (const cursor of [...invalid, "x1", "t0", "t01", "t1e1", "t-2", "t9007199254740992"]) {
		assert.equal(await page(1, cursor), undefined, cursor);
	}
});

test("sequential pages read a bounded window, even with new entries and a run ending across the cursor", async (t) => {
	const { core, convId, page } = await seeded(t, async (append) => {
		for (let i = 0; i < 1200; i++) {
			await append(user(2 * i));
			await append(answer(2 * i + 1));
		}
	});
	const full = projectTurns(await core.engine.entries(convId));
	const scan = core.engine.entriesBackwards.bind(core.engine);
	let read = 0;
	core.engine.entriesBackwards = async function* (...args) {
		for await (const batch of scan(...args)) {
			read += batch.length;
			yield batch;
		}
	};
	core.engine.entries = async () => assert.fail("read the whole conversation");
	for (let end = full.length; end > 0; end -= 100) {
		read = 0;
		const result = await page(100, full[end]?.id);
		assert.deepEqual(result, expected(full, end, 100));
		assert.ok(read <= 210, `read ${read} entries before turn ${end}`);
		if (end === full.length) {
			const prior = full[end - 101]!;
			await core.engine.writeRunRecord(convId, { turn: prior.id, status: "complete", endedAt: 3000 });
			prior.endedAt = 3000;
			await core.engine.writeNotice(convId, "new turn");
		}
	}
	const newest = await page(1);
	assert.equal(newest?.turns[0]?.items[0]?.type, "notice");
	assert.deepEqual(await page(1, newest!.nextCursor!), expected(full, full.length, 1));
});

test("a cursor from before a restart finds late run records across gaps and sees later corrections", async (t) => {
	const { core, convId, page } = await seeded(t, async (append) => {
		const original = await append(user(1));
		await append(answer(2));
		for (let i = 0; i < 300; i++) {
			await append(user(i + 3));
			await append(answer(i + 4));
			if (i === 100) await append({ kind: "nh.run", data: { turn: turnId(original.id), status: "interrupted", endedAt: 20 } });
		}
	});
	const turns = projectTurns(await core.engine.entries(convId));
	const cursor = turns[1]!.id;
	// Start at an old cursor, then jump over a gap containing the first turn's run record.
	assert.deepEqual(await page(1, turns[200]!.id), expected(turns, 200, 1));
	assert.deepEqual(await page(1, cursor), expected(turns, 1, 1));
	const first = turns[0]!;
	await core.engine.writeRunRecord(convId, { turn: first.id, status: "error", endedAt: 25, error: "late error" });
	Object.assign(first, { status: "error", endedAt: 25, error: "late error" });
	for (let i = 0; i < 20; i++) await core.engine.writeNotice(convId, "update");
	await Promise.all([page(1), page(2, turns[250]!.id)]);
	assert.deepEqual(await page(1, cursor), expected(turns, 1, 1));
});

test("a first old cursor after reopening uses the persisted late record, even beside an orphaned session", async (t) => {
	const { dir, cleanup } = await tempDir();
	const { models } = fauxModels();
	const durablePath = join(dir, "forks.sqlite");
	const ctx = BACKGROUND_CONTEXT;
	const harness = await Harness.open(await openNodeSqliteStorage(durablePath), { registry: createRegistry(), models }, ctx);
	const options = { ownership: { kind: "ownerless" as const }, agent: { model: { provider: "faux", modelId: "faux-1" } } };
	const parent = await harness.createConversation(options, ctx);
	const at = await harness.commit(async (tx) => {
		await tx.appendEntry(parent.id, user(1));
		return tx.appendEntry(parent.id, answer(2));
	}, ctx);
	const child = await parent.fork(at.id, options, ctx);
	await harness.commit(async (tx) => {
		await tx.appendEntry(parent.id, user(3));
		for (let i = 0; i < 600; i++) {
			await tx.appendEntry(child.id, user(100 + 2 * i));
			await tx.appendEntry(child.id, answer(101 + 2 * i));
		}
	}, ctx);
	await harness.close(ctx);
	let core = await testCore(dir, { models, durablePath });
	t.after(async () => { await core.close(); await cleanup(); });
	const p = core.sessions.register(parent.id, "main");
	const c = core.sessions.register(child.id, "ops");
	const first = projectTurns(await core.engine.entries(child.id));
	const original = first[0]!;
	assert.equal(first.length, 601);
	await core.engine.writeRunRecord(child.id, { turn: original.id, status: "error", endedAt: 999, error: "late" });
	Object.assign(original, { status: "error", endedAt: 999, error: "late" });
	const empty = await core.sessions.create("main");
	await core.sessions.history.prepare();
	await core.chatIndex.refresh();
	assert.equal((await core.sessions.turnsPage(p.id, undefined, 3))?.turns[0]?.endedAt, null);
	core.sessions.register(5555555, "main");
	await core.close();
	core = await testCore(dir, { models, durablePath });
	const scan = core.engine.scan.bind(core.engine);
	let read = 0, emptyReads = 0;
	core.engine.scan = async function* (...args) {
		if (args[0] === empty.conversation_id) emptyReads++;
		for await (const batch of scan(...args)) {
			if (args[0] === child.id) read += batch.length;
			yield batch;
		}
	};
	await core.sessions.history.prepare();
	assert.deepEqual(await core.sessions.turnsPage(c.id, first[1]!.id, 1), expected(first, 1, 1));
	assert.equal(emptyReads, 0);
	assert.ok(read < 30, `read ${read} entries on first jump`);
	assert.equal(await core.sessions.turnsPage(p.id, first[1]!.id, 1), undefined);
	await core.engine.writeRunRecord(child.id, { turn: original.id, status: "complete", endedAt: 1000 });
	const corrected = await core.sessions.turnsPage(c.id, first[1]!.id, 1);
	assert.equal(corrected?.turns[0]?.endedAt, 1000);
	assert.equal(corrected?.turns[0]?.error, undefined);
});

test("message search stops at 50,000 trimmed characters, full reads and suggestions preserve the original context", async (t) => {
	const { conversationText, suggestionContext } = await import("../../src/core/reply-suggestions.ts");
	const start = "   opening " + "x".repeat(49_990) + " outsideindex   ";
	const { core, convId } = await seeded(t, async (append) => {
		await append({ kind: "pi.user", model: [{ role: "user", content: start, timestamp: 1 }] });
		await append(answer(2));
		await append({ kind: "pi.compaction", model: [{ role: "user", content: "<summary>\nWhat happened before\n</summary>", timestamp: 3 }] });
		for (let i = 0; i < 620; i++) {
			await append(user(5 + i));
			await append({ kind: "pi.assistant", model: [fauxAssistantMessage("middle ".repeat(60) + i)] });
		}
	});
	const row = core.sessions.byConversation(convId)!;
	core.db.run("UPDATE sessions SET message_count = 1242 WHERE id = ?", row.id);
	const access = { profiles: ["main"] };
	await core.chatIndex.update(row.id);
	assert.deepEqual(await core.chatIndex.search(access, "outsideindex"), []);
	const [opening] = await core.chatIndex.search(access, "opening");
	assert.equal(opening?.text, start.trim().slice(0, 50_000));
	assert.ok(!opening?.snippet.includes("outsideindex"));
	assert.equal((await core.chatIndex.words(row.id))[0]?.text, start);
	const turns = projectTurns(await core.engine.entries(convId));
	await core.sessions.history.sync(convId);
	core.engine.entries = async () => assert.fail("read whole conversation");
	const latest = (await core.sessions.turnsPage(row.id, undefined, 1))!;
	for (const keep of [true, false]) {
		const format = await suggestionContext(core.sessions, core.engine, { ...row, kind: keep ? "chat" : "bot" }, latest, new AbortController().signal);
		for (const n of [100, 10_000, 60_000]) assert.equal(format(n), conversationText(turns, n, keep));
	}
});

test("one tool result uses its own first visible call, skips replaced cards, and keeps the reviewer's parallel calls", async (t) => {
	const { recentToolCalls } = await import("../../src/core/transcript.ts");
	const { core, convId } = await seeded(t, async (append) => {
		for (let i = 0; i < 3; i++) {
			await append(user(i));
			const calls = Array.from({ length: 9 }, (_, n) => fauxToolCall(i === 0 && n === 1 ? "show" : "probe", { query: i }, { id: "call" + n }));
			await append({ kind: "pi.assistant", model: [fauxAssistantMessage(calls, { stopReason: "toolUse" })] });
			for (let n = 0; n < calls.length; n++) {
				const details: EntryDraft["data"] = i === 0 && n === 1 ? { card: { kind: "list", caption: "Places", data: { items: [] } } } : { structured: { turn: i, n } };
				await append({ kind: "pi.tool-result", model: [{ role: "toolResult", toolName: calls[n]!.name, toolCallId: "call" + n, content: [fauxText("reply " + i)], details, timestamp: 3, isError: false }] });
			}
			await append(answer(i + 1));
		}
	});
	const id = core.sessions.byConversation(convId)!.id;
	const all = await core.engine.entries(convId);
	const items = projectTurns(all).flatMap((t) => t.items);
	await core.sessions.history.sync(convId);
	core.engine.entries = async () => assert.fail("read the entire chat");
	for (const call of ["call1", "call2", "missing"]) {
		const found = await core.sessions.toolResult(id, call);
		assert.deepEqual(found, items.find((i) => i.id === call && i.type === "tool"));
	}
	assert.deepEqual(await core.sessions.toolCalls(id, 6), recentToolCalls(all, 6));
});
