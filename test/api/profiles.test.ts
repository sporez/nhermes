// Profile settings on the client API: creating, cloning, editing and removing profiles, their settings, skills, prompt
// and approval rules, tool groups, MCP servers (and that no key value is ever in an answer), and a member's
// profile edited on its own machine only once that machine allows it.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Core, createCore } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { type GatewayServer, startServer } from "../../src/server.ts";
import { fauxModels, TOKEN, tempDir } from "../helpers.ts";
import { FakeMcpServer } from "../mcp/server.ts";
import { ApiCallError, ApiSocketClient, http } from "./client.ts";

const SECRET = "api-profiles-test-key-0123456789";

type Gw = { core: Core; server: GatewayServer; api: ReturnType<typeof http> };

async function gateway(root: string, name: string, profiles: string, extra = ""): Promise<Gw> {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "config.yaml");
	writeFileSync(path, `server:\n  host: 127.0.0.1\n  port: 0\nnode:\n  name: ${name}\ndefaults:\n  model: faux/faux-1\nprofiles:\n${profiles}${extra}`);
	const core = await createCore(loadConfig(path), { models: fauxModels().models, mcpTuning: { probeGapMs: 0, backoffBaseMs: 20, backoffCapMs: 80 } });
	const server = await startServer(core, { host: "127.0.0.1", port: 0 });
	return { core, server, api: http(server.port) };
}

const fails = async (p: Promise<unknown>, code: string, message?: RegExp) => {
	await assert.rejects(p, (e: unknown) => e instanceof ApiCallError && e.code === code && (message === undefined || message.test(e.message)));
};

type Profile = { id: string; name: string; displayName: string; description: string; model: { provider: string; id: string }; thinking: string; fast: boolean; toolGroups: string[]; audience: string; isDefault: boolean; kind: string };
type Server = { name: string; url: string; headers: { name: string; value: string | null }[]; profileIds: string[]; enabledForProfile?: boolean; status: { state: string; since: number | null }; toolList?: { name: string }[] };

test("profiles: create, clone, update and delete a local profile; the default profile stays", async () => {
	process.env.NHERMES_TOKEN = TOKEN;
	const { dir, cleanup } = await tempDir();
	const g = await gateway(dir, "alpha", "  - name: main\n    default: true\n    tools: [memory]\n    instructions: Be brief.\n    description: The main profile\n    displayName: Main\n");
	try {
		const created = await g.api<{ profile: Profile }>("POST /profiles", { name: "helper", displayName: "Helper", description: "Helps", model: "faux/faux-1", tools: ["memory", "files"] });
		assert.deepEqual([created.profile.id, created.profile.displayName, created.profile.toolGroups, created.profile.isDefault], ["helper", "Helper", ["memory", "files"], false]);
		await fails(g.api("POST /profiles", { name: "helper" }), "invalid_params", /already exists/);
		await fails(g.api("POST /profiles", { name: "Bad Name" }), "invalid_params", /lowercase/);
		await fails(g.api("POST /profiles", { name: "odd", model: "faux/nope" }), "invalid_params", /no model/);

		const clone = await g.api<{ profile: Profile }>("POST /profiles", { name: "twin", cloneFrom: "main", description: "A twin" });
		assert.deepEqual([clone.profile.toolGroups, clone.profile.description, clone.profile.isDefault, clone.profile.displayName], [["memory"], "A twin", false, "Twin"]);
		assert.equal(g.core.profiles.get("twin")!.instructions, "Be brief.");
		await fails(g.api("POST /profiles", { name: "x", cloneFrom: "nope" }), "profile_not_found");

		const updated = await g.api<{ profile: Profile }>("PATCH /profiles/helper", { displayName: "Helper 2", thinking: "low", audience: "me", tools: ["memory"] });
		assert.deepEqual([updated.profile.displayName, updated.profile.thinking, updated.profile.audience, updated.profile.toolGroups], ["Helper 2", "low", "me", ["memory"]]);
		assert.equal(updated.profile.fast, false);
		assert.equal((await g.api<{ profile: Profile }>("PATCH /profiles/helper", { fast: true })).profile.fast, true);
		assert.equal((await g.api<{ effective: { fast: boolean } }>("GET /profiles/helper/settings")).effective.fast, true);
		await fails(g.api("PATCH /profiles/helper", { fast: "yes" }), "invalid_params", /fast must be true or false/);
		const cleared = await g.api<{ profile: Profile }>("PATCH /profiles/helper", { description: null, fast: null });
		assert.equal(cleared.profile.fast, false);
		assert.equal(cleared.profile.description, "");
		await fails(g.api("PATCH /profiles/helper", {}), "invalid_params", /Nothing to change/);
		await fails(g.api("PATCH /profiles/helper", { tools: ["nonsense"] }), "invalid_params", /unknown tool group/);
		await fails(g.api("PATCH /profiles/helper", { model: "faux/nope" }), "invalid_params");
		await fails(g.api("PATCH /profiles/nope", { displayName: "x" }), "profile_not_found");

		type Choices = { node: string; machines: { name: string; self: boolean; online: boolean }[]; models: string[]; toolGroups: string[]; defaults: { model: string; tools: string[]; recentChats: number }; editableKeys: string[] };
		const here = await g.api<Choices>("GET /profile-choices");
		assert.deepEqual([here.node, here.machines, here.defaults.model, here.defaults.recentChats], ["alpha", [{ name: "alpha", self: true, online: true }], "faux/faux-1", 5]);
		assert.ok(here.models.includes("faux/faux-1") && here.toolGroups.includes("memory") && here.defaults.tools.includes("memory") && here.editableKeys.includes("workspace"));
		assert.equal((await g.api<Choices>("GET /profile-choices", { node: "alpha" })).node, "alpha", "its own name is this gateway");
		await fails(g.api("GET /profile-choices", { node: "nowhere" }), "not_found");
		await fails(g.api("POST /profiles", { name: "lost", node: "nowhere" }), "not_found");

		await fails(g.api("DELETE /profiles/main"), "conflict", /default/);
		assert.deepEqual(await g.api("DELETE /profiles/helper"), { deleted: true });
		assert.equal(g.core.profiles.get("helper"), undefined);
		await fails(g.api("DELETE /profiles/helper"), "profile_not_found");
	} finally {
		await g.server.close();
		await g.core.close();
		await cleanup();
	}
});

test("profiles: settings, skills, prompt and tool groups", async () => {
	process.env.NHERMES_TOKEN = TOKEN;
	const { dir, cleanup } = await tempDir();
	const g = await gateway(dir, "alpha", "  - name: main\n    default: true\n    tools: [memory, skills]\n    instructions: Be brief.\n");
	try {
		const s = await g.api<{ profileId: string; config: Record<string, unknown>; effective: { model: string; tools: string[]; instructions: string; instructionsFrom: string; peer?: boolean }; editableKeys: string[]; choices: { models: string[]; toolGroups: string[] } }>("GET /profiles/main/settings");
		assert.equal(s.profileId, "main");
		assert.deepEqual([s.effective.model, s.effective.tools, s.effective.instructions, s.effective.instructionsFrom], ["faux/faux-1", ["memory", "skills"], "Be brief.", "config"]);
		assert.equal(s.effective.peer, undefined);
		assert.ok(s.editableKeys.includes("workspace") && s.choices.models.includes("faux/faux-1") && s.choices.toolGroups.includes("memory"));

		const skills = await g.api<{ items: { name: string; active: boolean }[]; toolGroupOn: boolean }>("GET /profiles/main/skills");
		assert.equal(skills.toolGroupOn, true);
		await fails(g.api("PUT /profiles/main/skills/nope", { enabled: true }), "not_found");
		await fails(g.api("PUT /profiles/main/skills/nope", {}), "invalid_params");

		const prompt = await g.api<{ prompt: { instructions: string; identity: string; groundRules: string; full: string; tools: string[] } }>("GET /profiles/main/prompt");
		assert.equal(prompt.prompt.instructions, "Be brief.");
		assert.match(prompt.prompt.full, /Be brief\./);

		// Per-profile "always allowed" rules went with the simpler permission model (docs/SECURITY.md).
		await fails(g.api("GET /profiles/main/rules"), "not_found");

		const groups = await g.api<{ items: { name: string; label: string; description: string; tools: string[] }[] }>("GET /tool-groups");
		const files = groups.items.find((x) => x.name === "files")!;
		assert.deepEqual([files.label, files.tools.includes("read")], ["File Operations", true]);
	} finally {
		await g.server.close();
		await g.core.close();
		await cleanup();
	}
});

test("mcp: servers of this gateway are listed, created, edited, tested, switched per profile and removed; no key value is in any answer", async () => {
	process.env.NHERMES_TOKEN = TOKEN;
	process.env.TEST_API_KEY = SECRET;
	const fake = await FakeMcpServer.start([{ name: "list_events", annotations: { readOnlyHint: true } }, { name: "add_event" }], { token: SECRET });
	const { dir, cleanup } = await tempDir();
	const g = await gateway(dir, "alpha", "  - name: main\n    default: true\n    tools: [memory]\n");
	const seen: string[] = [];
	const call = async <T>(route: string, params: Record<string, unknown> = {}) => {
		const r = await g.api<T>(route, params);
		seen.push(JSON.stringify(r));
		return r;
	};
	try {
		await fails(g.api("POST /mcp/servers", { name: "cal", url: fake.url, headers: { Authorization: `Bearer ${SECRET}` } }), "invalid_params", /Keys/);
		await fails(g.api("POST /mcp/servers", { name: "cal", url: fake.url, color: "blue" }), "invalid_params");
		const added = await call<{ server: Server }>("POST /mcp/servers", { name: "cal", url: fake.url, description: "Calendar", headers: { Authorization: "Bearer {{secret:TEST_API_KEY}}" } });
		assert.deepEqual(added.server.headers, [{ name: "Authorization", value: "Bearer {{secret:TEST_API_KEY}}" }]);
		await new Promise<void>((resolve) => {
			const check = () => (g.core.mcp.status()[0]?.state === "online" ? resolve() : undefined);
			check();
			g.core.mcp.onStateChanged(check);
		});

		const list = await call<{ items: Server[]; nextCursor: null }>("GET /mcp/servers", { profileId: "main" });
		assert.deepEqual([list.items[0]!.name, list.items[0]!.enabledForProfile, list.items[0]!.status.state, typeof list.items[0]!.status.since], ["cal", false, "online", "number"]);
		assert.equal((await call<{ items: Server[] }>("GET /mcp/servers")).items[0]!.enabledForProfile, undefined);

		const got = await call<{ server: Server }>("GET /mcp/servers/cal");
		assert.deepEqual(got.server.toolList!.map((t) => t.name), ["list_events", "add_event"]);
		assert.equal((got.server as Server & { maxResultKB: number }).maxResultKB, 64);
		const edited = await call<{ server: Server & { description: string; maxResultKB: number } }>("PATCH /mcp/servers/cal", { description: "Work calendar", maxResultKB: 128, tools: { exclude: ["add_*"] } });
		assert.equal(edited.server.description, "Work calendar");
		assert.equal(edited.server.maxResultKB, 128);
		await fails(g.api("PATCH /mcp/servers/cal", { maxResultKB: 300 }), "invalid_params", /from 4 to 256/);
		await fails(g.api("PATCH /mcp/servers/nope", { enabled: false }), "not_found");

		const tested = await call<{ ok: boolean; toolCount: number }>("POST /mcp/servers/cal/test");
		assert.deepEqual([tested.ok, tested.toolCount], [true, 2]);
		const refreshed = await call<{ ok: boolean; server: Server }>("POST /mcp/servers/cal/refresh");
		assert.deepEqual([refreshed.ok, refreshed.server.name], [true, "cal"]);
		await fails(g.api("POST /mcp/servers/cal/explode"), "invalid_params");

		const on = await call<{ server: Server }>("PUT /mcp/servers/cal/profiles/main", { enabled: true });
		assert.deepEqual([on.server.enabledForProfile, on.server.profileIds], [true, ["main"]]);
		assert.deepEqual(g.core.profiles.get("main")!.toolGroups, ["memory", "mcp:cal"]);
		assert.equal((await call<{ server: Server }>("PUT /mcp/servers/cal/profiles/main", { enabled: false })).server.enabledForProfile, false);
		assert.deepEqual(g.core.profiles.get("main")!.toolGroups, ["memory"]);
		await fails(g.api("PUT /mcp/servers/nope/profiles/main", { enabled: true }), "not_found");
		await fails(g.api("PUT /mcp/servers/cal/profiles/nope", { enabled: true }), "profile_not_found");

		await g.api("PUT /mcp/servers/cal/profiles/main", { enabled: true });
		const groups = await call<{ items: { name: string; label: string; description: string; tools: string[] }[] }>("GET /tool-groups");
		const cal = groups.items.find((x) => x.name === "mcp:cal")!;
		assert.deepEqual([cal.label, cal.description], ["MCP: cal", "Work calendar"]);

		assert.deepEqual(await g.api("DELETE /mcp/servers/cal"), { deleted: true });
		assert.deepEqual(g.core.profiles.get("main")!.toolGroups, ["memory"]);
		assert.deepEqual((await g.api<{ items: Server[] }>("GET /mcp/servers")).items, []);
		for (const text of seen) assert.ok(!text.includes(SECRET), "a key value appeared in an answer");
	} finally {
		await g.server.close();
		await g.core.close();
		await fake.stop();
		delete process.env.TEST_API_KEY;
		await cleanup();
	}
});

test("a member's profile is edited on its own machine, once that machine allows it", async () => {
	process.env.NHERMES_TOKEN = TOKEN;
	let offline = false;
	const fake = await FakeMcpServer.start([{ name: "ping" }]);
	const { dir, cleanup } = await tempDir();
	const a = await gateway(dir, "alpha", "  - name: main\n    default: true\n");
	const b = await gateway(dir, "beta", "  - name: nasbot\n    default: true\n    description: Runs on the NAS\n    tools: [memory, skills]\n    workspace: nas-space\n  - name: secret\n    private: true\n", `mcp:\n  servers:\n    cal:\n      url: ${fake.url}\n`);
	try {
		await b.core.members.join(a.core.members.invite().code);
		await Promise.all([a.core.roster.sync(), b.core.roster.sync()]);
		const id = "nasbot-beta";

		// Off by default on beta: every edit and the editor's settings are refused with beta's own message. What a
		// client shows for a profile it chats with (skills, prompt, MCP servers) can still be read.
		await fails(a.api(`PATCH /profiles/${id}`, { description: "Changed" }), "not_allowed", /beta doesn't let other machines manage it/);
		await fails(a.api(`GET /profiles/${id}/settings`), "not_allowed");
		await fails(a.api(`PUT /profiles/${id}/skills/anything`, { enabled: true }), "not_allowed");
		assert.ok(Array.isArray((await a.api<{ items: unknown[] }>(`GET /profiles/${id}/skills`)).items));
		assert.ok((await a.api<{ prompt: { full: string } }>(`GET /profiles/${id}/prompt`)).prompt.full.length > 0);
		assert.deepEqual((await a.api<{ items: { name: string }[] }>("GET /mcp/servers", { profileId: id })).items.map((x) => x.name), ["cal"]);
		// A private profile is not shared: with edits off, a member cannot read it either.
		const beta = a.core.members.byName("beta")!;
		await assert.rejects(a.core.members.call(beta, "/federation/read/profiles/secret/skills", undefined, "GET"), (e: { status: number }) => e.status === 404);
		await assert.rejects(a.core.members.call(beta, "/federation/read/profiles/secret/prompt", undefined, "GET"), (e: { status: number }) => e.status === 404);
		assert.equal(b.core.profiles.get("nasbot")!.description, "Runs on the NAS");

		await fails(a.api("GET /profile-choices", { node: "beta" }), "not_allowed");
		await fails(a.api("GET /gateway/settings", { node: "beta" }), "not_allowed");
		await fails(a.api("PATCH /gateway/settings", { node: "beta", addedRules: "x" }), "not_allowed");
		await fails(a.api("GET /gateway/settings", { node: "gamma" }), "not_found");
		await fails(a.api("POST /profiles", { name: "newbie", node: "beta" }), "not_allowed");

		b.core.members.setManaged(true);
		// A member's profile's settings name none of its machine's keys: those are given on that machine.
		const theirs = await a.api<{ choices: Record<string, unknown>; editableKeys: string[] }>(`GET /profiles/${id}/settings`);
		assert.equal(theirs.choices.keys, undefined);
		assert.ok(!theirs.editableKeys.includes("secrets"));
		await fails(a.api(`PATCH /profiles/${id}`, { secrets: ["X_KEY"] }), "invalid_params", /only on beta/);
		// Beta's gateway settings, read and changed from here; this gateway's own name is this gateway.
		assert.equal((await a.api<{ node: string }>("GET /gateway/settings", { node: "beta" })).node, "beta");
		assert.equal((await a.api<{ node: string }>("GET /gateway/settings", { node: "alpha" })).node, "alpha");
		const set = await a.api<{ settings: { node: string; addedRules: string }; restartNeeded: string[] }>("PATCH /gateway/settings", { node: "beta", addedRules: "Be quiet at night." });
		assert.deepEqual([set.settings.node, set.settings.addedRules, set.restartNeeded], ["beta", "Be quiet at night.", []]);
		assert.equal(b.core.config.addedRules, "Be quiet at night.");
		assert.equal(a.core.config.addedRules, undefined);
		await fails(a.api("PATCH /gateway/settings", { node: "beta", defaults: { model: "nope/none" } }), "invalid_params");
		await fails(a.api("PATCH /gateway/settings", { node: "beta", chatTitles: { model: "nope/none" } }), "invalid_params");
		await a.api("PATCH /gateway/settings", { node: "beta", chatTitles: { enabled: true, model: "faux/faux-2" } });
		assert.deepEqual(b.core.config.chatTitles, { enabled: true, model: "faux/faux-2" });
		assert.deepEqual(a.core.config.chatTitles, { enabled: false, model: null });
		// A new profile on beta: made there, with beta's choices, and listed here as beta's.
		const there = await a.api<{ node: string; machines: { name: string; self: boolean }[]; models: string[]; defaults: { tools: string[] }; editableKeys: string[] }>("GET /profile-choices", { node: "beta" });
		assert.deepEqual([there.node, there.machines.map((m) => [m.name, m.self])], ["beta", [["alpha", true], ["beta", false]]]);
		assert.ok(there.models.includes("faux/faux-1") && there.defaults.tools.length > 0 && !there.editableKeys.includes("workspace"));
		const made = await a.api<{ profile: Profile }>("POST /profiles", { name: "newbie", node: "beta", displayName: "Newbie", tools: ["memory"] });
		assert.deepEqual([made.profile.id, made.profile.kind, made.profile.displayName, made.profile.toolGroups], ["newbie-beta", "member", "Newbie", []]);
		assert.deepEqual(b.core.profiles.get("newbie")!.toolGroups, ["memory"]);
		assert.equal(a.core.profiles.get("newbie"), undefined, "nothing is made on alpha");
		await fails(a.api("POST /profiles", { name: "newbie", node: "beta" }), "invalid_params", /already exists/);
		await fails(a.api("POST /profiles", { name: "far", node: "beta", workspace: "/tmp/x" }), "invalid_params", /only on beta/);
		await fails(a.api("POST /profiles", { name: "far", node: "beta", cloneFrom: "main" }), "invalid_params");
		const hidden = await a.api<{ profile: Profile | null }>("POST /profiles", { name: "hush", node: "beta", audience: "me" });
		assert.equal(hidden.profile, null, "a just-me profile is not shared");
		assert.equal(b.core.profiles.get("hush")!.audience, "me");
		const updated = await a.api<{ profile: Profile }>(`PATCH /profiles/${id}`, { description: "Changed", displayName: "Nas" });
		assert.deepEqual([updated.profile.id, updated.profile.description, updated.profile.displayName, updated.profile.kind], [id, "Changed", "Nas", "member"]);
		assert.equal(b.core.profiles.get("nasbot")!.description, "Changed");
		// Settings that point at that machine's files stay there.
		await fails(a.api(`PATCH /profiles/${id}`, { workspace: "/tmp/x" }), "invalid_params", /only on beta/);
		await fails(a.api(`PATCH /profiles/${id}`, {}), "invalid_params", /Nothing to change/);
		await fails(a.api(`PATCH /profiles/${id}`, { tools: ["nonsense"] }), "invalid_params");

		const s = await a.api<{ profileId: string; effective: { description: string; tools: string[] }; config: Record<string, unknown>; editableKeys: string[]; choices: { models: string[] } }>(`GET /profiles/${id}/settings`);
		assert.deepEqual([s.profileId, s.effective.description, s.effective.tools], [id, "Changed", ["memory", "skills"]]);
		assert.equal(s.config.workspace, undefined, "files stay on that machine");
		assert.ok(!s.editableKeys.includes("workspace") && s.choices.models.includes("faux/faux-1"));

		assert.equal((await a.api<{ toolGroupOn: boolean }>(`GET /profiles/${id}/skills`)).toolGroupOn, true);
		await fails(a.api(`PUT /profiles/${id}/skills/nope`, { enabled: true }), "not_found");
		assert.equal((await a.api<{ prompt: { identity: string } }>(`GET /profiles/${id}/prompt`)).prompt.identity.includes("nasbot"), true);

		// Beta's MCP servers, and its profile's switch for one.
		const list = await a.api<{ items: Server[] }>("GET /mcp/servers", { profileId: id });
		assert.deepEqual(list.items.map((x) => [x.name, x.enabledForProfile]), [["cal", false]]);
		assert.deepEqual((await a.api<{ items: Server[] }>("GET /mcp/servers")).items, [], "without a profile it is this gateway's own");
		const on = await a.api<{ server: Server }>("PUT /mcp/servers/cal/profiles/" + id, { enabled: true });
		assert.equal(on.server.enabledForProfile, true);
		assert.deepEqual(b.core.profiles.get("nasbot")!.toolGroups, ["memory", "skills", "mcp:cal"]);
		const edited = await a.api<{ server: Server & { description: string } }>("PATCH /mcp/servers/cal", { profileId: id, description: "From alpha" });
		assert.equal(edited.server.description, "From alpha");

		await fails(a.api(`DELETE /profiles/${id}`), "conflict", /default/);
		const extra = await b.core.settings.addProfile({ name: "spare" });
		assert.deepEqual(extra.added, ["spare"]);
		await a.core.roster.sync();
		assert.deepEqual(await a.api("DELETE /profiles/spare-beta"), { deleted: true });
		assert.equal(b.core.profiles.get("spare"), undefined);

		// Offline: the member being unreachable is reported as such.
		await b.server.close();
		offline = true;
		await fails(a.api(`PATCH /profiles/${id}`, { description: "Again" }), "member_offline");
	} finally {
		if (!offline) await b.server.close();
		await a.server.close();
		await a.core.close();
		await b.core.close();
		await fake.stop();
		await cleanup();
	}
});

test("a change to a profile's settings is announced to the app as profiles.changed", async () => {
	process.env.NHERMES_TOKEN = TOKEN;
	const { dir, cleanup } = await tempDir();
	const g = await gateway(dir, "alpha", "  - name: main\n    default: true\n    tools: [memory]\n");
	const app = await ApiSocketClient.connect(g.server.port);
	try {
		await g.api("PATCH /profiles/main", { description: "Now described" });
		await app.waitEvent("profiles.changed");
	} finally {
		await app.close();
		await g.server.close();
		await g.core.close();
		await cleanup();
	}
});
