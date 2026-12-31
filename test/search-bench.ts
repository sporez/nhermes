// Separate ranking latency from unrelated event-loop work. Seed the derived index directly in a
// throwaway file-backed gateway. test/history-bench.ts measures building it from Pi as well.
import assert from "node:assert/strict";
import { testCore, fauxModels, tempDir } from "./helpers.ts";

const count = Number(process.argv[2] ?? 100_000);
assert.ok(Number.isSafeInteger(count) && count >= 30);
const { dir, cleanup } = await tempDir();
const core = await testCore(dir, { models: fauxModels().models });
try {
	const { sessions, chatIndex, db } = core;
	const chat = await sessions.create("main");
	await chatIndex.update(chat.id);
	db.run("UPDATE sessions SET message_count = ? WHERE id = ?", count * 2, chat.id);
	const insert = db.db.prepare("INSERT INTO chat_messages(session_id, row, role, at, text) VALUES (?, ?, ?, ?, ?)");
	db.tx(() => {
		for (let i = 0; i < count; i++) {
			insert.run(chat.id, 2 * i + 1, "owner", i, "question " + i);
			insert.run(chat.id, 2 * i + 2, "profile", i, "answer " + i + (i ? "" : " needle"));
		}
	});
	const access = { profiles: ["main"] };
	const options = { limit: 30, perChat: 30 };
	async function sample(word: string) {
		const start = performance.now();
		const tick = new Promise<number>((resolve) => setImmediate(() => resolve(performance.now() - start)));
		const result = await chatIndex.search(access, word, options);
		const elapsed = performance.now() - start;
		assert.equal(result.length, word === "answer" ? 30 : 1);
		assert.ok(result.every((h) => h.snippet.includes(word)));
		return { elapsed, tick: await tick };
	}
	const first = await sample("needle");
	console.log("First rare search, ms", first);
	const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!.toFixed(3);
	for (const word of ["needle", "answer"]) {
		const samples = [];
		for (let i = 0; i < 5; i++) samples.push(await sample(word));
		console.log(word, "median search ms", median(samples.map((s) => s.elapsed)), "median setImmediate ms", median(samples.map((s) => s.tick)));
	}
} finally {
	await core.close();
	await cleanup();
}
