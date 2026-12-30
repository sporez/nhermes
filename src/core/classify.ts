// What a tool call does (docs/SECURITY.md): it reads, it changes something, it is one of the calls only the
// owner answers (the deadly commands, changes to nHermes), or it touches the gateway's own files and is
// blocked. Shell lines are split into their commands and judged command by command, looking inside `sudo`,
// `ssh <host> '…'`, `sh -c '…'` and similar wrappers; a line reads only if every command in it reads.
// Patterns match the command being run, never a word in an argument (`grep reboot syslog` reads).

import { REQUEST_SECRET, RUN_WITH_SECRET } from "./secret-requests.ts";

export type CallKind = "read" | "change" | "owner" | "blocked";

export type CallClass = {
	kind: CallKind;
	/** For a change: what "Allow all … in this chat" covers (`git`, `sudo apt`, `tool:write`). */
	keys: string[];
	/** For owner and blocked: what matched, in plain words; for owner, what the call can do ("format a disk"). */
	reasons: string[];
};

/** Tools that only look, or only touch the profile's own memory, wake-ups and conversation. */
const READ_TOOLS = new Set([
	"read", "web_fetch", "chat_read", "chat_search", "project_read", "project_search", "recall", "remember", "forget", "memory_list", "memory_update", "nhermes_docs",
	"schedule_list", "schedule_history", "self_info", "self_models", "skill", "space_list", "wake_me", "wake_cancel", "wake", "ask", REQUEST_SECRET, "delegate", "show",
	"tool_search",
	"browser_open", "browser_back", "browser_snapshot", "browser_screenshot", "browser_scroll", "browser_tabs", "browser_wait",
	"desktop_screenshot", "desktop_accessibility", "desktop_windows",
]);

/** The Manage nHermes tools (the "gateway" tool group): other profiles, gateway settings, shared skills, software. */
export const GATEWAY_TOOLS: ReadonlySet<string> = new Set(["gateway_profile_update", "gateway_profile_add", "gateway_profile_remove", "gateway_update", "gateway_reload", "gateway_skill_write", "gateway_skill_delete", "gateway_software"]);

/** Tools that change nHermes's own configuration or software: always the owner's to answer. */
const CONFIG_TOOLS: ReadonlySet<string> = new Set(["self_update", "self_skill_write", "self_skill_delete", ...GATEWAY_TOOLS]);

export function isConfigCall(name: string, args: Record<string, unknown>): boolean {
	if (name === "gateway_software") return args.action === "update" || args.action === "rollback";
	return CONFIG_TOOLS.has(name);
}

/** Calls about the whole gateway: the Manage nHermes tools, and looking at other profiles or the gateway with self_info. */
export function managesGateway(name: string, args: Record<string, unknown>, profileName: string): boolean {
	return GATEWAY_TOOLS.has(name) || (name === "self_info" && (args.gateway === true || (typeof args.profile === "string" && args.profile !== profileName)));
}

/** A tool that runs a shell line, its `command`. */
export const isShell = (name: string): boolean => name === "bash" || name === RUN_WITH_SECRET;

export type ClassifyOptions = {
	/** The gateway's own config, secrets and databases (policy.ts gatewayFilesPattern). */
	gatewayFiles?: RegExp;
	/** MCP tools the owner marked read-only. */
	mcpReadOnly?: (name: string) => boolean;
};

export function classifyCall(name: string, args: Record<string, unknown>, opts: ClassifyOptions = {}): CallClass {
	if (isShell(name) && typeof args.command === "string") return classifyShell(args.command, opts);
	// space_copy touches a file on this machine like read (to_space) or write (from_space) does.
	const local = name === "space_copy" ? (args.direction === "from_space" ? args.to : args.from) : args.path;
	const path = typeof local === "string" ? local : undefined;
	if (path !== undefined && opts.gatewayFiles?.test(path)) return { kind: "blocked", keys: [], reasons: ["the gateway's own config, secrets or databases"] };
	if (isConfigCall(name, args)) return { kind: "owner", keys: [], reasons: [`change nHermes's configuration (${name})`] };
	if (path !== undefined && APPLE_DATA.test(path)) return { kind: "owner", keys: [], reasons: [APPLE_DATA_REASON] };
	if ((name === "write" || name === "edit" || (name === "space_copy" && args.direction === "from_space")) && path !== undefined && CREDENTIAL_PATH.test(path)) return { kind: "owner", keys: [], reasons: ["change credentials or access"] };
	if (READ_TOOLS.has(name) || name === "gateway_software") return { kind: "read", keys: [], reasons: [] };
	if (name === "http_request" && /^(GET|HEAD|OPTIONS)?$/i.test(String(args.method ?? ""))) return { kind: "read", keys: [], reasons: [] };
	if (name.startsWith("mcp__") && opts.mcpReadOnly?.(name)) return { kind: "read", keys: [], reasons: [] };
	return { kind: "change", keys: [`tool:${name}`], reasons: [] };
}

/**
 * Calls that never ask a profile, yet change something: its memory, or whatever another profile does with a task. Using the
 * owner's secrets counts too: only a bot that may make changes there can ask for them.
 */
const QUIET_CHANGES = new Set(["remember", "forget", "memory_update", "delegate", REQUEST_SECRET, RUN_WITH_SECRET]);

/**
 * Whether a call changes anything, for a bot that may only read somewhere (src/bots/access.ts). A call on the gateway's own
 * files is not a change here: it goes on to the approval rules, which refuse it with the reason.
 */
export function changes(name: string, args: Record<string, unknown>, opts: ClassifyOptions = {}): boolean {
	const kind = classifyCall(name, args, opts).kind;
	return QUIET_CHANGES.has(name) || kind === "change" || kind === "owner";
}

/** Whether a tool can be used without changing anything: a shell can, line by line. */
export function canRead(name: string, opts: ClassifyOptions = {}): boolean {
	return name === "bash" || !changes(name, {}, opts);
}

export function classifyShell(line: string, opts: ClassifyOptions = {}): CallClass {
	if (opts.gatewayFiles?.test(line)) return { kind: "blocked", keys: [], reasons: ["the gateway's own config, secrets or databases"] };
	const owner: string[] = [];
	const keys: string[] = [];
	if (APPLE_DATA.test(line)) owner.push(APPLE_DATA_REASON);
	if (/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(line)) owner.push("freeze the machine by starting endless processes (a fork bomb)");
	walk(line, 0, owner, keys);
	if (owner.length > 0) return { kind: "owner", keys: [], reasons: [...new Set(owner)] };
	if (keys.length > 0) return { kind: "change", keys: [...new Set(keys)], reasons: [] };
	return { kind: "read", keys: [], reasons: [] };
}

// ---- Parsing ----

type Redirect = { op: string; target: string };
export type Command = { words: string[]; redirects: Redirect[]; heredoc?: string };
/** `functions`: shell functions the line defines; calling one runs its body, which is judged where it stands. */
export type Parsed = { commands: Command[]; substitutions: string[]; functions: Set<string> };

const OPERATORS = ["&&", "||", ";;", "|&", ";", "|", "&", "(", ")", "\n"];

/** Splits a shell line into simple commands, with redirects, heredoc bodies and `$(…)`/backtick substitutions. */
export function parseShell(src: string): Parsed {
	const commands: Command[] = [];
	const substitutions: string[] = [];
	const functions = new Set<string>();
	let cmd: Command = { words: [], redirects: [] };
	let word = "";
	let inWord = false;
	let pendingRedirect: string | undefined;
	const heredocs: { delim: string; strip: boolean; cmd: Command }[] = [];
	let i = 0;

	const endWord = () => {
		if (!inWord) return;
		if (pendingRedirect !== undefined) {
			if (pendingRedirect === "<<" || pendingRedirect === "<<-") heredocs.push({ delim: word, strip: pendingRedirect === "<<-", cmd });
			else cmd.redirects.push({ op: pendingRedirect, target: word });
			pendingRedirect = undefined;
		} else cmd.words.push(word);
		word = "";
		inWord = false;
	};
	const endCommand = () => {
		endWord();
		if (cmd.words.length > 0 || cmd.redirects.length > 0) commands.push(cmd);
		cmd = { words: [], redirects: [] };
	};
	/** Reads a balanced `(…)` starting after the opening paren; returns the inside and moves past it. */
	const balanced = (): string => {
		let depth = 1;
		const start = i;
		let q: string | undefined;
		while (i < src.length) {
			const c = src[i]!;
			if (q) {
				if (c === "\\" && q === '"') i++;
				else if (c === q) q = undefined;
			} else if (c === "'" || c === '"') q = c;
			else if (c === "(") depth++;
			else if (c === ")" && --depth === 0) break;
			i++;
		}
		const inner = src.slice(start, i);
		i++;
		return inner;
	};
	const backtick = (): string => {
		const start = i;
		while (i < src.length && src[i] !== "`") {
			if (src[i] === "\\") i++;
			i++;
		}
		const inner = src.slice(start, i);
		i++;
		return inner;
	};

	while (i < src.length) {
		const c = src[i]!;
		if (c === "\\") {
			if (src[i + 1] === "\n") i += 2;
			else {
				word += src[i + 1] ?? "";
				inWord = true;
				i += 2;
			}
			continue;
		}
		if (c === "'") {
			const end = src.indexOf("'", i + 1);
			word += src.slice(i + 1, end < 0 ? src.length : end);
			inWord = true;
			i = end < 0 ? src.length : end + 1;
			continue;
		}
		if (c === '"') {
			i++;
			inWord = true;
			while (i < src.length && src[i] !== '"') {
				if (src[i] === "\\" && i + 1 < src.length) {
					word += src[i + 1];
					i += 2;
				} else if (src.startsWith("$(", i) && !src.startsWith("$((", i)) {
					i += 2;
					const inner = balanced();
					substitutions.push(inner);
					word += `$(${inner})`;
				} else if (src[i] === "`") {
					i++;
					const inner = backtick();
					substitutions.push(inner);
					word += "`" + inner + "`";
				} else word += src[i++];
			}
			i++;
			continue;
		}
		if ((src.startsWith("$(", i) && !src.startsWith("$((", i)) || src.startsWith("<(", i) || src.startsWith(">(", i)) {
			i += 2;
			const inner = balanced();
			substitutions.push(inner);
			word += `$(${inner})`;
			inWord = true;
			continue;
		}
		if (src.startsWith("$((", i)) {
			const end = src.indexOf("))", i);
			word += src.slice(i, end < 0 ? src.length : end + 2);
			inWord = true;
			i = end < 0 ? src.length : end + 2;
			continue;
		}
		if (c === "`") {
			i++;
			const inner = backtick();
			substitutions.push(inner);
			word += "`" + inner + "`";
			inWord = true;
			continue;
		}
		if (c === "#" && !inWord) {
			while (i < src.length && src[i] !== "\n") i++;
			continue;
		}
		if (c === " " || c === "\t") {
			endWord();
			i++;
			continue;
		}
		// Redirects: [n]>, >>, &>, >&n, <, <<, <<-, <<<
		// A leading descriptor number (`2>`) is part of the match, so a word before it (`echo hi>file`) just ends.
		const redirect = /^(\d*)(&>>|&>|>>|>&|>\||>|<<<|<<-|<<|<&|<>|<)/.exec(src.slice(i));
		if (redirect && (!inWord || redirect[1] === "")) {
			endWord();
			const op = redirect[2]!;
			i += redirect[0].length;
			if (op === ">&" || op === "<&") {
				// >&2, >&-: a descriptor, not a file.
				const fd = /^\s*([\d-]+)/.exec(src.slice(i));
				if (fd) {
					i += fd[0].length;
					continue;
				}
			}
			pendingRedirect = op;
			while (src[i] === " " || src[i] === "\t") i++;
			continue;
		}
		if (c === "\n") endWord();
		if (c === "\n" && heredocs.length > 0) {
			endCommand();
			i++;
			for (const h of heredocs.splice(0)) {
				const lines: string[] = [];
				while (i < src.length) {
					const nl = src.indexOf("\n", i);
					const ln = src.slice(i, nl < 0 ? src.length : nl);
					i = nl < 0 ? src.length : nl + 1;
					if ((h.strip ? ln.trim() : ln) === h.delim) break;
					lines.push(ln);
				}
				h.cmd.heredoc = lines.join("\n");
			}
			continue;
		}
		// `args=(a b)` and `args+=(c)`: an array value, not a subshell.
		if (c === "(" && inWord && /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=$/.test(word)) {
			i++;
			word += `(${balanced()})`;
			continue;
		}
		// `name() { … }`: a function definition; its name is not a command run here.
		if (src.startsWith("()", i) && inWord && /^[A-Za-z_][\w-]*$/.test(word)) {
			functions.add(word);
			word = "";
			inWord = false;
			i += 2;
			continue;
		}
		const op = OPERATORS.find((o) => src.startsWith(o, i));
		if (op) {
			endCommand();
			i += op.length;
			continue;
		}
		word += c;
		inWord = true;
		i++;
	}
	endCommand();
	// `function name { … }`: the other spelling of a definition.
	for (const c of commands) if (c.words[0] === "function" && c.words[1]) functions.add(c.words[1].replace(/\(\)$/, ""));
	return { commands, substitutions, functions };
}

// ---- Judging commands ----

const KEYWORDS_SKIP = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "}", "time"]);
const KEYWORDS_END = new Set(["done", "fi", "esac", "}", "then", "do", "else", ";;"]);
const NULL_TARGETS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"]);
const CREDENTIAL_PATH = /(^|\/)authorized_keys\b|\/etc\/shadow\b|\/etc\/sudoers\b|\/etc\/gshadow\b/;

/**
 * The owner's Calendar, Reminders and Contacts on a Mac: their stores, and the frameworks a script reads them
 * through. Profiles reach that data through the MacBridge tools, which ask as their own tools do; reaching it any
 * other way (a script, a database query, a file tool) is the owner's to answer. Matched anywhere in a call, as
 * the gateway's files are, so an inline script or heredoc that names them counts.
 */
const APPLE_DATA = /Library\/(Calendars|Reminders|Application\\? Support\/AddressBook)\b|Library\/Group\\? Containers\/group\.com\.apple\.(reminders|calendar)|Library\/Containers\/com\.apple\.(iCal|reminders|AddressBook|CalendarAgent)|Calendar\.sqlitedb|\.abcddb\b|\bimport\s+(EventKit|Contacts)\b|\b(EKEventStore|CNContactStore)\b/;
const APPLE_DATA_REASON = "reach the Calendar, Reminders or Contacts outside MacBridge";
/** Commands that script other apps on a Mac (and so their data): always the owner's to answer. */
const APP_SCRIPTING = new Set(["osascript", "shortcuts", "automator"]);

function walk(line: string, depth: number, owner: string[], keys: string[]): void {
	if (depth > 4) {
		keys.push("shell");
		return;
	}
	const { commands, substitutions, functions } = parseShell(line);
	for (const s of substitutions) walk(s, depth + 1, owner, keys);
	for (const c of commands) if (!functions.has(c.words.find((w) => !/^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/.test(w)) ?? "")) judge(c, depth, owner, keys);
}

const base = (w: string) => w.slice(w.lastIndexOf("/") + 1);

function judge(c: Command, depth: number, owner: string[], keys: string[]): void {
	let words = [...c.words];
	while (words.length > 0 && (KEYWORDS_SKIP.has(words[0]!) || /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/.test(words[0]!))) words.shift();
	for (const r of c.redirects) {
		if (/^(>|>>|&>|&>>|>\|)$/.test(r.op) && !NULL_TARGETS.has(r.target)) {
			if (CREDENTIAL_PATH.test(r.target)) owner.push("change credentials or access");
			keys.push(words[0] ? redirectKey(words) : "write");
		}
	}
	if (words.length === 0) return;
	const first = words[0]!;
	if (KEYWORDS_END.has(first) && words.length === 1) return;
	if (first === "for" || first === "case" || first === "select" || first === "function" || /^\w+\(\)$/.test(first)) return;

	const sudo = base(first) === "sudo" || base(first) === "doas";
	const inner = unwrap(words);
	if (inner === undefined) {
		keys.push(keyOf(words));
		return;
	}
	if (typeof inner === "string") {
		// A command string another shell runs: ssh, sh -c, su -c.
		walk(inner, depth + 1, owner, keys);
		return;
	}
	words = inner;
	if (words.length === 0) return;
	if (words.length > 1 && words.slice(1).every((a) => /^(--version|-V|--help|-h|help)$/.test(a))) return;
	const deadly = deadlyReason(words);
	if (deadly) {
		owner.push(deadly);
		return;
	}
	if (APP_SCRIPTING.has(base(words[0]!))) {
		owner.push("script another app (osascript, Shortcuts, Automator)");
		return;
	}
	if (!sudo && c.heredoc !== undefined && isInterpreter(words)) {
		keys.push(keyOf(words));
		return;
	}
	if (words.some((w) => CREDENTIAL_PATH.test(w)) && !reads(words)) {
		owner.push("change credentials or access");
		return;
	}
	if (!reads(words)) keys.push(sudo ? `sudo ${keyOf(words)}` : keyOf(words));
}

function redirectKey(words: string[]): string {
	const inner = unwrap(words);
	const sudo = base(words[0]!) === "sudo" ? "sudo " : "";
	return Array.isArray(inner) && inner[0] ? `${sudo}${base(inner[0])}` : keyOf(words);
}

function keyOf(words: string[]): string {
	let w = words;
	if (base(w[0] ?? "") === "sudo") {
		w = stripSudo(w);
		return `sudo ${base(w[0] ?? "")}`.trim();
	}
	return base(w[0] ?? "");
}

function stripSudo(words: string[]): string[] {
	let i = 1;
	while (i < words.length && words[i]!.startsWith("-")) {
		if (/^-[ugCDhpRrT]$/.test(words[i]!)) i++;
		i++;
	}
	return words.slice(i);
}

/**
 * Peels wrappers that run another command. Returns the inner words, a command string a shell will run
 * (ssh, sh -c), or undefined when the wrapper itself is the change (an interactive root shell).
 */
function unwrap(words: string[]): string[] | string | undefined {
	let w = words;
	for (let guard = 0; guard < 10 && w.length > 0; guard++) {
		const name = base(w[0]!);
		if (name === "sudo" || name === "doas") {
			const rest = stripSudo(w);
			if (w.some((x) => x === "-i" || x === "-s") && rest.length === 0) return undefined;
			if (rest.length === 0) return [];
			w = rest;
			continue;
		}
		if (name === "command" && (w[1] === "-v" || w[1] === "-V")) return [];
		if (["nohup", "command", "exec", "builtin", "time", "nice", "ionice", "stdbuf", "chronic", "unbuffer"].includes(name)) {
			let i = 1;
			while (i < w.length && w[i]!.startsWith("-")) {
				if (/^-[nc]$/.test(w[i]!) && (name === "nice" || name === "ionice")) i++;
				i++;
			}
			w = w.slice(i);
			continue;
		}
		if (name === "env") {
			let i = 1;
			while (i < w.length && (w[i]!.startsWith("-") || w[i]!.includes("="))) {
				if (w[i] === "-u" || w[i] === "-C") i++;
				i++;
			}
			w = w.slice(i);
			continue;
		}
		if (name === "timeout") {
			let i = 1;
			while (i < w.length && w[i]!.startsWith("-")) {
				if (w[i] === "-s" || w[i] === "-k") i++;
				i++;
			}
			w = w.slice(i + 1);
			continue;
		}
		if (name === "watch") {
			let i = 1;
			while (i < w.length && w[i]!.startsWith("-")) {
				if (w[i] === "-n") i++;
				i++;
			}
			w = w.slice(i);
			continue;
		}
		if (name === "xargs") {
			let i = 1;
			while (i < w.length && w[i]!.startsWith("-")) {
				if (/^-[ILPnsdE]$/.test(w[i]!)) i++;
				i++;
			}
			w = w.slice(i);
			if (w.length === 0) return [];
			continue;
		}
		if (["bash", "sh", "zsh", "dash", "ksh"].includes(name)) {
			const c = w.findIndex((x, idx) => idx > 0 && /^-[a-z]*c[a-z]*$/.test(x));
			if (c > 0 && w[c + 1] !== undefined) return w[c + 1]!;
			return w.length === 1 ? undefined : w;
		}
		if (name === "su") {
			const c = w.findIndex((x) => x === "-c" || x === "--command");
			if (c > 0 && w[c + 1] !== undefined) return w[c + 1]!;
			return undefined;
		}
		if (name === "ssh") {
			const rest = sshCommand(w);
			if (rest === undefined) return undefined;
			return rest;
		}
		if ((name === "docker" || name === "podman") && w[1] === "exec") {
			let i = 2;
			while (i < w.length && w[i]!.startsWith("-")) {
				if (/^(-e|--env|-u|--user|-w|--workdir|--env-file)$/.test(w[i]!)) i++;
				i++;
			}
			w = w.slice(i + 1);
			continue;
		}
		if ((name === "kubectl" && w[1] === "exec") || ((name === "pct" || name === "lxc-attach") && w.includes("--")) || (name === "qm" && w[1] === "guest" && w[2] === "exec")) {
			const dd = w.indexOf("--");
			if (dd < 0) return w;
			w = w.slice(dd + 1);
			continue;
		}
		return w;
	}
	return w;
}

/** The command an ssh invocation runs on the far side, as one string; undefined for an interactive login. */
function sshCommand(w: string[]): string | undefined {
	let i = 1;
	while (i < w.length && w[i]!.startsWith("-")) {
		if (/^-[bcDEeFIiJLlmOopQRSWw]$/.test(w[i]!)) i++;
		i++;
	}
	const rest = w.slice(i + 1);
	return rest.length === 0 ? undefined : rest.join(" ");
}

function isInterpreter(words: string[]): boolean {
	return /^(python\d?(\.\d+)?|node|perl|ruby|php|osascript|bash|sh|zsh|bun|deno|tsx|ts-node)$/.test(base(words[0]!));
}

const flagChars = (args: string[]) => args.filter((a) => /^-[A-Za-z]/.test(a)).map((a) => a.slice(1)).join("");

/** A deadly command, as the owner would describe it; undefined when it is not one. */
export function deadlyReason(words: string[]): string | undefined {
	const name = base(words[0]!);
	const args = words.slice(1);
	const sub = args.find((a) => !a.startsWith("-"));
	if (name === "rm") {
		const f = flagChars(args);
		const recursive = /[rR]/.test(f) || args.includes("--recursive");
		const root = args.some((a) => /^(\/|\/\*|~|~\/|~\/\*|\$HOME|\$HOME\/|\$HOME\/\*|\/home|\/home\/\*|\/Users|\/Users\/\*)$/.test(a));
		if ((recursive && root) || args.includes("--no-preserve-root")) return "delete a root or home folder";
		return undefined;
	}
	if (/^mkfs(\.\w+)?$/.test(name) || name === "mke2fs" || name === "mkswap" || /^newfs(_\w+)?$/.test(name)) return "format a disk";
	if (name === "wipefs" || name === "blkdiscard") return "wipe a disk";
	if (name === "sgdisk" && args.some((a) => /^(-[Zzo]|--zap|--zap-all|--clear|-n|-d|--new|--delete)/.test(a))) return "change partitions";
	if (["fdisk", "sfdisk", "gdisk", "cfdisk"].includes(name) && !args.some((a) => /^(-l|--list|-d|--dump)$/.test(a))) return "change partitions";
	if (name === "parted" && !args.some((a) => /^(-l|--list|print)$/.test(a))) return "change partitions";
	if (name === "diskutil" && sub && !/^(list|info|activity|apfs|cs|ar)$/.test(sub)) return "check, repair or erase a disk (can freeze the machine)";
	if (name === "diskutil" && sub && /^(apfs|cs|ar)$/.test(sub)) {
		const verb = args[args.indexOf(sub) + 1];
		if (verb && !/^list/.test(verb)) return "check, repair or erase a disk (can freeze the machine)";
	}
	if (/^fsck(\.\w+|_\w+)?$/.test(name) || name === "e2fsck" || name === "xfs_repair" || name === "badblocks") return "check or repair a disk (can freeze the machine)";
	if (name === "hdparm" && !args.every((a) => /^-[IigC]$/.test(a) || !a.startsWith("-"))) return "change a disk's settings";
	if (name === "btrfs" && args.some((a) => /^(check|scrub|rescue)$/.test(a))) return "check or repair a disk";
	if (name === "smartctl" && args.some((a) => /^(-t|--test)/.test(a))) return "run a disk self-test";
	if (name === "dd" && args.some((a) => /^of=\/dev\//.test(a))) return "write raw to a device";
	if ((name === "zfs" || name === "zpool") && args.some((a) => /^(destroy|labelclear)$/.test(a))) return "destroy ZFS data";
	if (/^(lv|vg|pv)remove$/.test(name)) return "remove LVM volumes";
	if (/^(shutdown|poweroff|halt|reboot)$/.test(name)) return "shut down or reboot the machine";
	if (name === "systemctl" && args.some((a) => /^(poweroff|reboot|halt|kexec|suspend|hibernate|soft-reboot)$/.test(a))) return "shut down or reboot the machine";
	if ((name === "init" || name === "telinit") && args.some((a) => /^[06]$/.test(a))) return "shut down or reboot the machine";
	if (name === "ha" && args[0] === "host" && /^(reboot|shutdown)$/.test(args[1] ?? "")) return "shut down or reboot the machine";
	if ((name === "qm" || name === "pct") && /^(destroy|stop|shutdown|reset|reboot)$/.test(sub ?? "")) return "stop, restart or destroy a VM or container";
	if (/^(passwd|chpasswd|visudo)$/.test(name) || (name === "usermod" && args.some((a) => /^(-p|--password)$/.test(a)))) return "change credentials or access";
	if (/^ip6?tables(-legacy|-nft)?$/.test(name) && args.some((a) => /^(-F|--flush)$/.test(a))) return "flush the firewall";
	if (name === "nft" && args[0] === "flush") return "flush the firewall";
	if (name === "ufw" && /^(disable|reset)$/.test(sub ?? "")) return "turn off the firewall";
	return undefined;
}

// ---- Reading ----

const ALWAYS_READS = new Set([
	"ls", "ll", "la", "cat", "bat", "head", "tail", "less", "more", "wc", "grep", "egrep", "fgrep", "rg", "ag", "ack", "file", "stat", "du", "df", "free",
	"uptime", "whoami", "id", "groups", "uname", "pwd", "echo", "printf", "which", "whereis", "type", "ps", "pgrep", "pidof", "lsof", "ss", "netstat",
	"ping", "ping6", "traceroute", "tracepath", "mtr", "dig", "nslookup", "host", "jq", "yq", "uniq", "cut", "tr", "column", "diff", "cmp", "comm",
	"md5sum", "sha1sum", "sha256sum", "sha512sum", "shasum", "cksum", "md5", "tree", "realpath", "dirname", "basename", "readlink", "test", "[", "[[",
	"true", "false", ":", "sleep", "cd", "pushd", "popd", "export", "set", "unset", "alias", "history", "nproc", "lscpu", "lsblk", "blkid", "lsusb",
	"lspci", "lsmod", "findmnt", "vmstat", "iostat", "mpstat", "sensors", "env", "printenv", "locale", "seq", "xxd", "hexdump", "od", "strings",
	"base64", "nl", "fold", "fmt", "paste", "join", "tac", "rev", "expr", "bc", "cal", "last", "w", "who", "getent", "zcat", "zgrep", "xzcat",
	"bzcat", "zless", "unzip", "zipinfo", "sw_vers", "system_profiler", "mdfind", "mdls", "arp", "read", "wait", "jobs", "local", "return", "break",
	"continue", "shift", "declare", "typeset", "readonly", "exit", "trap", "hash", "ulimit", "umask", "tput", "stty", "clear", "nvidia-smi", "lsattr", "getfacl",
	"numfmt", "shuf", "sort", "date", "hostname", "dmesg", "top", "htop", "btop", "iotop", "uptime", "tailscale", "ip", "route",
]);

const GIT_READS = new Set(["status", "log", "diff", "show", "blame", "shortlog", "describe", "rev-parse", "rev-list", "ls-files", "ls-tree", "ls-remote", "cat-file", "grep", "whatchanged", "show-ref", "for-each-ref", "name-rev", "merge-base", "cherry", "count-objects", "fsck", "version", "help", "check-ignore", "var"]);

function reads(words: string[]): boolean {
	const name = base(words[0]!);
	const args = words.slice(1);
	const has = (...flags: string[]) => args.some((a) => flags.includes(a) || flags.some((f) => f.startsWith("--") && a.startsWith(`${f}=`)));
	const sub = args.find((a) => !a.startsWith("-"));
	if (args.length > 0 && args.every((a) => /^(--version|-V|--help|-h|version|help)$/.test(a))) return true;
	switch (name) {
		case "sort":
			return !has("-o", "--output");
		case "date":
			return !has("-s", "--set");
		case "hostname":
			return args.every((a) => a.startsWith("-") && !/^(-F|--file|-b|--boot)$/.test(a));
		case "dmesg":
			return !has("-c", "-C", "--clear", "--read-clear");
		case "top":
		case "htop":
		case "btop":
		case "iotop":
			return true;
		case "unzip":
			return has("-l", "-v", "-t", "-Z");
		case "tailscale":
			return /^(status|ip|netcheck|ping|whois|version)$/.test(sub ?? "") || (sub === "exit-node" && args.includes("list"));
		case "ip":
			return !args.some((a) => /^(add|del|delete|set|change|replace|flush|up|down|append|prepend|exec|save|restore)$/.test(a));
		case "route":
			return !args.some((a) => /^(add|del|delete|change|flush)$/.test(a));
		case "find":
			return !args.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/.test(a));
		case "fd":
			return !args.some((a) => /^(-x|--exec|-X|--exec-batch)$/.test(a));
		case "sed":
			return !args.some((a) => /^(-i|--in-place)/.test(a) || /^-[a-zA-Z]*i/.test(a));
		case "awk":
		case "gawk":
		case "mawk": {
			const prog = args.find((a) => !a.startsWith("-")) ?? "";
			return !/system\s*\(|print[^;}]*[>|]|getline\s*</.test(prog) && !has("-i", "--inplace");
		}
		case "tar":
		case "bsdtar": {
			const f = args[0]?.startsWith("-") ? args[0].slice(1) : args[0] ?? "";
			return has("--list") || (/t/.test(f) && !/[xcrud]/.test(f));
		}
		case "gzip":
		case "xz":
		case "bzip2":
			return has("-l", "--list", "-t", "--test");
		case "git": {
			let i = 0;
			while (i < args.length && args[i]!.startsWith("-")) {
				if (args[i] === "-C" || args[i] === "-c") i++;
				i++;
			}
			const s = args[i];
			const rest = args.slice(i + 1);
			if (s === undefined) return true;
			if (GIT_READS.has(s)) return true;
			if (s === "branch") {
				if (rest.some((a) => /^(--list|-l|--show-current|--contains|--merged|--no-merged)$/.test(a))) return true;
				return rest.every((a) => /^(-a|--all|-r|--remotes|-v|-vv|--verbose|--sort=.*|--format=.*|--color.*|--no-color)$/.test(a));
			}
			if (s === "tag") return rest.length === 0 || rest.some((a) => a === "-l" || a === "--list" || a === "--contains" || a === "--points-at");
			if (s === "remote") return rest.length === 0 || rest[0] === "-v" || rest[0] === "show" || rest[0] === "get-url";
			if (s === "stash") return rest[0] === "list" || rest[0] === "show";
			if (s === "config") return rest.some((a) => /^(--get|--get-all|--get-regexp|--list|-l)$/.test(a));
			if (s === "worktree") return rest[0] === "list";
			if (s === "submodule") return rest[0] === "status" || rest.length === 0;
			if (s === "reflog") return rest.length === 0 || rest[0] === "show" || !/^(expire|delete)$/.test(rest[0]!);
			return false;
		}
		case "systemctl":
		case "launchctl": {
			const s2 = args.find((a) => !a.startsWith("-"));
			return /^(status|is-active|is-enabled|is-failed|list-units|list-unit-files|list-timers|list-sockets|list-dependencies|list-jobs|show|cat|list|print|print-disabled|blame|get-default)$/.test(s2 ?? "list-units");
		}
		case "journalctl":
			return !args.some((a) => /^--(vacuum|rotate|flush|sync|relinquish)/.test(a));
		case "docker":
		case "podman": {
			const s2 = sub ?? "";
			const s3 = args[args.indexOf(s2) + 1] ?? "";
			if (/^(ps|logs|images|inspect|stats|top|port|version|info|history|events|search|diff)$/.test(s2)) return true;
			if (/^(network|volume|container|image|pod|secret|context|plugin|node|service)$/.test(s2)) return /^(ls|list|inspect|logs|ps|top|stats|port|history)$/.test(s3);
			if (s2 === "compose") return args.some((a) => /^(ps|logs|config|ls|images|top|version|port)$/.test(a));
			if (s2 === "system") return /^(df|info|events)$/.test(s3);
			return false;
		}
		case "kubectl":
			return /^(get|describe|logs|top|explain|version|api-resources|api-versions|cluster-info|auth)$/.test(sub ?? "") || (sub === "config" && /^(view|get-contexts|current-context|get-clusters)$/.test(args[args.indexOf("config") + 1] ?? ""));
		case "ha": {
			const verbs = args.filter((a) => !a.startsWith("-"));
			if (verbs.length <= 1) return true;
			return /^(info|logs|stats|list|check)$/.test(verbs[verbs.length - 1]!);
		}
		case "zfs":
			return /^(list|get|holds|diff|version)$/.test(sub ?? "");
		case "zpool":
			return /^(list|status|get|iostat|history|events|version)$/.test(sub ?? "");
		case "qm":
		case "pct":
			return /^(list|status|config|pending|listsnapshot|df|cpusets)$/.test(sub ?? "");
		case "pvesh":
			return sub === "get" || sub === "ls";
		case "pvesm":
			return /^(status|list|path)$/.test(sub ?? "");
		case "pveversion":
		case "pvereport":
			return true;
		case "pvecm":
		case "ha-manager":
			return sub === "status";
		case "smartctl":
			return !args.some((a) => /^(-t|--test|-s|--smart|-o|--offlineauto|-S|--saveauto|-X|--abort)/.test(a));
		case "curl": {
			if (args.some((a) => /^(-d|--data.*|-F|--form.*|-T|--upload-file|-o|--output|-O|--remote-name.*|--json|-K|--config)$/.test(a) || /^-[a-zA-Z]*[dFTOo]$/.test(a))) return false;
			const x = args.findIndex((a) => a === "-X" || a === "--request");
			if (x >= 0) return /^(GET|HEAD|OPTIONS)$/i.test(args[x + 1] ?? "");
			const xj = args.find((a) => /^-X[A-Z]+$/.test(a) || a.startsWith("--request="));
			return xj === undefined || /(GET|HEAD|OPTIONS)$/i.test(xj);
		}
		case "wget": {
			const o = args.findIndex((a) => a === "-O" || a === "--output-document");
			if (o >= 0) return args[o + 1] === "-" || args[o + 1] === "/dev/null";
			return args.some((a) => /^(-qO-|-O-|--spider|-qO|--output-document=-)$/.test(a));
		}
		case "npm":
		case "pnpm":
		case "yarn":
		case "bun":
			return /^(ls|list|ll|la|view|info|show|v|outdated|search|why|explain|root|bin|prefix|-v|--version|doctor|ping|whoami)$/.test(sub ?? "") || (sub === "config" && /^(get|list|ls)$/.test(args[args.indexOf("config") + 1] ?? "")) || (sub === "audit" && !args.includes("fix"));
		case "pip":
		case "pip3":
			return /^(list|show|freeze|check|search|index|debug|inspect)$/.test(sub ?? "");
		case "python":
		case "python3":
			return args[0] === "-m" && /^pip3?$/.test(args[1] ?? "") && /^(list|show|freeze|check)$/.test(args[2] ?? "");
		case "brew":
			return /^(list|ls|info|outdated|search|deps|config|doctor|leaves|uses|desc|--version|--prefix|--cellar|--cache|--repository|tap-info|services)$/.test(sub ?? "") && !(sub === "services" && /^(start|stop|restart|run|kill|cleanup)$/.test(args[args.indexOf("services") + 1] ?? ""));
		case "apt":
			return /^(list|show|search|policy|depends|rdepends|changelog)$/.test(sub ?? "");
		case "apt-cache":
		case "dpkg-query":
			return true;
		case "rpm":
			return args.some((a) => /^-q/.test(a));
		case "dpkg":
			return args.some((a) => /^(-l|-L|-s|-S|-p|--list|--listfiles|--status|--search|--print-architecture|--get-selections|--audit|--compare-versions)$/.test(a));
		case "snap":
		case "flatpak":
			return /^(list|info|find|search|version|services|connections|changes)$/.test(sub ?? "");
		case "iptables":
		case "ip6tables":
			return args.some((a) => /^(-L|-S|--list|--list-rules|-nvL|-nL|-vL|-Ln)$/.test(a)) && !args.some((a) => /^(-[ADIRNXPZF]|--append|--delete|--insert|--replace|--new-chain|--delete-chain|--policy|--zero|--flush)$/.test(a));
		case "nft":
			return sub === "list";
		case "ufw":
			return sub === "status" || sub === "show";
		case "crontab":
			return args.includes("-l");
		case "defaults":
			return sub === "read" || sub === "domains" || sub === "find" || sub === "read-type";
		case "pmset":
			return args.includes("-g");
		case "scutil":
			return args.some((a) => /^--(get|dns|proxy|nwi)$/.test(a));
		case "networksetup":
			return args.every((a) => !a.startsWith("-") || /^-(get|list|show|print|is)/.test(a));
		case "log":
			return /^(show|stream|stats)$/.test(sub ?? "");
		case "timedatectl":
		case "hostnamectl":
		case "loginctl":
		case "resolvectl":
		case "localectl":
		case "networkctl":
			return !/^(set-|reload|revert|flush|reset|kill|terminate|lock|unlock|enable|disable|activate|attach)/.test(sub ?? "");
		case "openssl":
			return /^(x509|s_client|version|req|verify|crl|asn1parse|ciphers|list|dgst|rand|base64|enc)$/.test(sub ?? "") && !args.some((a) => /^(-out|-new|-newkey|-genkey)$/.test(a));
		case "ssh-keygen":
			return args.some((a) => /^-[a-zA-Z]*[lFyL]/.test(a)) && !args.some((a) => /^-[a-zA-Z]*[RAt]/.test(a));
		case "gh": {
			const s2 = args[args.indexOf(sub ?? "") + 1] ?? "";
			if (sub === "api") return !args.some((a) => /^(-X|--method|-f|-F|--field|--raw-field|--input)$/.test(a)) || /^(GET|HEAD)$/i.test(args[args.findIndex((a) => a === "-X" || a === "--method") + 1] ?? "");
			if (sub === "search" || sub === "status" || sub === "browse") return true;
			if (sub === "auth") return s2 === "status" || s2 === "token";
			return /^(view|list|diff|checks|status|watch|download)$/.test(s2);
		}
		case "sqlite3": {
			const sql = args.filter((a) => !a.startsWith("-")).slice(1).join(" ");
			if (sql === "") return args.includes("-readonly");
			return sql.split(";").map((s) => s.trim()).filter(Boolean).every((s) => /^(select|pragma|explain|with|\.tables|\.schema|\.headers|\.mode|\.indexes|\.dump)\b/i.test(s) && !/^with\b[\s\S]*\b(insert|update|delete)\b/i.test(s));
		}
		case "tee":
			return args.filter((a) => !a.startsWith("-")).every((a) => NULL_TARGETS.has(a));
		default:
			return ALWAYS_READS.has(name);
	}
}
