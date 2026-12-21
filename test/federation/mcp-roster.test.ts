// The MCP servers members share with this machine (docs/MCP-SHARED.md): fetched with the roster and kept while the
// home is offline, refreshed for one member when it nudges, and left out when a local server has the same name.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createCore, type Core } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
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

const shared = (url: string, name = "cal") => `mcp:\n  servers:\n    ${name}:\n      url: ${url}\n      share: all\n      description: The family calendar\n`;
const known = (g: Gw, name: string) => until(() => g.core.mcp.snapshot(name) !== undefined, `${name}'s tools`);

async function close(...gws: Gw[]) {
	for (const g of gws) {
		await g.server.close();
		await g.core.close();
	}
}

test("a member keeps the servers shared with it, fetched with the roster and kept while the home is offline", async () => {
	const { dir, cleanup } = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const fake = await FakeMcpServer.start([{ name: "list_events", description: "Lists\nevents" }, { name: "add_event" }]);
	const a = await gateway(dir, "alpha", shared(fake.url));
	const b = await gateway(dir, "beta");
	try {
		await b.core.members.join(a.core.members.invite().code);
		await known(a, "cal");
		await b.core.roster.sync();
		const [cal] = b.core.mcpRoster.list();
		assert.equal(cal?.localName, "cal-alpha");
		assert.deepEqual([cal?.home, cal?.server, cal?.reachable, cal?.view.description, cal?.view.toolsKnown], ["alpha", "cal", true, "The family calendar", true]);
		assert.deepEqual(cal?.view.tools.map((t) => t.name), ["list_events", "add_event"]);
		assert.equal(cal?.view.tools[0]?.description, "Lists events", "text from another machine is one clean line");

		await a.server.close();
		await b.core.roster.sync();
		const [off] = b.core.mcpRoster.list();
		assert.equal(off?.reachable, false, "the home does not answer");
		assert.deepEqual(off?.view.tools.map((t) => t.name), ["list_events", "add_event"], "its tools stay known");
		await b.core.members.remove("alpha");
		await b.core.roster.sync();
		assert.deepEqual(b.core.mcpRoster.list(), [], "a machine that left takes its servers with it");
	} finally {
		await close(b);
		await a.core.close();
		await fake.stop();
		await cleanup();
	}
});

test("a nudge refreshes only the member that sent it", async () => {
	const { dir, cleanup } = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const fakeA = await FakeMcpServer.start([{ name: "list_events" }]);
	const fakeC = await FakeMcpServer.start([{ name: "play" }]);
	const a = await gateway(dir, "alpha", shared(fakeA.url));
	const c = await gateway(dir, "gamma", shared(fakeC.url, "media"));
	const b = await gateway(dir, "beta");
	try {
		await b.core.members.join(a.core.members.invite().code);
		await c.core.members.join(a.core.members.invite().code);
		await until(() => b.core.members.list().length === 2, "gamma to be introduced to beta");
		await Promise.all([known(a, "cal"), known(c, "media")]);
		await b.core.roster.sync();
		assert.deepEqual(b.core.mcpRoster.list().map((x) => x.localName), ["cal-alpha", "media-gamma"]);

		const fetched: string[] = [];
		const call = b.core.members.call.bind(b.core.members);
		b.core.members.call = ((m: { name: string }, path: string, ...rest: unknown[]) => {
			if (path === "/federation/mcp/shared") fetched.push(m.name);
			return (call as (...x: unknown[]) => Promise<unknown>)(m, path, ...rest);
		}) as typeof b.core.members.call;
		const changes: string[] = [];
		b.core.mcpRoster.onChange((names) => changes.push(...names));

		fakeA.setTools([{ name: "list_events" }, { name: "add_event" }]);
		await until(() => b.core.mcpRoster.list().find((x) => x.localName === "cal-alpha")?.view.tools.length === 2, "alpha's new tool to arrive without a round");
		assert.deepEqual(fetched, ["alpha"], "the other member was not asked");
		assert.deepEqual(changes, ["cal-alpha"], "and the change is announced under the local name");
		assert.equal(b.core.mcpRoster.list().find((x) => x.localName === "media-gamma")?.view.tools.length, 1);
	} finally {
		await close(a, b, c);
		await fakeA.stop();
		await fakeC.stop();
		await cleanup();
	}
});

test("a shared server whose local name is taken is skipped and reported", async () => {
	const { dir, cleanup } = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const fake = await FakeMcpServer.start([{ name: "list_events" }]);
	const a = await gateway(dir, "alpha", `${shared(fake.url)}    media:\n      url: ${fake.url}\n      share: all\n`);
	const b = await gateway(dir, "beta", `mcp:\n  servers:\n    cal-alpha:\n      url: ${fake.url}\n`);
	try {
		await b.core.members.join(a.core.members.invite().code);
		await known(a, "cal");
		await b.core.roster.sync();
		assert.deepEqual(b.core.mcpRoster.list().map((x) => x.localName), ["media-alpha"], "the local server keeps its name");
		assert.deepEqual(b.core.mcpRoster.collisions(), [{ home: "alpha", server: "cal", localName: "cal-alpha", reason: "taken" }]);
	} finally {
		await close(a, b);
		await fake.stop();
		await cleanup();
	}
});
