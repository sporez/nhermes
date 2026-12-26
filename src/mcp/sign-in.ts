// Signing in to an MCP server that uses OAuth, and out again (docs/MCP-OAUTH.md, decisions 4, 5 and 6). A sign-in
// is a short-lived session with the provider sign-ins' shape (`core/sign-in-session.ts`), so the panel, the app
// and the CLI draw it the same way: an `auth_url` event with the link, a `manual_code` prompt for the address
// the browser ended on, progress, then done, failed or cancelled.
//
// The answer arrives either way: pi-mcp's loopback callback server on this machine's 127.0.0.1 (a browser
// here finishes it with no typing), or the address a user pastes (a browser anywhere else). A pasted address
// is checked when it arrives; a wrong one is refused with a plain message and the prompt stays open.
// Invariants: the callback server is closed whenever a session ends, however it ends; nothing here logs or
// returns a token, a code or a pasted address; a failed renewal is told once per episode (a mark in
// `settings`, so a restart does not repeat it).
import {
	completeMcpSignIn,
	discoverOAuthServerInfo,
	listenForLoopbackSignIn,
	type McpLoopbackCallback,
	type McpOAuthSettings,
	McpSignInCancelledError,
	type McpSignInRedirect,
	responseFromRedirectUrl,
	startMcpSignIn,
	waitForLoopbackSignIn,
} from "@earendil-works/pi-mcp/oauth";
import type { McpServerConfig } from "../config.ts";
import { type SessionBase, SignInError, SignInSessions } from "../core/sign-in-session.ts";
import { logger, redact } from "../log.ts";
import type { AppDb } from "../store/db.ts";
import { trustingFetch } from "./certificate.ts";
import { effectiveScope, CLIENT_NAME, oauthSettings } from "./oauth.ts";
import { errorText } from "./outcome.ts";
import { fillSecrets, type McpServers } from "./servers.ts";

const log = logger("mcp");

export type McpSignInSession = SessionBase & { server: string };

export type McpSignInsOptions = {
	servers: McpServers;
	configs: () => McpServerConfig[];
	db: AppDb;
	fetch?: typeof fetch;
	/** Called once per episode when a server's sign-in was refused and only a new sign-in helps. */
	onNeedsSignIn?: (server: string) => void;
	/** A server's sign-in changed here: one opened, showed its link or ended, it was signed out, or a renewal was refused. */
	onChange?: (server: string) => void;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
	timeoutMs?: number;
	keepMs?: number;
	/** How long a revocation request may take. */
	revokeTimeoutMs?: number;
};

const NOTIFIED_KEY = "mcp.signin.notified.";
const REVOKE_TIMEOUT_MS = 5000;

/** Pi-mcp's wording for a pasted address that does not fit this sign-in, in words that say what to do. */
function plainPaste(message: string): string {
	if (/Expected the full redirect URL/i.test(message)) return "That is not a whole web address. Copy the address of the page the browser ended on, from the address bar, and paste all of it.";
	if (/does not match this sign-in/i.test(message)) return "That address is not from this sign-in. Copy the address of the page the browser ended on after you approved the link shown here.";
	if (/belongs to a different sign-in/i.test(message)) return "That address is from another sign-in attempt. Paste the address you got after approving the link shown here, or start again.";
	if (/does not contain an authorization code/i.test(message)) return "That address has no sign-in code in it. Copy the whole address of the page the browser ended on.";
	return redact(message);
}

const page = (p: { ok: true } | { ok: false; message: string }): string => (p.ok ? "Signed in. You can close this page." : `Sign-in failed: ${p.message.replace(/[<>&]/g, "")}. Go back to nHermes and try again.`);

const isLoopback = (u: URL): boolean => ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);

export class McpSignIns {
	private readonly o: McpSignInsOptions;
	private readonly sessions: SignInSessions<{ server: string }>;
	/** The browser step of each open sign-in, so a pasted address can be checked when it arrives. */
	private readonly steps = new Map<string, McpSignInRedirect>();
	private readonly unwatch: () => void;

	constructor(o: McpSignInsOptions) {
		this.o = o;
		this.sessions = new SignInSessions({ keyOf: (x) => x.server, noun: "sign-in", now: o.now, setTimer: o.setTimer, clearTimer: o.clearTimer, timeoutMs: o.timeoutMs, keepMs: o.keepMs });
		this.unwatch = o.servers.onStateChanged((name) => this.stateChanged(name));
	}

	private config(name: string): McpServerConfig {
		const c = this.o.configs().find((x) => x.name === name);
		if (!c) throw new SignInError(404, `no MCP server named "${name}"`);
		return c;
	}

	private oauthConfig(name: string): McpServerConfig {
		const c = this.config(name);
		if (!c.auth) throw new SignInError(400, `${name} does not sign in with OAuth; turn on "Sign in with OAuth" for it first`);
		return c;
	}

	/** The fetch of a sign-in's requests, when it is not the built-in one. */
	private fetchFor(c: McpServerConfig): { fetch?: typeof fetch } {
		const f = this.o.fetch ?? (c.acceptAnyCertificate ? trustingFetch(c.url) : undefined);
		return f ? { fetch: f } : {};
	}

	/** The id of the sign-in open for a server, if any (a client that is told "already open" joins it). */
	openFor(name: string): string | undefined {
		return this.sessions.openFor(name)?.session.id;
	}

	/** Starts a sign-in in the background. `by`: "app", "panel", "cli" or "member:<name>". */
	start(name: string, by: string): McpSignInSession {
		const c = this.oauthConfig(name);
		this.sessions.sweep();
		if (this.sessions.openFor(name)) throw new SignInError(409, `a sign-in for ${name} is already open`);
		let settings: McpOAuthSettings;
		try {
			settings = oauthSettings(c, fillSecrets);
		} catch (error) {
			throw new SignInError(400, redact(error instanceof Error ? error.message : String(error)));
		}
		const entry = this.sessions.open({ server: name });
		let callback: McpLoopbackCallback | undefined;
		entry.onEnd = () => {
			this.steps.delete(entry.session.id);
			void callback?.callback.close().catch(() => undefined);
		};
		log.info("mcp sign-in started", { server: name, by });
		// `auth.open` shows it now.
		this.o.onChange?.(name);
		void this.run(entry, c, settings, (x) => (callback = x), by);
		return this.sessions.view(entry);
	}

	private async run(entry: ReturnType<SignInSessions<{ server: string }>["open"]>, c: McpServerConfig, settings: McpOAuthSettings, setCallback: (x: McpLoopbackCallback) => void, by: string): Promise<void> {
		const name = c.name;
		const signal = entry.controller.signal;
		const store = this.o.servers.auth.forServer(name);
		const end = (state: "done" | "failed" | "cancelled", message: string) => {
			this.sessions.finish(entry, state, message);
			log.info("mcp sign-in finished", { server: name, by, outcome: state, ...(state === "failed" ? { error: message } : {}) });
			this.o.onChange?.(name);
		};
		try {
			const challenge = this.o.servers.connection(name)?.challenge();
			const scope = await effectiveScope(c.url, settings, { ...(challenge ? { challenge } : {}), ...this.fetchFor(c), signal });
			const withScope: McpOAuthSettings = scope ? { ...settings, scope } : settings;
			const loopback = await listenForLoopbackSignIn({ serverUrl: c.url, store, settings: withScope, renderPage: page });
			setCallback(loopback);
			// A session that ended while the callback server was starting: close it now (onEnd ran before it existed).
			if (entry.session.finishedAt !== undefined) void loopback.callback.close().catch(() => undefined);
			const options = { serverUrl: c.url, store, settings: withScope, clientName: CLIENT_NAME, redirectUrl: loopback.redirectUrl, ...(challenge ? { challenge } : {}), ...this.fetchFor(c), signal };
			const start = await startMcpSignIn(options);
			if (start.kind === "authorized") {
				this.afterSignIn(name);
				end("done", "Signed in again");
				await this.o.servers.reconnect(name);
				return;
			}
			this.steps.set(entry.session.id, start);
			this.sessions.notify(entry, {
				type: "auth_url",
				url: start.authorizationUrl,
				instructions: "Open this link and approve the sign-in. If the browser ends on a page that cannot load, copy that page's address from the address bar and paste it here.",
			});
			this.o.onChange?.(name);
			const response = await waitForLoopbackSignIn({
				callback: loopback.callback,
				authorization: start,
				signal,
				promptForRedirectUrl: (s) => {
					const answer = this.sessions.ask(entry, { type: "manual_code", message: "If the browser did not finish by itself, paste the address of the page it ended on.", signal: s });
					// The prompt is open now: a client that follows `mcp.changed` can offer the paste field.
					this.o.onChange?.(name);
					return answer;
				},
			});
			this.sessions.notify(entry, { type: "progress", message: "Approved. Finishing the sign-in." });
			await completeMcpSignIn({ ...options, authorization: start, response });
			this.afterSignIn(name);
			end("done", `Signed in to ${name}`);
			await this.o.servers.reconnect(name);
		} catch (error) {
			if (entry.stopped) return end(entry.stopped.state, entry.stopped.message);
			if (error instanceof McpSignInCancelledError) return end("cancelled", "Cancelled");
			end("failed", redact(errorText(error)) || "sign-in failed");
		}
	}

	private afterSignIn(name: string): void {
		this.clearEpisode(name);
	}

	get(name: string, id: string): McpSignInSession {
		return this.sessions.view(this.forServer(name, id));
	}

	private forServer(name: string, id: string) {
		this.sessions.sweep();
		const e = this.sessions.entry(id);
		if (e.session.server !== name) throw new SignInError(404, "unknown sign-in");
		return e;
	}

	/**
	 * Answers the prompt with the address the browser ended on. An address that is not this sign-in's is refused
	 * with a plain message and the prompt stays open, so a mistyped paste does not cost the sign-in.
	 */
	answer(name: string, id: string, value: string): McpSignInSession {
		const e = this.forServer(name, id);
		const step = this.steps.get(id);
		return this.sessions.answer(e.session.id, value, (given) => {
			if (!step) return;
			try {
				responseFromRedirectUrl(given, step);
			} catch (error) {
				throw new SignInError(400, plainPaste(error instanceof Error ? error.message : String(error)));
			}
		});
	}

	cancel(name: string, id: string, by = "panel"): McpSignInSession {
		const e = this.forServer(name, id);
		if (this.sessions.cancel(e)) log.info("mcp sign-in cancelled", { server: name, by });
		return this.sessions.view(e);
	}

	/**
	 * Signs out: the tokens go (the registered client stays, so the next sign-in does not register again), an open
	 * sign-in is cancelled, the server moves to `needs_sign_in`, and the refresh and access tokens are revoked at the
	 * authorization server when it has a revocation endpoint (best effort: it never fails the sign-out).
	 */
	async signOut(name: string, by = "panel"): Promise<{ signedOut: true }> {
		const c = this.oauthConfig(name);
		const open = this.sessions.openFor(name);
		if (open) this.sessions.cancel(open);
		// Under the renewal lock, so a renewal in flight cannot save fresh tokens after the sign-out.
		const store = this.o.servers.auth.forServer(name);
		const before = await store.withRefreshLock(async () => {
			const state = await store.load();
			this.o.servers.auth.signOut(name);
			return state;
		});
		this.clearEpisode(name);
		await this.o.servers.reconnect(name);
		this.o.onChange?.(name);
		log.info("mcp sign-out", { server: name, by });
		if (before?.tokens) await this.revoke(c, before).catch((error: unknown) => log.debug("mcp token revocation failed", { server: name, error: redact(String(error)).slice(0, 200) }));
		return { signedOut: true };
	}

	/** Revokes the refresh token, then the access token, at the revocation endpoint (RFC 7009), within the time limit. */
	private async revoke(c: McpServerConfig, state: NonNullable<Awaited<ReturnType<ReturnType<McpServers["auth"]["forServer"]>["load"]>>>): Promise<void> {
		const signal = AbortSignal.timeout(this.o.revokeTimeoutMs ?? REVOKE_TIMEOUT_MS);
		const f = this.fetchFor(c).fetch ?? fetch;
		let meta = state.discovery?.authorizationServerMetadata;
		if (!meta) meta = (await discoverOAuthServerInfo(c.url, { ...this.fetchFor(c), signal }).catch(() => undefined))?.authorizationServerMetadata;
		const endpoint = typeof meta?.revocation_endpoint === "string" ? new URL(meta.revocation_endpoint) : undefined;
		if (!endpoint || (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && isLoopback(endpoint)))) return;
		let secret: string | undefined;
		try {
			secret = (c.auth?.clientSecret ? oauthSettings(c, fillSecrets).clientSecret : undefined) ?? state.clientInformation?.client_secret;
		} catch {
			secret = state.clientInformation?.client_secret;
		}
		const clientId = c.auth?.clientId ?? state.clientInformation?.client_id;
		const methods = (meta?.revocation_endpoint_auth_methods_supported ?? meta?.token_endpoint_auth_methods_supported) as string[] | undefined;
		// A public client names itself in the body. With a secret, HTTP Basic unless the server only takes the secret in the body.
		const basic = secret !== undefined && (methods === undefined || methods.includes("client_secret_basic") || !methods.includes("client_secret_post"));
		for (const [token, hint] of [[state.tokens?.refresh_token, "refresh_token"], [state.tokens?.access_token, "access_token"]] as const) {
			if (!token) continue;
			const body = new URLSearchParams({ token, token_type_hint: hint });
			const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
			if (basic) headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId ?? "")}:${encodeURIComponent(secret!)}`).toString("base64")}`;
			else {
				if (clientId) body.set("client_id", clientId);
				if (secret) body.set("client_secret", secret);
			}
			await f(endpoint, { method: "POST", headers, body, signal });
		}
	}

	/** A server's connection changed: a refused sign-in is told once per episode, and working again ends it. */
	private stateChanged(name: string): void {
		const conn = this.o.servers.connection(name);
		if (!conn || conn.state === "online") return this.clearEpisode(name);
		if (conn.state !== "needs_sign_in" || !conn.signInLost) return;
		if (this.told(name)) return;
		this.o.db.run("INSERT INTO settings (key, value) VALUES (?, '1') ON CONFLICT(key) DO NOTHING", NOTIFIED_KEY + name);
		log.warn("mcp server needs signing in again", { server: name });
		this.o.onChange?.(name);
		try {
			this.o.onNeedsSignIn?.(name);
		} catch (error) {
			log.warn("sign-in notification failed", { error: String(error).slice(0, 200) });
		}
	}

	private told(name: string): boolean {
		return this.o.db.get("SELECT 1 FROM settings WHERE key = ?", NOTIFIED_KEY + name) !== undefined;
	}

	private clearEpisode(name: string): void {
		if (this.told(name)) this.o.db.run("DELETE FROM settings WHERE key = ?", NOTIFIED_KEY + name);
	}

	/** Cancels every open sign-in and stops watching (shutdown). */
	close(): void {
		this.unwatch();
		this.sessions.close();
	}
}
