// Waiting for the events of an MCP server another machine shares (docs/MCP-SHARED.md): the home asks the server, only for
// a member it shares with and only for events its owner lets out; a chat on the member is woken; the home going away is
// waited out, and no longer being shared ends the wait.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { type Core, createCore } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { collect, fauxModels, TOKEN, tempDir } from "../helpers.ts";
import { FakeMcpServer } from "../mcp/server.ts";

const TYPES = [{ name: "thread.done", description: "A turn ended." }, { name: "thread.secret" }];
type Gw = { core: Core; server: GatewayServer; faux: ReturnType<typeof fauxModels>["faux"] };

async function gateway(root: string, name: string, yaml = "", tools = ""): Promise<Gw> {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "config.yaml");
	writeFileSync(path, `server:\n  host: 127.0.0.1\n  port: 0\nnode:\n  name: ${name}\ndefaults:\n  model: faux/faux-1\nprofiles:\n  - name: main\n    default: true\n${tools}${yaml}`);
	const { models, faux } = fauxModels();
	const core = await createCore(loadConfig(path), { models, mcpTuning: { probeGapMs: 0, backoffBaseMs: 20, backoffCapMs: 80 }, wakePollMs: 20 });
	return { core, faux, server: await startServer(core, { host: "127.0.0.1", port: 0 }) };
}

async function until(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.fail(`timed out waiting for ${what}`);
}

/** alpha runs `work` and shares it; beta's main profile has it as `work-alpha`. */
async function pair() {
	const { dir, cleanup } = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const fake = await FakeMcpServer.start([{ name: "send" }]);
	fake.eventTypes = TYPES;
	const a = await gateway(dir, "alpha", `mcp:\n  servers:\n    work:\n      url: ${fake.url}\n      share: all\n      tools:\n        exclude: [thread.secret]\n`);
	const b = await gateway(dir, "beta", "", "    tools: [schedule, \"mcp:work-alpha\"]\n");
	await b.core.members.join(a.core.members.invite().code);
	await until(() => (a.core.mcp.snapshot("work")?.events.length ?? 0) > 0, "alpha's events");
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

async function waiting(b: Gw, then: string) {
	const chat = await b.core.sessions.create("main");
	const c = collect(b.core.hub, chat.id);
	b.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("wake_me", { on: { server: "work-alpha", events: ["thread.done"] }, note: "Read it." })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Waiting.")]),
		fauxAssistantMessage([fauxText(then)]),
	]);
	await b.core.sessions.submit(chat.id, "go");
	await c.until((e) => e.type === "run.finished", 10000);
	assert.equal(b.core.wakeUps.list(chat.id).length, 1, c.events.flatMap((e) => (e.type === "tool.finished" ? [e.resultText] : [])).join());
	const woken = async () => {
		await c.until((e) => e.type === "run.started" && e.prompt.startsWith("[Wake-up you set at"), 10000);
		await b.core.engine.waitForIdle(b.core.sessions.require(chat.id).conversation_id);
		return (await b.core.sessions.rows(chat.id)).filter((r) => r.role === "user").at(-1)!.text;
	};
	return { chat, c, woken };
}

test("a chat on one machine is woken by an event of a server that runs on another", async () => {
	const p = await pair();
	try {
		assert.deepEqual(p.b.core.mcpRoster.list()[0]?.view.events?.map((e) => e.name), ["thread.done"], "an event the owner left out is not offered");
		const w = await waiting(p.b, "Done.");
		p.fake.report("thread.done", { thread: "t1" });
		assert.match(await w.woken(), /The MCP server "work-alpha" reported .*"thread":"t1"/);
	} finally {
		await p.cleanup();
	}
});

test("a member gets no events of a server that is not shared with it, or that the owner left out; the server is not asked", async () => {
	const p = await pair();
	try {
		const home = p.b.core.members.get(p.b.core.members.list()[0]!.node_id)!;
		const ask = (event: string) => p.b.core.members.call(home, "/federation/mcp/events", { server: "work", event, args: {}, cursor: null }, "POST").then(() => "answered", (e: { status?: number }) => e.status);
		assert.equal(await ask("thread.done"), "answered");
		const asked = p.fake.polls.length;
		assert.equal(await ask("thread.secret"), 404);
		p.a.core.config.mcp.servers[0]!.share = ["gamma"];
		assert.equal(await ask("thread.done"), 403);
		assert.equal(p.fake.polls.length, asked);
	} finally {
		await p.cleanup();
	}
});

test("no longer being shared ends the wait and says so", async () => {
	const p = await pair();
	try {
		const w = await waiting(p.b, "Told the owner.");
		p.a.core.config.mcp.servers[0]!.share = ["gamma"];
		assert.match(await w.woken(), /ended early: .*not shared with beta/);
	} finally {
		await p.cleanup();
	}
});
