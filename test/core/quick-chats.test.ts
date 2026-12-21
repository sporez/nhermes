// Quick chats in core: a chat with memory off gets no pinned memories, no recap and no memory tools (a tool called
// anyway is refused); work a quick chat delegates keeps its options, and Keep keeps that work too.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { collect, fauxModels, tempDir, testConfig, testCore } from "../helpers.ts";

const MEMORY = ["remember", "memory_update", "forget", "recall", "memory_list", "chat_search", "chat_read"];

test("memory off: no pinned memories, recap or memory tools, and a memory tool called anyway is refused", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models, config: testConfig(dir, [{ name: "main", default: true, instructions: "main" }]) });
	const main = core.profiles.require("main");
	const promptOf = async (id: string) => (await Promise.all(core.deps.promptParts.map((p) => p(main, id)))).join("\n");
	const run = async (id: string, prompt: string, ...replies: ReturnType<typeof fauxAssistantMessage>[]) => {
		const c = collect(core.hub, id);
		faux.setResponses(replies);
		await core.sessions.submit(id, prompt);
		await c.until((e) => e.type === "run.finished");
		return c;
	};
	try {
		core.memory.add(main, { body: "The owner's cat is called Miso.", pinned: true });
		const earlier = await core.sessions.create("main");
		await run(earlier.id, "plan the vegetable garden", fauxAssistantMessage([fauxText("Tomatoes by the fence.")]));

		const fresh = await core.sessions.create("main", { source: "quick", context: false });
		const tools = (await core.engine.agentModel(fresh.conversation_id)).tools;
		for (const t of MEMORY) assert.ok(!tools.includes(t), `${t} not offered`);
		assert.ok(tools.includes("bash") && tools.includes("skill"), "its other tools stay");
		const c = await run(
			fresh.id,
			"what is my cat called?",
			fauxAssistantMessage([fauxToolCall("recall", { query: "cat" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("I don't know.")]),
		);
		const prompt = await promptOf(fresh.id);
		assert.match(prompt, /Memory is off in this chat/);
		assert.doesNotMatch(prompt, /Miso|Pinned|Recent chats|vegetable/);
		const result = c.events.find((e) => e.type === "tool.finished") as { resultText: string; isError: boolean } | undefined;
		assert.equal(result?.isError, true);
		assert.match(result.resultText, /recall is not available/);

		// With memory on, the same quick chat would see both.
		const withMemory = await core.sessions.create("main", { source: "quick" });
		await run(withMemory.id, "hello", fauxAssistantMessage([fauxText("Hi.")]));
		assert.match(await promptOf(withMemory.id), /Miso[\s\S]*Recent chats[\s\S]*vegetable/);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("work a quick chat delegates is not kept and has no memory either; Keep keeps it with the chat", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	try {
		const quick = await core.sessions.create("main", { source: "quick", ephemeral: true, context: false });
		const c = collect(core.hub, quick.id);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("delegate", { profile: "ops", task: "check the disk space" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Plenty left.")]),
			fauxAssistantMessage([fauxText("Ops says plenty.")]),
		]);
		await core.sessions.submit(quick.id, "ask ops about disk space");
		await c.until((e) => e.type === "run.finished");
		const child = core.db.get<{ id: string; ephemeral: number; context: number; conversation_id: number }>("SELECT id, ephemeral, context, conversation_id FROM sessions WHERE parent_id = ?", quick.id);
		assert.ok(child, "ops worked on it");
		assert.deepEqual([child.ephemeral, child.context], [1, 0]);
		const tools = (await core.engine.agentModel(child.conversation_id)).tools;
		for (const t of MEMORY) assert.ok(!tools.includes(t), `${t} not offered to ops`);
		assert.equal(core.sessions.list(undefined, { limit: 50, offset: 0, archived: "include", order: "recent", kinds: ["delegate"] }).rows.length, 0);

		await core.sessions.keep(quick.id);
		assert.equal(core.sessions.require(child.id).ephemeral, 0, "kept with the chat");
		assert.equal(core.sessions.require(child.id).context, 0);
	} finally {
		await core.close();
		await cleanup();
	}
});
