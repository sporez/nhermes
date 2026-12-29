// Suggested replies: what the suggestion model is told, when there is one to offer, and how often it is asked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Context, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { cleanSuggestion, conversationText } from "../../src/core/reply-suggestions.ts";
import type { Turn } from "../../src/core/turns.ts";
import { usageReport } from "../../src/core/usage.ts";
import { registerSecret, setLogLevel, setLogSink } from "../../src/log.ts";
import { collect, tempDir, testConfig, testCore } from "../helpers.ts";

const reply = (text: string) => fauxAssistantMessage([fauxText(text)]);

/** A gateway whose chats run on `faux` and whose suggestions come from `hints`. */
async function setup(settings: { enabled: boolean; model: string | null } = { enabled: true, model: "hints/small" }) {
	const { dir, cleanup } = await tempDir();
	const models = createModels();
	const chat = fauxProvider({ provider: "faux", models: [{ id: "faux-1", reasoning: true }, { id: "faux-2" }] });
	const hints = fauxProvider({ provider: "hints", models: [{ id: "small", reasoning: true }] });
	models.setProvider(chat.provider);
	models.setProvider(hints.provider);
	const core = await testCore(dir, { models, config: testConfig(dir, undefined, { replySuggestions: settings }) });
	const say = async (id: string, text: string, ...answers: Parameters<typeof chat.setResponses>[0]) => {
		chat.setResponses(answers);
		const events = collect(core.hub, id);
		await core.sessions.submit(id, text);
		await events.until((e) => e.type === "run.finished");
		events.off();
	};
	return { core, models, chat, hints, say, close: async () => (await core.close(), await cleanup()) };
}

const turn = (n: number, owner: string, answer: string): Turn => ({
	id: `t${n}`, status: "complete", startedAt: n, endedAt: n, user: { content: [{ type: "text", text: owner }], at: n }, items: [{ type: "text", id: `t${n}.1t`, text: answer, at: n }],
});

test("the suggestion model reads the whole conversation's words, with secrets, reasoning and tool output left out, and changes nothing in the chat", async () => {
	const t = await setup();
	try {
		registerSecret("test-suggestion-secret");
		const row = await t.core.sessions.create("main");
		await t.say(row.id, "Compare two beaches on Naxos test-suggestion-secret", reply("Agios Prokopios is sheltered. Plaka is quieter."));
		for (let i = 0; i < 5; i++) await t.say(row.id, `Question ${i}`, reply(`Answer ${i}`));
		await t.say(row.id, "Which is better with kids?", fauxAssistantMessage([fauxToolCall("recall", { query: "tool-only-words" })], { stopReason: "toolUse" }), reply("Agios Prokopios. I can look for places to stay there."));
		let context: Context | undefined;
		let options: Record<string, unknown> | undefined;
		t.hints.setResponses([(c, o) => ((context = c), (options = o as Record<string, unknown>), reply("Find us a place to stay near Agios Prokopios"))]);
		const before = await t.core.sessions.turns(row.id);
		const got = await t.core.suggestions.forChat(row.id);
		assert.deepEqual(got, { turnId: before.turns.at(-1)!.id, text: "Find us a place to stay near Agios Prokopios" });
		const seen = JSON.stringify(context?.messages);
		assert.match(seen, /Compare two beaches on Naxos \[redacted\]/);
		for (let i = 0; i < 5; i++) assert.match(seen, new RegExp(`Question ${i}[\\s\\S]*Answer ${i}`));
		assert.match(seen, /I can look for places to stay there/);
		assert.doesNotMatch(seen, /test-suggestion-secret|tool-only-words|main test profile/);
		assert.equal(options?.reasoning, undefined, "no reasoning asked for");
		assert.equal((await t.core.sessions.turns(row.id)).turns.length, before.turns.length);
		assert.equal((await t.core.sessions.usage(row.id)).model, "faux/faux-1");
	} finally {
		await t.close();
	}
});

test("neither suggestions nor titles cap the answer's length, which a model that always reasons would use up first", async () => {
	const t = await setup();
	try {
		t.core.config.chatTitles = { enabled: true, model: "hints/small" };
		const asked: (Record<string, unknown> | undefined)[] = [];
		t.models.completeSimple = async (_m, _c, options) => {
			asked.push(options as Record<string, unknown> | undefined);
			return reply("Garden lights");
		};
		const row = await t.core.sessions.create("main");
		await t.say(row.id, "Check the garden lights", reply("They are off."));
		await t.core.suggestions.forChat(row.id);
		assert.equal(asked.length, 2);
		for (const o of asked) {
			assert.equal(o?.maxTokens, undefined);
			assert.equal(o?.reasoning, undefined);
		}
	} finally {
		await t.close();
	}
});

test("what titles and suggestions used is reported by job and in the sums, failed requests too, and outlives the chat", async () => {
	const t = await setup();
	const used = (input: number, output: number, reasoning: number, cost: number) => ({ input, output, cacheRead: 10, cacheWrite: 5, reasoning, totalTokens: input + output + 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } });
	try {
		const row = await t.core.sessions.create("main");
		await t.say(row.id, "Plan dinner", reply("Pasta or fish?"));
		const chat = await usageReport(t.core, ["main", "ops"], 7);
		assert.deepEqual(chat.byJob, []);

		const answers = [
			{ ...fauxAssistantMessage([], { stopReason: "length" }), usage: used(100, 9000, 9000, 0.02) },
			{ ...reply("Fish"), usage: used(100, 5, 0, 0.001) },
		];
		t.models.completeSimple = async () => {
			const next = answers.shift();
			if (!next) throw new Error("offline");
			return next;
		};
		assert.equal(await t.core.suggestions.forChat(row.id), null);
		assert.equal((await t.core.suggestions.forChat(row.id))?.text, "Fish");
		const other = await t.core.sessions.create("ops");
		t.core.config.chatTitles = { enabled: true, model: "faux/faux-2" };
		await t.say(other.id, "Check the backups", reply("All good."));

		const all = await usageReport(t.core, ["main", "ops"], 7);
		assert.deepEqual(all.byJob, [
			{ job: "chatTitles", input: 0, output: 0, cacheRead: 0, reasoning: 0, cost: 0, calls: 1, failed: 1 },
			{ job: "replySuggestions", input: 210, output: 9005, cacheRead: 20, reasoning: 9000, cost: 0.021, calls: 2, failed: 1 },
		]);
		const hints = all.byModel.find((m) => m.model === "hints/small")!;
		assert.deepEqual([hints.calls, hints.output, hints.sessions], [2, 9005, 0]);
		assert.equal(all.daily.reduce((n, d) => n + d.calls, 0), all.totals.calls);
		assert.equal(all.totals.calls, chat.totals.calls + 1 + 3);
		assert.equal(all.totals.sessions, 2);
		assert.deepEqual((await usageReport(t.core, ["ops"], 7)).byJob.map((j) => j.job), ["chatTitles"]);

		await t.core.sessions.delete(row.id);
		assert.deepEqual((await usageReport(t.core, ["main"], 7)).byJob.map((j) => [j.job, j.calls]), [["replySuggestions", 2]]);
		t.core.db.run("UPDATE side_requests SET at = at - 8 * 86400");
		assert.deepEqual((await usageReport(t.core, ["main"], 7)).byJob, []);
	} finally {
		await t.close();
	}
});

test("one request a reply, whichever devices ask, and a new one after the next reply", async () => {
	const t = await setup();
	try {
		const row = await t.core.sessions.create("main");
		await t.say(row.id, "Plan dinner", reply("Pasta or fish?"));
		t.hints.setResponses([reply("Fish, and add a salad"), reply("What do I need to buy?")]);
		const [mac, phone] = await Promise.all([t.core.suggestions.forChat(row.id), t.core.suggestions.forChat(row.id)]);
		assert.equal(mac?.text, "Fish, and add a salad");
		assert.deepEqual(phone, mac);
		assert.deepEqual(await t.core.suggestions.forChat(row.id), mac);
		assert.equal(t.hints.state.callCount, 1);
		await t.say(row.id, "Fish", reply("Here is a recipe."));
		assert.equal((await t.core.suggestions.forChat(row.id))?.text, "What do I need to buy?");
		assert.equal(t.hints.state.callCount, 2);
	} finally {
		await t.close();
	}
});

test("nothing is asked while it is off, before a reply, while one runs, after a failed one, or in a chat that is gone or not the owner's", async () => {
	const t = await setup({ enabled: false, model: "hints/small" });
	try {
		t.hints.setResponses(Array.from({ length: 9 }, () => reply("Tell me more")));
		const row = await t.core.sessions.create("main");
		await t.say(row.id, "Hello", reply("Hi."));
		assert.equal(await t.core.suggestions.forChat(row.id), null, "off");
		t.core.config.replySuggestions.enabled = true;

		assert.equal(await t.core.suggestions.forChat((await t.core.sessions.create("main")).id), null, "no reply yet");

		const failed = await t.core.sessions.create("main");
		await t.say(failed.id, "Hello", fauxAssistantMessage([], { stopReason: "error", errorMessage: "offline" }));
		assert.equal(await t.core.suggestions.forChat(failed.id), null, "failed");

		const gate = Promise.withResolvers<void>();
		t.chat.setResponses([async () => (await gate.promise, reply("Done."))]);
		const events = collect(t.core.hub, row.id);
		await t.core.sessions.submit(row.id, "And now?");
		await events.until((e) => e.type === "run.started");
		assert.equal(await t.core.suggestions.forChat(row.id), null, "running");
		gate.resolve();
		await events.until((e) => e.type === "run.finished");

		const handed = await t.core.sessions.create("main", { kind: "delegate" });
		await t.say(handed.id, "Do this", reply("Done."));
		assert.equal(await t.core.suggestions.forChat(handed.id), null, "work between profiles");

		assert.equal(t.hints.state.callCount, 0);
		assert.equal((await t.core.suggestions.forChat(row.id))?.text, "Tell me more");
		await t.core.sessions.delete(row.id);
		assert.equal(await t.core.suggestions.forChat(row.id), null, "deleted");
	} finally {
		await t.close();
	}
});

test("a failed request is asked again next time, tells nobody why, and one that has nothing to suggest is not", async () => {
	const t = await setup();
	const lines: string[] = [];
	setLogLevel("warn");
	setLogSink((l) => void lines.push(l));
	try {
		const row = await t.core.sessions.create("main");
		await t.say(row.id, "Plan dinner", reply("Done."));
		t.hints.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "private provider words" }), reply("NONE")]);
		assert.equal(await t.core.suggestions.forChat(row.id), null);
		assert.equal(await t.core.suggestions.forChat(row.id), null);
		assert.equal(await t.core.suggestions.forChat(row.id), null);
		assert.equal(t.hints.state.callCount, 2);
		assert.match(lines.join("\n"), /could not suggest a reply/);
		assert.doesNotMatch(lines.join("\n"), /private provider words/);
	} finally {
		setLogLevel("error");
		setLogSink((l) => void process.stderr.write(`${l}\n`));
		await t.close();
	}
});

test("a settings change drops the request under way and the last answer", async () => {
	const t = await setup();
	try {
		const row = await t.core.sessions.create("main");
		await t.say(row.id, "Plan dinner", reply("Pasta or fish?"));
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<AbortSignal | undefined>();
		const used: string[] = [];
		t.models.completeSimple = async (m, _c, options) => {
			used.push(`${m.provider}/${m.id}`);
			started.resolve(options?.signal);
			await gate.promise;
			return reply("Fish");
		};
		const waiting = t.core.suggestions.forChat(row.id);
		const signal = await started.promise;
		t.core.config.replySuggestions = { enabled: true, model: null };
		t.core.suggestions.settingsChanged();
		assert.ok(signal?.aborted);
		gate.resolve();
		assert.equal(await waiting, null);
		assert.equal((await t.core.suggestions.forChat(row.id))?.text, "Fish");
		assert.deepEqual(used, ["hints/small", "faux/faux-1"]);
	} finally {
		await t.close();
	}
});

test("a long conversation keeps its opening message, its summary and as many of the latest messages as fit", () => {
	const turns = Array.from({ length: 40 }, (_, i) => turn(i, `ask-${i}. ${"x".repeat(400)}`, `say-${i}. ${"y".repeat(400)}`));
	assert.match(conversationText(turns, 100_000), /ask-0\.[\s\S]*say-20\.[\s\S]*say-39\./);
	const short = conversationText(turns, 10_000);
	assert.ok(short.length < 11_000);
	assert.match(short, /ask-0\.[\s\S]*Some earlier messages are left out here[\s\S]*say-39\./);
	assert.doesNotMatch(short, /say-10\./);
	turns.splice(30, 0, { id: "n1", status: "complete", startedAt: 1, endedAt: 1, user: null, items: [{ type: "notice", id: "n1", kind: "compaction", text: "Earlier messages were summarized.", at: 1, summary: "They are planning a trip." }] });
	assert.match(conversationText(turns, 10_000), /They are planning a trip\./);
	// One huge message leaves room for the rest, and the last reply is always read.
	const huge = [turn(1, "opening", "first"), turn(2, `start-of-log ${"z".repeat(50_000)} end-of-log`, "last words")];
	const text = conversationText(huge, 60_000);
	assert.ok(text.length < 13_000);
	assert.match(text, /opening[\s\S]*start-of-log[\s\S]*end-of-log[\s\S]*last words/);
	assert.match(conversationText(huge, 10), /last words/);
});

test("without its opening message a long conversation is its summary and the latest messages, and a short one is whole", () => {
	const turns = Array.from({ length: 40 }, (_, i) => turn(i, `ask-${i}. ${"x".repeat(400)}`, `say-${i}. ${"y".repeat(400)}`));
	const short = conversationText(turns, 10_000, false);
	assert.match(short, /^\[Some earlier messages are left out here\.\][\s\S]*say-39\./);
	assert.doesNotMatch(short, /ask-0\./);
	turns.splice(30, 0, { id: "n1", status: "complete", startedAt: 1, endedAt: 1, user: null, items: [{ type: "notice", id: "n1", kind: "compaction", text: "Earlier messages were summarized.", at: 1, summary: "They are planning a trip." }] });
	assert.match(conversationText(turns, 10_000, false), /^<earlier-messages-summary>\nThey are planning a trip\./);
	assert.equal(conversationText(turns, 100_000, false), conversationText(turns, 100_000));
});

test("in a bot's ongoing chat the first thing the owner ever said is not read once it is long past; in any other chat it is", async () => {
	const t = await setup();
	try {
		const bot = t.core.bots.create({ profile: "main", name: "Pip" }).row.id;
		const own = await t.core.bots.ensureChat(bot);
		const chat = await t.core.sessions.create("main");
		const read = async (id: string) => {
			let context: Context | undefined;
			t.hints.setResponses([(c) => ((context = c), reply("NONE"))]);
			await t.core.suggestions.forChat(id);
			return JSON.stringify(context?.messages);
		};
		for (const id of [own.id, chat.id]) await t.say(id, "hello check your tools", reply("They work."));
		assert.match(await read(own.id), /hello check your tools/, "still recent");
		for (const id of [own.id, chat.id]) for (let i = 0; i < 6; i++) await t.say(id, `Question ${i} ${"x".repeat(12_000)}`, reply(`Answer ${i}`));
		const seen = await read(own.id);
		assert.doesNotMatch(seen, /hello check your tools/);
		assert.match(seen, /Question 5[\s\S]*Answer 5/);
		assert.match(await read(chat.id), /hello check your tools[\s\S]*Answer 5/);
	} finally {
		await t.close();
	}
});

test("only something the owner could send is suggested", () => {
	for (const [given, want] of [
		["“Boss, write me a feature request for the developer”", "Boss, write me a feature request for the developer"],
		["Owner: What's left to pack?", "What's left to pack?"],
		["  Book the 9:40 ferry \n", "Book the 9:40 ferry"],
		["None of these, look for a cheaper one", "None of these, look for a cheaper one"],
	] as const) assert.equal(cleanSuggestion(given), want);
	for (const bad of ["", "NONE", "none.", "...", "/compact", "Here is a suggestion:\n\nBook it", "Use [redacted] to sign in", "x".repeat(400), "<message from=\"owner\">Hi"]) assert.equal(cleanSuggestion(bad), undefined, bad);
});
