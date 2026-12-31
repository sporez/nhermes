// Cards (src/core/cards.ts, src/tools/cards.ts): the handle on a result that can be a card, the `show` tool
// resolving it from the chat's transcript, the run going on after it, the card as a turn
// item live and in history, and the captions where cards are not drawn.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-durable";
import { cardableLine, cardableResult, cardFor, cardHandle, genericCardFor, findCardSource, narrowCardData } from "../../src/core/cards.ts";
import { AnswerText } from "../../src/core/answer.ts";
import type { SessionEvent } from "../../src/core/events.ts";
import type { EntryRecord } from "../../src/engine/engine.ts";
import { collect, fauxModels, mcpServerConfig, tempDir, testConfig, testCore } from "../helpers.ts";
import { FakeMcpServer } from "../mcp/server.ts";

const FAST = { connectBudgetMs: 2000, probeBudgetMs: 1500, probeGapMs: 0, pingTimeoutMs: 500, backoffBaseMs: 20, backoffCapMs: 80 };
const TOOLS = [
	{ name: "mac_calendar_list_events", description: "List calendar events", inputSchema: { type: "object", properties: {} } },
	{ name: "plain", description: "No structured data", inputSchema: { type: "object", properties: {} } },
	{ name: "broken", description: "Fails with data", inputSchema: { type: "object", properties: {} } },
	{ name: "lookup", description: "Structured data the app has no card for", inputSchema: { type: "object", properties: {} } },
	{ name: "pairs", description: "Structured data of a flat shape", inputSchema: { type: "object", properties: {} } },
	{ name: "mac_weather_get", description: "Weather", inputSchema: { type: "object", properties: {} } },
];
const EVENTS = { events: [{ id: "e1", title: "Dentist" }, { id: "e2", title: "Lunch" }, { id: "e3", title: "Run" }], total: 3 };

async function setup() {
	const t = await tempDir();
	const mcp = await FakeMcpServer.start(TOOLS);
	mcp.behavior.set("mac_calendar_list_events", { text: "3 events", structured: EVENTS });
	mcp.behavior.set("plain", { text: "just text" });
	mcp.behavior.set("lookup", { text: "51.4, -0.1", structured: { place: { latitude: 51.4, longitude: -0.1 } } });
	mcp.behavior.set("pairs", { text: "51.4, -0.1", structured: { latitude: 51.4, longitude: -0.1 } });
	mcp.behavior.set("mac_weather_get", { text: "Sunny", structured: { temperature: 21, conditions: "sunny" } });
	const { models, faux } = fauxModels();
	const config = testConfig(t.dir, [{ name: "main", default: true, instructions: "test", tools: ["mcp:cal"] }], { mcp: { servers: [mcpServerConfig("cal", mcp.url, { tools: { include: ["*"], exclude: [], readOnly: ["*"] } })] } });
	const core = await testCore(t.dir, { models, config, mcpTuning: FAST });
	await new Promise<void>((resolve) => {
		const check = () => (core.mcp.status().find((s) => s.name === "cal")?.state === "online" ? resolve() : undefined);
		check();
		core.mcp.onStateChanged(check);
	});
	return {
		core,
		faux,
		cleanup: async () => {
			await core.close();
			await mcp.stop();
			await t.cleanup();
		},
	};
}

const tool = (name: string, args: Parameters<typeof fauxToolCall>[1], id: string) => fauxToolCall(name, args, { id });
/** What a model sends when it has nothing to add after a card. */
const nothing = () => fauxAssistantMessage([]);
const ask = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });

async function run(s: Awaited<ReturnType<typeof setup>>, steps: ReturnType<typeof fauxAssistantMessage>[]) {
	const session = await s.core.sessions.create("main");
	const c = collect(s.core.hub, session.id);
	s.faux.setResponses(steps);
	await s.core.sessions.submit(session.id, "go");
	const done = (await c.until((e) => e.type === "run.finished", 10000)) as Extract<SessionEvent, { type: "run.finished" }>;
	return { session, events: c.events, done };
}

const resultText = (events: SessionEvent[], id: string) => (events.find((e) => e.type === "tool.finished" && e.callId === id) as Extract<SessionEvent, { type: "tool.finished" }> | undefined)?.resultText ?? "";

test("a kept, non-error structured result the app draws ends with its handle; one without structured data, with an error or that the app does not draw does not", async () => {
	const s = await setup();
	try {
		const r = await run(s, [ask(tool("mcp__cal__mac_calendar_list_events", {}, "call_a"), tool("mcp__cal__plain", {}, "call_b"), tool("mcp__cal__broken", {}, "call_c"), tool("mcp__cal__lookup", {}, "call_d"), tool("mcp__cal__pairs", {}, "call_e"), tool("mcp__cal__mac_weather_get", {}, "call_f")), fauxAssistantMessage([fauxText("ok")])]);
		assert.equal(resultText(r.events, "call_a"), `3 events\n\n(The owner can be shown this as a Calendar card: show {from: "${cardHandle("call_a")}"})`);
		assert.equal(cardHandle("call_a"), `c${createHash("sha256").update("call_a").digest("hex").slice(0, 5)}`);
		assert.equal(resultText(r.events, "call_b"), "just text");
		assert.doesNotMatch(resultText(r.events, "call_c"), /card/);
		assert.equal(resultText(r.events, "call_d"), "51.4, -0.1");
		assert.equal(resultText(r.events, "call_e"), `51.4, -0.1\n\n(The owner can be shown this as a Facts card: show {from: "${cardHandle("call_e")}"})`, "a flat result no dedicated card covers is a Facts card");
		assert.match(resultText(r.events, "call_f"), /as a Weather card: show \{from: "c[0-9a-f]{5}"\}\)$/);
	} finally {
		await s.cleanup();
	}
});

test("show puts a filtered card on screen; a model with nothing to add after it ends the run, and its reply is still the answer", async () => {
	const s = await setup();
	try {
		const handle = cardHandle("call_list");
		const r = await run(s, [
			ask(tool("mcp__cal__mac_calendar_list_events", {}, "call_list")),
			fauxAssistantMessage([fauxText("Two things today."), tool("show", { from: handle, only: ["e1", "e3"], caption: "Today: 2 events" }, "call_show")], { stopReason: "toolUse" }),
			nothing(),
		]);
		assert.equal(s.faux.state.callCount, 3, "the model is asked again after the card");
		assert.equal(r.done.status, "complete");
		assert.equal(resultText(r.events, "call_show"), "Shown to the owner as a card: Today: 2 events (Dentist, Run). They can see everything on it, so don't list or describe it again. Now carry on: finish anything left to do, then answer whatever else they asked. If you have already said everything, end here without a closing remark.");

		const data = { events: [{ id: "e1", title: "Dentist" }, { id: "e3", title: "Run" }], total: 3 };
		const card = { type: "card", id: "call_show", kind: "result", caption: "Today: 2 events", source: { item: "call_list", name: "mcp__cal__mac_calendar_list_events", args: {} }, data, filtered: true };
		// History.
		const { turns } = await s.core.sessions.turns(r.session.id);
		const items = turns.at(-1)!.items;
		assert.deepEqual(items.filter((i) => i.type === "card").map(({ at: _at, ...rest }) => rest), [card]);
		assert.ok(!items.some((i) => i.type === "tool" && i.name === "show"), "the show call is the card, not also a tool step");
		// Live: the same item, and no step for the show call before it.
		const live = r.events.filter((e) => (e.type === "item.started" || e.type === "item.finished") && e.item.id === "call_show");
		assert.deepEqual(live.map((e) => [e.type, e.type === "item.started" || e.type === "item.finished" ? e.item.type : ""]), [["item.started", "card"], ["item.finished", "card"]]);
		const finished = live.at(-1)!;
		assert.ok(finished.type === "item.finished" && finished.item.type === "card");
		const { at: _at, ...liveCard } = finished.item;
		assert.deepEqual(liveCard, card);
		// The run's text carries the caption where cards are not drawn.
		assert.equal(r.done.text, "Two things today.\n\n[Card: Today: 2 events]");
		// The text of the answer (job summaries, group chats) and the transcript rows do too.
		const conv = s.core.sessions.require(r.session.id).conversation_id;
		const entries = await s.core.engine.entries(conv);
		const answer = entries.findLast((e) => (e.model?.[0] as { role?: string } | undefined)?.role === "assistant");
		assert.equal(await s.core.sessions.answerText(conv, answer!.id as number), "Two things today.\n\n[Card: Today: 2 events]");
		assert.equal(r.done.answer, "Two things today.\n\n[Card: Today: 2 events]");
		assert.ok((await s.core.sessions.rows(r.session.id)).some((row) => row.role === "tool" && row.name === "show" && row.text === "[Card: Today: 2 events]"));
	} finally {
		await s.cleanup();
	}
});

test("the run goes on after a card shown on its own: more work, another card, and the reply below them", async () => {
	const s = await setup();
	try {
		const r = await run(s, [
			ask(tool("mcp__cal__mac_calendar_list_events", {}, "call_list")),
			ask(tool("show", { from: cardHandle("call_list"), caption: "Today" }, "call_first")),
			ask(tool("mcp__cal__mac_weather_get", {}, "call_weather")),
			ask(tool("show", { from: cardHandle("call_weather"), caption: "Weather" }, "call_second")),
			fauxAssistantMessage([fauxText("Take a coat to the dentist.")]),
		]);
		assert.equal(s.faux.state.callCount, 5);
		const { turns } = await s.core.sessions.turns(r.session.id);
		assert.deepEqual(turns.at(-1)!.items.map((i) => (i.type === "text" ? i.text : i.id)), ["call_list", "call_first", "call_weather", "call_second", "Take a coat to the dentist."]);
		assert.equal(r.done.text, "[Card: Today]\n\n[Card: Weather]\n\nTake a coat to the dentist.");
		// A notification says what came after the last step: the card shown then, and the words below it.
		assert.equal(r.done.answer, "[Card: Weather]\n\nTake a coat to the dentist.");
		const conv = s.core.sessions.require(r.session.id).conversation_id;
		const answer = (await s.core.engine.entries(conv)).findLast((e) => (e.model?.[0] as { role?: string } | undefined)?.role === "assistant")!;
		assert.equal(await s.core.sessions.answerText(conv, answer.id as number), r.done.answer);
	} finally {
		await s.cleanup();
	}
});

test("a scheduled task that shows a card and adds nothing still has a result", async () => {
	const s = await setup();
	try {
		const job = s.core.scheduler.create({ name: "Today", profile: "main", prompt: "What is on today?", schedule: "every 1h" });
		s.faux.setResponses([
			ask(tool("mcp__cal__mac_calendar_list_events", {}, "call_list")),
			fauxAssistantMessage([fauxText("Three things."), tool("show", { from: cardHandle("call_list"), caption: "Today: 3 events" }, "call_show")], { stopReason: "toolUse" }),
			nothing(),
		]);
		const run = await s.core.scheduler.waitRun((await s.core.scheduler.trigger(job.id)).id);
		assert.deepEqual([run.status, run.summary], ["ok", "Three things.\n\n[Card: Today: 3 events]"]);
	} finally {
		await s.cleanup();
	}
});

test("show without only keeps the whole result; a batch with other tools continues", async () => {
	const s = await setup();
	try {
		const r = await run(s, [
			ask(tool("mcp__cal__mac_calendar_list_events", {}, "call_list")),
			ask(tool("show", { from: cardHandle("call_list"), caption: "All" }, "call_show"), tool("mcp__cal__plain", {}, "call_plain")),
			fauxAssistantMessage([fauxText("Anything else?")]),
		]);
		assert.equal(s.faux.state.callCount, 3);
		const { turns } = await s.core.sessions.turns(r.session.id);
		const card = turns.at(-1)!.items.find((i) => i.type === "card");
		assert.ok(card?.type === "card" && card.kind === "result");
		assert.deepEqual(card.data, EVENTS);
		assert.equal(card.filtered, undefined, "a whole result is not marked filtered");
	} finally {
		await s.cleanup();
	}
});

test("show tells the model plainly when it cannot, and the failed call stays a visible tool step", async () => {
	const s = await setup();
	try {
		const r = await run(s, [
			ask(tool("mcp__cal__mac_calendar_list_events", {}, "call_list"), tool("mcp__cal__plain", {}, "call_plain")),
			ask(
				tool("show", { from: "cffff0", caption: "x" }, "s_unknown"),
				tool("show", { from: cardHandle("call_plain"), caption: "x" }, "s_nodata"),
				tool("show", { from: cardHandle("call_list"), only: ["zzz"], caption: "x" }, "s_nomatch"),
			),
			fauxAssistantMessage([fauxText("sorry")]),
		]);
		assert.match(resultText(r.events, "s_unknown"), /No result in this chat has the handle "cffff0"/);
		assert.match(resultText(r.events, "s_nodata"), /nothing to draw as a card/);
		assert.match(resultText(r.events, "s_nomatch"), /None of those ids are in the result\. It has: e1, e2, e3/);
		const { turns } = await s.core.sessions.turns(r.session.id);
		const items = turns.at(-1)!.items;
		assert.equal(items.filter((i) => i.type === "card").length, 0);
		assert.deepEqual(items.filter((i) => i.type === "tool" && i.name === "show").map((i) => i.type === "tool" && i.status), ["failed", "failed", "failed"]);
		// Live: a failed call is announced when it ends, as a tool step.
		const started = r.events.filter((e) => e.type === "item.started" && e.item.type === "tool" && e.item.name === "show");
		assert.equal(started.length, 3);
		assert.ok(r.events.indexOf(started[0]!) > r.events.findIndex((e) => e.type === "tool.finished" && e.callId === "call_plain"));
	} finally {
		await s.cleanup();
	}
});

test("narrowing keeps listed items in every list with ids, or in the data itself", () => {
	assert.deepEqual(narrowCardData([{ id: "a" }, { id: "b" }], ["b"]), [{ id: "b" }]);
	assert.deepEqual(narrowCardData({ one: [{ id: "a" }, { id: "b" }], two: [{ id: "b" }, { id: "c" }], note: [1, 2], n: 1 }, ["b"]), { one: [{ id: "b" }], two: [{ id: "b" }], note: [1, 2], n: 1 });
	assert.throws(() => narrowCardData({ one: [{ id: "a" }] }, ["x"]), /None of those ids/);
	assert.throws(() => narrowCardData({ n: 1 }, ["x"]), /no items with ids/);
});

test("two results in a chat with the same handle are refused", () => {
	const seen = new Map<string, string>();
	let pair: [string, string] | undefined;
	for (let i = 0; !pair; i++) {
		const h = cardHandle(`call_${i}`);
		const other = seen.get(h);
		if (other) pair = [other, `call_${i}`];
		else seen.set(h, `call_${i}`);
	}
	const result = (id: string) => ({ id: 1, model: [{ role: "toolResult", toolCallId: id, details: { structured: { items: [] } } }] }) as unknown as EntryRecord;
	assert.throws(() => findCardSource([result(pair[0]), result(pair[1])], cardHandle(pair[0])), /more than one result/);
	assert.equal(findCardSource([result(pair[0])], cardHandle(pair[0])).source.item, pair[0]);
});

test("a turn's answer is what was said and shown after its last step", () => {
	const text = (t: string) => ({ type: "text", text: t });
	const card = (caption: string, kind = "result") => ({ type: "card", caption, kind });
	const step = { type: "tool" };
	const of = (...items: Parameters<AnswerText["add"]>[0][]) => {
		const said = new AnswerText();
		for (const i of items) said.add(i);
		return said.answer;
	};
	assert.equal(of(text("Looking."), step, card("Today"), text("Both before noon.")), "[Card: Today]\n\nBoth before noon.", "a card shown before the last words belongs to them");
	assert.equal(of(text("Looking."), step, text("Two things."), card("Today")), "Two things.\n\n[Card: Today]", "and so do words before a card with nothing after it");
	assert.equal(of(text("Two things."), card("Today"), step), "Two things.\n\n[Card: Today]", "a last step with no word after it doesn't hide the reply");
	assert.equal(of(text("Two things."), card("Today"), step, text(" ")), "Two things.\n\n[Card: Today]", "a blank part is not a word");
	assert.equal(of(text("Looking."), step), "", "a working note is not an answer");
	assert.equal(of(text("One thing first."), card("Which?", "question"), text("Booked.")), "Booked.", "a question is a step");
	assert.equal(of(card("Signing in", "space"), text("You can watch.")), "You can watch.", "so is a live view");
	assert.equal(of(text("Half an ans"), { type: "error" }, text("The whole answer.")), "The whole answer.", "a failed try is not part of it");
	const said = new AnswerText();
	for (const i of [text("First."), card("One")]) said.add(i);
	said.nextTurn();
	assert.equal(said.answer, "", "an earlier turn's reply is not this one's answer");
	assert.equal(said.all, "First.\n\n[Card: One]");
});

// A tool that keeps structured data and offers it as a card, for the chats below.
const probe = defineTool({
	name: "probe",
	description: "returns a list",
	parameters: Type.Object({}),
	replay: "safe",
	execute: async (_args, api) => ({ output: [{ type: "text" as const, text: `one item\n\n${cardableLine(api.callId)}` }], details: { structured: { items: [{ id: "i1", title: "Milk" }] } } }),
});

test("a delegated profile's cards reach the caller with what they say", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const config = testConfig(dir, [
		{ name: "main", default: true, instructions: "main", tools: ["delegate"] },
		{ name: "ops", instructions: "ops", tools: ["probe"] },
	]);
	const core = await testCore(dir, { models, config, features: () => [{ groups: new Map([["probe", [probe]]]) }] });
	try {
		const s = await core.sessions.create("main");
		const c = collect(core.hub, s.id);
		faux.setResponses([
			fauxAssistantMessage([tool("delegate", { profile: "ops", task: "list it" }, "call_delegate")], { stopReason: "toolUse" }),
			ask(tool("probe", {}, "call_probe")), // ops
			// ops shows one card along the way (the call beside it keeps the run going), and one with its answer.
			fauxAssistantMessage([tool("show", { card: { kind: "list", title: "Turning points", items: [{ title: "Mar 14", detail: "A birthday gift" }] }, caption: "January to June" }, "call_built"), tool("probe", {}, "call_again")], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Here is the list."), tool("show", { from: cardHandle("call_probe"), caption: "Shopping: 1 item" }, "call_show")], { stopReason: "toolUse" }),
			nothing(), // ops, ends its run
			fauxAssistantMessage([fauxText("Ops showed it.")]),
		]);
		await core.sessions.submit(s.id, "ask ops");
		await c.until((e) => e.type === "run.finished", 10000);
		assert.match(resultText(c.events, "call_delegate"), /ops answered .*:\n\nHere is the list\.\n\n\[Card: January to June\]\nTurning points\n- Mar 14: A birthday gift\n\n\[Card: Shopping: 1 item\]\n```yaml\nitems:\n  - id: i1\n    title: Milk\n```$/s);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("the generic shape rule: a List needs a top-level array of objects that all have a string id and a title or name; Facts are a flat object of 1 to 30 short scalars", () => {
	const item = (o: Record<string, unknown> = {}) => ({ id: "a", title: "T", ...o });
	// List.
	assert.equal(genericCardFor({ items: [item()] }), "List");
	assert.equal(genericCardFor({ total: 2, tasks: [{ id: "a", name: "N" }, item()] }), "List");
	assert.equal(genericCardFor({ items: [item()], other: [item()] }), null, "two arrays are no list");
	assert.equal(genericCardFor({ items: [item()], meta: { a: { b: 1 } } }), "List", "other keys may hold anything");
	assert.equal(genericCardFor({ items: [] }), null, "an empty array is no list");
	assert.equal(genericCardFor({ items: [item(), { id: "b" }] }), null, "every element needs a title or name");
	assert.equal(genericCardFor({ items: [item({ id: 5 })] }), null, "ids are strings");
	assert.equal(genericCardFor({ items: [item(), "x"] }), null);
	assert.equal(genericCardFor([item()]), null, "a bare array is not an object holding one");
	// Facts.
	assert.equal(genericCardFor({ a: "x", b: 1.5, c: true, d: null }), "Facts");
	assert.equal(genericCardFor({ a: "x".repeat(200) }), "Facts");
	assert.equal(genericCardFor({ a: "x".repeat(201) }), null);
	assert.equal(genericCardFor({ a: Number.POSITIVE_INFINITY }), null);
	assert.equal(genericCardFor({ a: { b: 1 } }), null, "no nesting");
	assert.equal(genericCardFor({ a: ["x"] }), null);
	assert.equal(genericCardFor({}), null);
	assert.equal(genericCardFor({ a: null }), null, "nothing but nulls says nothing");
	assert.equal(genericCardFor(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i]))), "Facts");
	assert.equal(genericCardFor(Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`k${i}`, i]))), null);
	assert.equal(genericCardFor("text"), null);
	assert.equal(genericCardFor(null), null);
});

test("cardFor: a dedicated card by tool name (MCP by its own name on any server), else the shape's, else none", () => {
	assert.equal(cardFor("mcp__bridge__mac_reminders_list_reminders", { reminders: [{ id: "r1", title: "Milk" }], count: 1 }), "Reminders");
	assert.equal(cardFor("mcp__bridge__mac_reminders_list_reminders", { reminders: [], count: 0 }), null, "an empty listing has no card: the reply says there are none");
	assert.equal(cardFor("mcp__bridge__mac_weather_get", { location: { name: "x" }, alerts: [] }), "Weather", "an empty list in a tool that isn't a listing doesn't count");
	assert.equal(cardFor("mcp__bridge__mac_maps_travel_time", { a: [{}] }), "Travel time");
	assert.equal(cardFor("mcp__bridge__mac_bridge_status", {}), "MacBridge status");
	assert.equal(cardFor("schedule_list", { jobs: [{ id: "j1", name: "Brief" }] }), "Scheduled tasks");
	assert.equal(cardFor("schedule_list", { jobs: [] }), null);
	assert.equal(cardFor("schedule_history", { job: {}, runs: [] }), "Scheduled task");
	assert.equal(cardFor("web_fetch", { url: "https://example.com/", status: 200 }), "Page");
	assert.equal(cardFor("mcp__other__web_fetch", { url: "https://example.com/", status: 200 }), "Facts", "an MCP server's tool of that name is not the gateway's");
	assert.equal(cardFor("mcp__notes__list", { notes: [{ id: "1", title: "Milk" }] }), "List");
	assert.equal(cardFor("mcp__notes__list", { nested: { a: 1 } }), null);
	assert.equal(cardFor("mcp__bridge__mac_weather_get", undefined), null);
});

test("cardableResult keeps structured data up to 256 KB and adds the named handle line only for a result that is not an error and becomes a card", () => {
	const line = (card: string) => `(The owner can be shown this as a ${card} card: show {from: "${cardHandle("c1")}"})`;
	assert.deepEqual(cardableResult("c1", "mcp__s__mac_weather_get", { t: 1 }), { structured: { t: 1 }, line: line("Weather") });
	assert.deepEqual(cardableResult("c1", "mcp__s__mac_weather_get", { t: 1 }, true), { structured: { t: 1 } }, "never a handle on an error");
	assert.deepEqual(cardableResult("c1", "x", { a: { b: 1 } }), { structured: { a: { b: 1 } } }, "no card, no line");
	assert.deepEqual(cardableResult("c1", "x", undefined), {});
	assert.deepEqual(cardableResult("c1", "x", { big: "x".repeat(256 * 1024) }), {}, "over 256 KB is not kept");
	assert.equal(cardableLine("c1"), `(The owner can be shown this as a card: show {from: "${cardHandle("c1")}"})`);
	assert.equal(cardableLine("c1", "Page"), `(The owner can be shown this as a Page card, which shows its title, summary and picture, not what the page says: show {from: "${cardHandle("c1")}"})`, "a card that shows less than its name suggests says so");
});

const shown = async (s: Awaited<ReturnType<typeof setup>>, steps: ReturnType<typeof fauxAssistantMessage>[]) => {
	const r = await run(s, [...steps, nothing()]);
	const { turns } = await s.core.sessions.turns(r.session.id);
	return { ...r, items: turns.at(-1)!.items };
};
const showMsg = (card: unknown, id = "call_show", extra: Record<string, unknown> = {}) => fauxAssistantMessage([fauxText("Here."), tool("show", { card, caption: "A card", ...extra } as never, id)], { stopReason: "toolUse" });

test("show {card} builds a list, facts, links or weather card with no source, and the run goes on after it like after from", async () => {
	const s = await setup();
	try {
		const list = { kind: "list", title: "Packing", items: [{ title: "Passport", done: true }, { title: "Charger", detail: "USB-C", url: "https://example.com/c" }] };
		const r = await shown(s, [showMsg(list)]);
		assert.equal(s.faux.state.callCount, 2);
		assert.equal(resultText(r.events, "call_show"), "Shown to the owner as a card: A card (Passport, Charger). They can see everything on it, so don't list or describe it again. Now carry on: finish anything left to do, then answer whatever else they asked. If you have already said everything, end here without a closing remark.");
		const card = r.items.find((i) => i.type === "card")!;
		const { at: _at, ...rest } = card as typeof card & { at: number };
		assert.deepEqual(rest, { type: "card", id: "call_show", kind: "list", caption: "A card", data: { title: "Packing", items: [{ title: "Passport", done: true }, { title: "Charger", detail: "USB-C", url: "https://example.com/c" }] } });
		assert.ok(!("source" in card));
		assert.equal(r.done.text, "Here.\n\n[Card: A card]");

		const facts = await shown(s, [showMsg({ kind: "facts", title: "Server", subtitle: "main", rows: [{ label: "Disk", value: "42% used" }] })]);
		assert.deepEqual((facts.items.find((i) => i.type === "card") as { kind: string; data: unknown }).data, { title: "Server", subtitle: "main", rows: [{ label: "Disk", value: "42% used" }] });
		const links = await shown(s, [showMsg({ kind: "links", title: "Sources", items: [{ url: "https://example.com/a", title: "A", note: "first" }] })]);
		assert.equal((links.items.find((i) => i.type === "card") as { kind: string }).kind, "links");
		const weather = await shown(s, [showMsg({ kind: "weather", place: "Lisbon", timeZone: "Europe/Lisbon", units: { temperature: "°C" }, daily: [{ date: "2026-10-28", condition: "Clear", high: 20, low: 14, sunrise: "2026-10-28T07:31" }] })]);
		const w = weather.items.find((i) => i.type === "card") as { kind: string; data: unknown };
		assert.deepEqual([w.kind, w.data], ["weather", { place: "Lisbon", timeZone: "Europe/Lisbon", units: { temperature: "°C" }, daily: [{ date: "2026-10-28", condition: "Clear", high: 20, low: 14, sunrise: "2026-10-28T07:31:00+00:00" }] }]);
	} finally {
		await s.cleanup();
	}
});

test("show {card} keeps an email whole, with its line breaks, and refuses one it would have to cut", async () => {
	const s = await setup();
	try {
		const email = { kind: "email", to: ["  Dana   Whitcomb <dana@example.com> ", ""], cc: [], subject: " Re:  Site visit ", body: "\r\nHi Dana,  \r\n\r\n\r\n\r\nThursday works.\n\nSam\n", reply: true };
		const r = await shown(s, [showMsg(email)]);
		const card = r.items.find((i) => i.type === "card") as { kind: string; data: unknown };
		assert.deepEqual([card.kind, card.data], ["email", { to: ["Dana Whitcomb <dana@example.com>"], subject: "Re: Site visit", body: "Hi Dana,\n\nThursday works.\n\nSam", reply: true }]);

		const long = "word ".repeat(1000).trim();
		const whole = await shown(s, [showMsg({ kind: "email", subject: "Long", body: long, reply: false })]);
		assert.deepEqual((whole.items.find((i) => i.type === "card") as { data: unknown }).data, { subject: "Long", body: long }, "5,000 characters stay as they are");

		const refused = async (card: Record<string, unknown>) => {
			const r = await shown(s, [showMsg({ kind: "email", subject: "Hi", body: "Hello", ...card }), fauxAssistantMessage([fauxText("ok")])]);
			assert.ok(!r.items.some((i) => i.type === "card"), "no card");
			return resultText(r.events, "call_show");
		};
		assert.match(await refused({ subject: "  " }), /subject needs some text/);
		assert.match(await refused({ subject: "s".repeat(201) }), /over 200 characters/);
		assert.match(await refused({ body: "\n \n" }), /body needs some text/);
		assert.match(await refused({ body: "b".repeat(20_001) }), /over 20000 characters/);
		assert.match(await refused({ to: Array.from({ length: 21 }, (_, i) => `p${i}@example.com`) }), /at most 20 people in to/);
		assert.match(await refused({ cc: [`${"a@example.com, ".repeat(20)}`] }), /one name or address in each/);
	} finally {
		await s.cleanup();
	}
});

test("show {card} cuts over-long text and refuses wrong shapes, non-http addresses, too many items and a card that is also a handle", async () => {
	const s = await setup();
	try {
		const cut = await shown(s, [showMsg({ kind: "list", title: "t".repeat(300), items: [{ title: "i".repeat(300), detail: "d".repeat(900) }] })]);
		const data = (cut.items.find((i) => i.type === "card") as unknown as { data: { title: string; items: { title: string; detail: string }[] } }).data;
		assert.deepEqual([data.title.length, data.items[0]!.title.length, data.items[0]!.detail.length], [200, 200, 500]);

		const refused = async (args: Record<string, unknown>) => {
			const r = await shown(s, [fauxAssistantMessage([tool("show", { caption: "c", ...args } as never, "call_bad")], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("ok")])]);
			assert.ok(!r.items.some((i) => i.type === "card"), "no card");
			const done = r.events.find((e) => e.type === "tool.finished" && e.callId === "call_bad") as Extract<SessionEvent, { type: "tool.finished" }>;
			assert.equal(done.isError, true);
			return done.resultText;
		};
		assert.match(await refused({ card: { kind: "list", title: "x", items: [{ title: "a", url: "ftp://example.com" }] } }), /http or https/);
		assert.match(await refused({ card: { kind: "links", title: "x", items: [{ url: "javascript:alert(1)", title: "a" }] } }), /http or https/);
		assert.match(await refused({ card: { kind: "list", title: "x", items: Array.from({ length: 51 }, (_, i) => ({ title: `i${i}` })) } }), /at most 50 items/);
		assert.match(await refused({ card: { kind: "facts", title: "x", rows: Array.from({ length: 31 }, (_, i) => ({ label: `l${i}`, value: "v" })) } }), /at most 30 rows/);
		assert.match(await refused({ card: { kind: "links", title: "x", items: Array.from({ length: 13 }, () => ({ url: "https://example.com", title: "a" })) } }), /at most 12 items/);
		assert.match(await refused({ card: { kind: "list", title: "x", items: [] } }), /at least one|items/);
		assert.match(await refused({ card: { kind: "list", title: "  ", items: [{ title: "a" }] } }), /title needs some text/);
		assert.match(await refused({ card: { kind: "table", title: "x" } }), /./);
		assert.match(await refused({}), /exactly one of from/);
		assert.match(await refused({ from: "cabcde", card: { kind: "list", title: "x", items: [{ title: "a" }] } }), /exactly one of from/);
		assert.match(await refused({ card: { kind: "list", title: "x", items: [{ title: "a" }] }, only: ["a"] }), /only goes with from/);
	} finally {
		await s.cleanup();
	}
});

test("a built list or links card that repeats a result offered as a card is refused with its handle; a few shared titles, a result with no card, or one before the owner's last message is not", async () => {
	const s = await setup();
	try {
		const same = { kind: "list", title: "Today", items: [{ title: "dentist" }, { title: "Lunch" }, { title: "Run" }] };
		const r = await shown(s, [ask(tool("mcp__cal__mac_calendar_list_events", {}, "call_ev")), showMsg(same), fauxAssistantMessage([fauxText("done")])]);
		const done = r.events.find((e) => e.type === "tool.finished" && e.callId === "call_show") as Extract<SessionEvent, { type: "tool.finished" }>;
		assert.equal(done.isError, true);
		assert.match(done.resultText, new RegExp(`Show it with from: "${cardHandle("call_ev")}" instead\\.`));
		assert.ok(!r.items.some((i) => i.type === "card"));

		// Two of four is half: refused. One of three: allowed.
		const half = { kind: "links", title: "x", items: [{ url: "https://example.com/1", title: "Dentist" }, { url: "https://example.com/2", title: "Run" }, { url: "https://example.com/3", title: "Other" }, { url: "https://example.com/4", title: "More" }] };
		const refusedHalf = await shown(s, [ask(tool("mcp__cal__mac_calendar_list_events", {}, "call_ev2")), showMsg(half), fauxAssistantMessage([fauxText("done")])]);
		assert.equal((refusedHalf.events.find((e) => e.type === "tool.finished" && e.callId === "call_show") as Extract<SessionEvent, { type: "tool.finished" }>).isError, true);
		const fine = await shown(s, [ask(tool("mcp__cal__mac_calendar_list_events", {}, "call_ev3")), showMsg({ kind: "list", title: "x", items: [{ title: "Dentist" }, { title: "A" }, { title: "B" }] }, "call_ok")]);
		assert.ok(fine.items.some((i) => i.type === "card"), "one shared title is not a repeat");

		// A result the app has no card for offers no handle, so building from it is the way.
		const mixed = await shown(s, [ask(tool("mcp__cal__lookup", {}, "call_lk")), showMsg({ kind: "list", title: "x", items: [{ title: "latitude" }, { title: "longitude" }] }, "call_ok2")]);
		assert.ok(mixed.items.some((i) => i.type === "card"));

		// Results before the owner's last message do not count.
		const session = await s.core.sessions.create("main");
		const c = collect(s.core.hub, session.id);
		s.faux.setResponses([ask(tool("mcp__cal__mac_calendar_list_events", {}, "call_old")), fauxAssistantMessage([fauxText("Three events.")])]);
		await s.core.sessions.submit(session.id, "first");
		await c.until((e) => e.type === "run.finished", 10000);
		s.faux.setResponses([showMsg(same, "call_late"), nothing()]);
		await s.core.sessions.submit(session.id, "second");
		await c.until((e) => e.type === "turn.finished" && c.events.filter((x) => x.type === "turn.finished").length === 2, 10000);
		const { turns } = await s.core.sessions.turns(session.id);
		assert.ok(turns.at(-1)!.items.some((i) => i.type === "card"), "the earlier turn's result is not offered now");
	} finally {
		await s.cleanup();
	}
});

test("show {card} takes a chart and an html card; the html reaches the owner cleaned, and the description teaches the ladder and the theme variables", async () => {
	const s = await setup();
	try {
		const chart = { kind: "chart", title: "Sales", type: "line", x: { kind: "date" }, series: [{ name: "2026", points: [{ x: "2026-01-01", y: 1 }, { x: "2026-02-01", y: 3 }] }] };
		const c = await shown(s, [showMsg(chart)]);
		const item = c.items.find((i) => i.type === "card") as unknown as { kind: string; data: { type: string; y: unknown } };
		assert.deepEqual([item.kind, item.data.type, item.data.y], ["chart", "line", {}]);
		const h = await shown(s, [showMsg({ kind: "html", html: '<script>x()</script><div onclick="y()" style="color:var(--nh-text)">Hi</div>' })]);
		const html = h.items.find((i) => i.type === "card") as unknown as { kind: string; data: { html: string } };
		assert.deepEqual([html.kind, html.data.html], ["html", '<div style="color:var(--nh-text)">Hi</div>']);
		const bad = await shown(s, [fauxAssistantMessage([tool("show", { card: { kind: "html", html: "<script>x()</script>" }, caption: "c" } as never, "call_bad")], { stopReason: "toolUse" }), fauxAssistantMessage([fauxText("ok")])]);
		assert.ok(!bad.items.some((i) => i.type === "card"));
		assert.match(resultText(bad.events, "call_bad"), /Nothing is left/);

		const { cardsFeature } = await import("../../src/tools/cards.ts");
		const description = (cardsFeature({} as never).always![0] as unknown as { description: string }).description;
		for (const needle of ["prefer", "weather", "chart", "html last", "--nh-canvas", "--nh-surface", "--nh-text", "--nh-secondary", "--nh-accent", "--nh-stroke", "never rebuild"]) assert.match(description.toLowerCase(), new RegExp(needle.toLowerCase().replace(/-/g, "\\-")), needle);
	} finally {
		await s.cleanup();
	}
});
