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

test("ranked snippets belong to the scoped message, even when several chats have the same words", async (t) => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	t.after(async () => { await core.close(); await cleanup(); });
	await chat(core, faux, "ops", "Long journey private", "ops only");
	const id = await chat(core, faux, "main", "Long journey allowed", "A long journey home");
	await core.chatIndex.refresh();
	const access = { profiles: ["main"] };
	const hits = await core.chatIndex.search(access, "long journey");
	assert.equal(hits.length, 2);
	for (const hit of hits) {
		assert.equal(hit.session_id, id);
		assert.equal(hit.snippet, hit.text);
		assert.doesNotMatch(hit.snippet, /private/);
	}
	const latest = hits.find((h) => h.role === "profile")!;
	assert.deepEqual((await core.chatIndex.search(access, "long journey", { after: latest.at })).map((h) => h.text), hits.filter((h) => h.at >= latest.at).map((h) => h.text));
	assert.deepEqual(await core.chatIndex.search(access, "long journey", { except: id }), []);
});

test("new messages resume from an entry checkpoint, a truncated store rebuilds, and deleted chats stay gone", async (t) => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	t.after(async () => { await core.close(); await cleanup(); });
	const id = await chat(core, faux, "main", "Initial saffron", "Old reply");
	await core.chatIndex.update(id);
	const row = core.sessions.require(id);
	const checkpoint = () => core.db.get<{ row: number; entry_id: number }>("SELECT row, entry_id FROM chat_index WHERE session_id = ?", id)!;
	const start = checkpoint();
	assert.ok(start.entry_id > 0);
	for (let i = 0; i < 3; i++) await core.engine.writeNotice(row.conversation_id, "hidden");
	const scan = core.engine.scan.bind(core.engine);
	const starts: (number | undefined)[] = [];
	core.engine.scan = function (conv, size, opts) {
		if (size === 500 && opts?.order !== "descending") starts.push(opts?.min);
		return scan(conv, size, opts);
	};
	await core.chatIndex.update(id);
	assert.equal(starts.at(-1), start.entry_id);
	assert.equal(checkpoint().row, start.row + 3);
	await say(core, faux, id, "New cinnamon", "Another reply");
	await core.chatIndex.update(id);
	const access = { profiles: ["main"] };
	const hit = (await core.chatIndex.search(access, "cinnamon"))[0]!;
	const full = await core.sessions.rows(id);
	assert.equal(hit.row, full.find((r) => r.text === hit.text)?.row_id);
	assert.ok((await core.chatIndex.search(access, "saffron")).length);
	core.db.run("UPDATE chat_index SET entry_id = entry_id + 1000 WHERE session_id = ?", id);
	await core.chatIndex.update(id);
	assert.deepEqual(core.chatIndex.messages(id, { limit: 100 }).map((m) => m.text), ["Initial saffron", "Old reply", "New cinnamon", "Another reply"]);
	assert.ok(core.db.get("SELECT 1 FROM history_position WHERE conversation = ?", row.conversation_id));
	await core.sessions.delete(id);
	assert.equal(core.db.get("SELECT 1 FROM history_position WHERE conversation = ?", row.conversation_id), undefined);
	assert.deepEqual(await core.chatIndex.search(access, "cinnamon"), []);
});

test("file-backed ranking yields to the event loop and rechecks archive, deletion and project access on return", async (t) => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	t.after(async () => { await core.close(); await cleanup(); });
	const archived = await chat(core, faux, "main", "Sundial archive", "ok");
	const gone = await chat(core, faux, "main", "Sundial delete", "ok");
	const privateId = await chat(core, faux, "main", "Sundial project", "ok");
	const kept = await chat(core, faux, "main", "Sundial allowed", "ok");
	const project = core.projects.create({ name: "Shared" });
	core.db.run("UPDATE projects SET bots_can_read = 1 WHERE id = ?", project.id);
	core.sessions.assign(privateId, { projectId: project.id, projectPrivate: false });
	await core.chatIndex.refresh();
	const reader = core.chatIndex["reader"];
	const current = () => reader["worker"];
	assert.equal(current(), undefined);
	const rank = reader.read.bind(reader);
	const ready = Promise.withResolvers<string[]>();
	const release = Promise.withResolvers<void>();
	const order: string[] = [];
	t.mock.method(reader, "read", async (q: Parameters<typeof rank>[0]) => {
		setImmediate(() => order.push("event"));
		const rows = await rank(q);
		order.push("rank");
		ready.resolve(rows.map((r) => r.session_id));
		await release.promise;
		return rows;
	});
	const access = { profiles: ["main"], bots: true };
	const pending = core.chatIndex.search(access, "sundial");
	try {
		assert.deepEqual((await ready.promise).sort(), [archived, gone, privateId, kept].sort());
		assert.deepEqual(order, ["event", "rank"]);
		core.db.run("UPDATE sessions SET archived=1 WHERE id=?", archived);
		core.sessions.assign(privateId, { projectPrivate: true });
		await core.sessions.delete(gone);
	} finally {
		release.resolve();
	}
	assert.deepEqual((await pending).map((h) => h.snippet), ["Sundial allowed"]);
	const worker = current();
	assert.ok(worker);
	const searches = await Promise.all(["sundial", "missing", "sundial"].map((q) => core.chatIndex.search(access, q)));
	assert.deepEqual(searches.map((r) => r.length), [1, 0, 1]);
	assert.equal(reader["worker"], worker);
	await core.chatIndex.stop();
	assert.equal(worker.threadId, -1);
	assert.deepEqual(await core.chatIndex.search(access, "sundial"), []);
});

test("a busy chat cannot push every older match in another chat out of a ranked page", async (t) => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	t.after(async () => { await core.close(); await cleanup(); });
	const old = await chat(core, faux, "main", "telescope old", "ok");
	const busy = await chat(core, faux, "main", "telescope new", "ok");
	await core.chatIndex.refresh();
	core.db.tx(() => {
		const add = core.db.db.prepare("INSERT INTO chat_messages(session_id,row,role,at,text) VALUES (?,?,'profile',?,'telescope new')");
		for (let n = 1; n <= 500; n++) add.run(busy, n + 10, 2_000_000_000 + n);
	});
	const hits = await core.chatIndex.search({ profiles: ["main"] }, "telescope", { perChat: 2 });
	assert.deepEqual(hits.map((h) => h.session_id), [busy, busy, old]);
	assert.deepEqual(hits.slice(0, 2).map((h) => h.row), [510, 509]);
});
