// Sharing an MCP server from its home machine (docs/MCP-SHARED.md): the `share` setting, what a member is told
// (only the servers shared with it, never an address or a key), and the nudge that tells members to fetch again.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createCore, type Core } from "../../src/app.ts";
import { ConfigError, loadConfig } from "../../src/config.ts";
import { mcpPatch } from "../../src/mcp/manage.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { TOKEN, tempDir } from "../helpers.ts";
import { FakeMcpServer } from "./server.ts";

type Gw = { core: Core; server: GatewayServer; path: string };

async function gateway(root: string, name: string, yaml = ""): Promise<Gw> {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "config.yaml");
	writeFileSync(path, `server:\n  host: 127.0.0.1\n  port: 0\nnode:\n  name: ${name}\ndefaults:\n  model: faux/faux-1\nprofiles:\n  - name: main\n    default: true\n${yaml}`);
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const core = await createCore(loadConfig(path), { models, mcpTuning: { probeGapMs: 0, backoffBaseMs: 20, backoffCapMs: 80 } });
	const server = await startServer(core, { host: "127.0.0.1", port: 0 });
	return { core, server, path };
}

async function until(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	assert.fail(`timed out waiting for ${what}`);
}

const online = (core: Core, name: string) => until(() => core.mcp.status().find((s) => s.name === name)?.state === "online", `${name} online`);

async function close(...gws: Gw[]) {
	for (const g of gws) {
		await g.server.close();
		await g.core.close();
	}
}

/** `home` is joined by the others, so each of them is a member of it. */
async function joined(home: Gw, ...others: Gw[]) {
	for (const o of others) await o.core.members.join(home.core.members.invite().code);
}

test("share: all or a list of machine names, kept by edits, and names that are not members are reported", async () => {
	const { dir, cleanup } = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const path = join(dir, "config.yaml");
	const base = "server:\n  host: 127.0.0.1\n  port: 0\ndefaults:\n  model: faux/faux-1\nprofiles:\n  - name: main\n    default: true\nmcp:\n  servers:\n    cal:\n      url: https://mcp.example.com/mcp\n";
	const share = (line: string) => {
		writeFileSync(path, `${base}${line}`);
		return loadConfig(path).mcp.servers[0]!.share;
	};
	assert.equal(share(""), undefined, "no share: the server stays local");
	assert.equal(share("      share: all\n"), "all");
	assert.deepEqual(share("      share: [beta, ' gamma ', beta]\n"), ["beta", "gamma"], "names are trimmed and listed once");
	assert.equal(share("      share: []\n"), undefined, "an empty list shares with nobody");
	for (const bad of ["share: yes", "share: [1]", "share: [all, beta]", "share: {a: b}"]) assert.throws(() => share(`      ${bad}\n`), /share/, bad);
	assert.throws(() => mcpPatch({ share: "beta" }), ConfigError);
	assert.throws(() => mcpPatch({ share: [""] }), ConfigError);
	assert.deepEqual(mcpPatch({ share: [] }), { share: null }, "an empty list removes it");

	const a = await gateway(dir, "alpha", "mcp:\n  servers:\n    cal:\n      url: https://mcp.example.com/mcp\n");
	try {
		a.core.settings.editMcpServer("cal", mcpPatch({ share: ["beta", "ghost"] }));
		assert.deepEqual(a.core.config.mcp.servers[0]!.share, ["beta", "ghost"]);
		assert.match(readFileSync(a.path, "utf8"), /share:\n\s+- beta\n\s+- ghost/);
		assert.deepEqual(a.core.sharedMcp.unknownMembers(), [{ server: "cal", member: "beta" }, { server: "cal", member: "ghost" }], "neither is a member yet");
		a.core.settings.editMcpServer("cal", mcpPatch({ share: "all" }));
		assert.equal(a.core.config.mcp.servers[0]!.share, "all");
		assert.deepEqual(a.core.sharedMcp.unknownMembers(), [], "all names no one");
		a.core.settings.editMcpServer("cal", mcpPatch({ share: null }));
		assert.equal(a.core.config.mcp.servers[0]!.share, undefined);
		assert.doesNotMatch(readFileSync(a.path, "utf8"), /share/);
	} finally {
		await close(a);
		await cleanup();
	}
});

test("a member is told only about the servers shared with it, and never an address, header, key or sign-in setting", async () => {
	const { dir, cleanup } = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	process.env.TEST_SHARE_KEY = "share-key-0123456789abcdef";
	const fake = await FakeMcpServer.start(
		[
			{ name: "list_events", title: "List events", description: "Lists the calendar", inputSchema: { type: "object", properties: { day: { type: "string" } } } },
			{ name: "add_event", description: "Adds an event" },
			{ name: "secret_dump", description: "Not for anyone else" },
		],
		{ token: "share-key-0123456789abcdef" },
	);
	const server = (name: string, extra: string) => `    ${name}:\n      url: ${fake.url}\n${extra}`;
	const a = await gateway(
		dir,
		"alpha",
		`mcp:\n  servers:\n${server("cal", `      description: The family calendar\n      share: [beta]\n      headers:\n        Authorization: "Bearer {{secret:TEST_SHARE_KEY}}"\n      tools:\n        exclude: [secret_*]\n        readOnly: ["list_*"]\n      timeoutS: 20\n      maxTimeoutS: 90\n      exposure: deferred\n`)}${server("media", "      share: all\n      enabled: false\n")}${server("lock", "      share: all\n      auth:\n        type: oauth\n        clientId: client-abc-123\n")}${server("mine", "")}${server("gamma-only", "      share: [gamma]\n")}`,
	);
	const b = await gateway(dir, "beta");
	const c = await gateway(dir, "gamma");
	try {
		await joined(a, b, c);
		await online(a.core, "cal");
		const names = (member: string) => a.core.sharedMcp.view(member).servers.map((s) => s.name);
		assert.deepEqual(names("beta"), ["cal", "lock"], "a listed server and an all server; not a local one, a disabled one or one for another machine");
		assert.deepEqual(names("gamma"), ["lock", "gamma-only"]);
		assert.deepEqual(names("nobody"), ["lock"], "all covers a machine that joins later");

		// What beta actually receives, over the encrypted link.
		const home = b.core.members.list().find((m) => m.name === "alpha")!;
		const wire = await b.core.members.call<{ servers: Record<string, any>[] }>(b.core.members.get(home.node_id)!, "/federation/mcp/shared", undefined, "GET");
		const cal = wire.servers.find((s) => s.name === "cal")!;
		assert.equal(cal.description, "The family calendar");
		assert.equal(cal.state, "online");
		assert.equal(cal.deferred, true);
		assert.equal(cal.toolsKnown, true);
		assert.deepEqual([cal.timeoutS, cal.maxTimeoutS, cal.maxResultKB], [20, 90, 64]);
		assert.deepEqual(
			cal.tools.map((t: Record<string, unknown>) => [t.name, t.readOnly]),
			[["list_events", true], ["add_event", false]],
			"the exposed tools, read-only by the owner's patterns",
		);
		assert.equal(cal.tools[0].title, "List events");
		assert.deepEqual(cal.tools[0].inputSchema.properties, { day: { type: "string" } });
		const text = JSON.stringify(wire).toLowerCase();
		for (const secret of [fake.url, "share-key-0123456789abcdef", "authorization", "bearer", "headers", "client-abc-123", "oauth", "clientid", "secret_dump", "127.0.0.1"]) assert.ok(!text.includes(secret.toLowerCase()), `the answer holds no "${secret}"`);
		assert.equal(wire.servers.find((s) => s.name === "lock")!.toolsKnown, false, "a server that has not listed its tools says so");
	} finally {
		await close(a, b, c);
		await fake.stop();
		await cleanup();
	}
});

test("a change to a shared server nudges only the members it is shared with, and one just removed from share", async () => {
	const { dir, cleanup } = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const fake = await FakeMcpServer.start([{ name: "list_events" }]);
	const a = await gateway(dir, "alpha", `mcp:\n  servers:\n    cal:\n      url: ${fake.url}\n      share: [beta]\n    mine:\n      url: ${fake.url}\n`);
	const b = await gateway(dir, "beta");
	const c = await gateway(dir, "gamma");
	try {
		await joined(a, b, c);
		await online(a.core, "cal");
		await until(() => a.core.mcp.snapshot("cal") !== undefined, "tools known");
		await new Promise((r) => setTimeout(r, 200));
		const sent: string[] = [];
		const call = a.core.members.call.bind(a.core.members);
		a.core.members.call = ((m: { name: string }, path: string, ...rest: unknown[]) => {
			if (path === "/federation/mcp/changed") sent.push(m.name);
			return (call as (...x: unknown[]) => Promise<unknown>)(m, path, ...rest);
		}) as typeof a.core.members.call;

		fake.setTools([{ name: "list_events" }, { name: "add_event" }]);
		await until(() => sent.length > 0, "a nudge");
		await new Promise((r) => setTimeout(r, 300));
		assert.deepEqual(sent, ["beta"], "one nudge, to the member the server is shared with");

		// A change to a server nobody shares says nothing; taking beta off the list and adding gamma tells both.
		a.core.sharedMcp.nudges.gapMs = 20;
		sent.length = 0;
		a.core.settings.editMcpServer("mine", { description: "Only here" });
		a.core.settings.editMcpServer("cal", { share: ["gamma"] });
		await until(() => sent.length >= 2, "both nudges");
		assert.deepEqual([...sent].sort(), ["beta", "gamma"]);
	} finally {
		await close(a, b, c);
		await fake.stop();
		await cleanup();
	}
});
