// The `nhermes mcp` commands: what the options mean for a server's settings, how a server is listed, and the
// sign-in that waits at the terminal. Everything goes through the running gateway's admin API (`call`); this file
// never opens a data file. Split from cli.ts so it can be tested without running the CLI.
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { ConfigError } from "./config.ts";

export type AdminCall = (method: string, path: string, body?: unknown) => Promise<unknown>;

export type McpView = {
	name: string;
	/** Absent on a server another machine shares with this one. */
	url?: string;
	/** Who this machine shares it with (a server of its own). */
	share?: "all" | string[];
	/** Where a shared server runs. */
	home?: { node: string; server: string };
	description: string;
	enabled: boolean;
	exposure: string;
	profiles: string[];
	warnings: string[];
	toolCount: number;
	exposedCount: number;
	readOnlyCount: number;
	auth?: { type: string; signedIn: boolean; expiresAt?: number; open?: string; settings: Record<string, unknown> };
	status: { state: string; since: number | null; lastError: string | null; lastConnectedAt: number | null; nextAttemptAt: number | null; fresh: boolean; protocolVersion: string | null };
};

export type McpOptions = {
	url?: string;
	header?: string[];
	description?: string;
	"read-only"?: string[];
	include?: string[];
	exclude?: string[];
	exposure?: string;
	"accept-any-certificate"?: boolean;
	"check-certificate"?: boolean;
	oauth?: boolean;
	"no-oauth"?: boolean;
	"client-id"?: string;
	"client-secret"?: string;
	scope?: string;
	"callback-port"?: string;
};

const STATE_WORDS: Record<string, string> = { online: "online", offline: "offline", connecting: "connecting", needs_key: "needs a key", needs_sign_in: "needs a sign-in", untrusted_certificate: "certificate not trusted", failed: "set up wrong", disabled: "turned off", closed: "closed" };

/**
 * The settings the options name. `--oauth` turns sign-in on, with the client id, key reference, scope and callback
 * port given; on an edit, what is not given stays as it is (`current` is the server's present OAuth settings).
 * `--no-oauth` turns it off. The OAuth options need `--oauth`, so a mistyped command never half-applies.
 */
export function mcpFields(o: McpOptions, current?: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	if (o.url !== undefined) out.url = o.url;
	if (o.description !== undefined) out.description = o.description;
	if (o.exposure !== undefined) out.exposure = o.exposure;
	if (o.header) {
		out.headers = Object.fromEntries(
			o.header.map((h) => {
				const i = h.indexOf("=");
				if (i < 1) throw new ConfigError(`--header needs Name=value, got "${h}"`);
				return [h.slice(0, i).trim(), h.slice(i + 1).trim()];
			}),
		);
	}
	if (o["accept-any-certificate"] && o["check-certificate"]) throw new ConfigError("--accept-any-certificate and --check-certificate cannot be used together");
	if (o["accept-any-certificate"] || o["check-certificate"]) out.acceptAnyCertificate = o["accept-any-certificate"] === true;
	const tools: Record<string, string[]> = {};
	if (o["read-only"]) tools.readOnly = o["read-only"];
	if (o.include) tools.include = o.include;
	if (o.exclude) tools.exclude = o.exclude;
	if (Object.keys(tools).length > 0) out.tools = tools;
	const given = o["client-id"] !== undefined || o["client-secret"] !== undefined || o.scope !== undefined || o["callback-port"] !== undefined;
	if (o.oauth && o["no-oauth"]) throw new ConfigError("--oauth and --no-oauth cannot be used together");
	if (o["no-oauth"]) {
		if (given) throw new ConfigError("--no-oauth turns sign-in off; the other OAuth options do not apply");
		out.auth = null;
	} else if (o.oauth) {
		const auth: Record<string, unknown> = { ...(current ?? {}), type: "oauth" };
		if (o["client-id"] !== undefined) auth.clientId = o["client-id"];
		if (o["client-secret"] !== undefined) auth.clientSecret = o["client-secret"];
		if (o.scope !== undefined) auth.scope = o.scope;
		if (o["callback-port"] !== undefined) {
			const port = Number(o["callback-port"]);
			if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new ConfigError(`--callback-port needs a port number, got "${o["callback-port"]}"`);
			auth.callbackPort = port;
		}
		out.auth = auth;
	} else if (given) throw new ConfigError("--client-id, --client-secret, --scope and --callback-port need --oauth");
	return out;
}

export function mcpLine(s: McpView): string {
	const st = s.status;
	const state = STATE_WORDS[st.state] ?? st.state;
	const when = st.state === "offline" && st.nextAttemptAt ? `, next try ${new Date(st.nextAttemptAt * 1000).toLocaleTimeString()}` : "";
	const tools = s.toolCount === 0 && st.state !== "online" ? "no tools known yet" : `${s.exposedCount} tool${s.exposedCount === 1 ? "" : "s"}${s.readOnlyCount ? ` (${s.readOnlyCount} read-only)` : ""}${st.fresh || s.toolCount === 0 ? "" : ", known from an earlier connection"}`;
	const oauth = s.auth ? `  · OAuth: ${s.auth.signedIn ? "signed in" : "not signed in"}` : "";
	const where = s.home ? `from ${s.home.node}` : s.url;
	const shared = s.share ? `  · shared with ${s.share === "all" ? "all machines" : s.share.join(", ")}` : "";
	return `${s.name}  ${state}${when}  ${tools}  ${where}${shared}${oauth}${s.profiles.length ? `  · profiles: ${s.profiles.join(", ")}` : "  · no profile has it yet"}`;
}

type SignInView = {
	id: string;
	state: "waiting" | "prompt" | "done" | "failed" | "cancelled";
	events: { type: string; message?: string; url?: string; instructions?: string }[];
	prompt?: { message: string };
	message?: string;
};

export type SignInIo = {
	out?: (text: string) => void;
	err?: (text: string) => void;
	/** Where pasted addresses come from (default: standard input). */
	input?: Readable;
	pollMs?: number;
	/** Called to stop waiting on Ctrl-C (default: cancel the session and exit with 130). */
	onInterrupt?: (cancel: () => Promise<void>) => void;
};

/**
 * Starts (or joins) the server's sign-in, shows the link, and waits. A browser on this machine finishes it by
 * itself; a browser elsewhere ends on a page that cannot load, and its address is pasted here (a line on standard
 * input, read while the session is polled). Done: returns. Failed or cancelled: throws, so the exit code is not 0.
 */
export async function mcpSignIn(call: AdminCall, name: string, io: SignInIo = {}): Promise<void> {
	const out = io.out ?? ((t: string) => void process.stdout.write(t));
	const err = io.err ?? ((t: string) => void process.stderr.write(t));
	const path = `/admin/mcp/${encodeURIComponent(name)}/sign-in`;
	const detail = (await call("GET", `/admin/mcp/${encodeURIComponent(name)}`)) as McpView;
	let session: SignInView;
	if (detail.auth?.open) {
		out("A sign-in is already open for this server; joining it.\n");
		session = (await call("GET", `${path}/${detail.auth.open}`)) as SignInView;
	} else session = (await call("POST", path)) as SignInView;
	const id = session.id;
	let finished = false;
	const cancel = async (): Promise<void> => {
		if (!finished) await call("DELETE", `${path}/${id}`).catch(() => undefined);
	};
	if (io.onInterrupt) io.onInterrupt(cancel);
	else
		process.once("SIGINT", () => {
			void cancel().finally(() => {
				err("\nCancelled.\n");
				process.exit(130);
			});
		});
	const rl = createInterface({ input: io.input ?? process.stdin });
	rl.on("line", (line) => {
		const value = line.trim();
		if (!value || finished) return;
		call("POST", `${path}/${id}/answer`, { value }).then(
			(s) => void (session = s as SignInView),
			(e: unknown) => err(`${e instanceof Error ? e.message : String(e)}\n`),
		);
	});
	let shown = 0;
	try {
		for (;;) {
			for (const e of session.events.slice(shown)) {
				if (e.type === "auth_url") out(`Open this link in a browser and approve the sign-in:\n  ${e.url}\nIf the browser ends on a page that cannot load, copy that page's address and paste it here, then press Enter.\n`);
				else if (e.message) out(`${e.message}\n`);
			}
			shown = session.events.length;
			if (session.state === "done") {
				finished = true;
				return void out(`${session.message ?? "Signed in."}\n`);
			}
			if (session.state === "failed" || session.state === "cancelled") {
				finished = true;
				throw new ConfigError(session.message ?? `sign-in ${session.state}`);
			}
			await new Promise((r) => setTimeout(r, io.pollMs ?? 1000));
			if (!finished) session = (await call("GET", `${path}/${id}`)) as SignInView;
		}
	} finally {
		rl.close();
	}
}

/**
 * What `share` becomes: `share <name> all` shares with every machine; `share <name> a b` adds those machines to the
 * ones already named; `unshare <name> a` takes them off, and `unshare <name>` stops sharing (null).
 */
export function shareAfter(sub: "share" | "unshare", current: McpView["share"], members: string[]): "all" | string[] | null {
	const names = [...new Set(members)];
	if (sub === "share") {
		if (names.length === 0) throw new ConfigError("usage: nhermes mcp share <name> <machine…|all>");
		if (names.includes("all")) {
			if (names.length > 1) throw new ConfigError('write "all" alone, not in a list of machines');
			return "all";
		}
		return [...new Set([...(Array.isArray(current) ? current : []), ...names])];
	}
	if (names.length === 0) return null;
	if (current === "all") throw new ConfigError("It is shared with all machines: use nhermes mcp unshare <name> to stop sharing, or share it with the machines you want instead.");
	const left = (current ?? []).filter((n) => !names.includes(n));
	return left.length ? left : null;
}

export async function mcpCommand(call: AdminCall, rest: string[], values: McpOptions, io?: SignInIo): Promise<void> {
	const out = (t: string) => void process.stdout.write(t);
	const [sub, name, ...members] = rest;
	if (!sub || sub === "list") {
		const r = (await call("GET", "/admin/mcp")) as { servers: McpView[]; collisions?: { home: string; server: string; localName: string }[] };
		if (r.servers.length === 0) return out("No MCP servers. Add one with: nhermes mcp add <name> --url <url>\n");
		for (const s of r.servers) out(`${mcpLine(s)}\n`);
		for (const c of r.collisions ?? []) out(`! ${c.home}'s ${c.server} is not used here: ${c.localName} is already taken or is not a valid name\n`);
		return;
	}
	if (!name) throw new ConfigError(`usage: nhermes mcp ${sub} <name>`);
	const path = `/admin/mcp/${encodeURIComponent(name)}`;
	switch (sub) {
		case "show": {
			const d = (await call("GET", path)) as McpView & { toolList: { name: string; modelName: string | null; readOnly: string | false; description: string }[]; changes: { at: number; added: string[]; removed: string[]; changed: string[] }[] };
			out(`${mcpLine(d)}\n`);
			if (d.description) out(`  ${d.description}\n`);
			if (d.status.lastError) out(`  last error: ${d.status.lastError}\n`);
			if (d.status.protocolVersion) out(`  protocol ${d.status.protocolVersion}\n`);
			for (const w of d.warnings) out(`  ! ${w}\n`);
			for (const t of d.toolList) out(`  ${t.modelName ?? `(${t.name}, not exposed)`}${t.readOnly ? `  read-only${t.readOnly === "hint" ? " (server's hint)" : ""}` : ""}  ${t.description.split("\n")[0]?.slice(0, 100) ?? ""}\n`);
			for (const c of d.changes.slice(0, 5)) {
				const parts = [c.added.length && `added ${c.added.join(", ")}`, c.removed.length && `removed ${c.removed.join(", ")}`, c.changed.length && `changed ${c.changed.join(", ")}`].filter(Boolean);
				out(`  ${new Date(c.at * 1000).toLocaleString()}: ${parts.join("; ")}\n`);
			}
			return;
		}
		case "add": {
			if (!values.url) throw new ConfigError("usage: nhermes mcp add <name> --url <url> [--header Name=value] [--oauth …] …");
			await call("POST", "/admin/mcp", { name, ...mcpFields(values) });
			const next = values.oauth ? `Sign in with: nhermes mcp sign-in ${name}. ` : "";
			return out(`Added ${name}. ${next}Give a profile its tools by adding mcp:${name} to the profile's tools (panel, Profiles).\n`);
		}
		case "edit": {
			// Only an OAuth edit needs the present settings (to keep what the options leave out).
			const current = values.oauth ? ((await call("GET", path)) as McpView).auth?.settings : undefined;
			await call("PATCH", path, mcpFields(values, current));
			return out(`Saved ${name}.\n`);
		}
		case "share":
		case "unshare": {
			const share = shareAfter(sub, ((await call("GET", path)) as McpView).share, members);
			await call("PATCH", path, { share });
			const d = (await call("GET", path)) as McpView;
			return out(d.share ? `${name} is shared with ${d.share === "all" ? "all machines" : d.share.join(", ")}.\n${(d.warnings ?? []).filter((w) => w.startsWith("Shared with")).map((w) => `! ${w}\n`).join("")}` : `${name} is no longer shared.\n`);
		}
		case "enable":
		case "disable":
			await call("PATCH", path, { enabled: sub === "enable" });
			return out(`${name} is ${sub === "enable" ? "on" : "off"}.\n`);
		case "rm":
			await call("DELETE", path);
			return out(`Removed ${name} (and mcp:${name} from every profile that had it).\n`);
		case "test": {
			const r = (await call("POST", `${path}/test`)) as { ok: boolean; error?: string; state: string; toolCount: number };
			return out(r.ok ? `${name} answers: ${r.toolCount} tools.\n` : `${name} does not answer (${STATE_WORDS[r.state] ?? r.state}): ${r.error ?? ""}\n`);
		}
		case "refresh":
			return out(`${mcpLine((await call("POST", `${path}/refresh`)) as McpView)}\n`);
		case "sign-in":
			return mcpSignIn(call, name, io);
		case "sign-out":
			await call("DELETE", `${path}/sign-in`);
			return out(`Signed out of ${name}. Its tokens are gone from this machine.\n`);
		default:
			throw new ConfigError("usage: nhermes mcp [list] | show | add | edit | test | refresh | enable | disable | rm | sign-in | sign-out | share | unshare <name>");
	}
}
