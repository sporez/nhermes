// The OAuth tokens of MCP servers that sign in (docs/MCP-OAUTH.md): one file, `<dataDir>/mcp-auth.json`,
// mode 0600, one entry per server name holding pi-mcp's `McpOAuthState` (tokens, the registered client, the
// server URL pi-mcp checks). Tokens renew often, so the file is rewritten atomically (temp file, rename) on
// every save and kept out of app.sqlite and config.yaml.
//
// Invariants:
// - One process owns the file (`nhermes serve`), so `withRefreshLock` is an in-process mutex per server.
//   It is never reentrant: pi-mcp's sign-in and auth provider take it themselves.
// - Every access and refresh token that is loaded or saved is registered with the log redactor.
// - Nothing here returns a token to a caller outside pi-mcp: `info` says whether a server is signed in and
//   when its token expires, and that is all the views get.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { McpOAuthServerStore, McpOAuthState } from "@earendil-works/pi-mcp/oauth";
import { logger, registerSecret } from "../log.ts";

const log = logger("mcp");

export type McpAuthInfo = { signedIn: boolean; /** ms since epoch */ expiresAt?: number; scope?: string };

export class McpAuthStore {
	private readonly path: string | undefined;
	private entries: Record<string, McpOAuthState> = {};
	private readonly locks = new Map<string, Promise<unknown>>();

	/** Without a path the store lives in memory only (tests that do not sign in). */
	constructor(path?: string) {
		this.path = path;
		if (path && existsSync(path)) {
			try {
				const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) this.entries = parsed as Record<string, McpOAuthState>;
				else throw new Error("not an object");
			} catch (error) {
				log.warn("the MCP sign-in file is unreadable; servers will ask to sign in again", { error: String(error) });
			}
			for (const state of Object.values(this.entries)) this.register(state);
		}
	}

	/** pi-mcp's view of one server's state: load, save, and a lock that keeps renewals one at a time. */
	forServer(name: string): McpOAuthServerStore {
		return {
			load: () => this.entries[name],
			save: (state) => this.set(name, state),
			withRefreshLock: async <T>(fn: () => Promise<T>): Promise<T> => {
				const before = this.locks.get(name) ?? Promise.resolve();
				const run = before.catch(() => undefined).then(fn);
				const tail = run.catch(() => undefined);
				this.locks.set(name, tail);
				try {
					return await run;
				} finally {
					if (this.locks.get(name) === tail) this.locks.delete(name);
				}
			},
		};
	}

	/** Whether tokens are stored for `name` at `url` (state for another URL is another server's). */
	hasTokens(name: string, url: string): boolean {
		const s = this.entries[name];
		return s !== undefined && s.serverUrl === url && Boolean(s.tokens?.access_token);
	}

	info(name: string, url: string): McpAuthInfo {
		const s = this.entries[name];
		if (!s || s.serverUrl !== url || !s.tokens?.access_token) return { signedIn: false };
		return { signedIn: true, ...(s.tokensExpireAt !== undefined ? { expiresAt: s.tokensExpireAt } : {}), ...(s.tokens.scope ? { scope: s.tokens.scope } : {}) };
	}

	/** The entry's server URL, to tell when a configured URL no longer matches it. */
	urlOf(name: string): string | undefined {
		return this.entries[name]?.serverUrl;
	}

	names(): string[] {
		return Object.keys(this.entries);
	}

	/** Moves an entry to a new server name. */
	rename(from: string, to: string): void {
		const s = this.entries[from];
		if (!s) return;
		delete this.entries[from];
		this.entries[to] = s;
		this.flush();
	}

	/** Forgets everything about a server: its URL changed, it was removed, or `auth` was turned off. */
	drop(name: string): void {
		if (!(name in this.entries)) return;
		delete this.entries[name];
		this.flush();
	}

	/** Sign out: the tokens and any half-finished sign-in go, the registered client stays so the next sign-in skips registration. */
	signOut(name: string): void {
		const s = this.entries[name];
		if (!s) return;
		const { serverUrl, clientInformation, discovery } = s;
		this.entries[name] = { serverUrl, ...(clientInformation ? { clientInformation } : {}), ...(discovery ? { discovery } : {}) };
		this.flush();
	}

	private set(name: string, state: McpOAuthState): void {
		this.register(state);
		this.entries[name] = state;
		this.flush();
	}

	private register(state: McpOAuthState): void {
		registerSecret(state.tokens?.access_token);
		registerSecret(state.tokens?.refresh_token);
		registerSecret(state.tokens?.id_token);
		registerSecret(state.clientInformation?.client_secret);
	}

	private flush(): void {
		if (!this.path) return;
		mkdirSync(dirname(this.path), { recursive: true });
		const tmp = `${this.path}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(this.entries, null, "\t")}\n`, { mode: 0o600 });
		chmodSync(tmp, 0o600);
		renameSync(tmp, this.path);
	}
}
