// The title model is separate from the bot. Use Pi's faux providers and a controlled completion for races.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { cleanTitle } from "../../src/core/chat-titles.ts";
import { registerSecret } from "../../src/log.ts";
import { collect, fauxModels, tempDir, testConfig, testCore } from "../helpers.ts";

const reply = (text: string) => fauxAssistantMessage([fauxText(text)]);

test("a separate title model gets only redacted owner words and leaves the chat model, usage and history alone", async () => {
	const { dir, cleanup } = await tempDir();
	const models = createModels();
	const chat = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const title = fauxProvider({ provider: "labels", models: [{ id: "short/one" }] });
	models.setProvider(chat.provider);
	models.setProvider(title.provider);
	const config = testConfig(dir, undefined, { chatTitles: { enabled: true, model: "labels/short/one" } });
	const core = await testCore(dir, { config, models });
	try {
		const row = await core.sessions.create("main");
		const events = collect(core.hub, row.id);
		registerSecret("test-redaction-value");
		let seen = "";
		title.setResponses([(context) => {
			seen = JSON.stringify(context.messages);
			return reply("“Garden lighting”");
		}]);
		chat.setResponses([reply("The lights are off."), reply("Still off.")]);
		await core.sessions.submit(row.id, [
			{ type: "text", text: "Check the garden lights test-redaction-value @file:uploads/private.txt" },
			{ type: "text", text: "private attachment contents" },
		]);
		await events.until((e) => e.type === "title" && e.title === "Garden lighting");
		const done = await events.until((e) => e.type === "run.finished");
		assert.ok(done.type === "run.finished" && done.text === "The lights are off.");
		assert.match(seen, /Check the garden lights \[redacted\]/);
		assert.doesNotMatch(seen, /test-redaction-value|private\.txt|attachment contents|toolsAdded|main test bot/);
		assert.equal(core.sessions.require(row.id).title_source, "generated");
		assert.equal((await core.sessions.usage(row.id)).model, "faux/faux-1");
		assert.equal(core.sessions.require(row.id).model_calls, 1);
		assert.equal((await core.sessions.turns(row.id)).turns.length, 1);
		const next = collect(core.hub, row.id);
		await core.sessions.submit(row.id, "check again");
		await next.until((e) => e.type === "run.finished");
		assert.equal(core.sessions.require(row.id).title, "Garden lighting");
		assert.equal(title.state.callCount, 1);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a greeting can wait for the next topic and a chat's model override is respected", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models, config: testConfig(dir, undefined, { chatTitles: { enabled: true, model: null } }) });
	try {
		const row = await core.sessions.create("main");
		await core.engine.configure(row.conversation_id, { model: { provider: "faux", modelId: "faux-2" } });
		core.sessions.markOverride(row.id, "model");
		const seen: string[] = [];
		models.completeSimple = async (m) => {
			seen.push(m.id);
			return reply(seen.length === 1 ? "WAIT" : "Bicycle repair");
		};
		faux.setResponses([reply("Hi."), reply("Check the brake pads.")]);
		const first = collect(core.hub, row.id);
		await core.sessions.submit(row.id, "Hello");
		await first.until((e) => e.type === "run.finished");
		assert.equal(core.sessions.require(row.id).title, "Hello");
		const second = collect(core.hub, row.id);
		await core.sessions.submit(row.id, "Can you help fix my bike?");
		await second.until((e) => e.type === "title" && e.title === "Bicycle repair");
		await second.until((e) => e.type === "run.finished");
		assert.deepEqual(seen, ["faux-2", "faux-2"]);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a slow title never delays the answer or replaces a manual rename", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models, config: testConfig(dir, undefined, { chatTitles: { enabled: true, model: null } }) });
	const gate = Promise.withResolvers<void>();
	try {
		const row = await core.sessions.create("main");
		let signal: AbortSignal | undefined;
		models.completeSimple = async (_m, _c, options) => {
			signal = options?.signal;
			await gate.promise;
			return reply("Automatic name");
		};
		faux.setResponses([reply("Done")]);
		const events = collect(core.hub, row.id);
		await core.sessions.submit(row.id, "Opening message");
		await events.until((e) => e.type === "run.finished");
		assert.equal(core.sessions.require(row.id).title, "Opening message");
		core.sessions.update(row.id, { title: "My name" });
		assert.ok(signal?.aborted);
		gate.resolve();
		await core.sessions.turns(row.id);
		assert.equal(core.sessions.require(row.id).title, "My name");
		assert.equal(core.sessions.require(row.id).title_source, "given");
	} finally {
		gate.resolve();
		await core.close();
		await cleanup();
	}
});

test("opt-in only applies to new, unnamed owner chats and provider errors preserve the first line", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	try {
		let calls = 0;
		models.completeSimple = async () => { calls++; throw new Error("offline"); };
		async function turn(id: string) {
			faux.setResponses([reply("Done")]);
			const events = collect(core.hub, id);
			await core.sessions.submit(id, "Planting bulbs");
			await events.until((e) => e.type === "run.finished");
		}
		const old = await core.sessions.create("main");
		await turn(old.id);
		core.config.chatTitles.enabled = true;
		await turn(old.id);
		for (const options of [{ title: "My topic" }, { kind: "job" }, { kind: "delegate" }, { kind: "room" }, { source: "member:beta" }] as const) {
			await turn((await core.sessions.create("main", options)).id);
		}
		assert.equal(calls, 0);
		const current = await core.sessions.create("main");
		await turn(current.id);
		await turn(current.id);
		assert.equal(calls, 1);
		assert.equal(core.sessions.require(current.id).title, "Planting bulbs");
	} finally {
		await core.close();
		await cleanup();
	}
});

test("unusable and sensitive model output never becomes a topic", () => {
	registerSecret("private-test-title");
	for (const value of ["", "A\nB", "one ".repeat(9), "x".repeat(49), "🌱", "topic\u202e", "<tag>", "private-test-title"]) assert.equal(cleanTitle(value), undefined);
	assert.equal(cleanTitle("Title: **Viaje a Perú**"), "Viaje a Perú");
});

test("a follow-up arriving during naming gets one chance when the first message has no topic", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models, config: testConfig(dir, undefined, { chatTitles: { enabled: true, model: null } }) });
	const gate = Promise.withResolvers<void>();
	try {
		const row = await core.sessions.create("main");
		const prompts: unknown[] = [];
		models.completeSimple = async (_m, context) => {
			prompts.push(context.messages.at(-1)?.content);
			await gate.promise;
			return reply(prompts.length === 1 ? "WAIT" : "Train timetable");
		};
		faux.setResponses([reply("Hi."), reply("At 5 pm.")]);
		for (const text of ["Hi", "When is the last train?"]) {
			const events = collect(core.hub, row.id);
			await core.sessions.submit(row.id, text);
			await events.until((e) => e.type === "run.finished");
			events.off();
		}
		assert.equal(prompts.length, 1);
		const events = collect(core.hub, row.id);
		gate.resolve();
		await events.until((e) => e.type === "title" && e.title === "Train timetable");
		assert.deepEqual(prompts, ["Hi", "When is the last train?"]);
	} finally {
		gate.resolve();
		await core.close();
		await cleanup();
	}
});
