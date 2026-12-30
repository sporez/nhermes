// Runtime configuration: reloading config.yaml, and edits through the admin API that keep the file's
// comments, are checked before they replace it, and reach running sessions.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { adminRoutes } from "../../src/admin.ts";
import { createCore } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { startServer } from "../../src/server.ts";
import { collect, fauxModels, TOKEN, tempDir } from "../helpers.ts";
import { DEFAULT_TOOL_GROUPS } from "../../src/core/profiles.ts";

const CONFIG = `# Household gateway
server:
  host: 127.0.0.1
  port: 0
defaults:
  model: faux/faux-1 # the cheap one
profiles:
  - name: main
    default: true
    instructions: You are main.
  # infrastructure
  - name: ops
    description: Infrastructure
    tools: [files, shell]
`;

async function setup() {
	const t = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const path = join(t.dir, "config.yaml");
	writeFileSync(path, CONFIG);
	const { models, faux } = fauxModels();
	const core = await createCore(loadConfig(path), { models });
	return { ...t, path, core, faux };
}

test("reload picks up a hand-edited profile; a broken file keeps the running configuration", async () => {
	const { path, core, cleanup } = await setup();
	try {
		writeFileSync(path, `${CONFIG}  - name: research\n    description: Reads papers\n`);
		const r = core.settings.reload();
		assert.deepEqual(r, { added: ["research"], removed: [], changed: [], restartNeeded: [] });
		assert.equal(core.profiles.get("research")?.description, "Reads papers");
		await core.sessions.create("research");

		writeFileSync(path, `${CONFIG}  - name: Bad Name\n`);
		assert.throws(() => core.settings.reload(), /name must match/);
		assert.deepEqual(core.profiles.names(), ["main", "ops", "research"]);

		writeFileSync(path, CONFIG.replace("port: 0", "port: 9999"));
		assert.deepEqual(core.settings.reload().restartNeeded, ["server"]);
		assert.deepEqual(core.profiles.names(), ["main", "ops"]);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("profile edits keep comments, clear shadowing overrides and reach existing sessions", async () => {
	const { path, core, faux, cleanup } = await setup();
	try {
		const s = await core.sessions.create("ops");
		core.profiles.setOverrides("ops", { model: "faux/faux-2" });
		assert.equal(core.profiles.get("ops")!.model.modelId, "faux-2");

		core.settings.editProfile("ops", { model: "faux/faux-1", tools: ["files", "shell", "web"], audience: "me", description: null });
		const text = readFileSync(path, "utf8");
		assert.match(text, /# Household gateway/);
		assert.match(text, /# the cheap one/);
		assert.match(text, /# infrastructure/);
		assert.match(text, /tools:.*web/s);
		assert.doesNotMatch(text, /Infrastructure/);
		const ops = core.profiles.get("ops")!;
		assert.equal(ops.model.modelId, "faux-1", "the override no longer shadows the edit");
		assert.equal(ops.audience, "me");

		const c = collect(core.hub, s.id);
		faux.setResponses([fauxAssistantMessage([fauxText("ok")])]);
		await core.sessions.submit(s.id, "hi");
		await c.until((e) => e.type === "run.finished", 10000);
		const agent = await core.engine.agentModel(s.conversation_id);
		assert.ok(agent.tools.includes("web_fetch"), `the existing session got the new tools: ${agent.tools.join(", ")}`);

		assert.throws(() => core.settings.editProfile("ops", { tools: ["files", "teleport"] }), /unknown tool group teleport/);
		assert.match(readFileSync(path, "utf8"), /tools:.*web/s, "a refused edit leaves the file alone");

		core.settings.editProfile("ops", { default: true });
		assert.equal(core.profiles.defaultProfile().name, "ops");
		assert.equal(loadConfig(path).profiles.filter((b) => b.default).length, 1);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("overrides an older version kept in app.sqlite move into config.yaml at startup", async () => {
	const { dir, path, core, cleanup } = await setup();
	let next: Awaited<ReturnType<typeof createCore>> | undefined;
	try {
		core.profiles.setOverrides("ops", { model: "faux/faux-2", thinking: "low", disabledSkills: ["x"] });
		await core.close();
		next = await createCore(loadConfig(path), { models: fauxModels().models });
		const ops = loadConfig(path).profiles.find((b) => b.name === "ops")!;
		assert.equal(ops.model, "faux/faux-2");
		assert.equal(ops.thinking, "low");
		assert.match(readFileSync(path, "utf8"), /# infrastructure/, "comments kept");
		assert.deepEqual(next.profiles.overrides("ops"), { disabledSkills: ["x"] }, "skill toggles stay where they were");
		assert.equal(next.profiles.require("ops").model.modelId, "faux-2");
		assert.ok(readFileSync(join(dir, "config.yaml.prev"), "utf8").includes("name: ops"), "the file before the move is kept");
	} finally {
		await next?.close();
		await cleanup();
	}
});

test("add and remove profiles; instructions kept in a SOUL file stay there", async () => {
	const { dir, path, core, cleanup } = await setup();
	try {
		core.settings.addProfile({ name: "research", description: "Reads papers", tools: ["web", "memory"] });
		assert.equal(core.profiles.get("research")?.description, "Reads papers");
		assert.throws(() => core.settings.addProfile({ name: "research" }), /already exists/);
		assert.throws(() => core.settings.removeProfile("main"), /default profile cannot be removed/);

		mkdirSync(join(dir, "__KEEP_DIR_PROFILES__", "research"), { recursive: true });
		writeFileSync(join(dir, "__KEEP_DIR_PROFILES__", "research", "SOUL.md"), "Old soul.\n");
		core.settings.editProfile("research", { instructions: "New soul." });
		assert.equal(readFileSync(join(dir, "__KEEP_DIR_PROFILES__", "research", "SOUL.md"), "utf8"), "New soul.\n");
		assert.doesNotMatch(readFileSync(path, "utf8"), /New soul/);
		assert.equal(core.profiles.get("research")!.instructions, "New soul.");

		core.settings.removeProfile("research");
		assert.equal(core.profiles.get("research"), undefined);
		assert.doesNotMatch(readFileSync(path, "utf8"), /research/);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("admin API: config view, profile edits, unknown settings refused", async () => {
	const { core, cleanup } = await setup();
	const server = await startServer(core, { host: "127.0.0.1", port: 0, extraRouters: [adminRoutes(core)] });
	const call = (method: string, path: string, body?: unknown) =>
		fetch(`http://127.0.0.1:${server.port}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
	try {
		const view = (await (await call("GET", "/admin/config")).json()) as { profiles: { name: string; effective: { instructionsFrom: string } }[]; toolGroups: string[] };
		assert.deepEqual(view.profiles.map((b) => b.name), ["main", "ops"]);
		assert.equal(view.profiles[0]!.effective.instructionsFrom, "config");
		assert.ok(view.toolGroups.includes("delegate"));

		const ok = await call("PATCH", "/admin/profiles/ops", { thinking: "high" });
		assert.equal(ok.status, 200);
		assert.equal(core.profiles.get("ops")!.thinking, "high");
		assert.equal((await call("PATCH", "/admin/profiles/ops", { name: "x" })).status, 400);
		assert.equal((await call("PATCH", "/admin/profiles/ops", { thinking: "galaxy" })).status, 400);
		assert.equal((await call("POST", "/admin/profiles", { name: "notes", description: "Notes" })).status, 200);
		assert.equal((await call("DELETE", "/admin/profiles/notes")).status, 200);
		assert.equal((await call("POST", "/admin/reload")).status, 200);
	} finally {
		await server.close();
		await core.close();
		await cleanup();
	}
});

test("a config.yaml from before OpenChamber was removed still loads and accepts edits", async () => {
	const t = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const path = join(t.dir, "config.yaml");
	const old = CONFIG.replace("tools: [files, shell]", "tools: [files, openchamber, shell, openchamber_alerts]\n    openchamber:\n      model: faux/faux-1");
	writeFileSync(path, old);
	const { models } = fauxModels();
	const core = await createCore(loadConfig(path), { models });
	try {
		const text = readFileSync(path, "utf8");
		assert.match(text, /tools: \[ files, shell \]/);
		assert.doesNotMatch(text, /openchamber/);
		assert.match(text, /# infrastructure/, "comments kept");
		assert.equal(readFileSync(`${path}.prev`, "utf8"), old, "the file before the change is kept");
		assert.deepEqual(core.profiles.require("ops").toolGroups, ["files", "shell"]);
		core.settings.editProfile("main", { description: "Everyday" });
		assert.equal(core.profiles.require("main").description, "Everyday");
		assert.deepEqual(core.settings.dropRetired(), [], "nothing left to remove");
	} finally {
		await core.close();
		await t.cleanup();
	}
});

test("a profile that had the desktop outside spaces loads without it, and gets no spaces for it", async () => {
	const t = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const path = join(t.dir, "config.yaml");
	writeFileSync(path, CONFIG.replace("tools: [files, shell]", 'tools: [files, desktop, shell]\n    desktop: { display: ":0" }'));
	const core = await createCore(loadConfig(path), { models: fauxModels().models });
	try {
		assert.doesNotMatch(readFileSync(path, "utf8"), /desktop/);
		assert.deepEqual(core.profiles.require("ops").toolGroups, ["files", "shell"]);
		core.settings.editProfile("ops", { description: "Servers" });
		assert.equal(core.profiles.require("ops").description, "Servers");
	} finally {
		await core.close();
		await t.cleanup();
	}
});

test("turning off chat titles cancels a pending request and keeps the opening line", async () => {
	const { core, faux, cleanup } = await setup();
	const gate = Promise.withResolvers<void>();
	try {
		const row = await core.sessions.create("main");
		await core.settings.editGateway({ chatTitles: { enabled: true } }, core.models);
		let signal: AbortSignal | undefined;
		core.models.completeSimple = async (_m, _c, options) => {
			signal = options?.signal;
			await gate.promise;
			return fauxAssistantMessage([fauxText("Too late")]);
		};
		faux.setResponses([fauxAssistantMessage([fauxText("Done.")])]);
		const events = collect(core.hub, row.id);
		await core.sessions.submit(row.id, "Check the bus schedule");
		await events.until((e) => e.type === "run.finished");
		await core.settings.editGateway({ chatTitles: { enabled: false } }, core.models);
		assert.ok(signal?.aborted);
		gate.resolve();
		await core.sessions.turns(row.id);
		assert.equal(core.sessions.require(row.id).title, "Check the bus schedule");
	} finally {
		gate.resolve();
		await core.close();
		await cleanup();
	}
});

test("turning suggested replies on, to another model or off applies at once", async () => {
	const { path, core, faux, cleanup } = await setup();
	try {
		const row = await core.sessions.create("main");
		faux.setResponses([fauxAssistantMessage([fauxText("Pasta or fish?")])]);
		const events = collect(core.hub, row.id);
		await core.sessions.submit(row.id, "Plan dinner");
		await events.until((e) => e.type === "run.finished");
		const used: string[] = [];
		core.models.completeSimple = async (m) => (used.push(m.id), fauxAssistantMessage([fauxText("Fish")]));
		assert.equal(await core.suggestions.forChat(row.id), null);
		await core.settings.editGateway({ replySuggestions: { enabled: true, model: "faux/faux-2" } }, core.models);
		assert.match(readFileSync(path, "utf8"), /replySuggestions:\n {2}enabled: true\n {2}model: faux\/faux-2/);
		assert.equal((await core.suggestions.forChat(row.id))?.text, "Fish");
		await core.settings.editGateway({ replySuggestions: { model: null } }, core.models);
		assert.equal((await core.suggestions.forChat(row.id))?.text, "Fish");
		assert.deepEqual(used, ["faux-2", "faux-1"]);
		await core.settings.editGateway({ replySuggestions: { enabled: false } }, core.models);
		assert.equal(await core.suggestions.forChat(row.id), null);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a queued title retry is cancelled by a new title model or turning naming off", async () => {
	const { core, faux, cleanup } = await setup();
	try {
		let calls = 0;
		core.models.completeSimple = async () => {
			calls++;
			throw new Error("offline");
		};
		for (const change of [{ model: "faux/faux-2" }, { enabled: false }]) {
			await core.settings.editGateway({ chatTitles: { enabled: true, model: null } }, core.models);
			const row = await core.sessions.create("main");
			faux.setResponses([fauxAssistantMessage([fauxText("Done.")]), fauxAssistantMessage([fauxText("Done.")])]);
			const first = collect(core.hub, row.id);
			await core.sessions.submit(row.id, "Bus schedule");
			await first.until((e) => e.type === "run.finished");
			assert.match(core.sessions.require(row.id).title_source, /^retry:/);
			await core.settings.editGateway({ chatTitles: change }, core.models);
			assert.equal(core.sessions.require(row.id).title_source, "auto");
			await core.settings.editGateway({ chatTitles: { enabled: true } }, core.models);
			const next = collect(core.hub, row.id);
			await core.sessions.submit(row.id, "And tomorrow?");
			await next.until((e) => e.type === "run.finished");
			assert.equal(core.sessions.require(row.id).title, "Bus schedule");
		}
		assert.equal(calls, 2);
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a config.yaml from before the simpler permission model loads with the old settings mapped and removed", async () => {
	const t = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const path = join(t.dir, "config.yaml");
	const old = CONFIG.replace("  model: faux/faux-1 # the cheap one", "  model: faux/faux-1 # the cheap one\n  approvals: off")
		.replace("    instructions: You are main.", "    instructions: You are main.\n    trusted: true\n    approvals:\n      mode: manual\n      ask: [\"^make deploy\"]\n      allow: [\"npm test\"]")
		.replace("    tools: [files, shell]", "    tools: [files, shell]\n    trusted: true\n    private: true\n    approvals: { mode: off, deny: [\"tool:forbidden\"] }");
	writeFileSync(path, old);
	const { models } = fauxModels();
	const core = await createCore(loadConfig(path), { models });
	try {
		const text = readFileSync(path, "utf8");
		assert.doesNotMatch(text, /trusted|private|make deploy|npm test|forbidden|manual|: off/);
		assert.equal(core.profiles.require("ops").audience, "me", "a private profile is for the owner only");
		assert.equal(core.profiles.require("main").audience, "network");
		assert.match(text, /# infrastructure/, "comments kept");
		// A trusted profile keeps its gateway-wide tools as the Manage nHermes group; one that listed no groups keeps the defaults.
		assert.deepEqual(core.profiles.require("main").toolGroups, [...DEFAULT_TOOL_GROUPS, "gateway"]);
		assert.deepEqual(core.profiles.require("ops").toolGroups, ["files", "shell", "gateway"]);
		assert.deepEqual([core.profiles.require("main").approvals.mode, core.profiles.require("ops").approvals.mode, core.config.defaults.approvals], ["ask", "yolo", "yolo"]);
		assert.deepEqual(core.settings.dropRetired(), [], "nothing left to remove");
	} finally {
		await core.close();
		await t.cleanup();
	}
});

test("a config.yaml from before profiles were renamed loads, and its bots: key and audience are rewritten", async () => {
	const t = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const path = join(t.dir, "config.yaml");
	writeFileSync(path, CONFIG.replace("profiles:", "bots:").replace("    tools: [files, shell]", "    tools: [files, shell]\n    audience: bots"));
	const { models } = fauxModels();
	const core = await createCore(loadConfig(path), { models });
	try {
		const text = readFileSync(path, "utf8");
		assert.match(text, /^profiles:$/m);
		assert.doesNotMatch(text, /bots/);
		assert.match(text, /# infrastructure/, "comments kept");
		assert.equal(core.profiles.require("ops").audience, "profiles");
		assert.deepEqual(core.profiles.names().sort(), ["main", "ops"]);
		assert.deepEqual(core.settings.dropRetired(), [], "nothing left to rename");
		assert.equal(loadConfig(path).profiles.length, 2);
	} finally {
		await core.close();
		await t.cleanup();
	}
});

test("a profile listed by hand as a peer is skipped with a warning, and the rest of the file loads", async () => {
	const t = await tempDir();
	process.env.NHERMES_TOKEN = TOKEN;
	const path = join(t.dir, "config.yaml");
	writeFileSync(path, `${CONFIG}  - name: nas
    peer: { url: "https://nas.example.com:9119", tokenEnv: NAS_TOKEN }
`);
	const { models } = fauxModels();
	const core = await createCore(loadConfig(path), { models });
	try {
		assert.deepEqual(core.profiles.list().map((b) => b.name).sort(), ["main", "ops"]);
	} finally {
		await core.close();
		await t.cleanup();
	}
});
