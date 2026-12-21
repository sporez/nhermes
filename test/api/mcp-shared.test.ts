// Shared MCP servers through the client API (docs/MCP-SHARED.md, S4): the home's `share` setting, the servers shared
// with a machine in its own list (with `home`, never a URL), this machine's profiles toggled on them, and a change to
// one made on its home only.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createCore, type Core } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { shareAfter } from "../../src/cli-mcp.ts";
import { modelText } from "../../src/mcp/outcome.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { TOKEN, tempDir } from "../helpers.ts";
import { FakeMcpServer } from "../mcp/server.ts";
import { ApiCallError, http } from "./client.ts";

type Obj = Record<string, any>;
type Gw = { core: Core; server: GatewayServer; api: ReturnType<typeof http> };

async function gateway(root: string, name: string, yaml: string): Promise<Gw> {
	process.env.NHERMES_TOKEN = TOKEN;
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "config.yaml");
	writeFileSync(path, `server:\n  host: 127.0.0.1\n  port: 0\nnode:\n  name: ${name}\ndefaults:\n  model: faux/faux-1\n${yaml}`);
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const core = await createCore(loadConfig(path), { models, mcpTuning: { probeGapMs: 0, backoffBaseMs: 20, backoffCapMs: 80 } });
	const server = await startServer(core, { host: "127.0.0.1", port: 0 });
	return { core, server, api: http(server.port) };
}

async function until(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 200; i++) {
		if (check()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	assert.fail(`timed out waiting for ${what}`);
}

const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e as ApiCallError);

/** alpha runs `cal` (reads: list_*) with the given `share` line; beta has two profiles and no servers of its own. */
async function pair(share: string) {
	const { dir, cleanup } = await tempDir();
	const fake = await FakeMcpServer.start([{ name: "list_events" }, { name: "add_event" }]);
	const a = await gateway(dir, "alpha", `profiles:\n  - name: main\n    default: true\nmcp:\n  servers:\n    cal:\n      url: ${fake.url}\n${share}      description: The family calendar\n      tools:\n        readOnly: ["list_*"]\n`);
	const b = await gateway(dir, "beta", "profiles:\n  - name: main\n    default: true\n  - name: other\n");
	await b.core.members.join(a.core.members.invite().code);
	await until(() => a.core.mcp.snapshot("cal") !== undefined, "alpha's tools");
	await Promise.all([a.core.roster.sync(), b.core.roster.sync()]);
	return {
		a,
		b,
		fake,
		close: async () => {
			for (const g of [b, a]) (await g.server.close(), await g.core.close());
			await fake.stop();
			await cleanup();
		},
	};
}

test("a machine lists the servers shared with it, with their home and no address; its profiles are toggled here, and changes are made on the home", async () => {
	const p = await pair("      share: all\n");
	try {
		assert.ok((await p.b.api<Obj>("GET /")).features.includes("mcp.shared"));
		const list = await p.b.api<Obj>("GET /mcp/servers");
		const entry = (list.items as Obj[]).find((s) => s.name === "cal-alpha");
		assert.deepEqual([entry?.home, entry?.status.state, entry?.toolCount, entry?.readOnlyCount, entry?.reachable, entry?.description], [{ node: "alpha", server: "cal" }, "online", 2, 1, true, "The family calendar"]);
		assert.deepEqual(entry?.toolList.map((t: Obj) => [t.name, t.readOnly]), [["list_events", true], ["add_event", false]]);
		assert.deepEqual(list.collisions, []);
		assert.ok(!/"url"|headers|auth|secret/.test(JSON.stringify(list)), "nothing of the home's connection travels");
		const got = (await p.b.api<Obj>("GET /mcp/servers/cal-alpha")).server;
		assert.deepEqual(got.toolList.map((t: Obj) => t.modelName), ["mcp__cal_alpha__list_events", "mcp__cal_alpha__add_event"]);

		// This machine's profiles, toggled here, also through the app on the home with a profileId of the member's profile.
		const on = await p.b.api<Obj>("PUT /mcp/servers/cal-alpha/profiles/main", { enabled: true });
		assert.equal(on.server.home.node, "alpha");
		assert.ok(p.b.core.profiles.get("main")?.toolGroups.includes("mcp:cal-alpha"));
		assert.deepEqual(((await p.b.api<Obj>("GET /mcp/servers", { profileId: "main" })).items as Obj[]).find((s) => s.name === "cal-alpha")?.enabledForProfile, true);
		assert.deepEqual(((await p.b.api<Obj>("GET /mcp/servers", { profileId: "other" })).items as Obj[]).find((s) => s.name === "cal-alpha")?.enabledForProfile, false);
		const seenFromAlpha = (await p.a.api<Obj>("GET /mcp/servers", { profileId: "main-beta" })).items as Obj[];
		assert.deepEqual(seenFromAlpha.map((s) => s.name), ["cal-alpha"], "the home reads a member's list through the member's profile");
		await p.b.api("PUT /mcp/servers/cal-alpha/profiles/main", { enabled: false });
		assert.ok(!p.b.core.profiles.get("main")?.toolGroups.includes("mcp:cal-alpha"));

		// Settings, Test, Sign In and Remove are the home's: a plain refusal that names it.
		for (const [route, params] of [["PATCH /mcp/servers/cal-alpha", { description: "x" }], ["DELETE /mcp/servers/cal-alpha", {}], ["POST /mcp/servers/cal-alpha/test", {}], ["POST /mcp/servers/cal-alpha/sign-in", {}]] as const) {
			const e = await failure(p.b.api(route, params));
			assert.deepEqual([e?.code, e?.message, e?.details], ["conflict", `"cal-alpha" runs on alpha; change it there.`, { home: "alpha", server: "cal" }], route);
		}
		assert.equal(p.a.core.config.mcp.servers[0]?.description, "The family calendar");

		// A home that does not answer reads as offline, and a call that was not sent says whose machine it is.
		assert.match(modelText({ kind: "not_sent", message: "alpha is offline; nothing was sent" }, { server: "cal-alpha", tool: "t", readOnly: false, home: "alpha" }), /alpha is offline; nothing was sent/);
		assert.match(modelText({ kind: "not_sent", message: "ECONNREFUSED" }, { server: "cal", tool: "t", readOnly: false }), /The MCP server "cal" is offline/);
	} finally {
		await p.close();
	}
});

test("share is set on the home, names that are no machine are flagged, and another machine changes it only under the home's switch", async () => {
	const p = await pair("");
	try {
		assert.equal((await p.a.api<Obj>("GET /mcp/servers")).items[0].share, undefined, "a local server has no share");
		const set = (await p.a.api<Obj>("PATCH /mcp/servers/cal", { share: ["beta", "ghost"] })).server;
		assert.deepEqual([set.share, set.unknownShare, set.warnings.some((w: string) => /ghost/.test(w))], [["beta", "ghost"], ["ghost"], true]);
		await p.b.core.roster.sync();
		assert.deepEqual(p.b.core.mcpRoster.list().map((e) => e.localName), ["cal-alpha"], "beta now has it");

		const viaBeta = (share: unknown) => p.b.api<Obj>("PATCH /mcp/servers/cal", { profileId: "main-alpha", share });
		const off = await failure(viaBeta("all"));
		assert.match(off?.message ?? "", /Let my other machines manage this one/);
		assert.deepEqual(p.a.core.config.mcp.servers[0]?.share, ["beta", "ghost"], "refused while the switch is off");
		p.a.core.members.setManaged(true);
		assert.equal((await viaBeta("all")).server.share, "all");
		assert.equal(p.a.core.config.mcp.servers[0]?.share, "all");
		assert.equal((await viaBeta(null)).server.share, undefined);
		assert.equal(p.a.core.config.mcp.servers[0]?.share, undefined);
		assert.equal((await failure(p.a.api("PATCH /mcp/servers/cal", { share: "beta" })))?.code, "invalid_params");
		// The CLI's share and unshare add to and take from the list.
		assert.deepEqual([shareAfter("share", ["beta"], ["gamma", "beta"]), shareAfter("share", "all", ["beta"]), shareAfter("share", ["beta"], ["all"]), shareAfter("unshare", ["beta", "gamma"], ["beta"]), shareAfter("unshare", ["beta"], ["beta"]), shareAfter("unshare", "all", [])], [["beta", "gamma"], ["beta"], "all", ["gamma"], null, null]);
		assert.throws(() => shareAfter("unshare", "all", ["beta"]), /all machines/);
	} finally {
		await p.close();
	}
});
