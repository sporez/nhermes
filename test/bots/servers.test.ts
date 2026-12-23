// MCP servers a bot may look things up in (src/bots/servers.ts): off until the owner turns one on for that bot, only the
// tools marked read-only, checked again at every call, never a secret sent out, an outside server only when the owner
// agreed; what a server said is evidence only when it really said it; and an offline server fails no look.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type AssistantMessage, type FauxProviderHandle, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-durable";
import type { Core } from "../../src/app.ts";
import type { McpServerConfig } from "../../src/config.ts";
import { parseAhead, parseServers } from "../../src/bots/store.ts";
import { registerSecret } from "../../src/log.ts";
import { fauxModels, mcpServerConfig, tempDir, testConfig, testCore } from "../helpers.ts";
import { FakeMcpServer } from "../mcp/server.ts";

const TUNING = { connectBudgetMs: 2000, probeBudgetMs: 300, probeGapMs: 0, pingTimeoutMs: 300, backoffBaseMs: 20, backoffCapMs: 80 };
const TOOLS = [
	{ name: "list_events", description: "New listings and price changes" },
	{ name: "get_dossier", description: "Everything about one listing" },
	{ name: "dismiss", description: "Dismisses a listing" },
];
const reply = (text: string) => fauxAssistantMessage([fauxText(text)]);
const call = (name: string, args: JsonObject = {}) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

async function setup(extra: Partial<McpServerConfig> = {}, more: McpServerConfig[] = []) {
	const t = await tempDir();
	const mcp = await FakeMcpServer.start(TOOLS);
	const { models, faux } = fauxModels();
	const listings = mcpServerConfig("listings", mcp.url, { description: "The wagons they are looking at", tools: { include: ["*"], exclude: [], readOnly: ["list_*", "get_*"] }, ...extra });
	const config = testConfig(t.dir, undefined, { mcp: { servers: [listings, ...more] } });
	const core = await testCore(t.dir, { models, config, mcpTuning: TUNING, botTickMs: 0 });
	await new Promise<void>((resolve) => {
		const check = () => (core.mcp.status().find((s) => s.name === "listings")?.state === "online" && core.toolGroups.get("mcp:listings")?.length ? resolve() : undefined);
		core.mcp.onStateChanged(check);
		core.mcp.onToolsChanged(check);
		check();
	});
	return { core, faux, mcp, close: async () => (await core.close(), await mcp.stop(), await t.cleanup()) };
}

/** The MCP tools a bot's looks are offered. */
async function offered(core: Core, id: string): Promise<string[]> {
	const { tools } = await core.engine.agentModel(core.sessions.require(core.bots.store.get(id)!.work_session!).conversation_id);
	return tools.filter((t) => t.startsWith("mcp__") || t === "tool_search");
}

/** The owner changes the server's settings (as a save of config.yaml does). */
function edit(core: Core, change: Partial<McpServerConfig> | null) {
	const servers = core.config.mcp.servers;
	const i = servers.findIndex((c) => c.name === "listings");
	if (change) servers[i] = { ...servers[i]!, ...change };
	else servers.splice(i, 1);
	core.mcp.apply();
	core.mcpTools.republish();
}

type Seen = { prompt: string; last: string };
/** One look, whose model calls are `steps`; what each was offered and told. */
async function look(core: Core, faux: FauxProviderHandle, id: string, steps: (AssistantMessage | ((last: string) => AssistantMessage | Promise<AssistantMessage>))[]): Promise<Seen[]> {
	const seen: Seen[] = [];
	faux.setResponses(
		[...steps, reply("Done."), reply("Done.")].map((s) => async (context: { messages: unknown[] }) => {
			const messages = context.messages as { role: string; content: string | { text?: string }[] }[];
			const text = (m: (typeof messages)[number] | undefined) => (typeof m?.content === "string" ? m.content : (m?.content ?? []).map((b) => b.text ?? "").join("\n"));
			const last = text(messages.findLast((m) => m.role !== "system"));
			seen.push({ prompt: JSON.stringify(messages), last });
			return typeof s === "function" ? s(last) : s;
		}) as never,
	);
	core.bots.reflectNow(id);
	await core.bots.idle();
	return seen;
}

/** A bot with something due, so a look has a reason to run. */
function makeBot(core: Core): string {
	const id = core.bots.create({ profile: "main", name: "Pip" }).row.id;
	core.bots.store.create(id, null, { title: "Pick a wagon", description: "", relevance: "", nextAction: "", priority: "low", evidence: [], reviewAt: 1 });
	return id;
}
const due = (core: Core) => core.db.run("UPDATE opportunities SET review_at = 1");
/** A time as a bot writes it. */
const localTime = (core: Core) => (at: number) => new Date(at * 1000).toLocaleString("sv-SE", { timeZone: core.config.timezone }).replace(" ", "T").slice(0, 16);

test("a bot reads a server only once the owner turns it on for it, and only what is marked read-only", async () => {
	const { core, faux, mcp, close } = await setup();
	try {
		mcp.behavior.set("list_events", { text: '{"events":[{"id":7,"vehicle":"2024 wagon","new_price":27400}]}', structured: { events: [{ id: 7 }] } });
		const bot = makeBot(core);
		const [choice] = await core.bots.servers.choices();
		assert.deepEqual([choice?.name, choice?.outside, choice?.toolCount, choice?.readable.map((t) => t.name)], ["listings", false, 3, ["list_events", "get_dossier"]]);

		let seen = await look(core, faux, bot, [call("mcp__listings__list_events")]);
		assert.deepEqual(await offered(core, bot), [], "off by default");
		assert.doesNotMatch(seen[0]!.prompt, /Servers you can look things up in/);
		assert.equal(mcp.calls.length, 0);

		core.bots.update(bot, { servers: await core.bots.servers.check([{ name: "listings" }]) });
		due(core);
		seen = await look(core, faux, bot, [
			call("mcp__listings__list_events"),
			call("mcp__listings__dismiss"),
			call("add_opportunity", { title: "It dropped", evidence: [{ ref: "mcp:listings", quote: "the seller is desperate" }] }),
			call("add_opportunity", { title: "It dropped", evidence: [{ ref: "mcp:listings", quote: '"new_price":27400' }] }),
		]);
		assert.deepEqual(await offered(core, bot), ["mcp__listings__list_events", "mcp__listings__get_dossier"]);
		assert.match(seen[0]!.prompt, /- listings: .*The wagons they are looking at/);
		assert.match(seen[1]!.last, /27400/);
		assert.doesNotMatch(seen[1]!.last, /can be shown/, "a bot has no show tool");
		assert.deepEqual(mcp.calls.map((c) => c.name), ["list_events"], "the tool that changes something was never sent");
		assert.match(seen[3]!.last, /did not say that/);
		const item = core.bots.store.opportunities(bot, "open").find((o) => o.title === "It dropped");
		const [proof] = JSON.parse(item!.evidence) as { ref: string; title: string; quote: string; sessionId?: string }[];
		assert.deepEqual([proof!.ref.startsWith("mcp:listings#"), proof!.title, proof!.quote, proof!.sessionId], [true, "listings", '"new_price":27400', undefined]);
		assert.deepEqual(JSON.parse(core.bots.store.cycles(bot, { limit: 1 })[0]!.servers), ["listings"]);
		// Another bot of the same profile has nothing of it, and neither does the profile.
		assert.equal(core.bots.servers.has(core.bots.require(makeBot(core))), false);
	} finally {
		await close();
	}
});

test("every call is checked again: chosen tools, a mark or server taken away mid-look, a secret in the arguments", async () => {
	const { core, faux, mcp, close } = await setup();
	try {
		registerSecret("garage-door-9931");
		const bot = makeBot(core);
		core.bots.update(bot, { servers: await core.bots.servers.check([{ name: "listings", tools: ["get_dossier"] }]) });
		const work = async () => core.sessions.require(core.bots.store.get(bot)!.work_session!);
		const seen = await look(core, faux, bot, [
			call("mcp__listings__list_events"),
			call("mcp__listings__get_dossier", { note: "the code is garage-door-9931" }),
			call("mcp__listings__get_dossier", { id: "7" }),
			() => {
				edit(core, { tools: { include: ["*"], exclude: [], readOnly: ["list_*"] } });
				return call("mcp__listings__get_dossier", { id: "8" });
			},
		]);
		assert.deepEqual(await offered(core, bot), ["mcp__listings__get_dossier"]);
		assert.match(seen[2]!.last, /would send a password, key or other secret/);
		assert.deepEqual(mcp.calls.map((c) => [c.name, c.args]), [["get_dossier", { id: "7" }]]);
		assert.match(seen[4]!.last, /not one the owner lets you read with/);
		assert.match((await core.bots.refuse(await work(), "mcp__listings__list_events", {}))!, /not one the owner lets you/, "read-only, but not chosen");
		assert.match((await core.bots.refuse(await work(), "tool_search", {}))!, /not one of your tools/);

		edit(core, { tools: { include: ["*"], exclude: [], readOnly: ["*"] } });
		assert.equal(core.bots.view(bot).servers[0]!.problem, null);
		edit(core, { url: "http://127.0.0.1:9/mcp" });
		assert.match(core.bots.view(bot).servers[0]!.problem!, /address changed/);
		assert.match((await core.bots.refuse(await work(), "mcp__listings__get_dossier", {}))!, /not one the owner lets you/);
		edit(core, null);
		assert.match(core.bots.view(bot).servers[0]!.problem!, /no longer on the gateway/);
		// It stays in the settings, and saving them again is no error.
		assert.equal((await core.bots.servers.check([{ name: "listings", tools: null }], [{ name: "listings", tools: null, at: "x" }])).length, 1);
	} finally {
		await close();
	}
});

test("turning a server on: an outside one needs the owner's word, one with nothing to read is refused", async () => {
	const { core, close } = await setup({}, [mcpServerConfig("search", "https://198.51.100.7/mcp", { enabled: false })]);
	try {
		const check = (s: unknown) => core.bots.servers.check(s as never);
		core.toolGroups.set("mcp:search", []);
		await assert.rejects(check([{ name: "search" }]), /marked read-only/);
		await assert.rejects(check([{ name: "nope" }]), /no MCP server named/);
		await assert.rejects(check([{ name: "listings", tools: ["dismiss"] }]), /not a read-only tool/);
		await assert.rejects(check([{ name: "listings", tools: [] }]), /at least one tool/);
		assert.equal((await core.bots.servers.choices()).find((c) => c.name === "search")?.outside, true);
		// With something to read, the question comes first. The other server's tools stand in: an outside one cannot be reached here.
		core.config.mcp.servers.find((c) => c.name === "listings")!.url = "https://198.51.100.7/mcp";
		await assert.rejects(check([{ name: "listings" }]), /leaves your machines/);
		assert.equal((await check([{ name: "listings", allowOutside: true }]))[0]!.at, "198.51.100.7");
	} finally {
		await close();
	}
});

test("a server that is offline fails its call and not the look; one found with tool_search stays within what is allowed", async () => {
	const { core, faux, mcp, close } = await setup({ exposure: "deferred" });
	try {
		const bot = makeBot(core);
		core.bots.update(bot, { servers: await core.bots.servers.check([{ name: "listings", tools: ["get_dossier"] }]) });
		let seen = await look(core, faux, bot, [call("tool_search", { query: "listing events dismiss dossier" })]);
		assert.deepEqual((await offered(core, bot)).sort(), ["mcp__listings__get_dossier", "tool_search"]);
		assert.match(seen[1]!.last, /get_dossier/);
		assert.doesNotMatch(seen[1]!.last, /mcp__listings__(dismiss|list_events)/);
		await mcp.stop();
		due(core);
		seen = await look(core, faux, bot, [call("mcp__listings__get_dossier", { id: "7" })]);
		assert.match(seen[1]!.last, /dropped|offline/);
		assert.equal(core.bots.store.cycles(bot, { limit: 1 })[0]!.status, "ok");
	} finally {
		await close();
	}
});

test("a bot with a server looks every time, sets itself looks, and may rest; one without still costs nothing when nothing is new", async () => {
	const { core, faux, close } = await setup();
	try {
		const [idle, bot] = [core.bots.create({ profile: "main", name: "Quiet" }).row.id, core.bots.create({ profile: "main", name: "Pip" }).row.id];
		core.bots.update(bot, { servers: await core.bots.servers.check([{ name: "listings" }]) });
		assert.ok(core.bots.require(bot).next_run_at! <= Date.now() / 1000, "a server just turned on is looked into at once");
		const local = localTime(core);
		const now = Date.now() / 1000;
		/** The heartbeat finds these bots due; answers what each model call was told last. */
		const beat = async (answer: (step: number) => AssistantMessage) => {
			const told: string[] = [];
			faux.setResponses(Array.from({ length: 12 }, () => (context: { messages: unknown[] }) => (told.push(JSON.stringify(context.messages)), answer(told.length - 1))) as never);
			core.db.run("UPDATE bots SET next_run_at = ? WHERE id IN (?, ?)", told.length + core.bots.store.cycles(bot, { limit: 50 }).length + 1, bot, idle);
			for (let i = 0; i < 2; i++) (await core.bots.tick(), await core.bots.idle());
			return told;
		};
		const cycles = (id: string) => core.bots.store.cycles(id, { limit: 50 }).length;

		await beat((step) => {
			if (step === 0) return call("look_again", { when: local(now + 60), reason: "too soon" });
			if (step === 1) return call("look_again", { when: local(now + 30 * 3600), reason: "too long", rest: true });
			if (step === 2) return call("look_again", { when: local(now + 5 * 86400), reason: "The sale ends." });
			if (step === 3) return call("look_again", { when: local(now + 8 * 3600), reason: "Nothing moves before then.", rest: true });
			return reply("Resting.");
		});
		assert.deepEqual([cycles(bot), cycles(idle)], [1, 0]);
		assert.deepEqual(core.bots.view(bot).ahead?.reason, "Nothing moves before then.");
		assert.match(core.bots.view(bot).statusText, /^Resting until \d\d:\d\d: Nothing moves/);
		const next = core.bots.require(bot).next_run_at!;
		assert.ok(next > now + 3000 && next < now + 4000, "it still checks for new messages at its interval");

		assert.equal((await beat(() => reply("?"))).length, 0, "resting: a check without a look");
		core.db.run("UPDATE bots SET ahead = replace(ahead, ?, '1') WHERE id = ?", String(JSON.parse(core.bots.require(bot).ahead)[0].at), bot);
		let told = await beat(() => fauxAssistantMessage([], { stopReason: "error", errorMessage: "boom" }));
		assert.match(told[0]!, /You set yourself this look/);
		told = await beat(() => reply("Looked."));
		assert.match(told[0]!, /You set yourself this look.*Nothing moves before then/, "a look that failed is told again");
		assert.deepEqual(JSON.parse(core.bots.require(bot).ahead).map((a: { reason: string }) => a.reason), ["The sale ends."]);
		told = await beat(() => reply("Looked."));
		assert.equal(told.length, 1, "no longer resting: it looks although nothing is new");
		assert.doesNotMatch(told[0]!, /You set yourself this look/);
		assert.equal(cycles(idle), 0);
	} finally {
		await close();
	}
});

test("a rest ends when the bot takes it back or the owner turns on another server, and the next look is told of that server once", async () => {
	const second = await FakeMcpServer.start([{ name: "list_reminders", description: "What they wrote down" }]);
	const { core, faux, close } = await setup({}, [mcpServerConfig("reminders", second.url, { tools: { include: ["*"], exclude: [], readOnly: ["list_*"] } })]);
	try {
		await new Promise<void>((resolve) => {
			const check = () => (core.toolGroups.get("mcp:reminders")?.length ? resolve() : undefined);
			core.mcp.onToolsChanged(check);
			check();
		});
		const local = localTime(core);
		const now = Date.now() / 1000;
		const [tonight, later] = [local(now + 8 * 3600), local(now + 5 * 86400)];
		const bot = core.bots.create({ profile: "main", name: "Pip" }).row.id;
		const give = async (...names: string[]) => core.bots.update(bot, { servers: await core.bots.servers.check(names.map((name) => ({ name })), parseServers(core.bots.require(bot))) });
		const ahead = () => parseAhead(core.bots.require(bot)).map((a) => [a.reason, a.rest]);
		const rest = () => call("look_again", { when: tonight, reason: "Quiet until tonight.", rest: true });
		const NEW = "Servers the owner just turned on for you";
		/** What the heartbeat's look, if there is one, was told first. */
		const beat = async (...steps: AssistantMessage[]): Promise<string | undefined> => {
			const told: string[] = [];
			faux.setResponses([...steps, reply("Done.")].map((s) => (context: { messages: unknown[] }) => (told.push(JSON.stringify(context.messages)), s)) as never);
			await core.bots.tick();
			await core.bots.idle();
			return told[0];
		};
		const atItsInterval = () => core.db.run("UPDATE bots SET next_run_at = next_run_at - 3600 WHERE id = ?", bot);

		await give("listings");
		assert.match((await beat(call("look_again", { when: later, reason: "The sale ends." }), rest()))!, new RegExp(`${NEW}\\\\n- listings`));
		assert.deepEqual(ahead(), [["Quiet until tonight.", true], ["The sale ends.", false]]);
		atItsInterval();
		assert.equal(await beat(), undefined, "resting");

		const seen = await look(core, faux, bot, [call("cancel_look", { when: local(now + 3 * 3600) }), call("cancel_look", { when: tonight })]);
		assert.doesNotMatch(seen[0]!.prompt, new RegExp(NEW), "told once");
		assert.match(seen[1]!.last, /no look set at that time/);
		assert.match(seen[2]!.last, /Taken back\. Your own looks: .*The sale ends\.$/m);
		assert.deepEqual(ahead(), [["The sale ends.", false]]);
		assert.doesNotMatch(core.bots.view(bot).statusText, /Resting/);
		atItsInterval();
		assert.ok(await beat(rest()), "no longer resting: it looks although nothing is new");

		await give("listings");
		assert.deepEqual(ahead()[0], ["Quiet until tonight.", true], "saving the same servers changes nothing");
		await give("listings", "reminders");
		assert.deepEqual(ahead(), [["Quiet until tonight.", false], ["The sale ends.", false]], "what it set stays, without the rest");
		assert.ok(core.bots.require(bot).next_run_at! <= Date.now() / 1000);
		assert.match((await beat(fauxAssistantMessage([], { stopReason: "error", errorMessage: "boom" })))!, new RegExp(`${NEW}\\\\n- reminders`), "only the new one");
		core.db.run("UPDATE bots SET next_run_at = 1 WHERE id = ?", bot);
		assert.match((await beat())!, new RegExp(NEW), "a look that failed is told again");

		// Turned on while a look is going, which then chooses to rest: that look knew nothing of it, so another follows at once.
		await give("listings");
		await look(core, faux, bot, [async () => (await give("listings", "reminders"), rest())] as never);
		assert.deepEqual(ahead()[0], ["Quiet until tonight.", true]);
		assert.ok(core.bots.require(bot).next_run_at! <= Date.now() / 1000);
		assert.match((await beat())!, new RegExp(`${NEW}\\\\n- reminders`));
		assert.ok(core.bots.require(bot).next_run_at! > Date.now() / 1000 + 3000, "and then at its interval again");
		const usual = core.bots.require(bot).next_run_at!;
		core.bots.lookAgain(bot, { at: now + 1200, reason: "Back in stock?", rest: false });
		assert.equal(core.bots.require(bot).next_run_at, now + 1200);
		core.bots.cancelLook(bot, now + 1200);
		assert.ok(Math.abs(core.bots.require(bot).next_run_at! - usual) < 1, "without it, its next look is when it was");
		assert.ok(!("since" in core.bots.view(bot).servers[0]!) && parseServers(core.bots.require(bot)).every((g) => g.since === undefined));
	} finally {
		await close();
		await second.stop();
	}
});
