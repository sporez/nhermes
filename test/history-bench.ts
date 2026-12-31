// Isolated, real SQLite storage and gateway handlers. Run with Node 24, e.g. node test/history-bench.ts 100 10000 100000.
// Also runs against the pre-change gateway. No live data, model, network, or service is used.
import assert from "node:assert/strict";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { chatOps } from "../src/api/ops/chat.ts";
import { sessionOps } from "../src/api/ops/sessions.ts";
import { Params } from "../src/api/params.ts";
import type { Core } from "../src/app.ts";
import { planNextTurn, type RoomEvent } from "../src/core/room-plan.ts";
import { fauxModels, tempDir, testConfig, testCore } from "./helpers.ts";

async function time(name: string, fn: () => unknown, samples = 5) {
	const times: number[] = [];
	for (let i = 0; i < samples; i++) {
		const start = performance.now();
		await fn();
		times.push(performance.now() - start);
	}
	console.log(name, times.sort((a, b) => a - b)[Math.floor(samples / 2)]!.toFixed(3));
}

async function catalog({ db, sessions }: Core, count: number) {
	const insert = db.db.prepare("INSERT INTO sessions (id, conversation_id, profile, title, preview, archived, pinned, created_at, last_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
	await time("insertCatalog", () => db.tx(() => {
		for (let i = 1; i <= count; i++) insert.run("row" + i, 1000 + i, "profile" + i % 10, "Conversation " + i, "example words ".repeat(11) + (i % 1000 ? "" : "needle"), +(i % 7 === 0), +(i % 117 === 0), i, i);
	}), 1);
	let edits = 0;
	await time("catalogEdit", () => db.run("UPDATE sessions SET preview = ?, last_active = last_active + 1 WHERE id = 'row1'", "changed " + ++edits));
	for (const search of ["", "needle", "absent", "Conver"]) {
		await time("catalog-" + (search || "recent"), () => sessions.list(undefined, { search, order: "recent", limit: 50, offset: 0, archived: search ? "include" : "exclude", exceptKinds: ["room", "delegate", "bot", "bot-work"] }));
	}
}

async function room({ db, rooms }: Core, count: number) {
	db.run("INSERT INTO rooms VALUES ('example', 'Example', '[]', 1, 1, NULL)");
	const insert = db.db.prepare("INSERT INTO room_events VALUES ('example', ?, ?, ?, '{}', ?, 1)");
	await time("insertRoom", () => db.tx(() => {
		for (let i = 1; i <= count; i++) insert.run(i, "u" + i, "message.user", i === 1 ? '{"thread_id":"rare","text":"hello"}' : '{"thread_id":"main","text":"hello"}');
		insert.run(count + 1, "reply", "message.member", JSON.stringify({ thread_id: "main", discussion_event_id: "u" + count, text: "hi" }));
		insert.run(count + 2, "end", "room.activity", JSON.stringify({ discussion_event_id: "u" + count, status: "settled" }));
	}), 1);
	let seq = count + 2;
	insert.run(++seq, "done", "room.activity", '{"status":"settled","discussion_event_id":"u1","thread_id":"rare"}');
	await time("roomAppend", () => insert.run(++seq, "end" + seq, "room.activity", '{"status":"settled","discussion_event_id":"alreadyDone"}'));
	await time("roomIdleDriver", () => rooms["drive"]("example"));
	insert.run(++seq, "again", "message.user", '{"thread_id":"main","text":"hello"}');
	const info = rooms.get("example")!;
	if (rooms.history) {
		await time("roomPlan", () => rooms["plan"](info));
		await time("threadPage", () => rooms.history(info, "main", 100));
		await time("sparseThread", () => rooms.history(info, "rare", 100));
	} else {
		const prior = rooms as unknown as { events(id: string): RoomEvent[] };
		await time("roomPlan", () => planNextTurn(info, prior.events("example")));
	}
	await time("roomNotify", () => rooms["notifySettled"]({ room_id: "example", name: "Example", members: [] }, "u" + count));
}

async function bench(count: number) {
	console.log("\nturns", count, "ms (single builds/reopen, otherwise median of five)");
	const { dir, cleanup } = await tempDir();
	const durablePath = join(dir, "history.sqlite");
	const { models, faux } = fauxModels();
	const config = testConfig(dir, undefined, { replySuggestions: { enabled: true, model: "faux/faux-1" } });
	const open = () => testCore(dir, { models, durablePath, config });
	let core: Core | undefined;
	try {
		if (process.argv.includes("--catalog-rooms")) {
			core = await open();
			await core.sessions.history?.prepare();
			await room(core, count);
			await catalog(core, count);
			return;
		}
		const harness = await Harness.open(await openNodeSqliteStorage(durablePath), { registry: createRegistry(), models }, ctx);
		const conv = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" } } }, ctx);
		let cursor = "", prior = "";
		try {
			for (let start = 0; start < count; start += 500) await harness.commit(async (tx) => {
				for (let i = start; i < Math.min(count, start + 500); i++) {
					const u = await tx.appendEntry(conv.id, { kind: "pi.user", model: [{ role: "user", content: (i === 1 ? "needle " : "") + "question " + i, timestamp: 10 * i }] });
					if (i === Math.floor(count / 2)) cursor = "t" + u.id;
					if (i === Math.floor(count / 2) - 1) prior = "t" + u.id;
					if (i % 100 === 0) {
						const toolCallId = "call" + i;
						await tx.appendEntry(conv.id, { kind: "pi.assistant", model: [fauxAssistantMessage([fauxToolCall("probe", {}, { id: toolCallId })], { stopReason: "toolUse" })] });
						await tx.appendEntry(conv.id, { kind: "pi.tool-result", model: [{ role: "toolResult", toolName: "probe", toolCallId, content: [fauxText("result")], timestamp: 10 * i + 1, isError: false }] });
					}
					await tx.appendEntry(conv.id, { kind: "pi.assistant", model: [fauxAssistantMessage("answer " + i, { timestamp: 10 * i + 2 })] });
					await tx.appendEntry(conv.id, { kind: "nh.run", data: { turn: "t" + u.id, status: "complete", endedAt: 10 * i + 3 } });
				}
			}, ctx);
			await harness.commit(async (tx) => { await tx.appendEntry(conv.id, { kind: "nh.run", data: { turn: prior, status: "error", endedAt: 999 } }); }, ctx);
		} finally {
			await harness.close(ctx);
		}
		core = await open();
		// Drain startup work before registering this imported history. Measure an unindexed jump
		// separately from an explicit rebuild, then reopen with both indexes ready.
		await core.sessions.history?.prepare();
		const { id } = core.sessions.register(conv.id, "main");
		core.db.run("UPDATE sessions SET message_count = ? WHERE id = ?", count * 2, id);
		if (process.argv.includes("--writes")) {
			await core.sessions.history?.sync(conv.id);
			await core.chatIndex.update(id);
			const { engine, sessions, chatIndex } = core;
			let number = count;
			await time("appendPairAndIndex", async () => {
				const i = ++number;
				// Append to the same synthetic conversation through its one open Harness. No model run.
				await engine["harness"].commit(async (tx) => {
					const next = await tx.appendEntry(conv.id, { kind: "pi.user", model: [{ role: "user", content: "next " + i, timestamp: 10 * i }] });
					await tx.appendEntry(conv.id, { kind: "pi.assistant", model: [fauxAssistantMessage("reply " + i, { timestamp: 10 * i + 1 })] });
					await tx.appendEntry(conv.id, { kind: "nh.run", data: { turn: "t" + next.id, status: "complete", endedAt: 10 * i + 2 } });
				}, ctx);
				await sessions.history?.sync(conv.id);
				await chatIndex.update(id);
				assert.deepEqual(chatIndex.messages(id, { limit: 2, newest: true }).map((m) => m.text), ["next " + i, "reply " + i]);
			});
			return;
		}
		const api = (name: string, p: object = {}) => [...chatOps, ...sessionOps].find((op) => op.name === "sessions." + name)!.handle(new Params({ id, limit: 100, ...p }), { core: core!, caller: { kind: "owner" }, socket: { subscribe() {}, unsubscribe() {}, lookingAt() {}, missed: () => undefined } });
		const jump = async () => {
			const r = await api("turns", { cursor }) as { items: { endedAt: number }[] };
			assert.equal(r.items.at(-1)?.endedAt, 999);
		};
		await time("firstJump", jump, 1);
		if (core.sessions.history) {
			core.db.run("DELETE FROM history_position WHERE conversation = ?", conv.id);
			await time("buildPointers", () => core!.sessions.history.sync(conv.id), 1);
		}
		await time("indexMessages", () => core!.chatIndex.update(id), 1);
		await core.close();
		await time("reopen", async () => { core = await open(); }, 1);
		await time("jumpAfterReopen", jump, 1);
		await time("jumpWarm", jump);
		await time("latest", () => api("turns"));
		await time("subscribe", () => api("subscribe"));
		await time("oldTool", async () => assert.deepEqual(await api("toolResult", { itemId: "call0" }), { text: "result" }));
		await time("suggest", async () => {
			core!.suggestions.settingsChanged();
			faux.setResponses([fauxAssistantMessage("Tell me more")]);
			assert.ok(await core!.suggestions.forChat(id));
		});
		await time("suggestCached", () => core!.suggestions.forChat(id));
		for (const word of ["needle", "absent", "question"]) await time("messages-" + word, async () => {
			const hits = await core!.chatIndex.search({ profiles: ["main"] }, word);
			assert.equal(hits.length, word === "absent" ? 0 : word === "needle" ? 1 : 3);
		});
		await time("appendAndIndex", async () => {
			await core!.engine.writeNotice(conv.id, "appended");
			await core!.sessions.history?.sync(conv.id);
			await core!.chatIndex.update(id);
		});
		if (!process.argv.includes("--chats")) {
			await room(core, count);
			await catalog(core, count);
		}
	} finally {
		await core?.close();
		await cleanup();
	}
}

for (const n of process.argv.slice(2).filter((arg) => !arg.startsWith("--"))) {
	assert.ok(Number.isSafeInteger(+n) && +n >= 10);
	await bench(+n);
}
