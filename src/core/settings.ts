// Runtime configuration: re-reading config.yaml while the gateway runs, and the edits the admin API
// and the panel make to it. Edits go through the YAML document, so comments and order survive; the
// result is loaded and checked before it replaces the file, then applied like a reload. Chat titles and
// other live settings apply at once. RESTART_ONLY lists the settings that need a restart.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import { type Document, isMap, isSeq, parseDocument, type YAMLMap } from "yaml";
import { APPROVAL_MODES, type ApprovalMode, type ProfileConfig, parseApprovalMode, sideJobPatch, type Config, ConfigError, loadConfig, MCP_SERVER_NAME, type McpServerConfig, type SideJob, type ThinkingLevel } from "../config.ts";
import { logger, redact } from "../log.ts";
import { type Profiles, type ProfileOverrides, DEFAULT_TOOL_GROUPS } from "./profiles.ts";

const log = logger("settings");

export type ReloadResult = { added: string[]; removed: string[]; changed: string[]; restartNeeded: string[] };

/** A change to one profile's config entry: a value sets the key, `null` removes it, `undefined` leaves it. */
export type ProfilePatch = { [K in Exclude<keyof ProfileConfig, "name">]?: ProfileConfig[K] | null };

export type GatewayPatch = {
	server?: { host?: string; port?: number; name?: string };
	defaults?: { model?: string; thinking?: ThinkingLevel; approvals?: ApprovalMode; approvalTimeoutS?: number; questionTimeoutS?: number };
	timezone?: string;
	/** The owner's rules added after the built-in ground rules; null or empty removes them. */
	addedRules?: string | null;
	/** Model providers to leave out of model pickers. */
	modelLists?: { hide?: string[] };
	chatTitles?: Partial<SideJob>;
	replySuggestions?: Partial<SideJob>;
	/** Jev permission review settings. */
	review?: { enabled?: boolean; allowThreshold?: number; timeoutMs?: number; keyEnv?: string };
};

/**
 * A change to one MCP server's entry (`mcp.servers.<name>`), in config.yaml's own shape: a value sets the
 * key, `null` removes it (back to the default), `undefined` leaves it. `tools` replaces its sub-keys the same way.
 */
export type McpServerPatch = {
	[K in Exclude<keyof McpServerConfig, "name" | "tools">]?: McpServerConfig[K] | null;
} & { tools?: { [K in keyof McpServerConfig["tools"]]?: string[] | null } | null };

/** Runtime overrides that shadow a config key; editing the key clears them so the edit shows. */
const SHADOWED: Partial<Record<keyof ProfileConfig, keyof ProfileOverrides>> = {
	model: "model",
	thinking: "thinking",
	description: "description",
	instructions: "instructions",
};

/** Tool groups earlier versions had, and the profile key that configured them; this version has neither. */
const RETIRED = { groups: new Set(["openchamber", "openchamber_alerts", "desktop"]), keys: ["openchamber", "desktop"] };

/** Settings that are read once at startup. */
const RESTART_ONLY: [string, (c: Config) => unknown][] = [
	["server", (c) => c.server],
	["dataDir", (c) => c.dataDir],
	["auth token", (c) => c.token],
	["pi", (c) => c.pi],
	["skillsDir", (c) => c.skillsDir],
	["timezone", (c) => c.timezone],
	["defaults.approvalTimeoutS", (c) => c.defaults.approvalTimeoutS],
	["browserExecutable", (c) => c.browserExecutable],
	["pushover", (c) => c.pushover],
	["node", (c) => c.node],
	["panel", (c) => c.panel],
	["secretsFile", (c) => c.secretsPath],
];

/** The jobs a model does beside a chat, and what each is called in a message. */
const SIDE_JOBS = [["chatTitles", "title"], ["replySuggestions", "suggested reply"]] as const;

export type SettingsDeps = {
	config: Config;
	profiles: Profiles;
	/** Tool group names a profile may list. */
	toolGroups: () => string[];
	/** Called for each profile whose entry changed or went away (drop cached connections). */
	profileChanged: (name: string) => void;
	/** Called after every applied change. */
	applied?: () => void;
	/** A new title model or opt-in choice invalidates pending title requests. */
	chatTitlesChanged?: () => void;
	/** The same for suggested replies. */
	replySuggestionsChanged?: () => void;
	/** Called when `mcp.servers` changed (connections follow it). */
	mcpChanged?: () => void;
};

function setFields(doc: Document, item: YAMLMap, patch: Record<string, unknown>): void {
	for (const [k, v] of Object.entries(patch)) {
		if (v === undefined) continue;
		if (v === null) item.delete(k);
		else item.set(k, doc.createNode(v));
	}
}

export class Settings {
	private readonly d: SettingsDeps;
	private keepPrev = false;

	constructor(deps: SettingsDeps) {
		this.d = deps;
	}

	/** Runs an edit that first keeps the current file as config.yaml.prev (one step of undo by hand). */
	withBackup<T>(edit: () => T): T {
		this.keepPrev = true;
		try {
			return edit();
		} finally {
			this.keepPrev = false;
		}
	}

	/** Re-reads config.yaml. A file that does not load leaves the running configuration as it was. */
	reload(): ReloadResult {
		let next: Config;
		try {
			next = loadConfig(this.d.config.configPath);
		} catch (error) {
			if (error instanceof ConfigError) throw error;
			// Not valid YAML: say so as a configuration problem, with the parser's line and column.
			throw new ConfigError(`config.yaml does not load: ${redact(error instanceof Error ? error.message : String(error))}`);
		}
		this.check(next);
		return this.apply(next);
	}

	editProfile(name: string, patch: ProfilePatch): ReloadResult {
		const current = this.d.config.profiles.find((b) => b.name === name);
		if (!current) throw new ConfigError(`unknown profile "${name}"`);
		if (current.default && patch.default === false) throw new ConfigError("make another profile the default instead");
		const mode = patch.approvals?.mode;
		if (mode !== undefined && !APPROVAL_MODES.includes(mode)) throw new ConfigError("approvals.mode must be ask, smart or yolo");
		const { instructions, ...rest } = patch;
		// Instructions kept in a SOUL file stay there.
		const soul = this.d.profiles.soulPath(current);
		const toSoulFile = typeof instructions === "string" && !current.instructions && existsSync(soul);
		const result = this.write((doc) => {
			const item = profileItem(doc, name);
			const fields: ProfilePatch = toSoulFile ? rest : patch;
			for (const [k, v] of Object.entries(fields)) {
				if (v === undefined) continue;
				if (v === null) item.delete(k);
				else item.set(k, doc.createNode(v));
			}
			if (patch.default === true) for (const other of seqItems(doc)) if (other !== item) other.delete("default");
		}, () => {
			if (toSoulFile) writeFileSync(soul, `${(instructions as string).trim()}\n`);
		});
		const cleared: ProfileOverrides = {};
		for (const k of Object.keys(patch) as (keyof ProfilePatch)[]) {
			const o = SHADOWED[k];
			if (o && patch[k] !== undefined) (cleared as Record<string, undefined>)[o] = undefined;
		}
		if (patch.audience !== undefined) cleared.private = undefined;
		if (Object.keys(cleared).length > 0) this.d.profiles.setOverrides(name, cleared);
		return result;
	}

	/**
	 * Takes the tool groups and profile keys of retired features out of config.yaml, so a file written for an
	 * earlier version still accepts edits: OpenChamber's, the desktop outside spaces, and the approval rule lists, mode names and `trusted`
	 * of the permission model before docs/SECURITY.md. Leaves the file alone when there are none. Returns the profiles
	 * changed ("defaults" for the gateway's default mode).
	 */
	dropRetired(): string[] {
		const path = this.d.config.configPath;
		if (!existsSync(path)) return [];
		const strip = (doc: Document): string[] => {
			const renamed = retireProfilesKey(doc);
			return seqItems(doc)
				.filter((item) => {
					let changed = retireAudience(item) || renamed;
					changed = dropToolGroups(item, RETIRED.groups) || changed;
					for (const k of RETIRED.keys) changed = item.delete(k) || changed;
					changed = retireTrusted(item) || changed;
					changed = retirePrivate(item) || changed;
					return retireApprovals(item) || changed;
				})
				.map((item) => String(item.get("name")))
				.concat(retireDefaultMode(doc) ? ["defaults"] : []);
		};
		const doc = parseDocument(readFileSync(path, "utf8"));
		if (doc.errors.length > 0 || strip(doc).length === 0) return [];
		let changed: string[] = [];
		this.write((d) => {
			changed = strip(d);
		});
		return changed;
	}

	/**
	 * Moves settings older versions kept as overrides in app.sqlite (model, thinking, description,
	 * instructions changed from a client) into config.yaml, so each profile's settings live in one place. Returns the profiles moved.
	 */
	foldOverrides(): string[] {
		const moved: string[] = [];
		for (const b of this.d.config.profiles) {
			const o = this.d.profiles.overrides(b.name);
			const patch: ProfilePatch = {};
			for (const [k, ok] of Object.entries(SHADOWED) as [keyof ProfilePatch, keyof ProfileOverrides][]) {
				if (o[ok] !== undefined) (patch as Record<string, unknown>)[k] = o[ok];
			}
			// An older version's private override is the "me" audience.
			if (o.private !== undefined) patch.audience = o.private ? "me" : "network";
			if (Object.keys(patch).length === 0) continue;
			try {
				this.editProfile(b.name, patch);
				moved.push(b.name);
			} catch (error) {
				log.warn("could not move a profile's overrides into config.yaml", { profile: b.name, error: String(error) });
			}
		}
		return moved;
	}

	addProfile(profile: ProfileConfig): ReloadResult {
		if (this.d.config.profiles.some((b) => b.name === profile.name)) throw new ConfigError(`a profile named "${profile.name}" already exists`);
		const entry = Object.fromEntries(Object.entries(profile).filter(([, v]) => v !== undefined && v !== false));
		const result = this.write((doc) => {
			if (!isSeq(doc.get("profiles"))) doc.set("profiles", doc.createNode([]));
			if (profile.default) for (const other of seqItems(doc)) other.delete("default");
			(doc.get("profiles") as { add(v: unknown): void }).add(doc.createNode(entry));
		});
		this.d.profiles.clearOverrides(profile.name);
		return result;
	}

	/** Removes a profile from config. Its sessions, memory and workspace stay on disk. */
	removeProfile(name: string): ReloadResult {
		const current = this.d.config.profiles.find((b) => b.name === name);
		if (!current) throw new ConfigError(`unknown profile "${name}"`);
		if (current.default) throw new ConfigError("the default profile cannot be removed; make another profile the default first");
		const result = this.write((doc) => {
			const seq = doc.get("profiles");
			if (!isSeq(seq)) throw new ConfigError("config has no profiles list");
			seq.items.splice(seq.items.indexOf(profileItem(doc, name)), 1);
		});
		this.d.profiles.clearOverrides(name);
		return result;
	}

	addMcpServer(name: string, fields: McpServerPatch): ReloadResult {
		if (!MCP_SERVER_NAME.test(name)) throw new ConfigError(`an MCP server name must match ${MCP_SERVER_NAME} (lower-case letters, digits and -)`);
		if (this.d.config.mcp.servers.some((s) => s.name === name)) throw new ConfigError(`an MCP server named "${name}" already exists`);
		const entry = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null));
		return this.write((doc) => doc.setIn(["mcp", "servers", name], doc.createNode(entry)));
	}

	editMcpServer(name: string, patch: McpServerPatch): ReloadResult {
		if (!this.d.config.mcp.servers.some((s) => s.name === name)) throw new ConfigError(`unknown MCP server "${name}"`);
		return this.write((doc) => {
			const item = doc.getIn(["mcp", "servers", name]);
			if (!isMap(item)) throw new ConfigError(`MCP server "${name}" is not in config.yaml`);
			const { tools, ...rest } = patch;
			setFields(doc, item, rest);
			if (tools === null) item.delete("tools");
			else if (tools !== undefined) {
				let t = item.get("tools");
				if (!isMap(t)) {
					item.set("tools", doc.createNode({}));
					t = item.get("tools");
				}
				setFields(doc, t as YAMLMap, tools);
				if ((t as YAMLMap).items.length === 0) item.delete("tools");
			}
		});
	}

	/** Removes an MCP server, and its tool group from every profile that had it (so config.yaml still loads). */
	removeMcpServer(name: string): ReloadResult {
		if (!this.d.config.mcp.servers.some((s) => s.name === name)) throw new ConfigError(`unknown MCP server "${name}"`);
		const group = `mcp:${name}`;
		return this.write((doc) => {
			doc.deleteIn(["mcp", "servers", name]);
			const servers = doc.getIn(["mcp", "servers"]);
			if (isMap(servers) && servers.items.length === 0) doc.deleteIn(["mcp", "servers"]);
			const mcp = doc.get("mcp");
			if (isMap(mcp) && mcp.items.length === 0) doc.delete("mcp");
			for (const item of seqItems(doc)) dropToolGroups(item, new Set([group]));
		});
	}

	/** Check the selected provider on the machine doing the job. Turning it off must work even after a sign-out. */
	async editGateway(patch: GatewayPatch, models: Models): Promise<ReloadResult> {
		for (const [key, what] of SIDE_JOBS) {
			if (patch[key] === undefined) continue;
			const job = sideJobPatch(patch[key], key);
			const current = this.d.config[key];
			const ref = job.model === undefined ? current.model : job.model;
			if (ref && (ref !== current.model || job.enabled === true)) {
				const available = await models.getAvailable();
				if (!available.some((m) => `${m.provider}/${m.id}` === ref)) throw new ConfigError(`Choose an available ${what} model on this gateway or use the chat model.`);
			}
			patch = { ...patch, [key]: job };
		}
		return this.setGateway(patch);
	}

	setGateway(patch: GatewayPatch): ReloadResult {
		const mode = patch.defaults?.approvals;
		if (mode !== undefined && !APPROVAL_MODES.includes(mode)) throw new ConfigError("defaults.approvals must be ask, smart or yolo");
		return this.write((doc) => {
			for (const [k, v] of Object.entries(patch.server ?? {})) if (v !== undefined) doc.setIn(["server", k], v);
			for (const [k, v] of Object.entries(patch.defaults ?? {})) if (v !== undefined) doc.setIn(["defaults", k], v);
			if (patch.timezone !== undefined) doc.set("timezone", patch.timezone);
			if (patch.modelLists?.hide !== undefined) doc.setIn(["models", "hide"], doc.createNode(patch.modelLists.hide, { flow: true }));
			for (const [key] of SIDE_JOBS) for (const [k, v] of Object.entries(patch[key] ?? {})) doc.setIn([key, k], v);
			for (const [k, v] of Object.entries(patch.review ?? {})) if (v !== undefined) doc.setIn(["review", "jev", k], v);
			if (patch.addedRules === null || patch.addedRules?.trim() === "") doc.delete("addedRules");
			else if (patch.addedRules !== undefined) doc.set("addedRules", doc.createNode(`${patch.addedRules.trim()}\n`));
		});
	}

	/** Edits the YAML document, checks the result by loading it, then replaces the file and applies it. */
	private write(edit: (doc: Document) => void, after?: () => void): ReloadResult {
		const path = this.d.config.configPath;
		const doc = parseDocument(existsSync(path) ? readFileSync(path, "utf8") : "");
		if (doc.errors.length > 0) throw new ConfigError(`config.yaml does not parse: ${doc.errors[0]!.message}`);
		edit(doc);
		const tmp = `${path}.${process.pid}.tmp`;
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(tmp, doc.toString());
		let next: Config;
		try {
			next = loadConfig(tmp);
			this.check(next);
		} catch (error) {
			rmSync(tmp, { force: true });
			throw error;
		}
		if (this.keepPrev && existsSync(path)) copyFileSync(path, `${path}.prev`);
		renameSync(tmp, path);
		next.configPath = path;
		after?.();
		return this.apply(next);
	}

	private check(next: Config): void {
		// MCP groups follow the configuration being checked: a server added in the same edit is known, a removed one is not.
		// A group of a server another machine shares (`mcp:<server>-<home>`) is known while that machine's list has it;
		// one the profile already had stays valid while the list is not known (the home may not have been fetched yet).
		const current = new Set(this.d.config.mcp.servers.map((s) => `mcp:${s.name}`));
		const known = new Set([...this.d.toolGroups().filter((g) => !g.startsWith("mcp:") || !current.has(g)), ...next.mcp.servers.map((s) => `mcp:${s.name}`)]);
		for (const b of next.profiles) {
			const had = new Set(this.d.config.profiles.find((x) => x.name === b.name)?.tools ?? []);
			const unknown = (b.tools ?? []).filter((t) => !known.has(t) && !(t.startsWith("mcp:") && had.has(t)));
			if (unknown.length > 0) throw new ConfigError(`profile "${b.name}": unknown tool group ${unknown.join(", ")} (known: ${[...known].join(", ")})`);
		}
	}

	private apply(next: Config): ReloadResult {
		const config = this.d.config;
		const before = new Map(config.profiles.map((b) => [b.name, JSON.stringify(b)]));
		const after = new Map(next.profiles.map((b) => [b.name, JSON.stringify(b)]));
		const added = [...after.keys()].filter((n) => !before.has(n));
		const removed = [...before.keys()].filter((n) => !after.has(n));
		const changed = [...after.keys()].filter((n) => before.has(n) && before.get(n) !== after.get(n));
		const restartNeeded = RESTART_ONLY.filter(([, get]) => JSON.stringify(get(config)) !== JSON.stringify(get(next))).map(([k]) => k);
		config.profiles = next.profiles;
		config.addedRules = next.addedRules;
		config.review = next.review;
		config.modelLists = next.modelLists;
		const [titlesChanged, suggestionsChanged] = SIDE_JOBS.map(([key]) => config[key].enabled !== next[key].enabled || config[key].model !== next[key].model);
		for (const [key] of SIDE_JOBS) config[key] = next[key];
		config.defaults = { ...next.defaults, approvalTimeoutS: config.defaults.approvalTimeoutS };
		const mcpChanged = JSON.stringify(config.mcp) !== JSON.stringify(next.mcp);
		config.mcp = next.mcp;
		if (titlesChanged) this.d.chatTitlesChanged?.();
		if (suggestionsChanged) this.d.replySuggestionsChanged?.();
		if (mcpChanged) this.d.mcpChanged?.();
		for (const n of [...changed, ...removed]) this.d.profileChanged(n);
		this.d.applied?.();
		log.info("configuration applied", { added, removed, changed, restartNeeded });
		return { added, removed, changed, restartNeeded };
	}
}

function seqItems(doc: Document): YAMLMap[] {
	const seq = doc.get("profiles");
	return isSeq(seq) ? seq.items.filter((i): i is YAMLMap => isMap(i)) : [];
}

/**
 * `trusted: true` gave a profile the gateway-wide tools; the "gateway" tool group (Manage nHermes) does that now, so
 * the profile gets the group (on top of the default groups when it listed none). True when changed.
 */
function retireTrusted(item: YAMLMap): boolean {
	if (!item.has("trusted")) return false;
	if (item.get("trusted") === true) {
		const tools = item.get("tools");
		if (isSeq(tools)) {
			if (!tools.items.some((t) => String((t as { value?: unknown }).value ?? t) === "gateway")) tools.add("gateway");
		} else item.set("tools", [...DEFAULT_TOOL_GROUPS, "gateway"]);
	}
	item.delete("trusted");
	return true;
}

/** Profiles were called bots, and listed under `bots:`, before docs/PERSISTENT-BOTS.md. True when renamed. */
function retireProfilesKey(doc: Document): boolean {
	if (!isMap(doc.contents) || doc.has("profiles")) return false;
	const pair = doc.contents.items.find((p) => String((p.key as { value?: unknown } | null)?.value ?? p.key) === "bots");
	if (!pair) return false;
	pair.key = doc.createNode("profiles");
	return true;
}

/** The audience "bots" is "profiles" now. True when changed. */
function retireAudience(item: YAMLMap): boolean {
	if (item.get("audience") !== "bots") return false;
	item.set("audience", "profiles");
	return true;
}

/** `private: true` is the "me" audience now. True when changed. */
function retirePrivate(item: YAMLMap): boolean {
	if (!item.has("private")) return false;
	if (item.get("private") === true && !item.has("audience")) item.set("audience", "me");
	item.delete("private");
	return true;
}

/** A profile's `approvals` as this version reads it: the mode under its current name, no rule lists. True when changed. */
function retireApprovals(item: YAMLMap): boolean {
	const ap = item.get("approvals");
	if (!isMap(ap)) return false;
	let changed = false;
	for (const k of ["ask", "deny", "allow"]) changed = ap.delete(k) || changed;
	const mode = ap.get("mode");
	if (typeof mode === "string" && parseApprovalMode(mode) && parseApprovalMode(mode) !== mode) {
		ap.set("mode", parseApprovalMode(mode));
		changed = true;
	}
	if (ap.items.length === 0) item.delete("approvals");
	return changed;
}

function retireDefaultMode(doc: Document): boolean {
	const mode = doc.getIn(["defaults", "approvals"]);
	const next = typeof mode === "string" ? parseApprovalMode(mode) : undefined;
	if (!next || next === mode) return false;
	doc.setIn(["defaults", "approvals"], next);
	return true;
}

/** Takes the named groups out of a profile entry's `tools`; true when it had any. */
function dropToolGroups(item: YAMLMap, groups: ReadonlySet<string>): boolean {
	const tools = item.get("tools");
	if (!isSeq(tools)) return false;
	const keep = tools.items.filter((t) => !groups.has(String((t as { value?: unknown }).value ?? t)));
	if (keep.length === tools.items.length) return false;
	tools.items = keep;
	return true;
}

function profileItem(doc: Document, name: string): YAMLMap {
	const item = seqItems(doc).find((i) => i.get("name") === name);
	if (!item) throw new ConfigError(`profile "${name}" is not in config.yaml`);
	return item;
}
