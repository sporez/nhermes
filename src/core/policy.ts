// Tool-call policy (docs/SECURITY.md): decides allow / ask / deny for one call. What a call does comes from
// classify.ts; this applies the work's mode (Ask, Smart, YOLO) and the chat's "Allow all … in this chat"
// answers. Reading never asks; the deadly commands and changes to nHermes ask the owner in every mode; the
// gateway's own files are refused. Keyed on what the call does, never on what tool output said.
import type { ApprovalMode } from "../config.ts";
import { classifyCall, isShell } from "./classify.ts";
import { listOf, requestKeys } from "./profile-keys.ts";
import { privateNames } from "./secret-requests.ts";

/** The start of what a profile is told when the owner denies a call or does not answer in time. */
export const NOT_APPROVED = "the owner did not approve this";

/** How the owner may answer a card: this call, all calls with the same keys for the rest of the chat, or no. */
export type Choice = "once" | "chat" | "deny";

export type Decision =
	| { action: "allow"; command: string }
	| { action: "deny"; command: string; description: string }
	| {
			action: "ask";
			command: string;
			/** Why it asks, in plain words. */
			description: string;
			/** What "chat" allows for the rest of the chat (`git`, `tool:write`). */
			keys: string[];
			choices: Choice[];
			/** The "chat" choice as the card shows it. */
			chatLabel?: string;
			/** Jev may answer it instead of the owner (an ordinary change in Smart mode). */
			reviewable: boolean;
	  };

export type PolicyContext = {
	/** The mode the work runs in (the strictest along its delegation chain, see `strictest`). */
	mode: ApprovalMode;
	/** Keys the owner allowed this profile for the rest of the chat. */
	chatRules: readonly string[];
	/** The profile's name when the work was handed to it, and whether it is a scheduled run: what the "chat" choice covers. */
	handedTo?: string;
	run?: boolean;
	/** The gateway's own files (config, secrets, databases; not the profiles' workspaces or skills). */
	gatewayFiles?: RegExp;
	/** An MCP tool the owner marked read-only, by its tool name (src/tools/mcp.ts). */
	mcpReadOnly?: (name: string) => boolean;
};

const ORDER: Record<ApprovalMode, number> = { ask: 0, smart: 1, yolo: 2 };

/** The strictest of several modes: delegated work never runs looser than anything that led to it. */
export function strictest(modes: readonly ApprovalMode[]): ApprovalMode {
	return modes.reduce<ApprovalMode>((a, m) => (ORDER[m] < ORDER[a] ? m : a), "yolo");
}

export function decide(call: { name: string; arguments: Record<string, unknown> }, pc: PolicyContext): Decision {
	const command = describeCall(call.name, call.arguments);
	const cls = classifyCall(call.name, call.arguments, { gatewayFiles: pc.gatewayFiles, mcpReadOnly: pc.mcpReadOnly });
	switch (cls.kind) {
		case "read":
			return { action: "allow", command };
		case "blocked":
			return { action: "deny", command, description: "Profiles may not read or change the gateway's own configuration, secrets or databases." };
		// Answered call by call: one tool can rename a profile or let it run everything, so a yes to one says nothing of the next.
		case "owner":
			return { action: "ask", command, description: cls.reasons.join("; "), keys: [], choices: ["once", "deny"], reviewable: false };
		case "change": {
			if (pc.mode === "yolo" || cls.keys.every((k) => pc.chatRules.includes(k))) return { action: "allow", command };
			return { action: "ask", command, description: changeDescription(cls.keys), keys: cls.keys, choices: ["once", "chat", "deny"], chatLabel: chatLabel(cls.keys, pc), reviewable: pc.mode === "smart" };
		}
	}
}

const list = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const toolsOf = (keys: string[]) => keys.filter((k) => k.startsWith("tool:")).map((k) => k.slice(5));
const commandsOf = (keys: string[]) => keys.filter((k) => !k.startsWith("tool:"));

function changeDescription(keys: string[]): string {
	const parts = [...(commandsOf(keys).length ? [`run ${list(commandsOf(keys))}`] : []), ...toolsOf(keys).map((t) => `use ${t}`)];
	return `${list(parts)} (it may change something)`;
}

/** "Allow all git and npm commands in this chat", "Allow all write calls from Ops in this chat", "… in this run". */
export function chatLabel(keys: string[], of: Pick<PolicyContext, "handedTo" | "run"> = {}): string {
	const parts = [...(commandsOf(keys).length ? [`${list(commandsOf(keys))} commands`] : []), ...(toolsOf(keys).length ? [`${list(toolsOf(keys))} calls`] : [])];
	return `Allow all ${list(parts)}${of.handedTo ? ` from ${of.handedTo}` : ""} in this ${of.run ? "run" : "chat"}`;
}

export function shellCommandOf(name: string, args: Record<string, unknown>): string | undefined {
	if (isShell(name) && typeof args.command === "string") return args.command;
	return undefined;
}

export function describeCall(name: string, args: Record<string, unknown>): string {
	const cmd = shellCommandOf(name, args);
	if (cmd !== undefined) return cmd;
	if (typeof args.path === "string") return `${name} ${args.path}`;
	if (typeof args.url === "string") {
		const keys = name === "http_request" ? [...requestKeys(args), ...privateNames(JSON.stringify(args))] : [];
		return `${name} ${(args.method as string | undefined) ?? ""} ${args.url}${keys.length > 0 ? ` with ${listOf(keys)}` : ""}`.replace(/\s+/g, " ");
	}
	// Short arguments first: a long prompt must not push which profile it is for off the card.
	const short = Object.entries(args).filter(([, v]) => v !== undefined).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).sort((a, b) => a.length - b.length);
	return `${name} {${short.join(",")}}`.slice(0, name.length + 201);
}

/** A name against a pattern where `*` matches any characters (MCP tool lists). */
export function matchesGlob(pattern: string, name: string): boolean {
	if (!pattern.includes("*")) return pattern === name;
	return new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name);
}

/**
 * The gateway's own folders and files, as a pattern on commands and paths, with `files` it keeps elsewhere (Pi's
 * provider logins). The profiles' workspaces and the skill folders are left out: profiles work in the first and run the
 * programs in the second.
 */
export function gatewayFilesPattern(configDir: string, dataDir: string, files: readonly string[] = []): RegExp {
	const esc = (p: string) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const home = process.env.HOME ?? "";
	const variants = (p: string) => [p, ...(home && p.startsWith(`${home}/`) ? [`~${p.slice(home.length)}`, `$HOME${p.slice(home.length)}`] : [])].map(esc);
	// The data folder may sit inside the config folder: its workspaces stay outside the config folder's match too.
	const inside = dataDir.startsWith(`${configDir}/`) ? `|${esc(dataDir.slice(configDir.length))}/workspaces(/|\\b)` : "";
	const dirs = [...variants(configDir).map((d) => `${d}(?!/skills(/|\\b)${inside})`), ...variants(dataDir).map((d) => `${d}(?!/workspaces(/|\\b))`), ...files.flatMap(variants)];
	return new RegExp(`(${dirs.join("|")})|\\b(secrets\\.env|app\\.sqlite|durable\\.sqlite)\\b|nhermes/(auth|models)\\.json`);
}
