// What the panel, the admin API (CLI), members' panels and the client API see of the MCP servers, and the input they
// may send. Routes only translate; edits go through Settings, live actions through McpServers. Key values
// never leave: headers show their `{{secret:NAME}}` references (and whether each key is set), and a header
// that carries a credential must reference a key instead of holding the value itself.
import type { Core } from "../app.ts";
import { CREDENTIAL_HEADER, cleartextRemote, ConfigError, type McpServerConfig, secretRefs } from "../config.ts";
import type { McpServerPatch } from "../core/settings.ts";
import { HttpError } from "../http.ts";
import { redact } from "../log.ts";
import type { RemoteMcp } from "../federation/mcp-roster.ts";
import { serverSecretNames } from "./servers.ts";
import { exposed, isReadOnly, MANY_TOOLS, mcpToolName } from "../tools/mcp.ts";

const sec = (ms: number | undefined) => (ms ? ms / 1000 : null);

function headerView(name: string, value: string): { name: string; value: string | null } {
	// A header without a key reference is shown only when its name does not suggest a credential.
	const shown = secretRefs(value).length > 0 || !CREDENTIAL_HEADER.test(name);
	return { name, value: shown ? redact(value) : null };
}

/** Whether the server is signed in, when its token runs out and whether a sign-in is open, plus the owner's settings: never a token or the client secret (a reference is shown, like a header's). */
function authView(core: Core, c: McpServerConfig, a: NonNullable<McpServerConfig["auth"]>, lastError: string | undefined) {
	const info = core.mcp.auth.info(c.name, c.url);
	const { type, ...settings } = a;
	return {
		type,
		signedIn: info.signedIn,
		...(info.expiresAt !== undefined ? { expiresAt: info.expiresAt / 1000 } : {}),
		...(info.scope ? { scope: info.scope } : {}),
		...(core.mcp.statusOf(c).state === "needs_sign_in" && lastError ? { lastError: redact(lastError) } : {}),
		/** The id of a sign-in in progress. */
		...(core.mcpSignIns.openFor(c.name) ? { open: core.mcpSignIns.openFor(c.name) } : {}),
		settings,
	};
}

export function mcpServerView(core: Core, c: McpServerConfig) {
	const st = core.mcp.statusOf(c);
	const snap = core.mcp.snapshot(c.name);
	const tools = snap?.tools ?? [];
	const exposedTools = tools.filter((t) => exposed(c, t.name));
	const secrets = serverSecretNames(c).map((n) => ({ name: n, set: Boolean(process.env[n]) }));
	const warnings: string[] = [];
	if (cleartextRemote(c.url)) warnings.push("Plain http:// to another machine: the headers travel unencrypted unless the network encrypts them.");
	if (c.acceptAnyCertificate && c.url.startsWith("https:")) warnings.push("Its certificate is not checked: another machine on the way could pose as this server and read what is sent to it, keys included.");
	if (c.exposure === "direct" && exposedTools.length > MANY_TOOLS) warnings.push(`${exposedTools.length} tools are declared to every request of the profiles that have it; consider exposure: deferred or tools.include.`);
	// While the server waits for a key, its status already says which one.
	if (st.state !== "needs_key") for (const s of secrets) if (!s.set) warnings.push(`The key ${s.name} is not set (Keys).`);
	// Names in `share` that are not members of this network (yet): the owner is told, nothing is refused.
	const unknownShare = Array.isArray(c.share) ? core.sharedMcp.unknownMembers().filter((u) => u.server === c.name).map((u) => u.member) : [];
	for (const n of unknownShare) warnings.push(`Shared with ${n}, which is not a machine on this network (yet).`);
	return {
		name: c.name,
		group: `mcp:${c.name}`,
		url: c.url,
		...(c.share ? { share: c.share, ...(unknownShare.length > 0 ? { unknownShare } : {}) } : {}),
		description: c.description ?? "",
		enabled: c.enabled,
		exposure: c.exposure,
		timeoutS: c.timeoutS,
		maxTimeoutS: c.maxTimeoutS,
		healthCheckS: c.healthCheckS,
		maxResultKB: c.maxResultKB,
		tools: c.tools,
		trustReadOnlyHint: c.trustReadOnlyHint,
		acceptAnyCertificate: c.acceptAnyCertificate ?? false,
		headers: Object.entries(c.headers).map(([n, v]) => headerView(n, v)),
		...(c.auth ? { auth: authView(core, c, c.auth, st.lastError) } : {}),
		secrets,
		profiles: core.profiles.list().filter((b) => !b.remote && b.toolGroups.includes(`mcp:${c.name}`)).map((b) => b.name),
		warnings,
		status: {
			state: st.state,
			since: sec(st.since),
			lastError: st.lastError ? redact(st.lastError) : null,
			lastConnectedAt: sec(st.lastConnectedAt),
			offlineSince: sec(st.offlineSince),
			nextAttemptAt: sec(st.nextAttemptAt),
			fresh: st.fresh,
			discoveredAt: sec(st.discoveredAt),
			serverInfo: st.serverInfo ?? null,
			protocolVersion: st.protocolVersion ?? null,
		},
		toolCount: tools.length,
		exposedCount: exposedTools.length,
		readOnlyCount: exposedTools.filter((t) => isReadOnly(c, t)).length,
	};
}

/**
 * A server another machine shares with this one, as a list entry (docs/MCP-SHARED.md, decision 7). It is named as profiles
 * here know it (`<server>-<home>`), says where it runs (`home`) and is never given a URL, header, key or sign-in
 * setting. `profiles` are this machine's profiles that have it: that is this machine's setting, toggled here. A home that
 * does not answer reads as `offline`: its calls fail with nothing sent, as for a local server that went offline.
 */
export function sharedServerView(core: Core, e: RemoteMcp) {
	const v = e.view;
	const state = e.reachable ? v.state : "offline";
	const tools = v.tools.map((t) => ({ name: t.name, readOnly: t.readOnly }));
	return {
		name: e.localName,
		group: `mcp:${e.localName}`,
		description: v.description,
		home: { node: e.home, server: e.server },
		reachable: e.reachable,
		enabled: true,
		exposure: v.deferred ? "deferred" : "direct",
		timeoutS: v.timeoutS,
		maxTimeoutS: v.maxTimeoutS,
		maxResultKB: v.maxResultKB,
		profiles: core.profiles.list().filter((b) => !b.remote && b.toolGroups.includes(`mcp:${e.localName}`)).map((b) => b.name),
		warnings: [] as string[],
		status: {
			state,
			since: null as number | null,
			lastError: e.reachable ? null : `${e.home} is not answering; its last known tools stay listed, and calls are not sent`,
			lastConnectedAt: null as number | null,
			offlineSince: null as number | null,
			nextAttemptAt: null as number | null,
			fresh: e.reachable,
			discoveredAt: null as number | null,
			serverInfo: null,
			protocolVersion: null,
		},
		toolCount: tools.length,
		exposedCount: tools.length,
		readOnlyCount: tools.filter((t) => t.readOnly).length,
		toolList: tools,
	};
}

/** A shared server by the name profiles here know it by. */
function sharedEntry(core: Core, name: string): RemoteMcp | undefined {
	return core.mcpRoster.list().find((e) => e.localName === name);
}

/** This machine's servers, then the ones members share with it; `collisions` are shared ones left out for want of a free name. */
export function mcpList(core: Core) {
	return {
		servers: [...core.config.mcp.servers.map((c) => mcpServerView(core, c)), ...core.mcpRoster.list().map((e) => sharedServerView(core, e))],
		collisions: core.mcpRoster.collisions(),
	};
}

export class UnknownMcpServer extends Error {
	override name = "UnknownMcpServer";
	readonly status = 404;
}

/** A change, test or sign-in asked of a shared server on the machine that only uses it: it is made on the home. */
export class SharedMcpHome extends Error {
	override name = "SharedMcpHome";
	readonly status = 409;
	readonly home: string;
	readonly server: string;
	constructor(entry: RemoteMcp) {
		super(`"${entry.localName}" runs on ${entry.home}; change it there.`);
		this.home = entry.home;
		this.server = entry.server;
	}
}

/** Throws for a name that is a shared server here, which only its home can change. */
export function refuseShared(core: Core, name: string): void {
	const e = sharedEntry(core, name);
	if (e) throw new SharedMcpHome(e);
}

function server(core: Core, name: string): McpServerConfig {
	const c = core.config.mcp.servers.find((s) => s.name === name);
	if (!c) refuseShared(core, name);
	if (!c) throw new UnknownMcpServer(`no MCP server named "${name}"`);
	return c;
}

/** For routes: settings errors are bad input (400), an unknown server is 404; sync and async calls alike. */
export function mcpCall<T>(fn: () => T): T {
	const fail = (error: unknown): never => {
		if (error instanceof UnknownMcpServer) throw new HttpError(404, error.message);
		if (error instanceof SharedMcpHome) throw new HttpError(409, error.message);
		if (error instanceof ConfigError) throw new HttpError(400, error.message);
		throw error;
	};
	try {
		const out = fn();
		return (out instanceof Promise ? out.catch(fail) : out) as T;
	} catch (error) {
		return fail(error);
	}
}

/** Edits through Settings, with an unknown server answered as such (404) rather than as bad input. */
export function mcpEdit<T>(core: Core, name: string, fn: () => T): T {
	server(core, name);
	return fn();
}

/** One server with its tools as the server described them (untrusted text, shown as such) and its change log. */
export function mcpDetail(core: Core, name: string) {
	const shared = sharedEntry(core, name);
	if (shared && !core.config.mcp.servers.some((s) => s.name === name)) return sharedDetail(core, shared);
	const c = server(core, name);
	const snap = core.mcp.snapshot(name);
	const names = new Set<string>();
	return {
		...mcpServerView(core, c),
		instructions: snap?.instructions ? redact(snap.instructions) : "",
		toolList: (snap?.tools ?? []).map((t) => {
			const on = exposed(c, t.name);
			const modelName = on ? mcpToolName(c.name, t.name, (n) => names.has(n)) : null;
			if (modelName) names.add(modelName);
			const owner = c.tools.readOnly.length > 0 && isReadOnly({ ...c, trustReadOnlyHint: false }, t);
			return {
				name: t.name,
				modelName,
				title: t.title ?? "",
				description: t.description ?? "",
				exposed: on,
				readOnly: owner ? "owner" : isReadOnly(c, t) ? "hint" : false,
				annotations: t.annotations ?? {},
				inputSchema: t.inputSchema,
			};
		}),
		changes: core.mcp.changes(name).map((x) => ({ ...x, at: x.at / 1000 })),
	};
}

/** A shared server with its tools as the home published them (their text was cleaned and capped on arrival). */
function sharedDetail(core: Core, e: RemoteMcp) {
	const names = new Set<string>();
	return {
		...sharedServerView(core, e),
		instructions: "",
		toolList: e.view.tools.map((t) => {
			const modelName = mcpToolName(e.localName, t.name, (n) => names.has(n));
			names.add(modelName);
			return { name: t.name, modelName, title: t.title ?? "", description: t.description, exposed: true, readOnly: t.readOnly, inputSchema: t.inputSchema };
		}),
		changes: [] as { at: number }[],
	};
}

const KEYS = new Set(["url", "description", "enabled", "headers", "exposure", "timeoutS", "maxTimeoutS", "healthCheckS", "maxResultKB", "tools", "trustReadOnlyHint", "acceptAnyCertificate", "auth", "share"]);
const TOOL_KEYS = new Set(["include", "exclude", "readOnly"]);

function list(v: unknown, where: string): string[] | null {
	if (v === null) return null;
	if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new ConfigError(`${where} must be a list of names or patterns`);
	return (v as string[]).map((x) => x.trim()).filter(Boolean);
}

/**
 * The fields of an add or edit, checked for shape (config loading checks the rest). `null` removes a key.
 * Header values that carry a credential must be a `{{secret:NAME}}` reference, so no key value is ever
 * written to config.yaml from here.
 */
export function mcpPatch(body: Record<string, unknown>): McpServerPatch {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(body)) {
		if (k === "name") continue;
		if (!KEYS.has(k)) throw new ConfigError(`"${k}" is not an MCP server setting`);
		if (v === undefined) continue;
		if (k === "headers" && v !== null) {
			if (typeof v !== "object" || Array.isArray(v)) throw new ConfigError("headers must map names to values");
			const headers: Record<string, string> = {};
			for (const [hn, hv] of Object.entries(v as Record<string, unknown>)) {
				if (typeof hv !== "string" || !hv.trim()) throw new ConfigError(`header ${hn} needs a value`);
				if (CREDENTIAL_HEADER.test(hn) && secretRefs(hv).length === 0) throw new ConfigError(`header ${hn} carries a credential: put the value in Keys and write {{secret:NAME}} here (for example "Bearer {{secret:MY_SERVER_TOKEN}}")`);
				headers[hn] = hv.trim();
			}
			out.headers = headers;
		} else if (k === "tools" && v !== null) {
			if (typeof v !== "object" || Array.isArray(v)) throw new ConfigError("tools must have include, exclude and readOnly lists");
			const t: Record<string, string[] | null> = {};
			for (const [tk, tv] of Object.entries(v as Record<string, unknown>)) {
				if (!TOOL_KEYS.has(tk)) throw new ConfigError(`tools.${tk} is not a setting (include, exclude, readOnly)`);
				if (tv !== undefined) t[tk] = list(tv, `tools.${tk}`);
			}
			out.tools = t;
		} else if (k === "auth" && v !== null) {
			// The settings themselves are checked when the configuration loads (config.ts).
			if (typeof v !== "object" || Array.isArray(v)) throw new ConfigError('auth must be an object such as { "type": "oauth" }, or null to turn sign-in off');
			out.auth = v;
		} else if (k === "share" && v !== null) {
			// The names themselves are checked where members are known (src/mcp/shared.ts); an empty list stops sharing.
			if (v !== "all" && (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim()))) throw new ConfigError('share must be "all", a list of machine names, or null to stop sharing');
			out.share = Array.isArray(v) && v.length === 0 ? null : v;
		} else if (k === "acceptAnyCertificate" && v !== null) {
			if (typeof v !== "boolean") throw new ConfigError("acceptAnyCertificate must be true or false");
			out.acceptAnyCertificate = v || null;
		} else if (k === "description" && typeof v === "string" && !v.trim()) out.description = null;
		else out[k] = v;
	}
	return out as McpServerPatch;
}

/** The live actions: a fresh check, a reconnect, a new tool list. */
export async function mcpAction(core: Core, name: string, action: string) {
	server(core, name);
	if (action === "test") {
		const r = await core.mcp.test(name);
		const snap = core.mcp.snapshot(name);
		return { ok: r.ok, ...(r.error ? { error: redact(r.error) } : {}), state: core.mcp.statusOf(server(core, name)).state, toolCount: snap?.tools.length ?? 0, tools: (snap?.tools ?? []).map((t) => ({ name: t.name, description: t.description ?? "" })) };
	}
	if (action === "reconnect") await core.mcp.reconnect(name);
	else if (action === "refresh") await core.mcp.refresh(name);
	else throw new ConfigError(`unknown action "${action}" (test, reconnect, refresh)`);
	return mcpServerView(core, server(core, name));
}

/** Gives a profile an MCP server's tool group, or takes it away (the client API's per-profile switch). */
export function setProfileMcp(core: Core, profileName: string, toolGroups: string[], server: string, enabled: boolean): void {
	const group = `mcp:${server}`;
	const tools = toolGroups.filter((g) => g !== group);
	if (enabled) tools.push(group);
	if (tools.length !== toolGroups.length || enabled !== toolGroups.includes(group)) core.settings.editProfile(profileName, { tools });
}
