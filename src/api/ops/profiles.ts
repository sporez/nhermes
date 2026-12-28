// Profiles' settings (docs/API.md "Profile settings"): creating, editing and removing profiles, their skills, approval
// rules and system prompt, the tool groups, and the gateway's MCP servers. All owner-only. A member's profile
// is edited on its own machine through /federation/manage (src/federation/manage.ts), when that machine's
// owner allows it; that machine's answers are shaped here the same as this gateway's own.
import type { ProfileConfig } from "../../config.ts";
import type { Profile } from "../../core/profiles.ts";
import { PROFILE_NAME, PROFILE_NAME_RULE, cloneEntry } from "../../core/profile-entry.ts";
import type { ProfilePatch } from "../../core/settings.ts";
import { manageCall, manageWrite } from "../../federation/manage-client.ts";
import { MEMBER_PROFILE_KEYS } from "../../federation/manage.ts";
import { mcpAction, mcpDetail, mcpList, mcpPatch, refuseShared, sharedServerView, mcpServerView, setProfileMcp } from "../../mcp/manage.ts";
import { editorView, promptView, skillsView } from "../../panel/views.ts";
import { ApiError } from "../errors.ts";
import { profileOf, networkNode } from "../lookup.ts";
import type { Op, OpContext } from "../ops.ts";
import type { Params } from "../params.ts";
import { profileJson } from "../shapes/chat.ts";
import { choicesJson, type EditorEntry, mcpJson, settingsJson, toolGroupsJson } from "../shapes/profiles.ts";

/** Every setting of a profile's config entry the owner may change on this machine. */
const LOCAL_KEYS = [...MEMBER_PROFILE_KEYS, "soulFile", "workspace", "host", "secrets", "browser", "desktop"];

const member = (profile: Profile) => profile.remote!;
const profilePath = (profile: Profile, tail = "") => `/federation/manage/profiles/${encodeURIComponent(member(profile).profile)}${tail}`;
/** Reads the member answers without its edit switch (src/federation/manage.ts `/federation/read/*`). */
const readPath = (profile: Profile, tail: string) => `/federation/read/profiles/${encodeURIComponent(member(profile).profile)}${tail}`;

/** The profile an `id` names, owner only (a network member never reaches these). */
function target(p: Params, cx: OpContext, key = "id"): Profile {
	return profileOf(cx, p.str(key));
}

function localOnly(profile: Profile, what: string): void {
	if (profile.remote) throw new ApiError("not_available", `${what} are kept on ${profile.remote.node}.`);
}

/** The settings in a request, by name, for the keys given. */
function fieldsOf(p: Params, keys: readonly string[]): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const k of keys) if (p.raw[k] !== undefined) out[k] = p.raw[k];
	return out;
}

function checkModel(cx: OpContext, fields: Record<string, unknown>): void {
	const m = fields.model;
	if (m === undefined || m === null) return;
	const i = typeof m === "string" ? m.indexOf("/") : -1;
	if (typeof m !== "string" || i <= 0 || !cx.core.models.getModel(m.slice(0, i), m.slice(i + 1))) throw new ApiError("invalid_params", `There is no model ${String(m)} on this gateway (use provider/id).`);
}

/** A member's editor entry for one of its profiles, with its choices. */
async function memberEditor(cx: OpContext, profile: Profile) {
	const r = await manageCall<{ toolGroups: string[]; models: string[]; fastModels: string[]; spaces: string[]; profiles: EditorEntry[] }>(cx.core, member(profile).node, "GET", "/federation/manage", undefined, 10_000);
	const entry = r.profiles.find((b) => b.name === member(profile).profile);
	if (!entry) throw new ApiError("profile_not_found", `${member(profile).node} has no profile named ${member(profile).profile}.`);
	return { entry, choices: r };
}

function refreshed(cx: OpContext, profile: Profile) {
	return profileJson(cx.core, cx.core.profiles.get(profile.name) ?? profile);
}

/** This gateway and its network members, for choosing where a new profile runs. */
function machinesOf(cx: OpContext) {
	return [{ name: cx.core.members.self().name, self: true, online: true }, ...cx.core.members.list().map((m) => ({ name: m.name, self: false, online: m.reachable }))];
}

async function choices(p: Params, cx: OpContext) {
	const node = networkNode(p, cx);
	if (node) {
		const r = await manageCall<Parameters<typeof choicesJson>[2]>(cx.core, node, "GET", "/federation/manage", undefined, 10_000);
		return choicesJson(node, machinesOf(cx), r, [...MEMBER_PROFILE_KEYS]);
	}
	return choicesJson(cx.core.members.self().name, machinesOf(cx), await editorView(cx.core), LOCAL_KEYS);
}

/** A new profile on a network member, made there with the settings members may give it. */
async function createOnMember(p: Params, cx: OpContext, node: string, name: string) {
	if (p.optStr("cloneFrom")) throw new ApiError("invalid_params", "cloneFrom works only for a profile on this gateway.");
	const other = LOCAL_KEYS.filter((k) => !MEMBER_PROFILE_KEYS.has(k) && p.raw[k] !== undefined);
	if (other.length > 0) throw new ApiError("invalid_params", `${other.join(", ")} can be set only on ${node}, in its own settings.`);
	const fields = fieldsOf(p, [...MEMBER_PROFILE_KEYS]);
	for (const [k, v] of Object.entries(fields)) if (v === null) delete fields[k];
	await manageWrite(cx.core, node, "POST", "/federation/manage/profiles", { ...fields, name });
	// A profile not shared with the network is not listed here.
	const profile = cx.core.profiles.list().find((b) => b.remote?.node === node && b.remote.profile === name);
	return { profile: profile ? profileJson(cx.core, profile) : null };
}

async function create(p: Params, cx: OpContext) {
	const name = p.str("name").trim();
	if (!PROFILE_NAME.test(name)) throw new ApiError("invalid_params", `name: ${PROFILE_NAME_RULE}.`);
	const node = networkNode(p, cx);
	if (node) return createOnMember(p, cx, node, name);
	let entry: ProfileConfig = { name };
	const from = p.optStr("cloneFrom");
	if (from) {
		const source = profileOf(cx, from);
		localOnly(source, "Settings to copy");
		entry = cloneEntry(source, name);
	}
	const fields = fieldsOf(p, LOCAL_KEYS);
	for (const [k, v] of Object.entries(fields)) if (v === null) delete fields[k];
	checkModel(cx, fields);
	await cx.core.profileKeys.checkEdit(undefined, fields.secrets);
	cx.core.settings.addProfile({ ...entry, ...fields, name } as ProfileConfig);
	return { profile: profileJson(cx.core, cx.core.profiles.get(name)!) };
}

async function update(p: Params, cx: OpContext) {
	const profile = target(p, cx);
	if (profile.remote) {
		const other = LOCAL_KEYS.filter((k) => !MEMBER_PROFILE_KEYS.has(k) && p.raw[k] !== undefined);
		if (other.length > 0) throw new ApiError("invalid_params", `${other.join(", ")} change only on ${profile.remote.node}, in its own settings.`);
		const body = fieldsOf(p, [...MEMBER_PROFILE_KEYS]);
		if (Object.keys(body).length === 0) throw new ApiError("invalid_params", "Nothing to change.");
		await manageWrite(cx.core, profile.remote.node, "PATCH", profilePath(profile), body);
		return { profile: refreshed(cx, profile) };
	}
	const fields = fieldsOf(p, LOCAL_KEYS);
	if (Object.keys(fields).length === 0) throw new ApiError("invalid_params", "Nothing to change.");
	checkModel(cx, fields);
	await cx.core.profileKeys.checkEdit(profile.name, fields.secrets);
	cx.core.settings.editProfile(profile.name, fields as ProfilePatch);
	return { profile: refreshed(cx, profile) };
}

async function remove(p: Params, cx: OpContext) {
	const profile = target(p, cx);
	if (profile.remote) {
		try {
			await manageWrite(cx.core, profile.remote.node, "DELETE", profilePath(profile), {});
		} catch (error) {
			if (error instanceof ApiError || !(error instanceof Error) || !/default/.test(error.message)) throw error;
			throw new ApiError("conflict", error.message);
		}
		return { deleted: true };
	}
	if (profile.isDefault) throw new ApiError("conflict", "The default profile cannot be removed; make another profile the default first.");
	cx.core.settings.removeProfile(profile.name);
	return { deleted: true };
}

async function settings(p: Params, cx: OpContext) {
	const profile = target(p, cx);
	if (profile.remote) {
		const { entry, choices } = await memberEditor(cx, profile);
		return settingsJson(profile.name, entry, choices, [...MEMBER_PROFILE_KEYS]);
	}
	const view = await editorView(cx.core);
	const entry = view.profiles.find((b) => b.name === profile.name);
	if (!entry) throw new ApiError("profile_not_found", `No profile with id ${profile.name}.`);
	return settingsJson(profile.name, entry, view, LOCAL_KEYS);
}

async function skills(p: Params, cx: OpContext) {
	const profile = target(p, cx);
	const v = profile.remote ? await manageCall<ReturnType<typeof skillsView>>(cx.core, profile.remote.node, "GET", readPath(profile, "/skills")) : skillsView(cx.core, profile);
	return { items: v.skills, toolGroupOn: v.toolGroupOn, allGlobal: v.allGlobal };
}

async function setSkill(p: Params, cx: OpContext) {
	const profile = target(p, cx);
	const name = p.str("name");
	const enabled = p.optBool("enabled");
	if (enabled === undefined) throw new ApiError("invalid_params", "enabled is required.");
	let items: ReturnType<typeof skillsView>["skills"];
	if (profile.remote) {
		await manageCall(cx.core, profile.remote.node, "PUT", profilePath(profile, `/skills/${encodeURIComponent(name)}`), { enabled });
		items = (await manageCall<ReturnType<typeof skillsView>>(cx.core, profile.remote.node, "GET", readPath(profile, "/skills"))).skills;
	} else {
		cx.core.skills.setEnabled(cx.core.profiles, profile, name, enabled);
		items = skillsView(cx.core, profile).skills;
	}
	const skill = items.find((s) => s.name === name);
	if (!skill) throw new ApiError("not_found", `No skill named ${name}.`);
	return { skill };
}

async function prompt(p: Params, cx: OpContext) {
	const profile = target(p, cx);
	const v = profile.remote ? await manageCall<Awaited<ReturnType<typeof promptView>>>(cx.core, profile.remote.node, "GET", readPath(profile, "/prompt")) : await promptView(cx.core, profile);
	return { prompt: v };
}

/** The profile an MCP call is about, when it names a member's: its machine answers. Without `profileId`, this gateway. */
export function mcpTarget(p: Params, cx: OpContext, key = "profileId"): Profile | undefined {
	const id = p.optStr(key);
	if (!id) return undefined;
	const profile = profileOf(cx, id);
	return profile.remote ? profile : undefined;
}

/** The name `enabledForProfile` is about, on the machine that owns the server: the named profile's own name there. */
function profileNameOf(p: Params, cx: OpContext): string | undefined {
	const id = p.optStr("profileId");
	if (!id) return undefined;
	const profile = profileOf(cx, id);
	return profile.remote ? profile.remote.profile : profile.name;
}

/** The fields of an MCP server in a request: its settings only (not the ids that route the call). */
function mcpFields(p: Params): Record<string, unknown> {
	const { profileId: _b, name: _n, id: _i, action: _a, ...rest } = p.raw;
	return rest;
}

/** A member's MCP servers: reads and tests need no edit switch there (`/federation/read/mcp`), changes do. */
async function mcpOn<T>(cx: OpContext, profile: Profile, method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
	const read = method === "GET" || (method === "POST" && path.endsWith("/test"));
	return manageCall<T>(cx.core, member(profile).node, method, `/federation/${read ? "read" : "manage"}/mcp${path}`, body, timeoutMs);
}

/** An MCP server's answer from a member, in this API's shape. */
function mcpShaped(answer: unknown, profile: Profile | undefined) {
	return mcpJson(answer as Parameters<typeof mcpJson>[0], profile ? member(profile).profile : undefined);
}

export const profileOps: Op[] = [
	{ name: "profiles.create", http: "POST /profiles", handle: create },
	{ name: "profiles.update", http: "PATCH /profiles/:id", handle: update },
	{ name: "profiles.delete", http: "DELETE /profiles/:id", handle: remove },
	{ name: "profiles.settings", http: "GET /profiles/:id/settings", handle: settings },
	{ name: "profiles.choices", http: "GET /profile-choices", handle: choices },
	{ name: "profiles.skills", http: "GET /profiles/:id/skills", handle: skills },
	{ name: "profiles.setSkill", http: "PUT /profiles/:id/skills/:name", handle: setSkill },
	{ name: "profiles.prompt", http: "GET /profiles/:id/prompt", handle: prompt },
	{ name: "toolGroups.list", http: "GET /tool-groups", handle: (_p, cx) => ({ items: toolGroupsJson(cx.core), nextCursor: null }) },
	{
		name: "mcp.list",
		http: "GET /mcp/servers",
		handle: async (p, cx) => {
			const profile = mcpTarget(p, cx);
			const { servers, collisions } = profile ? await mcpOn<ReturnType<typeof mcpList>>(cx, profile, "GET", "", undefined, 5000) : mcpList(cx.core);
			return { items: servers.map((s) => mcpJson(s, profileNameOf(p, cx))), nextCursor: null, collisions };
		},
	},
	{
		name: "mcp.get",
		http: "GET /mcp/servers/:name",
		handle: async (p, cx) => {
			const profile = mcpTarget(p, cx);
			const name = p.str("name");
			return { server: profile ? mcpShaped(await mcpOn(cx, profile, "GET", `/${encodeURIComponent(name)}`), profile) : mcpJson(mcpDetail(cx.core, name), profileNameOf(p, cx)) };
		},
	},
	{
		name: "mcp.create",
		http: "POST /mcp/servers",
		handle: async (p, cx) => {
			const profile = mcpTarget(p, cx);
			const name = p.str("name");
			const fields = mcpFields(p);
			if (profile) {
				await mcpOn(cx, profile, "POST", "", { name, ...fields });
				return { server: mcpShaped(await mcpOn(cx, profile, "GET", `/${encodeURIComponent(name)}`), profile) };
			}
			cx.core.settings.addMcpServer(name, mcpPatch(fields));
			return { server: mcpJson(mcpDetail(cx.core, name)) };
		},
	},
	{
		name: "mcp.update",
		http: "PATCH /mcp/servers/:name",
		handle: async (p, cx) => {
			const profile = mcpTarget(p, cx);
			const name = p.str("name");
			const fields = mcpFields(p);
			if (profile) {
				await mcpOn(cx, profile, "PATCH", `/${encodeURIComponent(name)}`, fields);
				return { server: mcpShaped(await mcpOn(cx, profile, "GET", `/${encodeURIComponent(name)}`), profile) };
			}
			refuseShared(cx.core, name);
			mcpDetail(cx.core, name);
			cx.core.settings.editMcpServer(name, mcpPatch(fields));
			return { server: mcpJson(mcpDetail(cx.core, name)) };
		},
	},
	{
		name: "mcp.delete",
		http: "DELETE /mcp/servers/:name",
		handle: async (p, cx) => {
			const profile = mcpTarget(p, cx);
			const name = p.str("name");
			if (profile) await mcpOn(cx, profile, "DELETE", `/${encodeURIComponent(name)}`, {});
			else {
				refuseShared(cx.core, name);
				mcpDetail(cx.core, name);
				cx.core.settings.removeMcpServer(name);
			}
			return { deleted: true };
		},
	},
	{
		name: "mcp.action",
		http: "POST /mcp/servers/:name/:action",
		handle: async (p, cx) => {
			const profile = mcpTarget(p, cx);
			const name = p.str("name");
			const action = p.str("action");
			const answer = profile ? await mcpOn<Record<string, unknown>>(cx, profile, "POST", `/${encodeURIComponent(name)}/${encodeURIComponent(action)}`, {}, 20_000) : await mcpAction(cx.core, name, action);
			// A check answers with its findings; reconnect and refresh with the server as it is now.
			return "group" in answer ? { ok: true, server: mcpShaped(answer, profile) } : answer;
		},
	},
	{
		name: "mcp.setForProfile",
		http: "PUT /mcp/servers/:name/profiles/:profileId",
		handle: async (p, cx) => {
			const profile = target(p, cx, "profileId");
			const name = p.str("name");
			const enabled = p.optBool("enabled");
			if (enabled === undefined) throw new ApiError("invalid_params", "enabled is required.");
			if (profile.remote) {
				const { entry } = await memberEditor(cx, profile);
				const group = `mcp:${name}`;
				const tools = entry.effective.tools.filter((g) => g !== group);
				if (enabled) tools.push(group);
				await manageWrite(cx.core, profile.remote.node, "PATCH", profilePath(profile), { tools });
				return { server: mcpShaped(await mcpOn(cx, profile, "GET", `/${encodeURIComponent(name)}`), profile) };
			}
			const local = cx.core.config.mcp.servers.find((s) => s.name === name);
			const shared = local ? undefined : cx.core.mcpRoster.list().find((e) => e.localName === name);
			if (!local && !shared) throw new ApiError("not_found", `No MCP server named ${name}.`);
			setProfileMcp(cx.core, profile.name, profile.toolGroups, name, enabled);
			return { server: mcpJson(local ? mcpServerView(cx.core, local) : sharedServerView(cx.core, shared!), profile.name) };
		},
	},
];
