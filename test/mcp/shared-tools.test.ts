// Shared MCP servers as tools of a profile on another machine (docs/MCP-SHARED.md, S3): the groups and names come from the
// shared list, a call goes to the home, approvals use the read-only marks the home published, and the prompt says where
// a server runs.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createCore, type Core } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { collect, TOKEN, tempDir } from "../helpers.ts";
import { closedPort, FakeMcpServer } from "./server.ts";

type Gw = { core: Core; server: GatewayServer; faux: ReturnType<typeof fauxProvider> };

async function gateway(root: string, name: string, yaml = ""): Promise<Gw> {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "config.yaml");
	writeFileSync(path, `server:\n  host: 127.0.0.1\n  port: 0\nnode:\n  name: ${name}\ndefaults:\n  model: faux/faux-1\n${yaml}`);
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const core = await createCore(loadConfig(path), { models, mcpTuning: { probeGapMs: 0, backoffBaseMs: 20, backoffCapMs: 80 } });
	return { core, server: await startServer(core, { host: "127.0.0.1", port: 0 }), faux };
}

async function until(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	assert.fail(`timed out waiting for ${what}`);
}

/** alpha runs `cal` (reads: list_*) and `late` (never reachable), both shared; beta's `main` has the group of `cal`, `other` has none. */
async function pair(extraBeta = "") {
	const { dir, cleanup } = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const fake = await FakeMcpServer.start([{ name: "list_events" }, { name: "add_event" }]);
	const dead = `http://127.0.0.1:${await closedPort()}/mcp`;
	const a = await gateway(dir, "alpha", `profiles:\n  - name: main\n    default: true\nmcp:\n  servers:\n    cal:\n      url: ${fake.url}\n      share: all\n      description: The family calendar\n      tools:\n        readOnly: ["list_*"]\n    late:\n      url: ${dead}\n      share: all\n      description: Not up yet\n`);
	const b = await gateway(dir, "beta", `profiles:\n  - name: main\n    default: true\n    tools: [memory, mcp:cal-alpha${extraBeta}]\n  - name: other\n    tools: [memory]\n`);
	await b.core.members.join(a.core.members.invite().code);
	await until(() => a.core.mcp.snapshot("cal") !== undefined, "alpha's tools");
	await b.core.roster.sync();
	return {
		a,
		b,
		fake,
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

const call = (name: string, args: Record<string, string> = {}) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

async function run(b: Gw, profile: string, steps: ReturnType<typeof fauxAssistantMessage>[]) {
	const session = await b.core.sessions.create(profile);
	const c = collect(b.core.hub, session.id);
	b.faux.setResponses([...steps, fauxAssistantMessage([fauxText("done")])]);
	await b.core.sessions.submit(session.id, "go");
	await c.until((e) => e.type === "run.finished", 10000);
	return { session, events: c.events };
}

test("a profile on another machine gets a shared server's tools only when it has the group, and its calls are made by the home", async () => {
	const p = await pair();
	try {
		assert.deepEqual(p.b.core.toolGroups.get("mcp:cal-alpha")?.map((t) => t.name), ["mcp__cal_alpha__list_events", "mcp__cal_alpha__add_event"]);
		assert.ok(p.b.core.toolGroups.has("mcp:late-alpha"), "a server with no tools known yet still has its group");
		assert.deepEqual(p.b.core.mcpTools.lookup("mcp__cal_alpha__list_events"), { server: "cal-alpha", tool: "list_events", readOnly: true, deferred: false, home: "alpha" });
		const r = await run(p.b, "main", [call("mcp__cal_alpha__list_events", { day: "today" })]);
		const done = r.events.find((e) => e.type === "tool.finished");
		assert.ok(done?.type === "tool.finished" && !done.isError && done.resultText === "list_events ok");
		assert.deepEqual(p.fake.calls.map((c) => [c.name, c.args]), [["list_events", { day: "today" }]]);
		const other = await run(p.b, "other", [call("mcp__cal_alpha__list_events")]);
		const refused = other.events.find((e) => e.type === "tool.finished");
		assert.ok(refused?.type === "tool.finished" && refused.isError && /not available/.test(refused.resultText ?? ""));
		assert.equal(p.fake.calls.length, 1);
		// The profile editor accepts a shared server's group, and refuses one that nobody shares.
		p.b.core.settings.editProfile("other", { tools: ["memory", "mcp:cal-alpha"] });
		assert.throws(() => p.b.core.settings.editProfile("other", { tools: ["memory", "mcp:nothing-alpha"] }), /unknown tool group mcp:nothing-alpha/);
	} finally {
		await p.cleanup();
	}
});

test("approvals on the calling machine use the read-only marks the home published: a write asks in Ask mode, a read does not", async () => {
	const p = await pair();
	p.b.core.config.defaults.approvals = "ask";
	try {
		const session = await p.b.core.sessions.create("main");
		const c = collect(p.b.core.hub, session.id);
		p.b.faux.setResponses([call("mcp__cal_alpha__list_events"), call("mcp__cal_alpha__add_event", { title: "Dentist" }), fauxAssistantMessage([fauxText("done")])]);
		await p.b.core.sessions.submit(session.id, "add it");
		const asked = await c.until((e) => e.type === "approval.requested", 10000);
		if (asked.type !== "approval.requested" || asked.request.kind !== "approval") return assert.fail("an approval was asked");
		assert.equal(asked.request.toolName, "mcp__cal_alpha__add_event");
		assert.deepEqual(p.fake.calls.map((x) => x.name), ["list_events"], "the read ran unasked and the write waits");
		p.b.core.approvals.answer(asked.request.requestId, "once");
		await c.until((e) => e.type === "run.finished", 10000);
		assert.deepEqual(p.fake.calls.map((x) => x.name), ["list_events", "add_event"]);
		assert.equal(c.events.filter((e) => e.type === "approval.requested").length, 1);
		assert.equal(p.b.core.mcpTools.lookup("mcp__cal_alpha__add_event")?.readOnly, false);
	} finally {
		await p.cleanup();
	}
});

test("the prompt says where a shared server runs, and that none of its tools are known yet when the home has none", async () => {
	const p = await pair(", mcp:late-alpha");
	try {
		const session = await p.b.core.sessions.create("main");
		const prompt = (await p.b.core.deps.promptParts.at(-1)!(p.b.core.profiles.require("main"), session.id)) ?? "";
		assert.match(prompt, /- cal-alpha: "The family calendar"\. Runs on alpha; if alpha is offline its tools fail without doing anything\.\n/);
		assert.match(prompt, /- late-alpha: "Not up yet"\. Runs on alpha;.* No tools known yet: alpha has not reported any/);
		assert.ok(!(await p.b.core.deps.promptParts.at(-1)!(p.b.core.profiles.require("other"), session.id)), "a profile without the groups hears of none");
		// A config that names a group nobody shares (yet) is kept as it is.
		assert.deepEqual(p.b.core.profiles.require("main").toolGroups.includes("mcp:late-alpha"), true);
	} finally {
		await p.cleanup();
	}
});
