// Profiles: persistent agent identities from config.yaml, with runtime overrides (model, instructions,
// description, skill toggles, always-allow rules) stored in app.sqlite. Sessions come and go; a profile does not.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { type ApprovalMode, type Audience, type ProfileConfig, type Config, splitModel, type ThinkingLevel } from "../config.ts";
import type { RemoteProfile } from "../federation/roster.ts";
import type { AppDb } from "../store/db.ts";

export type ProfileOverrides = {
	model?: string;
	thinking?: ThinkingLevel;
	description?: string;
	instructions?: string;
	/** Skill names switched off (per profile). */
	disabledSkills?: string[];
	/** Global skill names switched on beyond config. */
	enabledSkills?: string[];
	private?: boolean;
};

export type Profile = {
	name: string;
	displayName: string;
	description: string;
	isDefault: boolean;
	instructions: string;
	model: { provider: string; modelId: string };
	thinking: ThinkingLevel;
	/** Its chats are answered fast where the model can (Sessions.fast). */
	fast: boolean;
	toolGroups: string[];
	globalSkills: string[];
	disabledSkills: string[];
	sharedMemory: string[];
	/** Latest chats a new chat is told about (0: none). */
	recentChats: number;
	approvals: { mode: ApprovalMode };
	/** Hidden from other profiles' rosters and refused as a delegation target; never shared with members. */
	/** Who can use it besides the owner (docs/SECURITY.md "Who can use this profile"). */
	audience: Audience;
	/** Mode B: an independent agent on another machine, reached by delegation (configured peers and network members' profiles). */
	isPeer: boolean;
	/** A network member's profile, discovered from its roster (named `<profile>-<node>` here). */
	remote?: { nodeId: string; node: string; profile: string; reachable: boolean };
	/** Local working directory . */
	workspace: string;
	/** Per-profile skills directory. */
	skillsDir: string;
	config: ProfileConfig;
};

export const DEFAULT_TOOL_GROUPS = ["files", "shell", "web", "memory", "skills", "self", "schedule", "delegate", "notify"];

const DEFAULT_INSTRUCTIONS =
	"You are a capable personal assistant running on the owner's own server. Be direct and concise. " +
	"Use your tools to check facts instead of guessing, and say plainly when something failed.";

/** A member's profile as a local Profile: reached only by delegation, so it has no tools, workspace or skills here. */
function remoteProfile(r: RemoteProfile, config: Config): Profile {
	const name = `${r.profile}-${r.node}`;
	let model: Profile["model"];
	try {
		model = splitModel(r.model);
	} catch {
		model = { provider: "remote", modelId: r.model || "unknown" };
	}
	return {
		name,
		displayName: `${r.displayName} (${r.node})`,
		description: r.description,
		isDefault: false,
		instructions: "",
		model,
		thinking: r.thinking ?? config.defaults.thinking,
		fast: r.fast,
		toolGroups: [],
		globalSkills: [],
		disabledSkills: [],
		sharedMemory: [],
		recentChats: 0,
		approvals: { mode: config.defaults.approvals },
		audience: "network",
		isPeer: true,
		remote: { nodeId: r.nodeId, node: r.node, profile: r.profile, reachable: r.reachable },
		workspace: "",
		skillsDir: "",
		config: { name, displayName: r.displayName, description: r.description },
	};
}

export class Profiles {
	private readonly config: Config;
	private readonly db: AppDb;
	private remoteSource: () => RemoteProfile[] = () => [];

	constructor(config: Config, db: AppDb) {
		this.config = config;
		this.db = db;
	}

	/** Supplies the network members' profiles (set once membership exists). */
	setRemote(source: () => RemoteProfile[]): void {
		this.remoteSource = source;
	}

	names(): string[] {
		return this.list().map((b) => b.name);
	}

	/** Local profiles from config, then the members' profiles (a remote name that clashes with a local one is left out). */
	list(): Profile[] {
		const local = this.config.profiles.map((b) => this.resolve(b));
		const taken = new Set(local.map((b) => b.name));
		return [...local, ...this.remotes().filter((b) => !taken.has(b.name))];
	}

	get(name: string): Profile | undefined {
		const b = this.config.profiles.find((x) => x.name === name);
		if (b) return this.resolve(b);
		return this.remotes().find((r) => r.name === name);
	}

	private remotes(): Profile[] {
		return this.remoteSource().map((r) => remoteProfile(r, this.config));
	}

	require(name: string): Profile {
		const profile = this.get(name);
		if (!profile) throw new UnknownProfile(name);
		return profile;
	}

	defaultProfile(): Profile {
		return this.resolve(this.config.profiles.find((b) => b.default) ?? this.config.profiles[0]!);
	}

	overrides(name: string): ProfileOverrides {
		const row = this.db.get<{ json: string }>("SELECT json FROM profile_overrides WHERE profile = ?", name);
		return row ? (JSON.parse(row.json) as ProfileOverrides) : {};
	}

	setOverrides(name: string, patch: ProfileOverrides): Profile {
		this.require(name);
		const next = { ...this.overrides(name), ...patch };
		for (const k of Object.keys(next) as (keyof ProfileOverrides)[]) if (next[k] === undefined) delete next[k];
		this.db.run(
			"INSERT INTO profile_overrides (profile, json) VALUES (?, ?) ON CONFLICT(profile) DO UPDATE SET json = excluded.json",
			name,
			JSON.stringify(next),
		);
		return this.require(name);
	}

	/** Forgets a profile's runtime overrides (when it is removed, so a new profile of that name starts clean). */
	clearOverrides(name: string): void {
		this.db.run("DELETE FROM profile_overrides WHERE profile = ?", name);
	}

	/** Where a profile's instructions file is (whether or not it exists). */
	soulPath(b: ProfileConfig): string {
		if (!b.soulFile) return join(this.config.configDir, "__KEEP_DIR_PROFILES__", b.name, "SOUL.md");
		return isAbsolute(b.soulFile) ? b.soulFile : resolve(this.config.configDir, b.soulFile);
	}

	private resolve(b: ProfileConfig): Profile {
		const o = this.overrides(b.name);
		const profileDir = join(this.config.configDir, "__KEEP_DIR_PROFILES__", b.name);
		const soulPath = this.soulPath(b);
		const fileSoul = existsSync(soulPath) ? readFileSync(soulPath, "utf8").trim() : "";
		const instructions = o.instructions ?? (b.instructions?.trim() || fileSoul || DEFAULT_INSTRUCTIONS);
		const workspace = b.workspace
			? resolve(this.config.configDir, b.workspace)
			: join(this.config.dataDir, "workspaces", b.name);
		if (!existsSync(workspace)) mkdirSync(workspace, { recursive: true });
		const model = splitModel(o.model ?? b.model ?? this.config.defaults.model);
		const globalSkills = [...new Set([...(b.skills ?? []), ...(o.enabledSkills ?? [])])];
		return {
			name: b.name,
			displayName: b.displayName ?? b.name.charAt(0).toUpperCase() + b.name.slice(1),
			description: o.description ?? b.description ?? "",
			isDefault: b.default === true,
			instructions,
			model,
			thinking: o.thinking ?? b.thinking ?? this.config.defaults.thinking,
			fast: b.fast === true,
			toolGroups: b.tools ?? DEFAULT_TOOL_GROUPS,
			globalSkills,
			disabledSkills: o.disabledSkills ?? [],
			sharedMemory: b.sharedMemory ?? [],
			recentChats: b.recentChats ?? 5,
			approvals: {
				mode: b.approvals?.mode ?? this.config.defaults.approvals,
			},
			audience: b.audience ?? "network",
			isPeer: false,
			workspace,
			skillsDir: join(profileDir, "skills"),
			config: b,
		};
	}
}

export class UnknownProfile extends Error {
	override name = "UnknownProfile";
	readonly profile: string;
	constructor(profile: string) {
		super(`unknown profile "${profile}"`);
		this.profile = profile;
	}
}
