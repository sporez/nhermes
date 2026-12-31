// What a bot's looks hand on (src/bots/looks.ts and the mentions in src/bots/store.ts): each look is told what the last ones
// found and keep looking up; something can wait for the next time the owner writes, and the chat brings it up once; the
// owner's daily limit is counted out loud; and the bot knows which tools it does not have.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AssistantMessage, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-durable";
import { lookupOf, repeated } from "../../src/bots/looks.ts";
import { LIMITS } from "../../src/bots/settings.ts";
import { DEFAULT_REVIEW_S, LAST_CALL_S, MENTION_S } from "../../src/bots/store.ts";
import { registerSecret } from "../../src/log.ts";
import { collect, fauxModels, tempDir, testCore } from "../helpers.ts";

const reply = (text: string) => fauxAssistantMessage([fauxText(text)]);
const call = (name: string, args: JsonObject = {}) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
type Msg = { role: string; content: string | { text?: string }[] };
const textOf = (m: Msg | undefined) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((b) => b.text ?? "").join("\n"));
const now = () => Date.now() / 1000;

async function setup() {
	const t = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(t.dir, { models, botTickMs: 0 });
	const { id } = core.bots.create({ profile: "main", name: "Pip" }).row;
	const chat = (await core.bots.ensureChat(id)).id;
	/** Answers model calls with `steps`; what each was sent: what it is keeping track of as it stands now, and the latest message. */
	const script = (steps: AssistantMessage[]) => {
		const seen: { system: string; last: string }[] = [];
		faux.setResponses([...steps, reply("Done."), reply("Done.")].map((s) => (cx: { systemPrompt?: string; messages: unknown[] }) => {
			const all = cx.messages as Msg[];
			seen.push({ system: JSON.stringify([cx.systemPrompt, all.findLast((m) => m.role === "system")]).replaceAll("\\n", "\n").replaceAll('\\"', '"'), last: textOf(all.findLast((m) => m.role !== "system")) });
			return s;
		}) as never);
		return seen;
	};
	const look = async (...steps: AssistantMessage[]) => {
		const seen = script(steps);
		core.bots.reflectNow(id);
		await core.bots.idle();
		return seen;
	};
	const say = async (text: string, ...steps: AssistantMessage[]) => {
		const seen = script(steps);
		const ev = collect(core.hub, chat);
		await core.sessions.submit(chat, text);
		await ev.until((e) => e.type === "run.finished");
		ev.off();
		return seen;
	};
	const make = (title: string, expiresAt?: number, reviewAt?: number) => core.bots.store.create(id, null, { title, description: "", relevance: "", nextAction: "", priority: "medium", evidence: [], ...(expiresAt ? { expiresAt } : {}), ...(reviewAt ? { reviewAt } : {}) });
	return { core, id, chat, look, say, make, store: core.bots.store, close: async () => (await core.close(), await t.cleanup()) };
}

test("a look is told what the last ones found, and what they keep looking up", async () => {
	const s = await setup();
	try {
		const first = await s.look(call("find_messages", { query: "Oil  levels" }), call("find_messages", { query: "oil levels" }), call("list_chats"), reply("Searched for the oil reminder and found nothing; let it go."));
		assert.doesNotMatch(first[0]!.last, /Your last looks|looked up most/, "there were none");
		await s.look(call("find_messages", { query: "oil levels" }), reply("Nothing about oil again."));
		assert.doesNotMatch((await s.look(call("find_messages", { query: "oil levels" }), reply("Still nothing.")))[0]!.last, /looked up most/, "twice is no habit");
		const [seen] = await s.look(reply("Left it alone."));
		assert.match(seen!.last, /## Your last looks\n- .*: Searched for the oil reminder and found nothing; let it go\.\n- .*: Nothing about oil again\.\n- .*: Still nothing\./);
		assert.match(seen!.last, /## What you looked up most in the last two days\n.*\n- in 3 looks, last .*: find_messages "oil levels"\n/);
		assert.doesNotMatch(seen!.last, /list_chats/);
		assert.match((await s.say("Anything new?"))[0]!.system, /## Your last looks, on your own\n[^]*Left it alone\./, "its chat knows what its looks found");
	} finally {
		await s.close();
	}
});

test("a lookup is the question or the site, never a secret, and counts once a look", () => {
	assert.equal(lookupOf("web_fetch", { url: "https://www.example.com/home?x=1", max_chars: 5 }, false), "web_fetch example.com");
	assert.equal(lookupOf("mcp__weather__get", { place: "Portland" }, false), "mcp__weather__get");
	assert.equal(lookupOf("web_fetch", { url: "not a url" }, false), "web_fetch");
	assert.equal(lookupOf("edit_notes", {}, true), undefined);
	registerSecret("hunter2-hunter2");
	assert.doesNotMatch(lookupOf("find_messages", { query: "hunter2-hunter2" }, true)!, /hunter2/);
	assert.ok(lookupOf("find_messages", { query: "x".repeat(500) }, true)!.length <= 80);
	const cycle = (at: number, ...l: string[]) => ({ started_at: at, lookups: JSON.stringify(l) });
	assert.deepEqual(repeated([cycle(1, "a", "b"), cycle(3, "a", "b"), cycle(2, "a", "b"), cycle(4, "a", "c")]), [{ what: "a", looks: 4, last: 4 }, { what: "b", looks: 3, last: 3 }]);
});

test("what a look keeps for later waits without a word to the owner, and their chat gets it once", async () => {
	const s = await setup();
	try {
		const o = s.make("Oil change");
		const kept = await s.look(call("mention_later", { note: "The oil reminder from 1 Dec is still open.", opportunities: [o.id] }), call("mention_later", { note: "the oil reminder from 1 Dec is still open. " }), call("mention_later", { note: "x", opportunities: ["op-nope"] }), call("mention_later", { note: "long ".repeat(200) }), reply("Kept the oil reminder for later."));
		assert.match(kept[1]!.last, /Kept as 1\./);
		assert.match(kept[2]!.last, /already waiting, as 1/);
		assert.match(kept[3]!.last, /no opportunity op-nope/);
		assert.match(kept[4]!.last, /say it in under 600/);
		assert.equal((await s.core.sessions.turns(s.chat)).turns.length, 0, "nothing is written to them");
		assert.equal(s.core.bots.view(s.id).unread, 0);
		assert.match((await s.look())[0]!.system, new RegExp(`## Waiting until they write to you\\n- 1, since .*, about ${o.id}: The oil reminder`), "the next look knows it waits");

		const pipe = await s.say("The pipe burst!", reply("Shut the main valve."));
		assert.match(pipe[0]!.system, /## Waiting to be brought up\n1 thing, the first since /);
		assert.doesNotMatch(pipe[0]!.system, /The oil reminder from/, "the chat does not have it in view");
		assert.equal(s.store.mentions(s.id).length, 1, "it waits for a better time");
		const said = await s.say("Morning!", call("bring_up"), call("bring_up"), reply("Morning! Your oil reminder is still open, by the way."));
		assert.match(said[1]!.last, /first what they asked, in full, then these[^]*\n- Kept .*: The oil reminder from 1 Dec is still open\./);
		assert.match(said[2]!.last, /Nothing is waiting/);
		assert.ok(s.store.opportunity(s.id, o.id)!.told_at, "they have heard about it now");
		assert.doesNotMatch((await s.say("Thanks"))[0]!.system, /## Waiting to be brought up/);
		const offered = async (session: string) => (await s.core.engine.agentModel(s.core.sessions.require(session).conversation_id)).tools;
		assert.ok(!(await offered(s.chat)).includes("mention_later"), "in the chat it can just say it");
	} finally {
		await s.close();
	}
});

test("what waits goes away when the owner closes what it was about, when it is dropped, and after two weeks", async () => {
	const s = await setup();
	try {
		const [a, b] = [s.make("Trimmer"), s.make("Passport")];
		s.store.mention(s.id, "Still choosing a trimmer?", [a.id]);
		const dropped = s.store.mention(s.id, "The passport.", [b.id]);
		const old = s.store.mention(s.id, "An old thing.", []);
		s.core.bots.changeOpportunity(s.id, a.id, { feedback: "not_useful" });
		s.store.settleMention(s.id, dropped.id, false);
		assert.equal(s.store.opportunity(s.id, b.id)!.told_at, null, "dropped is not told");
		assert.throws(() => s.store.settleMention(s.id, dropped.id, true), /nothing with the number/);
		assert.deepEqual(s.store.mentions(s.id).map((m) => m.id), [old.id]);
		assert.deepEqual(s.store.mentions(s.id, now() + MENTION_S), []);
		for (let i = 0; i < 9; i++) s.store.mention(s.id, `Thing ${i}`, []);
		assert.match((await s.look(call("mention_later", { note: "One more" })))[1]!.last, /10 things are waiting already/);
		await s.core.bots.remove(s.id);
		assert.equal(s.core.db.all("SELECT 1 FROM bot_mentions").length, 0, "they go with the bot");
	} finally {
		await s.close();
	}
});

test("a bot that may not write first can still keep something for later", async () => {
	const s = await setup();
	try {
		s.core.bots.update(s.id, { reachOut: false });
		const seen = await s.look(call("mention_later", { note: "The lease ends on 31 Jan." }));
		assert.match(seen[1]!.last, /Kept as 1/);
		assert.doesNotMatch(seen[0]!.system + seen[0]!.last, /tell_owner|write to them first \d/);
	} finally {
		await s.close();
	}
});

test("a look knows how often it may still write first; at the limit it is told until when, and to keep it", async () => {
	const s = await setup();
	try {
		const tell = (i: number) => s.store.tell(s.id, 1000 + i, `Note ${i}`, []);
		tell(0);
		assert.match((await s.look())[0]!.last, new RegExp(`You can write to them first ${LIMITS.tellsPerDay - 1} more times in these 24 hours`));
		for (let i = 1; i < LIMITS.tellsPerDay; i++) tell(i);
		const seen = await s.look(call("tell_owner", { note: "Power is out for 85,000." }), call("mention_later", { note: "Power was out for 85,000." }));
		assert.match(seen[0]!.last, /You cannot write to them first before .*Keep it with mention_later/);
		assert.match(seen[1]!.last, /12 times in the last day, which is the most until \d\d:\d\d; keep it for when they write, with mention_later/);
		assert.match(seen[2]!.last, /Kept as/);
		// The oldest one leaves the window: one is free again.
		s.core.db.run("UPDATE bot_messages SET at = at - 86401 WHERE id = (SELECT MIN(id) FROM bot_messages)");
		assert.match((await s.look())[0]!.last, /You can write to them first 1 more time in these 24 hours/);
	} finally {
		await s.close();
	}
});

test("a bot is told which tools it does not have, and no longer once they are turned on", async () => {
	const s = await setup();
	try {
		const missing = (text: string) => /## What you do not have\n([^]*?)\n\n/.exec(text)?.[1] ?? "";
		assert.match(missing((await s.look())[0]!.system), /- Web & HTTP: web_fetch/);
		s.core.bots.update(s.id, { builtin: s.core.bots.access.checkBuiltin([{ name: "web", allowOutside: true }]) });
		const after = (await s.look())[0]!.system;
		assert.doesNotMatch(missing(after), /Web & HTTP/);
		assert.match(missing(after), /- Shell: /);
	} finally {
		await s.close();
	}
});

test("something with an end comes back a day before it, and does not run out unseen", async () => {
	const s = await setup();
	try {
		const near = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 5, `${a} is not ${b}`);
		const ends = now() + 3 * 86400;
		const o = s.make("Use the card", ends);
		near(o.review_at, ends - LAST_CALL_S);
		near(s.store.revise(s.id, null, o.id, { reviewAt: now() + 86400 }).review_at, now() + 86400);
		near(s.store.revise(s.id, null, o.id, { reviewAt: now() + 9 * 86400 }).review_at, ends - LAST_CALL_S);
		near(s.make("No end").review_at, now() + DEFAULT_REVIEW_S);
		near(s.make("Ends tonight", now() + 3600).review_at, now() + DEFAULT_REVIEW_S);
		// Looked at early, without a new time of its own: it is back for its last day all the same.
		s.core.db.run("UPDATE opportunities SET review_at = 1 WHERE id = ?", o.id);
		const [seen] = await s.look();
		assert.match(seen!.last, /back today because you chose this date[^]*Use the card/);
		assert.match(seen!.system, /Use the card[^]*Comes off your list by itself on /);
		near(s.store.opportunity(s.id, o.id)!.review_at, ends - LAST_CALL_S);
	} finally {
		await s.close();
	}
});
