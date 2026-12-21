// Upkeep of the gateway itself on the client API: re-reading config.yaml, the addresses and token another
// device connects with, and a new token that takes over at the next restart. A network member may not call any
// of it. Rolling back the software is with the other actions (test/api/manage.test.ts).
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../../src/config.ts";
import { recentLogs, setLogLevel } from "../../src/log.ts";
import { ApiClient } from "../../src/remote/api-client.ts";
import { startServer } from "../../src/server.ts";
import { fauxModels, TOKEN, tempDir, testCore } from "../helpers.ts";
import { ApiCallError, ApiSocketClient, http } from "./client.ts";
import { type Gateway, gateways } from "./network.ts";

type Obj = Record<string, any>;

const yaml = (profiles: string, extra = "") => `server:
  host: 127.0.0.1
  port: 9119
node:
  name: alpha
  url: http://nas.example.com:9119/
dataDir: data
pi:
  authPath: auth.json
  modelsPath: models.json
spaces:
  cua: ./no-such-cua
defaults:
  model: faux/faux-1
${extra}profiles:
${profiles}`;

/** A gateway that runs from a config.yaml and secrets.env on disk, as an installed one does. */
async function onDisk() {
	const t = await tempDir();
	const configPath = join(t.dir, "config.yaml");
	writeFileSync(configPath, yaml("  - name: main\n    default: true\n"));
	writeFileSync(join(t.dir, "secrets.env"), `# keys\nNHERMES_TOKEN=${TOKEN}\n`);
	mkdirSync(join(t.dir, "data"));
	delete process.env.NHERMES_TOKEN;
	const core = await testCore(t.dir, { config: loadConfig(configPath), models: fauxModels().models });
	const server = await startServer(core, { host: "127.0.0.1", port: 0, federationPort: null });
	return {
		dir: t.dir,
		configPath,
		core,
		server,
		port: server.port,
		api: http(server.port, TOKEN),
		close: async () => {
			await server.close();
			await core.close();
			delete process.env.NHERMES_TOKEN;
			await t.cleanup();
		},
	};
}

test("reload applies config.yaml, names what needs a restart, and a broken file changes nothing", async () => {
	const g = await onDisk();
	const app = await ApiSocketClient.connect(g.port, TOKEN);
	try {
		assert.ok((await g.api<Obj>("GET /")).features.includes("gateway.upkeep"));
		assert.deepEqual(await g.api("POST /gateway/reload"), { added: [], removed: [], changed: [], restartNeeded: [] });

		writeFileSync(g.configPath, yaml("  - name: main\n    default: true\n    description: The main one\n  - name: helper\n", "timezone: Europe/Paris\n"));
		const r = await g.api<Obj>("POST /gateway/reload");
		assert.deepEqual(r, { added: ["helper"], removed: [], changed: ["main"], restartNeeded: ["timezone"] });
		await app.waitEvent("profiles.changed");
		assert.deepEqual(((await g.api<Obj>("GET /profiles")).items as Obj[]).map((b) => b.id), ["main", "helper"]);

		for (const bad of ["profiles: [", yaml("  - name: main\n    tools: [nonsense]\n"), yaml("")]) {
			writeFileSync(g.configPath, bad);
			await assert.rejects(app.call("gateway.reload"), (e: ApiCallError) => e.code === "invalid_params" && e.message.length > 0, bad);
		}
		assert.equal(g.core.profiles.list().length, 2, "the running configuration stays");
	} finally {
		await app.close();
		await g.close();
	}
});

test("another device: the addresses, the token on request, and a new one that takes over at the restart", async () => {
	const g = await onDisk();
	try {
		assert.deepEqual(await g.api("GET /gateway/connect"), {
			addresses: [
				{ label: "Configured address (node.url)", url: "http://nas.example.com:9119" },
				{ label: "This machine only (server.host is local)", url: "http://127.0.0.1:9119" },
			],
			tokenEnv: "NHERMES_TOKEN",
		});
		assert.deepEqual(await g.api("POST /gateway/token"), { token: TOKEN, newTokenAfterRestart: false });

		setLogLevel("info");
		const made = await g.api<Obj>("POST /gateway/token/new");
		setLogLevel("error");
		assert.deepEqual(Object.keys(made).sort(), ["restartNeeded", "token", "tokenEnv"]);
		assert.deepEqual([made.tokenEnv, made.restartNeeded], ["NHERMES_TOKEN", true]);
		assert.match(made.token, /^[A-Za-z0-9_-]{32}$/);
		assert.notEqual(made.token, TOKEN);
		assert.ok(!recentLogs().join("\n").includes(made.token), "the new token is not logged");
		assert.match(readFileSync(join(g.dir, "secrets.env"), "utf8"), new RegExp(`# keys\\nNHERMES_TOKEN=${made.token}\\n`));

		// Until the restart the old token is the one that works.
		assert.deepEqual(await g.api("POST /gateway/token"), { token: TOKEN, newTokenAfterRestart: true });
		await assert.rejects(http(g.port, made.token)("GET /"), (e: ApiCallError) => e.status === 401);
		// What a restart reads from disk is the new one.
		delete process.env.NHERMES_TOKEN;
		assert.equal(loadConfig(g.configPath).token, made.token);

		// A second one replaces the first.
		const again = await g.api<Obj>("POST /gateway/token/new");
		assert.notEqual(again.token, made.token);

	} finally {
		await g.close();
	}
});

test("a token the service environment sets cannot be replaced from the app", async () => {
	// Its own variable: a name this process has already written to a file counts as the file's.
	process.env.NH_SERVICE_TOKEN = TOKEN;
	const g = await gateways(["alpha"], { config: { tokenEnv: "NH_SERVICE_TOKEN" } });
	const a = g.list[0]!;
	try {
		await assert.rejects(a.api("POST /gateway/token/new"), (e: ApiCallError) => e.code === "conflict" && /environment/.test(e.message));
		assert.equal(process.env.NH_SERVICE_TOKEN, TOKEN);
		// Nor set like any other key.
		await assert.rejects(a.api("PUT /keys/NH_SERVICE_TOKEN", { value: "x".repeat(24) }), (e: ApiCallError) => e.code === "not_allowed" && /New Gateway Token/.test(e.message));
	} finally {
		delete process.env.NH_SERVICE_TOKEN;
		await g.close();
	}
});

test("a network member may not call the gateway's upkeep", async () => {
	const n = await gateways(["alpha", "beta"]);
	const [a, b] = n.list as [Gateway, Gateway];
	const asMember = await ApiClient.open(b.core.members.target(a.core.members.self().id)!, "alpha");
	try {
		for (const op of ["gateway.reload", "gateway.connect", "gateway.token", "gateway.newToken", "actions.start", "software.status"]) {
			await assert.rejects(asMember.call(op, { kind: "rollback" }), (e: { code: string }) => e.code === "unknown_op", op);
		}
	} finally {
		asMember.close();
		await n.close();
	}
});
