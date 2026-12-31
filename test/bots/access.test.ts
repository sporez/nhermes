// What a bot may change (src/bots/access.ts): nothing until the owner lets it; then only with the servers and tool groups
// whose own switch is on, in its chat, and in its background looks only when that is on too. A wake-up it set in its chat
// is the chat. What is let through meets the approvals every profile has, asked in the bot's chat.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AssistantMessage, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-durable";
import type { Core } from "../../src/app.ts";
import { changes, canRead } from "../../src/core/classify.ts";
import { collect, fauxModels, mcpServerConfig, tempDir, testConfig, testCore } from "../helpers.ts";
import { FakeMcpServer } from "../mcp/server.ts";

const TUNING = { connectBudgetMs: 2000, probeBudgetMs: 300, probeGapMs: 0, pingTimeoutMs: 300, backoffBaseMs: 20, backoffCapMs: 80 };
const reply = (text: string) => fauxAssistantMessage([fauxText(text)]);
const call = (name: string, args: JsonObject = {}) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const START = "mcp__threads__start_thread";
const LIST = "mcp__threads__list_threads";

type Msg = { role: string; content: string | { text?: string }[] };
const textOf = (m: Msg | undefined) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((b) => b.text ?? "").join("\n"));

async function setup() {
	const t = await tempDir();
	const mcp = await FakeMcpServer.start([{ name: "list_threads", description: "What is going on" }, { name: "start_thread", description: "Starts work" }]);
	mcp.eventTypes = [{ name: "thread.done", description: "A thread finished", inputSchema: { type: "object" } }];
	const { models, faux } = fauxModels();
	const config = testConfig(t.dir, undefined, { mcp: { servers: [mcpServerConfig("threads", mcp.url, { tools: { include: ["*"], exclude: [], readOnly: ["list_*"] } })] } });
	const core = await testCore(t.dir, { models, config, mcpTuning: TUNING, botTickMs: 0, wakePollMs: 10 });
	await new Promise<void>((resolve) => {
		const check = () => (core.toolGroups.get("mcp:threads")?.length && core.mcp.snapshot("threads")?.events.length ? resolve() : undefined);
		core.mcp.onToolsChanged(check);
		core.mcp.onStateChanged(check);
		check();
	});
	const id = core.bots.create({ profile: "main", name: "Dev", role: "Developer", focus: "Keep the builds green" }).row.id;
	const chat = (await core.bots.ensureChat(id)).id;
	/** What each model call was sent last, whichever of the bot's conversations it is in. */
	const seen: string[] = [];
	const prompts: string[] = [];
	const answer = (...steps: AssistantMessage[]) => {
		seen.length = prompts.length = 0;
		faux.setResponses([...steps, reply("Done."), reply("Done.")].map((s) => (cx: { messages: unknown[] }) => (seen.push(textOf((cx.messages as Msg[]).findLast((m) => m.role !== "system"))), prompts.push(JSON.stringify(cx.messages)), s)) as never);
	};
	const say = async (...steps: AssistantMessage[]) => {
		answer(...steps);
		const ev = collect(core.hub, chat);
		await core.sessions.submit(chat, "Please start on the build");
		await ev.until((e) => e.type === "run.finished");
		ev.off();
		return seen.slice(1);
	};
	const look = async (...steps: AssistantMessage[]) => {
		answer(...steps);
		core.bots.reflectNow(id);
		await core.bots.idle();
		return seen.slice(1);
	};
	const give = async (o: { write?: boolean; server?: boolean; background?: boolean }) =>
		core.bots.update(id, { canWrite: o.write, backgroundWrite: o.background, servers: await core.bots.servers.check([{ name: "threads", write: o.server }]) });
	return { core, faux, mcp, id, chat, seen, prompts, answer, say, look, give, close: async () => (await core.close(), await mcp.stop(), await t.cleanup()) };
}
/** Answers every request in a chat, and counts them. */
function answering(core: Core, sessionId: string, choice: "once" | "deny") {
	const asked: string[] = [];
	const off = core.hub.subscribe(sessionId, (_sid, e) => {
		if (e.type !== "approval.requested") return;
		assert.deepEqual(e.request.choices, ["once", "deny"], "nothing is allowed for the rest of a chat that never ends");
		asked.push(e.request.toolName);
		queueMicrotask(() => core.approvals.answer(e.request.requestId, choice));
	});
	return { asked, off };
}

test("three switches: the bot's, the server's, and the one for its own looks", async () => {
	const s = await setup();
	try {
		const { asked } = answering(s.core, s.chat, "once");
		const started = () => s.mcp.calls.filter((c) => c.name === "start_thread").length;
		await s.give({});
		assert.match((await s.say(call(START), call(LIST)))[0]!, /only read with this|tool_unavailable|not available|not found/i, "it only reads");
		await s.give({ write: true });
		assert.match((await s.core.bots.refuse(s.core.sessions.require(s.chat), START, {}))!, /lets you only read with this/, "the server's own switch is off");
		await s.give({ server: true });
		s.core.bots.update(s.id, { canWrite: false });
		assert.match((await s.core.bots.refuse(s.core.sessions.require(s.chat), START, {}))!, /lets you only read with this/, "the bot's switch is off");
		assert.deepEqual([started(), asked.length], [0, 0], "nothing went out and nobody was asked");

		await s.give({ write: true, server: true });
		await s.say(call(START));
		assert.deepEqual([started(), asked], [1, [START]], "in its chat, as any profile's change: Smart without a reviewer asks");
		assert.match(s.prompts[0]!, /You can make changes, with what is marked/);

		await s.look(call(START));
		assert.equal(started(), 1, "never in a look of its own");
		assert.match(s.prompts[0]!, /In a look of your own you only read/);
		const work = s.core.sessions.require(s.core.bots.store.get(s.id)!.work_session!);
		assert.match((await s.core.engine.agentModel(work.conversation_id)).tools.join(), new RegExp(LIST));
		assert.doesNotMatch((await s.core.engine.agentModel(work.conversation_id)).tools.join(), new RegExp(START));

		await s.give({ write: true, server: true, background: true });
		await s.look(call(START));
		assert.deepEqual([started(), asked], [2, [START, START]], "until the owner turns that on; its card is in the bot's chat");
	} finally {
		await s.close();
	}
});

test("a denied change is not made; a bot is Smart whatever its profile is, unless the owner says otherwise for its chat", async () => {
	const s = await setup();
	try {
		await s.give({ write: true, server: true });
		assert.equal(s.core.profiles.get("main")!.approvals.mode, "yolo");
		const { asked, off } = answering(s.core, s.chat, "deny");
		assert.match((await s.say(call(START)))[0]!, /not approved|did not approve|denied/i);
		assert.deepEqual([s.mcp.calls.length, asked.length], [0, 1]);
		off();
		s.core.sessions.setMode(s.chat, "yolo");
		await s.say(call(START));
		assert.equal(s.mcp.calls.length, 1, "nobody is asked in YOLO");
		const me = s.core.sessions.profileOf(s.core.sessions.require(s.chat).conversation_id)!;
		assert.deepEqual([me.name, me.displayName, me.description, me.toolGroups], ["main", "Dev", "Developer. Keep the builds green", ["mcp:threads"]]);
	} finally {
		await s.close();
	}
});

test("a wake-up for a server's event is the chat going on: it may change things there, as often in a row as the owner lets it", async () => {
	const s = await setup();
	try {
		await s.give({ write: true, server: true });
		s.core.bots.update(s.id, { wakeLimit: 1 });
		s.core.sessions.setMode(s.chat, "yolo");
		const wait = () => call("wake_me", { on: { server: "threads", events: ["thread.done"] }, note: "Start the next one." });
		await s.say(wait());
		assert.match(s.prompts[0]!, /thread\.done/, "it is told what it can wait for");
		assert.equal(s.core.wakeUps.list(s.chat).length, 1);
		const ev = collect(s.core.hub, s.chat);
		s.answer(call(START), wait());
		s.mcp.report("thread.done", {});
		await ev.until((e) => e.type === "run.finished");
		ev.off();
		assert.deepEqual(s.mcp.calls.map((c) => c.name), ["start_thread"]);
		assert.match(s.seen.at(-1)!, /woken 1 times in a row/);
		assert.equal(s.core.wakeUps.list(s.chat).length, 0);
	} finally {
		await s.close();
	}
});

test("a bot without Scheduled Tasks is not told that it cannot be woken in its chat", async () => {
	const s = await setup();
	try {
		await s.say(reply("On it."));
		const { tools } = await s.core.engine.agentModel(s.core.sessions.require(s.chat).conversation_id);
		assert.ok(tools.includes("wake_me") && tools.includes("wake_cancel"));
		const missing = /## What you do not have(.*?)## /.exec(s.prompts[0]!)?.[1] ?? "";
		assert.match(missing, /- Scheduled Tasks: .*schedule_list/);
		assert.match(missing, /A tool you were given works/);
		assert.doesNotMatch(missing, /wake_/);
	} finally {
		await s.close();
	}
});

test("a bot says it is replying from the start of an answer to its end, also when nobody has its chat open", async () => {
	const s = await setup();
	try {
		const said: boolean[] = [];
		s.core.hub.onGlobal((e) => {
			if (e.type === "bot.changed" && e.botId === s.id) said.push(s.core.bots.view(s.id).replying);
		});
		await s.say(call(LIST));
		assert.equal(said[0], true);
		assert.equal(said.at(-1), false);
		assert.equal(s.core.bots.view(s.id).replying, false);
	} finally {
		await s.close();
	}
});

test("the gateway's own tools are switches like the servers: off, to read, to change", async () => {
	const s = await setup();
	try {
		const { access } = s.core.bots;
		const chat = s.core.sessions.require(s.chat);
		const may = (tool: string, args: JsonObject) => s.core.bots.refuse(chat, tool, args);
		assert.match((await may("bash", { command: "uptime" }))!, /not turned it on/);
		assert.throws(() => access.checkBuiltin([{ name: "shell" }]), /reads your chats/);
		assert.throws(() => access.checkBuiltin([{ name: "mcp:threads" }]), /no built-in tools named/);
		s.core.bots.update(s.id, { builtin: access.checkBuiltin([{ name: "shell", allowOutside: true }, { name: "files" }, { name: "delegate" }, { name: "memory" }]) });
		assert.equal(await may("bash", { command: "uptime" }), undefined);
		for (const [tool, args] of [["bash", { command: "mkdir build" }], ["bash", { command: "uptime; touch x" }], ["write", { path: "a", content: "b" }], ["delegate", { profile: "ops", task: "do it" }], ["remember", { text: "x" }]] as const)
			assert.match((await may(tool, args as JsonObject))!, /lets you only read/, `${tool} ${JSON.stringify(args)}`);
		s.core.bots.update(s.id, { canWrite: true, builtin: access.checkBuiltin([{ name: "shell", write: true }], [{ name: "shell" }]) });
		assert.equal(await may("bash", { command: "mkdir build" }), undefined);
		assert.match((await may("write", { path: "a", content: "b" }))!, /not turned it on/);
		await s.say(call("bash", { command: "echo from the workspace" }));
		assert.match(s.seen.at(-1)!, /from the workspace/);
		assert.match(s.prompts[0]!, /Ground rules/, "with the gateway's own tools come the ground rules");
	} finally {
		await s.close();
	}
});

test("with Memory a bot reads the profile's memories, and only the chats the owner lets it read, by whichever tool", async () => {
	const s = await setup();
	try {
		const { core } = s;
		const chatWith = async (profile: string, text: string, context = true) => {
			const row = await core.sessions.create(profile, { context });
			s.faux.setResponses([reply("Noted.")]);
			const ev = collect(core.hub, row.id);
			await core.sessions.submit(row.id, text);
			await ev.until((e) => e.type === "run.finished");
			ev.off();
			return row.id;
		};
		const mine = await chatWith("main", "The giraffe is in the garden");
		const off = await chatWith("main", "The zebra is a secret", false);
		const ops = await chatWith("ops", "The walrus runs the servers");
		core.memory.add(core.profiles.require("main"), { body: "Likes otters" });
		core.bots.update(s.id, { builtin: core.bots.access.checkBuiltin([{ name: "memory" }]) });
		const search = async (query: string) => (await s.say(call("chat_search", { query })))[0]!;
		const read = async (id: string) => (await s.say(call("chat_read", { id })))[0]!;

		assert.match((await s.say(call("recall", { query: "otters" })))[0]!, /Likes otters/);
		assert.match(await search("giraffe"), new RegExp(mine));
		assert.match(await read(mine), /Owner: The giraffe is in the garden\n\nMain: Noted\./, "what the profile said is not the bot's own words");
		assert.match(await search("zebra"), /No earlier chats match/, "memory is off in that chat");
		assert.match(await read(off), /No chat/);
		assert.match(await search("walrus"), /No earlier chats match/);

		core.bots.update(s.id, { sources: [{ kind: "chats", profiles: ["ops"] }] });
		assert.match(await search("walrus"), new RegExp(ops), "a chat the owner picked, though another profile's");
		assert.match(await search("giraffe"), /No earlier chats match/, "and no longer its own profile's");
		assert.match(await read(mine), /No chat/);
	} finally {
		await s.close();
	}
});

/** What a bot that may only read gets from each of the gateway's tool groups. A new tool goes here on purpose, or not at all. */
const READS = {
	files: ["read"],
	shell: ["bash"],
	delegate: [],
	memory: ["recall", "memory_list", "chat_search", "chat_read"],
	skills: ["skill"],
	self: ["self_info", "self_models", "nhermes_docs"],
	gateway: ["gateway_software"],
	schedule: ["schedule_list", "schedule_history", "wake_me", "wake_cancel"],
	notify: [],
	web: ["web_fetch", "http_request"],
	browser: ["browser_open", "browser_snapshot", "browser_scroll", "browser_back", "browser_wait", "browser_screenshot", "browser_tabs"],
	spaces: ["browser_open", "browser_snapshot", "browser_scroll", "browser_back", "browser_wait", "browser_screenshot", "browser_tabs", "space_list", "desktop_screenshot", "desktop_windows", "desktop_accessibility"],
};

test("with every tool group on, to read only, a bot can read with each and change nothing with any", async () => {
	const s = await setup();
	try {
		const { access } = s.core.bots;
		const choices = access.choices();
		assert.deepEqual(Object.fromEntries(choices.map((c) => [c.name, c.readable])), READS);
		s.core.bots.update(s.id, { builtin: access.checkBuiltin(choices.map((c) => ({ name: c.name, allowOutside: true }))) });
		await s.core.sessions.followProfile(s.chat);
		const bot = s.core.bots.store.get(s.id)!;
		const offered = (await s.core.engine.agentModel(s.core.sessions.require(s.chat).conversation_id)).tools;
		const reads = new Set(Object.values(READS).flat());
		for (const where of ["chat", "look"] as const) {
			for (const tool of new Set(choices.flatMap((c) => c.writable).filter((t) => !reads.has(t)))) {
				assert.match(JSON.stringify(access.check(bot, where, tool, {})), /lets you only read/, `${tool} in its ${where}`);
				assert.ok(!offered.includes(tool), `${tool} is not even offered`);
			}
			// Tools that can do both, by what the call does.
			for (const [tool, args, ok] of [
				["bash", { command: "ls -la && cat notes.txt" }, true],
				["bash", { command: "ls -la && touch notes.txt" }, false],
				["http_request", { method: "GET", url: "https://api.example.com/weather" }, true],
				["http_request", { method: "GET", url: "https://api.example.com/weather", headers: { "X-API-KEY": "{{secret:WEATHER_API_KEY}}" } }, true],
				["http_request", { method: "DELETE", url: "https://api.example.com/weather" }, false],
				["gateway_software", { action: "status" }, true],
				["gateway_software", { action: "update" }, false],
			] as [string, JsonObject, boolean][])
				assert.equal("refused" in access.check(bot, where, tool, args), !ok, `${tool} ${JSON.stringify(args)} in its ${where}`);
		}
	} finally {
		await s.close();
	}
});

test("changes allowed in spaces are not allowed in the profile's own browser, nor the other way round", async () => {
	const s = await setup();
	try {
		const { access } = s.core.bots;
		const allowed = (on: { name: string; write?: boolean }[]) => {
			s.core.bots.update(s.id, { canWrite: true, builtin: access.checkBuiltin(on.map((g) => ({ ...g, allowOutside: true }))) });
			const bot = s.core.bots.store.get(s.id)!;
			return (["browser_click", "request_secret"] as const).map((tool) => [{}, { space: "s-0001" }].map((args) => !("refused" in access.check(bot, "chat", tool, args))));
		};
		const here = [false, true];
		assert.deepEqual(allowed([{ name: "browser" }, { name: "spaces", write: true }]), [here, here]);
		const own = [true, false];
		assert.deepEqual(allowed([{ name: "browser", write: true }, { name: "spaces" }]), [own, own]);
		// With Spaces alone the call goes on to the tool, which refuses this machine's and says to name a space.
		assert.deepEqual(allowed([{ name: "spaces", write: true }]), [[true, true], [true, true]]);
		assert.deepEqual(allowed([{ name: "spaces" }]), [[false, false], [false, false]]);
	} finally {
		await s.close();
	}
});

test("a bot that still has the retired desktop saved does without it and can be edited", async () => {
	const s = await setup();
	try {
		s.core.bots.update(s.id, { builtin: [{ name: "desktop", write: true }, { name: "spaces", write: false }] });
		const bot = s.core.bots.store.get(s.id)!;
		assert.deepEqual(s.core.bots.access.groupNames(bot, true), ["spaces"]);
		assert.ok("refused" in s.core.bots.access.check(bot, "chat", "desktop_click", { space: "s-0001" }));
	} finally {
		await s.close();
	}
});

test("what counts as a change", () => {
	const mcpReadOnly = (n: string) => n === LIST;
	assert.deepEqual([LIST, START, "tool_search", "read", "write", "delegate", "remember", "wake_me"].map((n) => changes(n, {}, { mcpReadOnly })), [false, true, false, false, true, true, true, false]);
	assert.equal(changes("bash", { command: "ls -la | head" }), false);
	assert.equal(changes("gateway_reload", {}), true);
	assert.deepEqual(["bash", "write", "web_fetch"].map((n) => canRead(n)), [true, false, true]);
});
