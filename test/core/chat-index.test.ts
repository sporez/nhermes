// The search index over the owner's chats: every message of every kept chat is found by its words, only by those who
// may see the chat; new messages are added once, secrets never stored, and a deleted chat leaves at once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type FauxProviderHandle, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import type { Core } from "../../src/app.ts";
import { matchQuery } from "../../src/core/chat-index.ts";
import { registerSecret } from "../../src/log.ts";
import { collect, fauxModels, tempDir, testConfig, testCore } from "../helpers.ts";

async function say(core: Core, faux: FauxProviderHandle, id: string, text: string, answer: string) {
	const ev = collect(core.hub, id);
	faux.setResponses([fauxAssistantMessage([fauxText(answer)])]);
	await core.sessions.submit(id, text);
	await ev.until((e) => e.type === "run.finished");
	ev.off();
}

async function chat(core: Core, faux: FauxProviderHandle, profile: string, text: string, answer: string, opts: { ephemeral?: boolean; context?: boolean } = {}) {
	const s = await core.sessions.create(profile, opts);
	await say(core, faux, s.id, text, answer);
	return s.id;
}

test("messages are found by their words, by whoever may see the chat, and never from a chat that is not kept", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	try {
		registerSecret("index-secret-value");
		const phones = await chat(core, faux, "main", "Which headphones should I buy? index-secret-value", "The over-ear ones are quieter.");
		const ops = await chat(core, faux, "ops", "My headphones broke the USB hub", "Replace the hub.");
		await chat(core, faux, "main", "Private headphones question", "ok", { ephemeral: true });
		const quiet = await chat(core, faux, "main", "Memory-off headphones question", "ok", { context: false });
		const ids = async (q: string, access: { profiles: string[]; bots?: boolean }) => (await core.chatIndex.search(access, q)).map((h) => h.session_id);
		// Another form of the word, and only the asking profile's chats.
		assert.deepEqual((await ids("headphone", { profiles: ["main"] })).sort(), [phones, quiet].sort());
		assert.deepEqual(await ids("headphone", { profiles: ["main"], bots: true }), [phones], "a bot never sees a chat with memory off");
		assert.deepEqual(await ids("headphones", { profiles: ["ops"] }), [ops]);
		assert.deepEqual(await ids("headphones", { profiles: [] }), []);
		// The message with all the words comes before one with some.
		assert.equal((await ids("USB headphones", { profiles: ["main", "ops"], bots: true }))[0], ops);
		assert.equal(core.db.all("SELECT 1 FROM chat_messages WHERE text LIKE '%index-secret-value%'").length, 0, "known secrets are not stored");
		assert.equal(core.db.all("SELECT 1 FROM chat_messages WHERE text LIKE 'Private%'").length, 0);

		// A second message is added; the first is not added again.
		await say(core, faux, phones, "What about earbuds?", "Fine for travel.");
		const [earbuds] = await core.chatIndex.search({ profiles: ["main"] }, "earbuds");
		assert.equal(earbuds?.session_id, phones);
		assert.deepEqual(core.chatIndex.messages(phones, { limit: 10 }).map((m) => m.role), ["owner", "profile", "owner", "profile"]);
		assert.equal(core.chatIndex.message({ profiles: ["main"] }, phones, earbuds!.row)?.text, "What about earbuds?");
		assert.equal(core.chatIndex.message({ profiles: ["ops"] }, phones, earbuds!.row), undefined);

		// Archived chats are out of reach but kept in the index; deleted ones leave it.
		core.sessions.update(ops, { archived: true });
		assert.deepEqual(await ids("headphones", { profiles: ["ops"] }), []);
		await core.sessions.delete(phones);
		assert.equal(core.db.all("SELECT 1 FROM chat_messages WHERE session_id = ?", phones).length, 0);
		assert.deepEqual(await ids("earbuds", { profiles: ["main"] }), []);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a bot's chat with the owner is found by that bot alone", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models, botTickMs: 0 });
	try {
		const [scout, magpie] = [core.bots.create({ profile: "main", name: "Scout" }).row.id, core.bots.create({ profile: "main", name: "Magpie" }).row.id];
		const own = await core.bots.ensureChat(scout);
		await say(core, faux, own.id, "Remember the marmalade recipe", "Noted, the marmalade.");
		const ids = async (access: Parameters<typeof core.chatIndex.search>[0]) => (await core.chatIndex.search(access, "marmalade")).map((h) => h.session_id);
		assert.deepEqual(await ids({ profiles: [], own: scout }), [own.id, own.id]);
		assert.deepEqual(await ids({ profiles: ["main"], bots: true, own: magpie }), [], "another bot of the same profile");
		assert.deepEqual(await ids({ profiles: ["main"], bots: true }), []);
		assert.deepEqual(await ids({ profiles: ["main"] }), [], "nor the profile itself");
		assert.equal(core.chatIndex.chat({ profiles: ["main"], own: magpie }, own.id), undefined);
		// One from before bots' chats were indexed is picked up by the next search.
		core.db.run("DELETE FROM chat_messages WHERE session_id = ?", own.id);
		core.db.run("DELETE FROM chat_index WHERE session_id = ?", own.id);
		assert.equal((await ids({ profiles: [], own: scout })).length, 2);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("chats from before the index are indexed at start, and words are never query syntax", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const config = testConfig(dir);
	let core = await testCore(dir, { models, config });
	try {
		const id = await chat(core, faux, "main", "The greenhouse heater trips the breaker", "Check the fuse.");
		await core.chatIndex.refresh();
		core.db.db.exec("DELETE FROM chat_messages; DELETE FROM chat_index;");
		await core.close();
		core = await testCore(dir, { models, config });
		assert.deepEqual((await core.chatIndex.search({ profiles: ["main"] }, 'greenhouse" OR (heater* NEAR')).map((h) => h.session_id), [id]);
		assert.equal(matchQuery('a" OR b', true), '"a"* AND "or"* AND "b"*');
		assert.deepEqual(await core.chatIndex.search({ profiles: ["main"] }, "!!!"), []);
	} finally {
		await core.close();
		await cleanup();
	}
});
