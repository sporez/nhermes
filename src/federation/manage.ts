// Editing this gateway's profiles from another member's panel or client. Only when this gateway's owner allowed it
// (Network: "Let other machines manage this machine"). The member sends the same edits this gateway's own
// panel would, and they run through the same services here: this machine's config.yaml is written by this
// machine. Settings that point at this machine's files, hosts or credentials stay local. A member's client
// may read a shared profile's skills, prompt and scheduled tasks, and this machine's MCP servers, without that switch
// (`/federation/read/*`).
import type { Core } from "../app.ts";
import { ApiError } from "../api/errors.ts";
import { settingsPatch } from "../api/ops/manage.ts";
import { Params } from "../api/params.ts";
import { gatewaySettingsJson } from "../api/shapes/manage.ts";
import { type ProfileConfig, ConfigError } from "../config.ts";
import type { Profile } from "../core/profiles.ts";
import type { ProfilePatch } from "../core/settings.ts";
import { HttpError, obj, type Req, Router } from "../http.ts";
import { logger } from "../log.ts";
import { mcpAction, mcpCall, mcpDetail, mcpEdit, mcpList, mcpPatch } from "../mcp/manage.ts";
import { editorView, ownProfiles, promptView, skillsView } from "../panel/views.ts";
import { jobRoutes } from "./manage-jobs.ts";
import { softwareRoutes } from "./manage-software.ts";
import type { MemberRow } from "./members.ts";
import { mcpSignInRoutes } from "./mcp-sign-in.ts";
import { shareable } from "./roster.ts";

const log = logger("manage");

/** The profile settings a member may change: what the panel's profile editor sends. */
export const MEMBER_PROFILE_KEYS = new Set<string>(["displayName", "description", "model", "thinking", "fast", "tools", "skills", "sharedMemory", "recentChats", "approvals", "audience", "default", "instructions"]);

function fields(body: Record<string, unknown>, creating: boolean): ProfilePatch {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(body)) {
		if (k === "name" && creating) continue;
		if (!MEMBER_PROFILE_KEYS.has(k)) throw new HttpError(400, `"${k}" can only be changed on the profile's own machine`);
		out[k] = v;
	}
	return out as ProfilePatch;
}

function settingsCall<T>(fn: () => T): T {
	try {
		return fn();
	} catch (error) {
		if (error instanceof ConfigError) throw new HttpError(400, error.message);
		throw error;
	}
}

export function manageRoutes(core: Core): Router {
	const r = new Router();
	const allowed = (q: Req): MemberRow => {
		if (!q.member) throw new HttpError(401, "Unauthorized");
		if (!core.members.managed()) throw new HttpError(403, `${core.members.self().name} doesn't let other machines manage it; turn on "Let my other machines manage this one" in its Network settings`);
		return q.member;
	};
	const profile = (name: string): Profile => {
		const b = ownProfiles(core).find((x) => x.name === name);
		if (!b) throw new HttpError(404, `no profile named "${name}" on ${core.members.self().name}`);
		return b;
	};
	const changed = (q: Req, what: string, name: string, keys: string[] = []) => log.info(`profile ${what} by a member`, { profile: name, fields: keys, by: q.member!.name });

	r.on("GET", "/federation/manage", async (q) => {
		allowed(q);
		const { keys: _keys, ...view } = await editorView(core);
		// The member's editor gets the settings it can change; hosts, workspaces and key names stay here.
		const profiles = view.profiles.map((b) => ({ ...b, config: Object.fromEntries(Object.entries(b.config).filter(([k]) => k === "name" || MEMBER_PROFILE_KEYS.has(k))) }));
		return { node: core.members.self().name, ...view, profiles };
	});
	r.on("POST", "/federation/manage/profiles", (q) => {
		allowed(q);
		const b = obj(q.body);
		if (typeof b.name !== "string" || !b.name) throw new HttpError(400, "name is required");
		const f = fields(b, true);
		const result = settingsCall(() => core.settings.addProfile({ ...(f as ProfileConfig), name: b.name as string }));
		changed(q, "created", b.name, Object.keys(f));
		return result;
	});
	r.on("PATCH", "/federation/manage/profiles/:name", (q) => {
		allowed(q);
		const name = profile(q.params.name!).name;
		const f = fields(obj(q.body), false);
		const result = settingsCall(() => core.settings.editProfile(name, f));
		changed(q, "edited", name, Object.keys(f));
		return result;
	});
	r.on("DELETE", "/federation/manage/profiles/:name", (q) => {
		allowed(q);
		const name = profile(q.params.name!).name;
		const result = settingsCall(() => core.settings.removeProfile(name));
		changed(q, "removed", name);
		return result;
	});
	r.on("GET", "/federation/manage/profiles/:name/skills", (q) => (allowed(q), skillsView(core, profile(q.params.name!))));
	r.on("PUT", "/federation/manage/profiles/:name/skills/:skill", (q) => {
		allowed(q);
		const enabled = obj(q.body).enabled;
		if (typeof enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
		const b = profile(q.params.name!);
		try {
			core.skills.setEnabled(core.profiles, b, q.params.skill!, enabled);
		} catch (error) {
			if (error instanceof Error && error.name === "UnknownSkill") throw new HttpError(404, error.message);
			throw error;
		}
		changed(q, enabled ? "skill on" : "skill off", b.name, [q.params.skill!]);
		return { ok: true, enabled };
	});
	r.on("GET", "/federation/manage/profiles/:name/prompt", (q) => (allowed(q), promptView(core, profile(q.params.name!))));

	// This machine's MCP servers (src/mcp/manage.ts), under the same switch. Key values never travel: headers
	// name keys as {{secret:NAME}}, set on this machine (or copied with the Keys tab, under its own switch).
	const mcpChanged = (q: Req, what: string, name: string) => log.info(`mcp server ${what} by a member`, { server: name, by: q.member!.name });
	// This machine's gateway settings (defaults, chat titles, time zone, model lists, review, added rules), as its own client API
	// reads and changes them. Ports, addresses, keys and the built-in ground rules stay as they are here.
	r.on("GET", "/federation/manage/settings", (q) => (allowed(q), gatewaySettingsJson(core)));
	r.on("PATCH", "/federation/manage/settings", async (q) => {
		allowed(q);
		try {
			const patch = settingsPatch(new Params(obj(q.body)), core);
			const { restartNeeded } = await core.settings.editGateway(patch, core.models);
			log.info("gateway settings changed by a member", { fields: Object.keys(patch), by: q.member!.name });
			return { settings: gatewaySettingsJson(core), restartNeeded };
		} catch (error) {
			if (error instanceof ApiError) throw new HttpError(error.status, error.message);
			if (error instanceof ConfigError) throw new HttpError(400, error.message);
			throw error;
		}
	});
	r.on("GET", "/federation/manage/mcp", (q) => (allowed(q), { node: core.members.self().name, ...mcpList(core) }));
	r.on("GET", "/federation/manage/mcp/:name", (q) => (allowed(q), mcpCall(() => mcpDetail(core, q.params.name!))));
	r.on("POST", "/federation/manage/mcp", (q) => {
		allowed(q);
		const b = obj(q.body);
		if (typeof b.name !== "string" || !b.name) throw new HttpError(400, "name is required");
		const result = mcpCall(() => core.settings.addMcpServer(b.name as string, mcpPatch(b)));
		mcpChanged(q, "added", b.name);
		return result;
	});
	r.on("PATCH", "/federation/manage/mcp/:name", (q) => {
		allowed(q);
		const result = mcpCall(() => mcpEdit(core, q.params.name!, () => core.settings.editMcpServer(q.params.name!, mcpPatch(obj(q.body)))));
		mcpChanged(q, "edited", q.params.name!);
		return result;
	});
	r.on("DELETE", "/federation/manage/mcp/:name", (q) => {
		allowed(q);
		const result = mcpCall(() => mcpEdit(core, q.params.name!, () => core.settings.removeMcpServer(q.params.name!)));
		mcpChanged(q, "removed", q.params.name!);
		return result;
	});
	mcpSignInRoutes(core, r, "/federation/manage/mcp", (q) => `member:${allowed(q).name}`);
	r.on("POST", "/federation/manage/mcp/:name/:action", (q) => (allowed(q), mcpCall(() => mcpAction(core, q.params.name!, q.params.action!))));

	jobRoutes(core, r, allowed);
	softwareRoutes(core, r, allowed);

	// Reads for a member's client: a profile it can chat with (a shared one; any, when edits are allowed) and this
	// machine's MCP servers. A test of a server changes nothing.
	const readable = (q: Req, name: string): Profile => {
		if (!q.member) throw new HttpError(401, "Unauthorized");
		const b = profile(name);
		if (!core.members.managed() && shareable([b]).length === 0) throw new HttpError(404, `no profile named "${name}" on ${core.members.self().name}`);
		return b;
	};
	const anyMember = (q: Req) => {
		if (!q.member) throw new HttpError(401, "Unauthorized");
	};
	r.on("GET", "/federation/read/profiles/:name/skills", (q) => skillsView(core, readable(q, q.params.name!)));
	r.on("GET", "/federation/read/profiles/:name/prompt", (q) => promptView(core, readable(q, q.params.name!)));
	r.on("GET", "/federation/read/mcp", (q) => (anyMember(q), { node: core.members.self().name, ...mcpList(core) }));
	r.on("GET", "/federation/read/mcp/:name", (q) => (anyMember(q), mcpCall(() => mcpDetail(core, q.params.name!))));
	r.on("POST", "/federation/read/mcp/:name/test", (q) => (anyMember(q), mcpCall(() => mcpAction(core, q.params.name!, "test"))));
	return r;
}
