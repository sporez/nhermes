// What a bot remembers apart from its notes: its own memory unless it names its profile's, what it may change there, and
// what the owner's screens show of it (src/memory/memory.ts, src/tools/memory.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AssistantMessage, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-durable";
import { MemoryAccessError, type MemoryItem } from "../../src/memory/memory.ts";
import { PINNED_BUDGET, pinnedPart } from "../../src/tools/memory.ts";
import { code, gateways } from "../api/network.ts";
import { collect, fauxModels, tempDir, testConfig, testCore } from "../helpers.ts";

const reply = (text: string) => fauxAssistantMessage([fauxText(text)]);
const call = (name: string, args: JsonObject = {}) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
type Msg = { role: string; content: string | { text?: string }[] };
const textOf = (m: Msg | undefined) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((b) => b.text ?? "").join("\n"));

/** Two bots made from main, which shares a space with ops; `wren` has Memory, with changes unless `write` is false. */
async function setup(write = true) {
	const t = await tempDir();
	const { models, faux } = fauxModels();
	const config = testConfig(t.dir, [{ name: "main", displayName: "Main", default: true, instructions: "", tools: ["memory"], sharedMemory: ["house"] }, { name: "ops", displayName: "Ops", tools: ["memory"], sharedMemory: ["house"] }]);
	const core = await testCore(t.dir, { models, config, botTickMs: 0 });
	const make = async (name: string) => {
		const { id } = core.bots.create({ profile: "main", name, role: "Helper" }).row;
		return { id, chat: (await core.bots.ensureChat(id)).id };
	};
	const wren = await make("Wren");
	const pip = await make("Pip");
	core.bots.update(wren.id, { canWrite: true, builtin: core.bots.access.checkBuiltin([{ name: "memory", write }]) });
	let prompt = "";
	/** One call from a chat, and what it answered. */
	const from = async (chat: string, ...steps: AssistantMessage[]) => {
		const seen: string[] = [];
		faux.setResponses([...steps, reply("Done.")].map((s) => (cx: { systemPrompt?: string; messages: unknown[] }) => {
			prompt = JSON.stringify([cx.systemPrompt, (cx.messages as Msg[]).filter((m) => m.role === "system")]).replaceAll("\\n", "\n").replaceAll('\\"', '"');
			seen.push(textOf((cx.messages as Msg[]).findLast((m) => m.role !== "system")));
			return s;
		}) as never);
		const ev = collect(core.hub, chat);
		await core.sessions.submit(chat, "Go on");
		await ev.until((e) => e.type === "run.finished");
		ev.off();
		return seen.slice(1);
	};
	const items = (owner: string) => core.db.all<MemoryItem>("SELECT * FROM memories WHERE owner = ? ORDER BY id", owner);
	return { core, faux, wren, pip, from, items, prompt: () => prompt, close: async () => (await core.close(), await t.cleanup()) };
}

test("a bot saves to its own memory, or to its profile's or a shared space when it names that", async () => {
	const s = await setup();
	try {
		const said = await s.from(s.wren.chat,
			call("remember", { text: "Release from the dev branch, then check the exact bytes", title: "Runbook", pinned: true }),
			call("remember", { text: "Links to the coding tool use the network address", space: "profile", pinned: true }),
			call("remember", { text: "Bins go out on Tuesday", space: "house" }));
		assert.match(said[0]!, /^Saved memory #\d+\.$/);
		assert.match(said[1]!, /^Saved memory #\d+ in main\. Not pinned: you can pin only in your own memory\.$/);
		assert.match(said[2]!, /^Saved memory #\d+ in shared:house\.$/);
		const [own, profile, shared] = [s.items(`bot:${s.wren.id}`), s.items("main"), s.items("shared:house")];
		assert.deepEqual([own, profile, shared].map((l) => l.map((m) => [m.bot_id, m.pinned])), [[[s.wren.id, 1]], [[s.wren.id, 0]], [[s.wren.id, 0]]]);

		// The profile's chats have what was saved for them, and not the bot's own.
		const main = (await s.core.sessions.create("main")).id;
		const [list, runbook] = await s.from(main, call("memory_list"), call("recall", { query: "runbook release" }));
		assert.match(list!, /network address/);
		assert.match(list!, /\[shared:house\] Bins/);
		assert.doesNotMatch(list! + s.prompt(), /exact bytes/);
		assert.match(runbook!, /No matching memories/);

		// The bot sees all of it, and which is whose.
		const [all, mains, search] = await s.from(s.wren.chat, call("memory_list"), call("recall", { query: "network", space: "profile" }), call("find_memories", { query: "runbook network bins" }));
		assert.match(all!, new RegExp(`#${own[0]!.id} \\(pinned\\) Runbook: `));
		assert.match(all!, new RegExp(`#${profile[0]!.id} \\[main\\] Links`));
		assert.equal(mains!.split("\n").length, 1);
		assert.equal(search!.split("\n").length, 3, "the tool every bot has finds the same");
		assert.match(s.prompt(), /Pinned:\n- #\d+ \(pinned\) Runbook/, "what it pinned is in front of it");
		assert.match(s.prompt(), /With space "profile" it goes to Main's memory instead/);

		// Another bot of the same profile reads the profile's, never this one's.
		const [others] = await s.from(s.pip.chat, call("find_memories", { query: "runbook network bins" }));
		assert.doesNotMatch(others!, /Runbook/);
		assert.match(others!, /network address/);
	} finally {
		await s.close();
	}
});

test("a bot changes and deletes only what it saved, wherever that is", async () => {
	const s = await setup();
	try {
		const { memory, profiles } = s.core;
		const mine = memory.add({ name: `bot:${s.wren.id}`, sharedMemory: [] }, { body: "Written here by the owner", source: "owner" });
		const mains = memory.add(profiles.require("main"), { body: "Likes otters" });
		const who = { name: "main", sharedMemory: ["house"], bot: s.wren.id };
		const saved = memory.add(who, { body: "Uses the old address", space: "profile" });
		const others = memory.add({ ...who, bot: s.pip.id }, { body: "From Pip", space: "profile" });

		for (const m of [mine, mains, others]) {
			const said = await s.from(s.wren.chat, call("memory_update", { id: m.id, text: "Changed" }), call("forget", { id: m.id }));
			for (const line of said) assert.match(line, /was not saved by you; you can change and delete only what you saved/);
			assert.equal(memory.get(m.id)!.body, m.body);
		}
		const [updated, pin] = await s.from(s.wren.chat, call("memory_update", { id: saved.id, text: "Uses the new address" }), call("memory_update", { id: saved.id, pinned: true }));
		assert.match(updated!, /Updated #\d+ \[main\] Uses the new address/);
		assert.match(pin!, /you can pin only what is in your own memory/);
		assert.equal(memory.get(saved.id)!.pinned, 0);
		assert.match((await s.from(s.wren.chat, call("forget", { id: saved.id })))[0]!, /Forgot/);
		const theirs = memory.add({ ...who, bot: s.pip.id }, { body: "Pip's own" });
		assert.throws(() => memory.forget(who, theirs.id), MemoryAccessError, "and nothing of another bot's own");
		// The profile may change what a bot left in its memory.
		assert.equal(memory.update(profiles.require("main"), others.id, { body: "Put right" }).body, "Put right");
	} finally {
		await s.close();
	}
});

test("without changes a bot reads memories and saves none; deleting a bot takes its own memory and leaves its profile's", async () => {
	const s = await setup(false);
	try {
		const { memory, bots } = s.core;
		const who = { name: "main", sharedMemory: [], bot: s.wren.id };
		memory.add(who, { body: "A runbook of its own" });
		memory.add(who, { body: "Something for Main", space: "profile" });
		const [recalled, refused] = await s.from(s.wren.chat, call("recall", { query: "runbook" }), call("remember", { text: "x" }));
		assert.match(recalled!, /A runbook of its own/);
		assert.doesNotMatch(refused!, /Saved/);
		assert.match(s.prompt(), /You cannot save or change any from here/);
		assert.doesNotMatch(s.prompt(), /With space/);

		await bots.remove(s.wren.id);
		assert.deepEqual([s.items(`bot:${s.wren.id}`).length, s.items("main").map((m) => m.body)], [0, ["Something for Main"]]);
	} finally {
		await s.close();
	}
});

test("pinned memories that do not fit in the prompt are named there, and one too long does not keep out the next", () => {
	const item = (id: number, title: string, length: number): MemoryItem => ({ id, owner: "shared:house", kind: "fact", title, body: "x".repeat(length), tags: "", source: "", pinned: 1, bot_id: null, created_at: 1, updated_at: 1 });
	const who = { name: "main", sharedMemory: ["house"] };
	const two = pinnedPart([item(31, "Expectations", 1345), item(30, "How to talk", 1441)], who);
	assert.match(two, /#31 .*\n- #30 /, "two of ordinary length both fit");
	assert.doesNotMatch(two, /no room/);
	const long = pinnedPart([item(1, "First", 3000), item(2, "Too long", PINNED_BUDGET), item(3, "Third", 100)], who);
	assert.match(long, /- #1 [^\n]*\n- #3 [^\n]*\nPinned too, but there is no room for them here; recall has them in full: #2 "Too long"\.$/);
	assert.equal(pinnedPart([], who), "");
});

test("the owner sees a bot's own memory, who saved what, and moves one between a bot and its profile", async () => {
	const n = await gateways(["alpha"], { profiles: [{ name: "main", default: true }] });
	const g = n.list[0]!;
	try {
		type Item = { id: number; owner: string; body: string; bot: { id: string; name: string | null } | null };
		const bot = (await g.api<{ bot: { id: string } }>("POST /bots", { profileId: "main", name: "Wren" })).bot.id;
		const owner = `bot:${bot}`;
		const list = async (of: string) => (await g.api<{ items: Item[] }>("GET /memory", { owner: of })).items;
		assert.deepEqual(await list(owner), []);
		const who = { name: "main", sharedMemory: [], bot };
		const note = g.core.memory.add(who, { body: "What was released when", space: "profile" });
		const added = (await g.api<{ memory: Item }>("POST /memory", { owner, body: "Added by the owner" })).memory;
		assert.deepEqual([added.owner, added.bot], [owner, null]);
		assert.deepEqual((await list("main")).map((m) => [m.id, m.bot]), [[note.id, { id: bot, name: "Wren" }]]);

		const moved = (await g.api<{ memory: Item }>(`PATCH /memory/${note.id}`, { owner: "main", moveTo: owner })).memory;
		assert.deepEqual([moved.owner, moved.bot, moved.body], [owner, { id: bot, name: "Wren" }, "What was released when"]);
		assert.equal((await list("main")).length, 0);
		assert.equal(g.core.memory.update(who, note.id, { body: "Still the bot's to change" }).owner, owner);
		const back = (await g.api<{ memory: Item }>(`PATCH /memory/${note.id}`, { owner, moveTo: "main", title: "Releases" })).memory;
		assert.deepEqual([back.owner, (back as Item & { title: string }).title], ["main", "Releases"]);

		assert.equal(await code(g.api(`PATCH /memory/${note.id}`, { owner, moveTo: "main" })), "not_found", "it is not there any more");
		assert.equal(await code(g.api(`PATCH /memory/${note.id}`, { owner: "main", moveTo: "bot:nobody" })), "not_found");
		assert.equal(await code(g.api(`PATCH /memory/${note.id}`, { owner: "main", moveTo: "nobody" })), "profile_not_found");
		assert.equal((await list("main")).length, 1, "a move that is refused changes nothing");

		const choice = (await g.api<{ builtin: { name: string; description: string; changes: string | null }[] }>("GET /bot-servers")).builtin;
		assert.match(choice.find((c) => c.name === "memory")!.changes!, /^Save memories: to its own/);
		assert.equal(choice.find((c) => c.name === "files")!.changes, null);

		await g.api(`DELETE /bots/${bot}`);
		assert.equal(await code(g.api("GET /memory", { owner })), "not_found");
		assert.deepEqual((await list("main")).map((m) => m.bot), [{ id: bot, name: null }], "it says a bot saved it, though that bot is gone");
	} finally {
		await n.close();
	}
});
