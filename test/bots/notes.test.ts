// A bot's notes (src/bots/notes.ts): single lines change without the rest being written again, in the chat always and in a look
// unless there are none or they grew too long; an edit is whole or not at all, and the chat and a look do not undo each other's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-durable";
import { editNotes, NOTES } from "../../src/bots/notes.ts";
import { collect, fauxModels, tempDir, testCore } from "../helpers.ts";

const KEPT = `WHAT THEY WANT
No emails until 4 Jan 2027.

WATCHING: The green wagon, $28,770 – “certified”.
The loan offers.

GOOD TO KNOW
They drive I-95.

LEAVE ALONE
Headphones.`;

test("an edit replaces words, removes lines and adds them under their heading", () => {
	assert.equal(
		editNotes(KEPT, {
			replace: [{ old: "$28,770", new: "$28,500" }],
			remove: ["loan offers"],
			add: [{ under: "WHAT THEY WANT", line: "Short messages." }, { under: "LEAVE ALONE", line: "The litter box." }],
		}),
		KEPT.replace("$28,770", "$28,500").replace("\nThe loan offers.", "").replace("4 Jan 2027.", "4 Jan 2027.\nShort messages.").replace("Headphones.", "Headphones.\nThe litter box."),
	);
	assert.equal(editNotes(KEPT, { remove: ["green wagon"] }), KEPT.replace(" The green wagon, $28,770 – “certified”.", ""), "a heading that shares the line stays");
	assert.equal(editNotes(KEPT, { replace: [{ old: '$28,770 - "certified"', new: "sold for $& and $1" }] }), KEPT.replace("$28,770 – “certified”", () => "sold for $& and $1"), "plain quotes and dashes find typeset ones");
	assert.equal(editNotes(KEPT, { remove: ["Headphones"] }).endsWith("LEAVE ALONE"), true);
	assert.equal(editNotes("", { add: [{ under: "WATCHING", line: "The wagon." }] }), "WATCHING\nThe wagon.");
	assert.equal(editNotes("## WATCHING\n**GOOD TO KNOW:** I-95", { add: [{ under: "WATCHING", line: "The wagon." }, { under: "GOOD TO KNOW", line: "Two cars." }] }), "## WATCHING\nThe wagon.\n**GOOD TO KNOW:** I-95\nTwo cars.");
});

test("an edit that cannot be placed says why and changes nothing", () => {
	assert.throws(() => editNotes(KEPT, {}), /say what to replace, remove or add/);
	assert.throws(() => editNotes(KEPT, { replace: [{ old: "red wagon", new: "x" }] }), /"red wagon" is not in your notes; nothing was changed/);
	assert.throws(() => editNotes(KEPT, { remove: ["The "] }), /more than once.*Quote more/);
	assert.throws(() => editNotes(KEPT, { remove: [" "] }), /say which text/);
	assert.throws(() => editNotes(KEPT, { add: [{ under: "WATCHING", line: " " }] }), /say what to add/);
});

const reply = (text: string) => fauxAssistantMessage([fauxText(text)]);
const call = (name: string, args: JsonObject) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

test("the chat never writes all the notes, and a look only its first ones or a clean-up it is asked for once", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models, botTickMs: 0 });
	try {
		const bot = core.bots.create({ profile: "main", name: "Pip" }).row.id;
		const thread = await core.bots.ensureChat(bot);
		const notes = () => core.bots.require(bot).notes;
		type Answer = ReturnType<typeof call>;
		const run = async (go: () => Promise<unknown>, ...steps: (Answer | (() => Answer))[]) => {
			const seen: { all: string; last: string }[] = [];
			faux.setResponses(
				[...steps, reply("Done.")].map((s) => (context: { messages: unknown[] }) => {
					seen.push({ all: JSON.stringify(context.messages), last: JSON.stringify(context.messages.findLast((m) => (m as { role: string }).role !== "system")) });
					return typeof s === "function" ? s() : s;
				}) as never,
			);
			await go();
			return seen;
		};
		const say = async (text: string) => {
			const ev = collect(core.hub, thread.id);
			await core.sessions.submit(thread.id, text);
			await ev.until((e) => e.type === "run.finished");
		};
		const look = async () => (core.bots.reflectNow(bot), await core.bots.idle());
		const kept = "They pay at most $28,500 with fees, under 25,000 miles.";
		core.bots.store.create(bot, null, { title: "The green wagon", description: "Still over.", relevance: kept, nextAction: "", priority: "low", evidence: [] });
		const offered = async (session: string) => (await core.engine.agentModel(core.sessions.require(session).conversation_id)).tools.filter((t) => t.endsWith("_notes"));

		await run(look, call("save_notes", { notes: KEPT }));
		assert.equal(notes(), KEPT, "its first notes");

		let seen = await run(() => say("I did the litter box"), call("save_notes", { notes: "everything again" }), call("edit_notes", { add: [{ under: "LEAVE ALONE", line: "The litter box." }] }));
		assert.ok(seen[0]!.all.includes(kept), "what its list keeps for it is in view, in the chat");
		assert.match(seen[1]!.last, /save_notes/);
		assert.doesNotMatch(seen[1]!.last, /Saved/, "not a tool it has");
		assert.match(seen[2]!.last, /Saved\. Your notes are \d+ characters\./);
		assert.equal(notes(), `${KEPT}\nThe litter box.`);
		seen = await run(look, call("save_notes", { notes: "everything again" }), call("edit_notes", { remove: ["the red wagon"] }));
		assert.doesNotMatch(seen[1]!.last, /Saved/);
		assert.match(seen[2]!.last, /not in your notes; nothing was changed/);
		assert.deepEqual([await offered(core.bots.require(bot).work_session!), await offered(thread.id)], [["edit_notes"], ["edit_notes"]]);
		assert.doesNotMatch(seen[0]!.all, /which is too long/);
		assert.ok(seen[0]!.all.includes(kept), "and in a look");

		// Too long: the next look is asked to clean them up; the chat is not, and goes on changing lines.
		const long = `${KEPT}\n${"x".repeat(NOTES.tooLong)}`;
		core.bots.store.update(bot, { notes: long });
		seen = await run(() => say("And the bin"), call("edit_notes", { replace: [{ old: "Headphones.", new: "Headphones, the bin." }] }));
		assert.doesNotMatch(seen[0]!.all, /which is too long/);
		assert.match(notes(), /Headphones, the bin\./);
		seen = await run(look, call("save_notes", { notes: KEPT }), call("save_notes", { notes: "once more" }));
		assert.match(seen[0]!.all, /which is too long\. Clean them up in this look/);
		assert.deepEqual(await offered(core.bots.require(bot).work_session!), ["edit_notes", "save_notes"]);
		assert.match(seen[2]!.last, /change the lines that differ with edit_notes/, "once");
		assert.equal(notes(), KEPT);

		// At the limit something has to go for something new.
		core.bots.store.update(bot, { notes: `${KEPT}\n${"x".repeat(NOTES.max - KEPT.length - 1)}` });
		seen = await run(() => say("More"), call("edit_notes", { add: [{ under: "WATCHING", line: "The bin." }] }), call("edit_notes", { remove: ["The loan offers"], add: [{ under: "WATCHING", line: "The bin." }] }));
		assert.match(seen[1]!.last, /over 8000; nothing was changed\. Remove lines/);
		assert.match(notes(), /The bin\./);

		// The owner says something while a look goes on: the look's own change does not undo what the chat wrote down.
		core.bots.store.update(bot, { notes: KEPT });
		await run(look, () => {
			core.bots.store.update(bot, { notes: editNotes(notes(), { add: [{ under: "WHAT THEY WANT", line: "Told in the chat." }] }) });
			return call("edit_notes", { add: [{ under: "WATCHING", line: "Found in the look." }] });
		});
		assert.match(notes(), /Told in the chat\.[\s\S]*Found in the look\./);
	} finally {
		await core.close();
		await cleanup();
	}
});
