// A machine calling a server another machine shares with it (docs/MCP-SHARED.md, decision 4): the call is made by the
// home through its own connection, refused when the server is not shared with the caller or the tool is left out,
// told apart as "not sent" or "may have run" when the home or the link fails, and cancelled on the home when the
// caller cancels.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createCore, type Core } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { setLogLevel, setLogSink } from "../../src/log.ts";
import { callShared } from "../../src/mcp/remote.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { TOKEN, tempDir } from "../helpers.ts";
import { FakeMcpServer } from "../mcp/server.ts";

type Gw = { core: Core; server: GatewayServer };

async function gateway(root: string, name: string, yaml = ""): Promise<Gw> {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "config.yaml");
	writeFileSync(path, `server:\n  host: 127.0.0.1\n  port: 0\nnode:\n  name: ${name}\ndefaults:\n  model: faux/faux-1\nprofiles:\n  - name: main\n    default: true\n${yaml}`);
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const core = await createCore(loadConfig(path), { models, mcpTuning: { probeGapMs: 0, backoffBaseMs: 20, backoffCapMs: 80 } });
	return { core, server: await startServer(core, { host: "127.0.0.1", port: 0 }) };
}

async function until(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	assert.fail(`timed out waiting for ${what}`);
}

const TOOLS = [{ name: "list_events" }, { name: "add_event" }, { name: "secret" }];

/** alpha runs `cal` (secret left out) and shares it with `share`; beta joins alpha and has fetched its list. */
async function pair(fake: FakeMcpServer, share = "all") {
	const { dir, cleanup } = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const a = await gateway(dir, "alpha", `mcp:\n  servers:\n    cal:\n      url: ${fake.url}\n      share: ${share}\n      tools:\n        exclude: [secret]\n`);
	const b = await gateway(dir, "beta");
	await b.core.members.join(a.core.members.invite().code);
	await until(() => a.core.mcp.snapshot("cal") !== undefined, "alpha's tools");
	await b.core.roster.sync();
	const entry = b.core.mcpRoster.list()[0];
	return {
		a,
		b,
		entry: entry!,
		call: (tool: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => callShared(b.core.members, b.core.mcpRoster.list()[0] ?? entry!, tool, args, { signal }),
		cleanup: async () => {
			for (const g of [b, a]) {
				await g.server.close();
				await g.core.close();
			}
			await fake.stop();
			await cleanup();
		},
	};
}

test("a member's call is made by the home: arguments arrive, the result comes back, and the home logs who asked but not what", async () => {
	const fake = await FakeMcpServer.start(TOOLS);
	const p = await pair(fake);
	const lines: string[] = [];
	setLogLevel("info");
	setLogSink((l) => void lines.push(l));
	try {
		assert.ok(p.entry, "beta has the shared server");
		const r = await p.call("list_events", { day: "today", note: "private-detail" });
		assert.ok(r.ok);
		assert.deepEqual(r.ok && r.result.content, [{ type: "text", text: "list_events ok" }]);
		assert.deepEqual(fake.calls.map((c) => [c.name, c.args]), [["list_events", { day: "today", note: "private-detail" }]]);
		const line = lines.find((l) => l.includes("mcp call for beta"));
		assert.match(line ?? "", /"server":"cal","tool":"list_events","outcome":"ok"/);
		assert.ok(!(line ?? "").includes("private-detail"), "arguments are never logged");
		fake.behavior.set("add_event", { toolError: "no room" });
		const failed = await p.call("add_event", { title: "x" });
		assert.ok(failed.ok && failed.result.isError === true, "the home's own tool error passes through as a result");
	} finally {
		setLogLevel("error");
		setLogSink((l) => process.stderr.write(`${l}\n`));
		await p.cleanup();
	}
});

test("a server not shared with the caller, or a tool left out, is refused and nothing reaches the MCP server", async () => {
	const fake = await FakeMcpServer.start(TOOLS);
	const p = await pair(fake, "[gamma]");
	try {
		assert.equal(p.entry, undefined, "beta is not told about it");
		const entry = { home: "alpha", nodeId: p.b.core.members.list()[0]!.node_id, server: "cal", localName: "cal-alpha", reachable: true, view: { name: "cal", description: "", state: "online", deferred: false, maxResultKB: 64, timeoutS: 60, maxTimeoutS: 300, toolsKnown: true, tools: [] } };
		const refused = await callShared(p.b.core.members, entry, "list_events", {}, {});
		assert.ok(!refused.ok && refused.outcome.kind === "rejected" && refused.outcome.sent === "no");
		assert.match(!refused.ok ? refused.outcome.message : "", /not shared with beta/);
		p.a.core.config.mcp.servers[0]!.share = "all";
		const left = await callShared(p.b.core.members, entry, "secret", {}, {});
		assert.ok(!left.ok && left.outcome.kind === "rejected");
		assert.match(!left.ok ? left.outcome.message : "", /no tool "secret"/);
		assert.equal(fake.calls.length, 0, "the MCP server saw nothing");
	} finally {
		await p.cleanup();
	}
});

test("the home offline means nothing was sent; a link that breaks after the request left means it may have run", async () => {
	const fake = await FakeMcpServer.start(TOOLS);
	const p = await pair(fake);
	try {
		fake.behavior.set("add_event", { hang: true });
		const pending = p.call("add_event", { title: "x" });
		await once(fake.events, "call");
		await p.a.server.close();
		const broke = await pending;
		assert.ok(!broke.ok);
		assert.deepEqual(!broke.ok && [broke.outcome.kind, broke.outcome.sent], ["lost", "unknown"]);
		assert.equal(fake.calls.length, 1);

		const off = await p.call("list_events");
		assert.ok(!off.ok);
		assert.deepEqual(!off.ok && [off.outcome.kind, off.outcome.sent, off.outcome.message], ["not_sent", "no", "alpha is offline; nothing was sent"]);
		assert.equal(fake.calls.length, 1, "nothing more reached the MCP server");
	} finally {
		await p.cleanup();
	}
});

test("cancelling the member's call cancels it on the home's MCP server", async () => {
	const fake = await FakeMcpServer.start(TOOLS);
	const p = await pair(fake);
	try {
		fake.behavior.set("add_event", { hang: true });
		const ctl = new AbortController();
		const pending = p.call("add_event", {}, ctl.signal);
		await once(fake.events, "call");
		const cancelled = once(fake.events, "cancel");
		ctl.abort();
		const r = await pending;
		assert.ok(!r.ok && r.outcome.kind === "cancelled" && r.outcome.sent === "unknown");
		await cancelled;
		assert.equal(fake.cancelled.length, 1);
	} finally {
		await p.cleanup();
	}
});
