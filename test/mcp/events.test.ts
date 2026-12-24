// What an MCP server reports as it happens (src/mcp/events.ts): finding out which events a server has beside its tools,
// asking for new ones with the headers the extension requires, the owner's patterns covering events, and a server
// without events or that goes away.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanEventTypes, cleanPoll, EVENT_LIMITS } from "../../src/mcp/events.ts";
import { exposedEvents } from "../../src/mcp/event-source.ts";
import { McpServers } from "../../src/mcp/servers.ts";
import { registerSecret } from "../../src/log.ts";
import { AppDb } from "../../src/store/db.ts";
import { mcpServerConfig } from "../helpers.ts";
import { FakeMcpServer } from "./server.ts";
import { reach } from "./wait.ts";

const TUNING = { connectBudgetMs: 2000, probeBudgetMs: 1500, probeGapMs: 0, pingTimeoutMs: 500, backoffBaseMs: 20, backoffCapMs: 80 };
const TYPES = [
	{ name: "job.done", description: "A job ended.", inputSchema: { type: "object", properties: { jobs: { type: "array" } } } },
	{ name: "job.stuck", description: "A job waits for someone." },
	{ name: "push.only", delivery: ["push"] },
];

/** Resolves once the server's known events have changed. */
const eventsChange = (servers: McpServers) => new Promise<void>((resolve) => {
	const off = servers.onToolsChanged(() => {
		if (servers.snapshot("jobs")!.events.length === 0) return;
		off();
		resolve();
	});
});

async function connected(fake: FakeMcpServer, extra: Parameters<typeof mcpServerConfig>[2] = {}) {
	const db = new AppDb(":memory:");
	const config = mcpServerConfig("jobs", fake.url, extra);
	const servers = new McpServers({ db, servers: () => [config], version: "test", tuning: TUNING });
	const known = fake.eventTypes ? eventsChange(servers) : Promise.resolve();
	servers.start();
	await reach(servers, "jobs", "online");
	await known;
	return { db, config, servers, close: async () => (await servers.close(), await fake.stop()) };
}

test("a server's events are found beside its tools, and new ones are handed over from a position on", async () => {
	const fake = await FakeMcpServer.start([{ name: "start" }], { token: "k" });
	fake.eventTypes = TYPES;
	process.env.TEST_JOBS_KEY = "k";
	const s = await connected(fake, { headers: { Authorization: "Bearer {{secret:TEST_JOBS_KEY}}" } });
	try {
		assert.equal(s.servers.snapshot("jobs")!.protocolVersion, "2025-11-25", "tools stay on the revision the server answered");
		assert.deepEqual(s.servers.snapshot("jobs")!.events.map((e) => e.name), ["job.done", "job.stuck"], "an event that cannot be polled is left out");
		const reopened = new McpServers({ db: s.db, servers: () => [s.config], version: "test" });
		assert.equal(reopened.snapshot("jobs")!.events.length, 2, "known again after a restart, before the server answers");

		fake.nextPollMs = 30_000;
		fake.report("job.done", { job: "a", when: "before" });
		const start = await s.servers.pollEvents("jobs", "job.done", { jobs: ["a"] }, null);
		assert.ok(start.ok && start.poll.events.length === 0, "a first poll starts from now");
		assert.equal(start.ok && start.poll.nextPollMs, undefined, "the owner's own server is asked as often as a wait needs");
		fake.report("job.done", { job: "b" });
		fake.report("job.stuck", { job: "a" });
		fake.report("job.done", { job: "a" });
		const next = await s.servers.pollEvents("jobs", "job.done", { jobs: ["a"] }, start.ok ? start.poll.cursor : null);
		assert.deepEqual(next.ok && next.poll.events.map((e) => [e.name, e.data]), [["job.done", '{"job":"a"}']]);
		assert.equal(next.ok && next.poll.truncated, false);
		fake.forgetEvents();
		const lost = await s.servers.pollEvents("jobs", "job.done", { jobs: ["a"] }, next.ok ? next.poll.cursor : null);
		assert.equal(lost.ok && lost.poll.truncated, true, "a server that forgot says so");
		assert.equal(fake.calls.length, 0);
	} finally {
		await s.close();
	}
});

test("asking for an event the server does not have, or with arguments it refuses, can never help; a server that is away can come back", async () => {
	const fake = await FakeMcpServer.start([{ name: "start" }]);
	fake.eventTypes = TYPES;
	const s = await connected(fake);
	try {
		const unknown = await s.servers.pollEvents("jobs", "job.other", {}, null);
		assert.ok(!unknown.ok && unknown.gone);
		const refused = await s.servers.pollEvents("jobs", "job.done", { nonsense: 1 }, null);
		assert.ok(!refused.ok && refused.gone && /Unknown argument/.test(refused.message));
		await fake.stop();
		const away = await s.servers.pollEvents("jobs", "job.done", {}, null);
		assert.ok(!away.ok && !away.gone);
		await fake.listen();
		await s.servers.reconnect("jobs");
		await reach(s.servers, "jobs", "online");
		assert.ok((await s.servers.pollEvents("jobs", "job.done", {}, null)).ok);
	} finally {
		await s.close();
	}
});

test("a server without events works as before and has none", async () => {
	const fake = await FakeMcpServer.start([{ name: "start" }]);
	const s = await connected(fake);
	try {
		const r = await s.servers.call("jobs", "start", {}, { readOnly: false });
		assert.ok(r.ok);
		assert.deepEqual(s.servers.snapshot("jobs")!.events, []);
		assert.equal(fake.initializes, 1);
	} finally {
		await s.close();
	}
});

test("the owner's include and exclude patterns cover events", async () => {
	const fake = await FakeMcpServer.start([{ name: "start" }]);
	fake.eventTypes = TYPES;
	const s = await connected(fake);
	try {
		const names = (include: string[], exclude: string[]) => exposedEvents(s.servers, { ...s.config, tools: { include, exclude, readOnly: [] } }).map((e) => e.name);
		assert.deepEqual(names(["*"], []), ["job.done", "job.stuck"]);
		assert.deepEqual(names(["*"], ["job.stuck"]), ["job.done"]);
		assert.deepEqual(names(["start"], []), [], "a server narrowed to some tools reports nothing on the side");
	} finally {
		await s.close();
	}
});

test("what a server sends is checked, capped and redacted", () => {
	registerSecret("sk-very-secret-value");
	const types = cleanEventTypes([{ name: "ok.one", description: "a\n\nb" }, { name: "bad name" }, { name: "ok.one" }, { name: "big", inputSchema: { x: "y".repeat(EVENT_LIMITS.schemaBytes) } }, 3, null]);
	assert.deepEqual(types, [{ name: "ok.one", description: "a b", inputSchema: {} }]);
	assert.deepEqual(cleanEventTypes("no"), []);
	const poll = cleanPoll({ events: [{ timestamp: "t", data: { key: "sk-very-secret-value", text: "x\ny".repeat(2000) } }], cursor: "1" }, "ok.one");
	const data = poll!.events[0]!.data;
	assert.ok(!data.includes("sk-very-secret-value") && !data.includes("\n") && data.length <= EVENT_LIMITS.dataChars + 1);
	assert.equal(cleanPoll({ events: [], cursor: null }, "ok.one"), undefined, "no position to go on from is no answer");
	assert.equal(cleanPoll(undefined, "ok.one"), undefined);
});
