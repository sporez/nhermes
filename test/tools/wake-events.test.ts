// wake_me with `on` (src/tools/wake.ts, wake-watch.ts): a profile woken in its chat when an MCP server reports an event,
// without the model asking again and again; what it is told, and why it was woken when no event came; restarts, Stop,
// and the profile losing the server.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { NOT_THE_OWNER } from "../../src/agent/extensions.ts";
import type { Core } from "../../src/app.ts";
import type { Config } from "../../src/config.ts";
import type { SessionEvent } from "../../src/core/events.ts";
import type { McpEventSource } from "../../src/mcp/event-source.ts";
import type { EventsResult } from "../../src/mcp/events.ts";
import { watchEvents } from "../../src/tools/wake-watch.ts";
import { collect, fauxModels, mcpServerConfig, tempDir, testConfig, testCore } from "../helpers.ts";
import { FakeMcpServer } from "../mcp/server.ts";

const FAST = { connectBudgetMs: 2000, probeBudgetMs: 1500, probeGapMs: 0, pingTimeoutMs: 500, backoffBaseMs: 20, backoffCapMs: 80 };
const TYPES = [
	{ name: "thread.done", description: "A thread's turn ended.", inputSchema: { type: "object", properties: { threads: { type: "array" } } } },
	{ name: "thread.stuck", description: "A thread waits for a person.", inputSchema: { type: "object" } },
];

async function until(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.fail(`timed out waiting for ${what}`);
}

const eventsKnown = (core: Core) => until(() => core.mcp.snapshot("work")?.events.length === 2 && core.mcp.statusOf(core.config.mcp.servers[0]!).state === "online", "the server's events");

function configFor(dir: string, url: string): Config {
	return testConfig(dir, [{ name: "main", default: true, instructions: "test", tools: ["schedule", "mcp:work"] }, { name: "other", instructions: "test", tools: ["schedule"] }], { mcp: { servers: [mcpServerConfig("work", url)] } });
}

async function setup(opts: { wakeClock?: () => number } = {}) {
	const { dir, cleanup } = await tempDir();
	const server = await FakeMcpServer.start([{ name: "send" }]);
	server.eventTypes = TYPES;
	const { models, faux } = fauxModels();
	const config = configFor(dir, server.url);
	const core = await testCore(dir, { models, config, mcpTuning: FAST, wakePollMs: 20, ...opts });
	await eventsKnown(core);
	return { dir, server, faux, config, core, cleanup: async () => (await core.close(), await server.stop(), await cleanup()) };
}

const wakeMe = (args: Record<string, unknown>) => fauxAssistantMessage([fauxToolCall("wake_me", args as never)], { stopReason: "toolUse" });
const say = (text: string) => fauxAssistantMessage([fauxText(text)]);
const isWake = (e: SessionEvent) => e.type === "run.started" && e.prompt.startsWith("[Wake-up you set at");
const results = (events: SessionEvent[]) => events.flatMap((e) => (e.type === "tool.finished" && e.name === "wake_me" ? [e] : []));

/** A chat whose profile set a wake-up and went idle. */
async function waiting(s: Awaited<ReturnType<typeof setup>>, args: Record<string, unknown>, then: string) {
	const chat = await s.core.sessions.create("main");
	const c = collect(s.core.hub, chat.id);
	s.faux.setResponses([wakeMe(args), say("Waiting."), say(then)]);
	await s.core.sessions.submit(chat.id, "start the work and tell me when it is done");
	await c.until((e) => e.type === "run.finished", 10000);
	return { chat, c };
}

/** What the model was given as the chat's last message. */
async function lastUserText(core: Core, id: string): Promise<string> {
	return (await core.sessions.rows(id)).filter((r) => r.role === "user").at(-1)!.text;
}

test("a profile is woken when the server reports its event, with what was sent, and the model is not asked in between", async () => {
	const s = await setup();
	try {
		const { chat, c } = await waiting(s, { on: { server: "work", events: ["thread.done", "thread.stuck"], args: { threads: ["t1"] } }, note: "Read thread t1 and tell the owner." }, "It is done.");
		const [set] = results(c.events);
		assert.ok(set && !set.isError);
		assert.match(set.resultText, /thread\.done or thread\.stuck from work, at .* at the latest/);
		const [w] = s.core.wakeUps.list(chat.id);
		assert.deepEqual(w?.on, { server: "work", events: ["thread.done", "thread.stuck"] });
		assert.ok(w && Math.abs(w.at - w.setAt - 2 * 3600_000) < 1000, "two hours at the latest when no time is given");

		const calls = s.faux.state.callCount;
		s.server.report("thread.done", { thread: "another" });
		const asked = s.server.polls.length;
		await until(() => s.server.polls.length > asked + 6, "more polls");
		assert.equal(s.faux.state.callCount, calls, "waiting costs no model call");
		assert.equal(c.events.some(isWake), false, "another thread's event is not this one's");

		s.server.report("thread.done", { thread: "t1", outcome: "completed" });
		await c.until(isWake, 10000);
		await s.core.engine.waitForIdle(s.core.sessions.require(chat.id).conversation_id);
		const { turns } = await s.core.sessions.turns(chat.id);
		assert.equal(turns.length, 2);
		assert.deepEqual(turns[1]!.user?.content, [{ type: "text", text: "Read thread t1 and tell the owner." }], "the chat shows the note alone");
		assert.deepEqual(turns[1]!.user?.from?.kind === "wake" && turns[1]!.user.from.server, "work");
		const text = await lastUserText(s.core, chat.id);
		assert.ok(text.includes('thread.done at 2026-12-24T12:00:00.000Z {"thread":"t1","outcome":"completed"}'), text);
		assert.ok(NOT_THE_OWNER.test(text), "what a server sent is never taken for the owner's words");
		assert.deepEqual(s.core.wakeUps.list(chat.id), []);
		const after = s.server.polls.length;
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(s.server.polls.length, after, "nobody asks once it fired");
	} finally {
		await s.cleanup();
	}
});

test("the time given is the latest: the profile is told the event has not come", async () => {
	// The clock wake_me reads runs 9.7 seconds behind, so "10s" falls in 0.3 seconds.
	const s = await setup({ wakeClock: () => Date.now() - 9_700 });
	try {
		const { chat, c } = await waiting(s, { in: "10s", on: { server: "work", events: ["thread.done"] }, note: "Look at it." }, "Still going.");
		await c.until(isWake, 10000);
		await s.core.engine.waitForIdle(s.core.sessions.require(chat.id).conversation_id);
		assert.match(await lastUserText(s.core, chat.id), /Its time came and the MCP server "work" had not reported thread\.done\. Check where things stand/);
		const { turns } = await s.core.sessions.turns(chat.id);
		assert.equal(turns[1]!.user?.from?.kind === "wake" && turns[1]!.user.from.server, undefined);
	} finally {
		await s.cleanup();
	}
});

test("a server that forgot its events wakes the profile to look for itself", async () => {
	const s = await setup();
	try {
		const { chat, c } = await waiting(s, { on: { server: "work", events: ["thread.done"] }, note: "Look at it." }, "It had finished.");
		s.server.forgetEvents();
		await c.until(isWake, 10000);
		await s.core.engine.waitForIdle(s.core.sessions.require(chat.id).conversation_id);
		assert.match(await lastUserText(s.core, chat.id), /lost some of its events .* thread\.done may have happened unseen/);
	} finally {
		await s.cleanup();
	}
});

test("an event that comes while the server cannot be reached, or while the gateway is down, still wakes the profile", async () => {
	const s = await setup();
	try {
		const { chat, c } = await waiting(s, { on: { server: "work", events: ["thread.done"], args: { threads: ["t1"] } }, note: "Read t1." }, "Read it.");
		await s.server.stop();
		await new Promise((r) => setTimeout(r, 100));
		assert.equal(c.events.some(isWake), false, "a server that is away is waited for");
		await s.core.close();

		s.server.report("thread.done", { thread: "t1" });
		await s.server.listen();
		const b = fauxModels();
		b.faux.setResponses([say("Read it.")]);
		const core = await testCore(s.dir, { models: b.models, config: s.config, mcpTuning: FAST, wakePollMs: 20 });
		try {
			await until(() => b.faux.state.callCount === 1, "the wake-up");
			await core.engine.waitForIdle(core.sessions.require(chat.id).conversation_id);
			assert.match(await lastUserText(core, chat.id), /reported what you were waiting for.*"thread":"t1"/);
			const { turns } = await core.sessions.turns(chat.id);
			assert.equal(turns.length, 2, "woken once");
		} finally {
			await core.close();
		}
	} finally {
		await s.server.stop();
		await s.cleanup().catch(() => undefined);
	}
});

test("Stop and the owner's Cancel end the waiting; so does taking the server away from the profile, which is told", async () => {
	const s = await setup();
	try {
		const on = { server: "work", events: ["thread.done"] };
		const a = await waiting(s, { on, note: "a" }, "never");
		await s.core.sessions.interrupt(a.chat.id);
		await until(() => s.core.wakeUps.list(a.chat.id).length === 0, "Stop");
		const b = await waiting(s, { on, note: "b" }, "never");
		assert.equal(await s.core.wakeUps.cancel(b.chat.id, s.core.wakeUps.list(b.chat.id)[0]!.id), true);
		await until(() => s.core.wakeUps.list(b.chat.id).length === 0, "Cancel");
		s.server.report("thread.done");
		await new Promise((r) => setTimeout(r, 100));
		assert.equal([...a.c.events, ...b.c.events].some(isWake), false);

		const d = await waiting(s, { on, note: "d" }, "Told the owner.");
		s.core.config.mcp.servers[0]!.enabled = false;
		await d.c.until(isWake, 10000);
		await s.core.engine.waitForIdle(s.core.sessions.require(d.chat.id).conversation_id);
		assert.match(await lastUserText(s.core, d.chat.id), /ended early: .*gone or turned off/);
	} finally {
		await s.cleanup();
	}
});

test("what cannot be waited for is refused with what the profile can do about it, and nothing is set", async () => {
	const s = await setup();
	try {
		const refusal = async (profile: string, on: Record<string, unknown>) => {
			const chat = await s.core.sessions.create(profile);
			const c = collect(s.core.hub, chat.id);
			s.faux.setResponses([wakeMe({ on, note: "x" }), say("ok")]);
			await s.core.sessions.submit(chat.id, "go");
			await c.until((e) => e.type === "run.finished", 10000);
			assert.deepEqual(s.core.wakeUps.list(chat.id), []);
			const [r] = results(c.events);
			assert.ok(r?.isError);
			return r.resultText;
		};
		assert.match(await refusal("other", { server: "work", events: ["thread.done"] }), /you have no MCP server named "work"/);
		assert.match(await refusal("main", { server: "nope", events: ["thread.done"] }), /you have no MCP server named "nope"/);
		assert.match(await refusal("main", { server: "work", events: ["thread.gone"] }), /does not report "thread\.gone"; it reports thread\.done, thread\.stuck/);
		assert.match(await refusal("main", { server: "work", events: ["thread.stuck"], args: { nonsense: 1 } }), /Unknown argument nonsense.*Nothing was set/);
		const asked = s.server.polls.length;
		assert.match(await refusal("main", { server: "work", events: ["thread.done"], args: { thread: ["t1"] } }), /takes no argument named thread\. Its arguments: .*"threads"/, "a server that ignores a misspelt argument would report everyone's events");
		assert.equal(s.server.polls.length, asked);
		await s.server.stop();
		assert.match(await refusal("main", { server: "work", events: ["thread.done"] }), /could not be asked for thread\.done.*Nothing was set/);
	} finally {
		await s.cleanup();
	}
});

test("a profile that can wait is told in its instructions which events a server reports", async () => {
	const s = await setup();
	try {
		const part = s.core.deps.promptParts.at(-1)!;
		const chat = await s.core.sessions.create("main");
		const prompt = String(await part(s.core.profiles.require("main"), chat.id));
		assert.match(prompt, /use wake_me with `on`:\n {2}- thread\.done: "A thread's turn ended\." \(args: threads\)\n {2}- thread\.stuck: "A thread waits for a person\."/);
		const profile = { ...s.core.profiles.require("main"), toolGroups: ["mcp:work"] };
		assert.ok(!String(await part(profile, chat.id)).includes("wake_me"), "not one without wake_me");
	} finally {
		await s.cleanup();
	}
});

test("a server that cannot be reached is asked less and less often, and the last word on it is kept", async () => {
	const asked: number[] = [];
	const down: EventsResult = { ok: false, gone: false, message: "down" };
	const source: McpEventSource = { types: () => [], poll: async () => (asked.push(performance.now()), down) };
	const started = Date.now();
	const woke = await watchEvents({ server: "work", events: ["e"], args: {}, cursors: { e: "1" } }, started + 300, { source, allowed: () => true, now: Date.now, pollMs: 10 }, undefined);
	assert.deepEqual(woke, { by: "time", unreachable: "down" });
	assert.ok(asked.length >= 4 && asked.length <= 7, `asked ${asked.length} times`);
	const ctl = new AbortController();
	ctl.abort(new Error("stopped"));
	await assert.rejects(watchEvents({ server: "work", events: ["e"], args: {}, cursors: {} }, started + 60_000, { source, allowed: () => true, now: Date.now, pollMs: 10 }, ctl.signal), /stopped/);
});
