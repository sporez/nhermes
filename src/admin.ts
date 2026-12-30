// Admin API for the CLI (the gateway token, as Bearer). The CLI never opens the databases itself: the running
// gateway is their only owner (src/core/backup.ts copies them while it runs).
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Core } from "./app.ts";
import { type ProfileConfig, ConfigError } from "./config.ts";
import { makeBackup } from "./core/backup.ts";
import { ProfileKeyError } from "./core/profile-keys.ts";
import { SecretError } from "./core/secrets.ts";
import { UpdateError } from "./core/updates.ts";
import type { ProfilePatch, GatewayPatch } from "./core/settings.ts";
import { loginCall, remoteLoginRoutes } from "./federation/logins.ts";
import { mcpSignInRoutes } from "./federation/mcp-sign-in.ts";
import { mcpAction, mcpCall, mcpDetail, mcpEdit, mcpList, mcpPatch } from "./mcp/manage.ts";
import { PanelAuth } from "./panel/auth.ts";
import { HttpError, obj, Router } from "./http.ts";

export function adminRoutes(core: Core): Router {
	const r = new Router();
	r.on("GET", "/admin/status", () => ({
		profiles: core.profiles.list().map((b) => ({ name: b.name, model: `${b.model.provider}/${b.model.modelId}`, host: b.config.host?.ssh.host ?? null, tools: b.toolGroups })),
		running: core.sessions.runningCount(),
		jobs: core.scheduler.list().map((j) => ({ id: j.id, profile: j.profile, enabled: j.enabled === 1, next: j.next_run_at, last: core.scheduler.lastRun(j.id)?.status ?? null })),
		schema: core.db.schemaVersion,
		notifier: core.notifier.name,
	}));
	r.on("POST", "/admin/backup", (q) => {
		const b = obj(q.body);
		const out = typeof b.out === "string" && b.out ? b.out : join(core.config.dataDir, "..", `nhermes-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.tar.gz`);
		return makeBackup(core, out, b.includeSecrets === true);
	});
	r.on("POST", "/admin/hosts/:profile/scan", async (q) => {
		const profile = core.profiles.get(q.params.profile!);
		if (!profile?.config.host) throw new HttpError(404, "profile has no host");
		return core.hosts.scan(profile);
	});
	r.on("POST", "/admin/hosts/:profile/trust", async (q) => {
		const profile = core.profiles.get(q.params.profile!);
		if (!profile?.config.host) throw new HttpError(404, "profile has no host");
		const lines = obj(q.body).lines;
		if (!Array.isArray(lines) || lines.some((l) => typeof l !== "string")) throw new HttpError(400, "lines required");
		await core.hosts.trust(profile, lines as string[]);
		core.hosts.reset(profile.name);
		return { ok: true };
	});
	r.on("GET", "/admin/memory/:profile", (q) => {
		const profile = core.profiles.get(q.params.profile!);
		if (!profile) throw new HttpError(404, "unknown profile");
		const query = q.query.get("q");
		return { items: query ? core.memory.search(profile, query, { limit: 50 }) : core.memory.list(profile, { limit: 200 }) };
	});
	r.on("POST", "/admin/memory/:profile", (q) => {
		const profile = core.profiles.get(q.params.profile!);
		if (!profile) throw new HttpError(404, "unknown profile");
		const b = obj(q.body);
		if (typeof b.text !== "string") throw new HttpError(400, "text required");
		return core.memory.add(profile, { body: b.text, title: typeof b.title === "string" ? b.title : undefined, pinned: b.pinned === true, space: typeof b.space === "string" ? b.space : undefined, source: "owner" });
	});
	r.on("DELETE", "/admin/memory/:profile/:id", (q) => {
		const profile = core.profiles.get(q.params.profile!);
		if (!profile) throw new HttpError(404, "unknown profile");
		return { deleted: core.memory.forget(profile, Number(q.params.id)) };
	});

	// Configuration: read, reload, and edit config.yaml through the running gateway.
	r.on("GET", "/admin/config", () => configView(core));
	r.on("POST", "/admin/reload", () => settingsCall(() => core.settings.reload()));
	r.on("POST", "/admin/profiles", (q) => {
		const b = obj(q.body);
		if (typeof b.name !== "string") throw new HttpError(400, "name required");
		const fields = profileFields(b, true) as ProfileConfig;
		return settingsCall(async () => {
			await core.profileKeys.checkEdit(undefined, fields.secrets);
			return core.settings.addProfile({ ...fields, name: b.name as string });
		});
	});
	r.on("PATCH", "/admin/profiles/:name", (q) =>
		settingsCall(async () => {
			const fields = profileFields(obj(q.body), false);
			await core.profileKeys.checkEdit(q.params.name!, fields.secrets);
			return core.settings.editProfile(q.params.name!, fields);
		}),
	);
	r.on("DELETE", "/admin/profiles/:name", (q) => settingsCall(() => core.settings.removeProfile(q.params.name!)));
	r.on("PATCH", "/admin/gateway", (q) => settingsCall(() => core.settings.editGateway(obj(q.body) as GatewayPatch, core.models)));
	r.on("GET", "/admin/software", () => core.updates.status());
	r.on("POST", "/admin/software/check", () => updateCall(() => core.updates.check()));
	r.on("POST", "/admin/software/update", () => updateCall(() => core.updates.update()));
	r.on("GET", "/admin/software/all", () => ({ update: core.updateAll.status() }));
	r.on("POST", "/admin/software/all", () => updateCall(() => ({ update: core.updateAll.start() })));
	r.on("POST", "/admin/software/rollback", () => updateCall(() => core.updates.rollback()));
	r.on("GET", "/admin/secrets", async () => ({ secrets: await core.secrets.list() }));
	r.on("PUT", "/admin/secrets/:name", (q) => secretCall(() => core.secrets.set(q.params.name!, String(obj(q.body).value ?? ""))));
	r.on("DELETE", "/admin/secrets/:name", (q) => secretCall(() => core.profileKeys.remove(q.params.name!)));
	r.on("POST", "/admin/secrets/token/new", () => secretCall(() => core.secrets.newToken()));
	r.on("GET", "/admin/logins", async () => ({ providers: await core.logins.list() }));
	r.on("POST", "/admin/logins", (q) => {
		const provider = obj(q.body).provider;
		if (typeof provider !== "string" || !provider) throw new HttpError(400, "provider required");
		return loginCall(() => core.logins.start(provider, "cli"));
	});
	r.on("GET", "/admin/logins/:id", (q) => loginCall(() => core.logins.get(q.params.id!)));
	r.on("POST", "/admin/logins/:id/answer", (q) => {
		const value = obj(q.body).value;
		if (typeof value !== "string") throw new HttpError(400, "value required");
		return loginCall(() => core.logins.answer(q.params.id!, value));
	});
	r.on("DELETE", "/admin/logins/providers/:provider", (q) => loginCall(() => core.logins.logout(q.params.provider!, "cli")));
	r.on("DELETE", "/admin/logins/:id", (q) => loginCall(() => core.logins.cancel(q.params.id!, "cli")));
	remoteLoginRoutes(core, r, "/admin/remote");
	// MCP servers (`nhermes mcp`), the same calls the panel makes (src/mcp/manage.ts).
	r.on("GET", "/admin/mcp", () => mcpList(core));
	r.on("GET", "/admin/mcp/:name", (q) => mcpCall(() => mcpDetail(core, q.params.name!)));
	r.on("POST", "/admin/mcp", (q) => {
		const b = obj(q.body);
		if (typeof b.name !== "string" || !b.name) throw new HttpError(400, "name is required");
		return mcpCall(() => core.settings.addMcpServer(b.name as string, mcpPatch(b)));
	});
	r.on("PATCH", "/admin/mcp/:name", (q) => mcpCall(() => mcpEdit(core, q.params.name!, () => core.settings.editMcpServer(q.params.name!, mcpPatch(obj(q.body))))));
	r.on("DELETE", "/admin/mcp/:name", (q) => mcpCall(() => mcpEdit(core, q.params.name!, () => core.settings.removeMcpServer(q.params.name!))));
	mcpSignInRoutes(core, r, "/admin/mcp", () => "cli");
	r.on("POST", "/admin/mcp/:name/:action", (q) => mcpCall(() => mcpAction(core, q.params.name!, q.params.action!)));
	r.on("POST", "/admin/panel/password", (q) => {
		const p = obj(q.body).password;
		try {
			new PanelAuth(core.db).setPassword(typeof p === "string" && p ? p : null);
		} catch (error) {
			throw new HttpError(400, error instanceof Error ? error.message : String(error));
		}
		return { ok: true, passwordSet: typeof p === "string" && p !== "" };
	});
	return r;
}

/** Keys a profile entry may carry (the name is the route's or the create body's). */
const PROFILE_KEYS = new Set<string>([
	"displayName",
	"description",
	"default",
	"instructions",
	"soulFile",
	"model",
	"thinking",
	"fast",
	"tools",
	"skills",
	"sharedMemory",
	"recentChats",
	"approvals",
	"audience",
	"workspace",
	"host",
	"secrets",
	"browser",
]);

function profileFields(body: Record<string, unknown>, creating: boolean): ProfilePatch {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(body)) {
		if (k === "name" && creating) continue;
		if (!PROFILE_KEYS.has(k)) throw new HttpError(400, `unknown profile setting "${k}"`);
		out[k] = v;
	}
	return out as ProfilePatch;
}

function updateCall<T>(fn: () => T): T {
	try {
		return fn();
	} catch (error) {
		if (error instanceof UpdateError) throw new HttpError(error.status, error.message);
		throw error;
	}
}

async function secretCall<T>(fn: () => T | Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof SecretError) throw new HttpError(error.status, error.message);
		throw error;
	}
}

async function settingsCall<T>(fn: () => T | Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof ConfigError || error instanceof ProfileKeyError) throw new HttpError(400, error.message);
		throw error;
	}
}

/** The gateway's settings and every profile: its config entry, what is in effect, and runtime overrides. */
export function configView(core: Pick<Core, "config" | "toolGroups" | "profiles">) {
	const c = core.config;
	return {
		configPath: c.configPath,
		gateway: { server: c.server, defaults: c.defaults, timezone: c.timezone, chatTitles: c.chatTitles, replySuggestions: c.replySuggestions },
		toolGroups: [...core.toolGroups.keys()],
		profiles: core.profiles.list().map((b) => ({
			name: b.name,
			config: b.config,
			effective: {
				displayName: b.displayName,
				description: b.description,
				model: `${b.model.provider}/${b.model.modelId}`,
				thinking: b.thinking,
				fast: b.fast,
				tools: b.toolGroups,
				approvals: b.approvals.mode,
				recentChats: b.recentChats,
				audience: b.audience,
				default: b.isDefault,
				peer: b.isPeer,
				instructions: b.instructions,
				instructionsFrom: core.profiles.overrides(b.name).instructions !== undefined ? "override" : b.config.instructions ? "config" : existsSync(core.profiles.soulPath(b.config)) ? "soul file" : "default",
			},
			overrides: core.profiles.overrides(b.name),
		})),
	};
}
