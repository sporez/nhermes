// Configuration: one YAML file plus a secrets env file. Secrets never live in the YAML.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { logger, registerSecret } from "./log.ts";
import { DEFAULT_RESULT_KB, MAX_RESULT_KB, MIN_RESULT_KB } from "./mcp/result-limit.ts";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

/** Ask: every change asks. Smart: Jev answers first. YOLO: changes run (docs/SECURITY.md). */
export type ApprovalMode = "ask" | "smart" | "yolo";
export const APPROVAL_MODES: readonly ApprovalMode[] = ["ask", "smart", "yolo"];

/** A mode as written, including the names earlier versions used (`manual` is Ask, `off` is YOLO). */
export function parseApprovalMode(v: string): ApprovalMode | undefined {
	if ((APPROVAL_MODES as readonly string[]).includes(v)) return v as ApprovalMode;
	return v === "manual" ? "ask" : v === "off" ? "yolo" : undefined;
}

export type SshHostConfig = {
	host: string;
	user?: string;
	port?: number;
	identityFile?: string;
	/** Working directory on the host. */
	cwd?: string;
};

export type ProfileConfig = {
	name: string;
	displayName?: string;
	description?: string;
	default?: boolean;
	instructions?: string;
	soulFile?: string;
	/** "provider/modelId"; the model id may itself contain "/". */
	model?: string;
	thinking?: ThinkingLevel;
	/** Its chats ask for faster answers at a higher price, on the models that have it (src/models/fast.ts). */
	fast?: boolean;
	/** Tool groups (see src/tools/index.ts). */
	tools?: string[];
	/** Global skill names this profile may use; "*" for all. Per-profile skills in __KEEP_DIR_PROFILES__/<name>/skills are always on. */
	skills?: string[];
	/** Shared memory spaces this profile may read and write. */
	sharedMemory?: string[];
	/** How many of its latest chats a new chat is told about (default 5; 0 turns it off). Needs the memory tools. */
	recentChats?: number;
	approvals?: { mode?: ApprovalMode };
	/** Kept to itself: other profiles do not see it or delegate to it, and it is not shared with members. */
	/** Who can use this profile: only the owner ("me"), this machine's profiles too ("profiles"), or the network's too ("network", the default). */
	audience?: Audience;
	workspace?: string;
	host?: { ssh: SshHostConfig };
	/** Mode B: this profile is an independent nHermes gateway elsewhere (its `profile` there). */
	/** Environment variables this profile's http_request may reference as {{secret:NAME}}. */
	secrets?: string[];
	/** Browser: headless (default true), or attach to a browser elsewhere over CDP. */
	browser?: { headless?: boolean; cdpUrl?: string };
	/** Desktop automation target: an X11 desktop reached through the profile's host (see docs/COMPUTER_USE.md). */
	desktop?: { display?: string };
};

/** An MCP server's OAuth sign-in (docs/MCP-OAUTH.md). Everything is optional: the gateway registers itself unless a client id is given. */
export type McpAuthConfig = {
	type: "oauth";
	clientId?: string;
	/** Only a `{{secret:NAME}}` reference, like a credential header. */
	clientSecret?: string;
	/** Scopes to ask for; without it, what the server advertises (and `offline_access`, see src/mcp/oauth.ts). */
	scope?: string;
	/** For a client registered with a fixed redirect address. */
	callbackPort?: number;
	callbackUrl?: string;
	/** For a server that names the wrong authorization server, or none. */
	authServerMetadataUrl?: string;
};

/** An MCP server (`mcp.servers.<name>`), reached over Streamable HTTP. Profiles get it as tool group `mcp:<name>`. */
export type McpServerConfig = {
	name: string;
	url: string;
	/** What it offers, written by the owner: shown to profiles and in the panel. */
	description?: string;
	enabled: boolean;
	/** Values may contain {{secret:NAME}} for a variable in secrets.env. */
	headers: Record<string, string>;
	/** direct: declared to the model; deferred: found with tool_search. */
	exposure: "direct" | "deferred";
	timeoutS: number;
	maxTimeoutS: number;
	/** Idle health check interval while connected; 0 turns it off. */
	healthCheckS: number;
	/** Most model-facing text of one result, in KB of 1,024 bytes; a longer result is cut by its structure (src/mcp/result-limit.ts). */
	maxResultKB: number;
	/** Tool name patterns (`*` = any characters). */
	tools: { include: string[]; exclude: string[]; readOnly: string[] };
	/** Also count the server's own readOnlyHint (the spec says hints are untrusted unless the server is). */
	trustReadOnlyHint: boolean;
	/** Connect whatever TLS certificate the server shows (self-signed, expired, for another name): it is not checked at all. */
	acceptAnyCertificate?: boolean;
	/** Sign in with OAuth: the gateway holds and renews the token, so no Authorization header is allowed. */
	auth?: McpAuthConfig;
	/** Other machines that may use this server (docs/MCP-SHARED.md): `all`, or the names of members. Without it the server is local. */
	share?: "all" | string[];
};

export const MCP_SERVER_NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;

/** Header names that carry a credential: their value belongs in secrets.env, referenced as {{secret:NAME}}. */
export const CREDENTIAL_HEADER = /^(authorization|proxy-authorization|cookie)$|key|token|secret|password|auth/i;

/** `{{secret:NAME}}` references in a value. */
export function secretRefs(value: string): string[] {
	return [...value.matchAll(/\{\{secret:([A-Za-z_][A-Za-z0-9_]*)\}\}/g)].map((m) => m[1]!);
}

export type Config = {
	configPath: string;
	configDir: string;
	dataDir: string;
	/** federationPort: the encrypted port other members use (default port + 1000, the next free one if taken). */
	server: { host: string; port: number; publicName: string; federationPort?: number };
	/** The gateway token clients send as `Authorization: Bearer`. */
	token: string;
	/** The variable that holds it (auth.tokenEnv, default NHERMES_TOKEN). */
	tokenEnv: string;
	/** The secrets file (secretsFile, default secrets.env next to config.yaml). */
	secretsPath: string;
	/** Jev permission review in the approval guard (active when its key is set). */
	review: ReviewConfig;
	/** Model providers left out of model pickers (the client API, the panel); `models.hide` in config.yaml. */
	modelLists: { hide: string[] };
	/** Automatic chat titles use the chat's own model when no separate model is set. */
	chatTitles: SideJob;
	/** A reply suggested in the message box once a profile has answered (src/core/reply-suggestions.ts). */
	replySuggestions: SideJob;
	pi: { authPath: string; modelsPath: string };
	defaults: { model: string; thinking: ThinkingLevel; approvals: ApprovalMode; approvalTimeoutS: number; questionTimeoutS: number };
	skillsDir: string;
	timezone: string;
	profiles: ProfileConfig[];
	pushover?: { user: string; token: string };
	/** Push notifications straight to Apple (`push.apns`, src/notify/apns.ts); the key itself is in `keyEnv`. */
	apns?: { keyId: string; teamId: string; keyEnv: string };
	/** Chrome/Chromium binary for Playwright (e.g. /usr/bin/google-chrome); default: Playwright's own. */
	browserExecutable?: string;
	/** This gateway as a network member: its name (default: the host name) and the URL members use. */
	node: { name?: string; url?: string };
	/**
	 * The owner's own rules, added after the built-in ground rules every profile's prompt carries
	 * (src/agent/extensions.ts). The built-in rules come with the software and are never replaced.
	 */
	addedRules?: string;
	/** The web control panel at /panel (on by default; its password, if any, is set with `nhermes panel password`). */
	panel: { enabled: boolean };
	/** MCP servers this gateway connects to (docs/MCP.md). */
	mcp: { servers: McpServerConfig[] };
	/** Disposable desktops profiles open on this host through the cua command (docs/SPACES.md). */
	spaces: SpacesConfig;
};

export type SpacesConfig = { cua: string; image: string; perProfile: number; total: number; idleMinutes: number };

export const NODE_NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;

/** A small job a model does beside a chat (src/core/side-request.ts), on the chat's own model when `model` is null. */
export type SideJob = { enabled: boolean; model: string | null };
/** Those jobs, as config.yaml, the client API and the usage records name them. */
export type SideJobName = "chatTitles" | "replySuggestions";

export type ReviewConfig = { enabled: boolean; keyEnv: string; allowThreshold: number; timeoutMs: number };

/** Read only supported fields so a partial settings edit leaves the rest alone. */
export function sideJobPatch(raw: unknown, where: SideJobName): Partial<SideJob> {
	if (raw === null) throw new ConfigError(`${where} must be an object`);
	const r = asRecord(raw, where);
	const patch: Partial<SideJob> = {};
	if (r.enabled !== undefined) {
		if (typeof r.enabled !== "boolean") throw new ConfigError(`${where}.enabled must be true or false`);
		patch.enabled = r.enabled;
	}
	if (r.model !== undefined) {
		patch.model = str(r.model, `${where}.model`) ?? null;
		if (patch.model !== null) splitModel(patch.model);
	}
	return patch;
}

function parseApns(raw: unknown): Config["apns"] {
	const apns = asRecord(asRecord(raw, "push").apns, "push.apns");
	if (Object.keys(apns).length === 0) return undefined;
	const keyId = str(apns.keyId, "push.apns.keyId");
	const teamId = str(apns.teamId, "push.apns.teamId");
	if (!keyId || !/^[A-Z0-9]{10}$/.test(keyId)) throw new ConfigError("push.apns.keyId must be the 10-character Key ID of the APNs key");
	if (!teamId || !/^[A-Z0-9]{10}$/.test(teamId)) throw new ConfigError("push.apns.teamId must be the 10-character Team ID");
	return { keyId, teamId, keyEnv: str(apns.keyEnv, "push.apns.keyEnv") ?? "APNS_AUTH_KEY" };
}

function parseReview(raw: unknown): ReviewConfig {
	const jev = asRecord(asRecord(raw, "review").jev, "review.jev");
	const threshold = typeof jev.allowThreshold === "number" ? jev.allowThreshold : 0.8;
	if (threshold < 0.5 || threshold > 1) throw new ConfigError("review.jev.allowThreshold must be between 0.5 and 1");
	const timeout = typeof jev.timeoutMs === "number" ? jev.timeoutMs : 3000;
	if (timeout < 500 || timeout > 30_000) throw new ConfigError("review.jev.timeoutMs must be between 500 and 30000");
	return { enabled: jev.enabled !== false, keyEnv: str(jev.keyEnv, "review.jev.keyEnv") ?? "OPENROUTER_API_KEY", allowThreshold: threshold, timeoutMs: timeout };
}

const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;

export class ConfigError extends Error {
	override name = "ConfigError";
}

function expandPath(p: string, base: string): string {
	const home = p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
	return isAbsolute(home) ? home : resolve(base, home);
}

/** Names of variables loaded from secrets files: never passed to the shells profiles run. */
export const secretEnvNames = new Set<string>();

/** Variables a profile's shell must not inherit: those from secrets files and anything named like a credential. */
export function scrubbedShellEnv(): Record<string, undefined> {
	const out: Record<string, undefined> = {};
	for (const name of Object.keys(process.env)) {
		if (secretEnvNames.has(name) || /(^|_)(API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)($|_)/i.test(name)) out[name] = undefined;
	}
	return out;
}

/** Loads KEY=VALUE lines into process.env without overriding values already set. */
export function loadEnvFile(path: string): void {
	if (!existsSync(path)) return;
	for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq < 1) continue;
		const key = line.slice(0, eq).replace(/^export\s+/, "").trim();
		let value = line.slice(eq + 1).trim();
		if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0]!)) value = value.slice(1, -1);
		secretEnvNames.add(key);
		registerSecret(value);
		if (process.env[key] === undefined) process.env[key] = value;
	}
}

export function splitModel(ref: string): { provider: string; modelId: string } {
	const i = ref.indexOf("/");
	if (i < 1 || i === ref.length - 1) throw new ConfigError(`model must be "provider/modelId", got "${ref}"`);
	return { provider: ref.slice(0, i), modelId: ref.slice(i + 1) };
}

function asRecord(v: unknown, where: string): Record<string, unknown> {
	if (v === undefined || v === null) return {};
	if (typeof v !== "object" || Array.isArray(v)) throw new ConfigError(`${where} must be a mapping`);
	return v as Record<string, unknown>;
}

function str(v: unknown, where: string): string | undefined {
	if (v === undefined || v === null) return undefined;
	if (typeof v !== "string") throw new ConfigError(`${where} must be a string`);
	return v;
}

function strList(v: unknown, where: string): string[] | undefined {
	if (v === undefined || v === null) return undefined;
	if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new ConfigError(`${where} must be a list of strings`);
	return v as string[];
}

export type Audience = "me" | "profiles" | "network";
export const AUDIENCES: readonly Audience[] = ["me", "profiles", "network"];

/** A profile's audience, from `audience` or the older `private: true` ("me"); Settings.dropRetired rewrites the latter. */
function audienceOf(r: Record<string, unknown>, where: string): Audience | undefined {
	const a = str(r.audience, `${where}.audience`);
	// "bots" is the name "profiles" had before the rename (Settings.dropRetired rewrites it).
	if (a !== undefined && a !== "bots" && !(AUDIENCES as readonly string[]).includes(a)) throw new ConfigError(`${where}.audience must be me, profiles or network`);
	if (a === "bots") return "profiles";
	return (a as Audience | undefined) ?? (r.private === true ? "me" : undefined);
}

function defaultMode(v: string | undefined): ApprovalMode {
	if (v === undefined) return "smart";
	const mode = parseApprovalMode(v);
	if (!mode) throw new ConfigError("defaults.approvals must be ask, smart or yolo");
	return mode;
}

function parseProfile(raw: unknown, i: number): ProfileConfig {
	const r = asRecord(raw, `profiles[${i}]`);
	const name = str(r.name, `profiles[${i}].name`);
	if (!name || !PROFILE_NAME.test(name)) throw new ConfigError(`profiles[${i}].name must match ${PROFILE_NAME}`);
	const where = `profile "${name}"`;
	const thinking = str(r.thinking, `${where}.thinking`);
	if (thinking && !THINKING_LEVELS.includes(thinking as ThinkingLevel)) throw new ConfigError(`${where}.thinking is invalid`);
	if (r.fast !== undefined && typeof r.fast !== "boolean") throw new ConfigError(`${where}.fast must be true or false`);
	const model = str(r.model, `${where}.model`);
	if (model) splitModel(model);
	const ap = asRecord(r.approvals, `${where}.approvals`);
	const modeText = str(ap.mode, `${where}.approvals.mode`);
	const mode = modeText === undefined ? undefined : parseApprovalMode(modeText);
	if (modeText !== undefined && !mode) throw new ConfigError(`${where}.approvals.mode must be ask, smart or yolo`);
	// Per-profile rule lists went with the simpler permission model (docs/SECURITY.md); Settings.dropRetired removes them.
	if (ap.ask !== undefined || ap.deny !== undefined || ap.allow !== undefined) logger("config").warn(`profile ${name} has approvals.ask, deny or allow lists, which are no longer used`, { profile: name });
	const recent = r.recentChats;
	if (recent !== undefined && (typeof recent !== "number" || !Number.isInteger(recent) || recent < 0 || recent > 20)) throw new ConfigError(`${where}.recentChats must be a whole number from 0 to 20`);
	const hostRaw = asRecord(r.host, `${where}.host`);
	let host: ProfileConfig["host"];
	if (hostRaw.ssh !== undefined) {
		const s = asRecord(hostRaw.ssh, `${where}.host.ssh`);
		const h = str(s.host, `${where}.host.ssh.host`);
		if (!h) throw new ConfigError(`${where}.host.ssh.host is required`);
		host = {
			ssh: {
				host: h,
				user: str(s.user, `${where}.host.ssh.user`),
				port: typeof s.port === "number" ? s.port : undefined,
				identityFile: str(s.identityFile, `${where}.host.ssh.identityFile`),
				cwd: str(s.cwd, `${where}.host.ssh.cwd`),
			},
		};
	}
	return {
		name,
		displayName: str(r.displayName, `${where}.displayName`),
		description: str(r.description, `${where}.description`),
		default: r.default === true,
		instructions: str(r.instructions, `${where}.instructions`),
		soulFile: str(r.soulFile, `${where}.soulFile`),
		model,
		thinking: thinking as ThinkingLevel | undefined,
		fast: r.fast,
		tools: strList(r.tools, `${where}.tools`),
		skills: strList(r.skills, `${where}.skills`),
		sharedMemory: strList(r.sharedMemory, `${where}.sharedMemory`),
		recentChats: recent as number | undefined,
		approvals: { mode },
		audience: audienceOf(r, where),
		workspace: str(r.workspace, `${where}.workspace`),
		host,
		secrets: strList(r.secrets, `${where}.secrets`),
		browser: r.browser === undefined ? undefined : { headless: asRecord(r.browser, `${where}.browser`).headless !== false, cdpUrl: str(asRecord(r.browser, `${where}.browser`).cdpUrl, `${where}.browser.cdpUrl`) },
		desktop: r.desktop === undefined ? undefined : { display: str(asRecord(r.desktop, `${where}.desktop`).display, `${where}.desktop.display`) },
	};
}

function seconds(v: unknown, where: string, fallback: number, min: number, max: number): number {
	if (v === undefined || v === null) return fallback;
	if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) throw new ConfigError(`${where} must be a number from ${min} to ${max}`);
	return v;
}

function wholeNumber(v: unknown, where: string, fallback: number, min: number, max: number): number {
	if (v === undefined || v === null) return fallback;
	if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new ConfigError(`${where} must be a whole number from ${min} to ${max}`);
	return v;
}

function parseSpaces(raw: unknown): SpacesConfig {
	const o = asRecord(raw, "spaces");
	const count = (v: unknown, where: string, fallback: number, max: number): number => wholeNumber(v, where, fallback, 1, max);
	return {
		cua: str(o.cua, "spaces.cua") ?? "cua",
		image: str(o.image, "spaces.image") ?? "linux",
		perProfile: count(o.perProfile, "spaces.perProfile", 2, 20),
		total: count(o.total, "spaces.total", 3, 50),
		idleMinutes: seconds(o.idleMinutes, "spaces.idleMinutes", 30, 1, 1440),
	};
}

const AUTH_KEYS = new Set(["type", "clientId", "clientSecret", "scope", "callbackPort", "callbackUrl", "authServerMetadataUrl"]);

function parseMcpAuth(raw: unknown, where: string): McpAuthConfig | undefined {
	if (raw === undefined || raw === null) return undefined;
	const w = `${where}.auth`;
	const r = asRecord(raw, w);
	for (const k of Object.keys(r)) if (!AUTH_KEYS.has(k)) throw new ConfigError(`${w}.${k} is not a setting (${[...AUTH_KEYS].join(", ")})`);
	if (r.type !== "oauth") throw new ConfigError(`${w}.type must be oauth`);
	const clientId = str(r.clientId, `${w}.clientId`);
	const clientSecret = str(r.clientSecret, `${w}.clientSecret`);
	if (clientSecret !== undefined) {
		if (!/^\{\{secret:[A-Za-z_][A-Za-z0-9_]*\}\}$/.test(clientSecret)) throw new ConfigError(`${w}.clientSecret must be a {{secret:NAME}} reference: put the value in Keys`);
		if (!clientId) throw new ConfigError(`${w}.clientSecret needs a clientId`);
	}
	const url = (v: unknown, key: string): string | undefined => {
		const text = str(v, `${w}.${key}`);
		if (text === undefined) return undefined;
		try {
			const u = new URL(text);
			if (u.protocol === "http:" || u.protocol === "https:") return text;
		} catch {
			// falls through to the error below
		}
		throw new ConfigError(`${w}.${key} must be an http:// or https:// address`);
	};
	const scope = str(r.scope, `${w}.scope`)?.trim();
	const callbackPort = r.callbackPort === undefined || r.callbackPort === null ? undefined : wholeNumber(r.callbackPort, `${w}.callbackPort`, 0, 1, 65_535);
	const callbackUrl = url(r.callbackUrl, "callbackUrl");
	const authServerMetadataUrl = url(r.authServerMetadataUrl, "authServerMetadataUrl");
	return {
		type: "oauth",
		...(clientId ? { clientId } : {}),
		...(clientSecret ? { clientSecret } : {}),
		...(scope ? { scope } : {}),
		...(callbackPort !== undefined ? { callbackPort } : {}),
		...(callbackUrl ? { callbackUrl } : {}),
		...(authServerMetadataUrl ? { authServerMetadataUrl } : {}),
	};
}

/** `share`: `all`, or a list of member names. Whether a name is a member is checked where members are known (src/mcp/shared.ts). */
function parseShare(raw: unknown, where: string): McpServerConfig["share"] {
	if (raw === undefined || raw === null) return undefined;
	if (raw === "all") return "all";
	if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string" || !x.trim())) throw new ConfigError(`${where}.share must be "all" or a list of machine names`);
	const names = [...new Set((raw as string[]).map((x) => x.trim()))];
	if (names.includes("all")) throw new ConfigError(`${where}.share: write share: all to share with every machine, not a list that holds "all"`);
	return names.length > 0 ? names : undefined;
}

function parseMcpServer(name: string, raw: unknown): McpServerConfig {
	const where = `mcp server "${name}"`;
	if (!MCP_SERVER_NAME.test(name)) throw new ConfigError(`${where}: the name must match ${MCP_SERVER_NAME}`);
	const r = asRecord(raw, where);
	const url = str(r.url, `${where}.url`);
	if (!url) throw new ConfigError(`${where}.url is required`);
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new ConfigError(`${where}.url is not a URL`);
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new ConfigError(`${where}.url must be http:// or https://`);
	if (parsed.username || parsed.password) throw new ConfigError(`${where}.url must not carry a user or password; use headers with {{secret:NAME}}`);
	const headersRaw = asRecord(r.headers, `${where}.headers`);
	const headers: Record<string, string> = {};
	for (const [k, v] of Object.entries(headersRaw)) {
		if (typeof v !== "string") throw new ConfigError(`${where}.headers.${k} must be a string`);
		if (!/^[A-Za-z0-9-]+$/.test(k)) throw new ConfigError(`${where}.headers: "${k}" is not a header name`);
		headers[k] = v;
	}
	const auth = parseMcpAuth(r.auth, where);
	if (auth && Object.keys(headers).some((k) => k.toLowerCase() === "authorization")) throw new ConfigError(`${where}: remove the Authorization header, because with auth the gateway sends the sign-in token itself`);
	const share = parseShare(r.share, where);
	const exposure = str(r.exposure, `${where}.exposure`) ?? "direct";
	if (exposure !== "direct" && exposure !== "deferred") throw new ConfigError(`${where}.exposure must be direct or deferred`);
	const tools = asRecord(r.tools, `${where}.tools`);
	const timeoutS = seconds(r.timeoutS, `${where}.timeoutS`, 60, 1, 3600);
	const maxTimeoutS = seconds(r.maxTimeoutS, `${where}.maxTimeoutS`, Math.max(300, timeoutS), 1, 86_400);
	if (maxTimeoutS < timeoutS) throw new ConfigError(`${where}.maxTimeoutS must be at least timeoutS`);
	return {
		name,
		url,
		description: str(r.description, `${where}.description`)?.trim() || undefined,
		enabled: r.enabled !== false,
		headers,
		exposure,
		timeoutS,
		maxTimeoutS,
		healthCheckS: seconds(r.healthCheckS, `${where}.healthCheckS`, 60, 0, 86_400),
		maxResultKB: wholeNumber(r.maxResultKB, `${where}.maxResultKB`, DEFAULT_RESULT_KB, MIN_RESULT_KB, MAX_RESULT_KB),
		tools: {
			include: strList(tools.include, `${where}.tools.include`) ?? ["*"],
			exclude: strList(tools.exclude, `${where}.tools.exclude`) ?? [],
			readOnly: strList(tools.readOnly, `${where}.tools.readOnly`) ?? [],
		},
		trustReadOnlyHint: r.trustReadOnlyHint === true,
		...(r.acceptAnyCertificate === true ? { acceptAnyCertificate: true } : {}),
		...(auth ? { auth } : {}),
		...(share ? { share } : {}),
	};
}

function parseMcp(raw: unknown): Config["mcp"] {
	const servers = asRecord(asRecord(raw, "mcp").servers, "mcp.servers");
	return { servers: Object.entries(servers).map(([name, v]) => parseMcpServer(name, v)) };
}

/** Whether a peer URL is http:// to a host other than this machine. */
export function cleartextRemote(url: string): boolean {
	try {
		const u = new URL(url);
		return u.protocol === "http:" && !/^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/.test(u.hostname);
	} catch {
		return false;
	}
}

export function loadConfig(configPath: string): Config {
	const path = resolve(configPath);
	if (!existsSync(path)) throw new ConfigError(`config file not found: ${path}`);
	const configDir = dirname(path);
	const doc = asRecord(parseYaml(readFileSync(path, "utf8")), "config");
	const secretsFile = expandPath(str(doc.secretsFile, "secretsFile") ?? "secrets.env", configDir);
	loadEnvFile(secretsFile);

	const server = asRecord(doc.server, "server");
	const pi = asRecord(doc.pi, "pi");
	const defaults = asRecord(doc.defaults, "defaults");
	const tokenEnv = str(asRecord(doc.auth, "auth").tokenEnv, "auth.tokenEnv") ?? "NHERMES_TOKEN";
	const token = process.env[tokenEnv] ?? "";
	if (token.length < 16) throw new ConfigError(`${tokenEnv} must be set (in ${secretsFile} or the environment) to at least 16 characters`);
	registerSecret(token);

	// Profiles listed by hand as `peer:` (another gateway reached with its token) gave way to network members.
	// A config.yaml from before the rename lists them under `bots:`; Settings.dropRetired renames the key.
	const listed = Array.isArray(doc.profiles) ? doc.profiles : Array.isArray(doc.bots) ? doc.bots : [];
	for (const raw of listed) {
		const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
		if (r.peer !== undefined) logger("config").warn(`profile ${String(r.name)} is a hand-listed peer, which this version no longer supports; it is skipped. Join that machine to the network instead (nhermes invite / join).`, { profile: String(r.name) });
	}
	const profiles = listed.filter((raw) => !(raw && typeof raw === "object" && (raw as Record<string, unknown>).peer !== undefined)).map(parseProfile);
	for (const b of profiles) for (const name of b.secrets ?? []) registerSecret(process.env[name]);
	if (profiles.length === 0) throw new ConfigError("config needs at least one profile under `profiles:`");
	const names = new Set<string>();
	for (const b of profiles) {
		if (names.has(b.name)) throw new ConfigError(`duplicate profile name "${b.name}"`);
		names.add(b.name);
	}
	if (!profiles.some((b) => b.default)) profiles[0]!.default = true;
	if (profiles.filter((b) => b.default).length > 1) throw new ConfigError("only one profile may be `default: true`");

	const mcp = parseMcp(doc.mcp);
	for (const s of mcp.servers) {
		for (const v of Object.values(s.headers)) for (const n of secretRefs(v)) registerSecret(process.env[n]);
		for (const [k, v] of Object.entries(s.headers)) if (CREDENTIAL_HEADER.test(k) && secretRefs(v).length === 0) logger("config").warn(`MCP server ${s.name}: header ${k} holds its value in config.yaml; put it in secrets.env and write {{secret:NAME}}`, { server: s.name });
		if (cleartextRemote(s.url)) logger("config").warn(`MCP server ${s.name} is reached over plain http:// on another machine; its headers travel unencrypted unless the network encrypts them (use https:// or a private network)`, { server: s.name });
	}
	const mcpGroups = new Set(mcp.servers.map((s) => `mcp:${s.name}`));
	for (const b of profiles) {
		for (const g of b.tools ?? []) if (g.startsWith("mcp:") && !mcpGroups.has(g)) logger("config").warn(`profile ${b.name} lists ${g}, which is not an MCP server of this machine; it works only while another machine shares a server by that name`, { profile: b.name });
	}

	const defaultModel = str(defaults.model, "defaults.model");
	if (!defaultModel) throw new ConfigError("defaults.model is required (provider/modelId)");
	splitModel(defaultModel);
	const thinking = (str(defaults.thinking, "defaults.thinking") ?? "medium") as ThinkingLevel;
	if (!THINKING_LEVELS.includes(thinking)) throw new ConfigError("defaults.thinking is invalid");

	const node = asRecord(doc.node, "node");
	const nodeName = str(node.name, "node.name");
	if (nodeName !== undefined && !NODE_NAME.test(nodeName)) throw new ConfigError(`node.name must match ${NODE_NAME}`);

	const pushUser = process.env.PUSHOVER_USER_KEY;
	const pushToken = process.env.PUSHOVER_APP_TOKEN;
	registerSecret(pushToken);
	registerSecret(pushUser);

	return {
		configPath: path,
		configDir,
		dataDir: expandPath(str(doc.dataDir, "dataDir") ?? "data", configDir),
		server: {
			// All interfaces by default, so a headless machine is reachable on the LAN; 127.0.0.1 keeps it local.
			host: str(server.host, "server.host") ?? "0.0.0.0",
			port: typeof server.port === "number" ? server.port : 9119,
			publicName: str(server.name, "server.name") ?? "nHermes",
			federationPort: typeof server.federationPort === "number" ? server.federationPort : undefined,
		},
		token,
		tokenEnv,
		secretsPath: secretsFile,
		review: parseReview(doc.review),
		// OpenRouter's key is there for Jev review; its hundreds of models stay out of the pickers unless asked for.
		modelLists: { hide: strList(asRecord(doc.models, "models").hide, "models.hide") ?? ["openrouter"] },
		chatTitles: { enabled: false, model: null, ...sideJobPatch(doc.chatTitles, "chatTitles") },
		replySuggestions: { enabled: false, model: null, ...sideJobPatch(doc.replySuggestions, "replySuggestions") },
		pi: {
			authPath: expandPath(str(pi.authPath, "pi.authPath") ?? "~/.pi/agent/auth.json", configDir),
			modelsPath: expandPath(str(pi.modelsPath, "pi.modelsPath") ?? "~/.pi/agent/models.json", configDir),
		},
		defaults: {
			model: defaultModel,
			thinking,
			approvals: defaultMode(str(defaults.approvals, "defaults.approvals")),
			approvalTimeoutS: typeof defaults.approvalTimeoutS === "number" ? defaults.approvalTimeoutS : 600,
			// A profile's question waits longer than an approval: a day, unless set.
			questionTimeoutS: typeof defaults.questionTimeoutS === "number" && defaults.questionTimeoutS > 0 ? defaults.questionTimeoutS : 86_400,
		},
		skillsDir: expandPath(str(doc.skillsDir, "skillsDir") ?? "skills", configDir),
		timezone: str(doc.timezone, "timezone") ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
		profiles,
		pushover: pushUser && pushToken ? { user: pushUser, token: pushToken } : undefined,
		apns: parseApns(doc.push),
		browserExecutable: str(doc.browserExecutable, "browserExecutable"),
		node: { name: nodeName, url: str(node.url, "node.url") },
		panel: { enabled: asRecord(doc.panel, "panel").enabled !== false },
		addedRules: str(doc.addedRules, "addedRules")?.trim() || undefined,
		mcp,
		spaces: parseSpaces(doc.spaces),
	};
}
