// Provider login sessions on this machine: drives Pi's own OAuth flows (Models.login) in the background so
// the CLI, the panel and members can show a device code or link, answer a prompt, and cancel. The gateway
// is the only writer of the credential store (ModelRuntime.login persists it and refreshes the model lists).
// The session bookkeeping (states, limits, prompts, timeout, cancel) is `sign-in-session.ts`, shared with MCP
// sign-ins; this file is what is specific to providers: Pi's flows, status, failures and the key checks.
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { AuthInteraction, Models } from "@earendil-works/pi-ai";
import { logger, redact } from "../log.ts";
import { declaredProviders, type KeyEnvSources, keyEnvLookup } from "../models/key-env.ts";
import type { AppDb } from "../store/db.ts";
import type { ReadKey } from "./secrets.ts";
import { callbackAddress, type SessionBase, SignInError as LoginError, type SignInEvent, SignInSessions, type SignInPrompt, type SignInState } from "./sign-in-session.ts";

export { callbackAddress };
/** Kept under its old name: routes map it to an HTTP status. */
export { LoginError };

const log = logger("logins");

export type LoginStatus = { kind: "oauth"; expires?: number } | { kind: "key"; source: string } | { kind: "none" };
export type LoginProvider = {
	id: string;
	name: string;
	oauth: { label?: string; subscription: boolean } | null;
	apiKey: boolean;
	/** The key (environment variable) its API key is read from, when that can be told. */
	keyEnv?: string;
	status: LoginStatus;
	lastError?: string;
	/** Id of the open login session for this provider, if any. */
	open?: string;
};
/**
 * A provider this machine cannot use. `kind`: "oauth" when it has a sign-in, "key" when it only takes a key,
 * and for a provider that is not here at all.
 */
export type SignInNeed = { provider: string; name: string; reason: string; kind: "oauth" | "key" };
export type LoginPrompt = SignInPrompt;
export type LoginEvent = SignInEvent;
export type LoginState = SignInState;
export type LoginSession = SessionBase & { provider: string };

/** Pi's wording for a failed sign-in, where it is about the pasted address, in words that say what to do. */
function plainFailure(message: string): string {
	if (/did not contain an issued client ID/i.test(message))
		return "The address from the browser has no client_id, so the sign-in cannot finish. Start again, and when the browser shows the page that could not load, copy its whole address.";
	if (/Paste the full callback URL/i.test(message)) return "That is not a whole web address. Copy the address of the page the browser ended on, from the address bar, and paste all of it.";
	return message;
}

/** What ModelRuntime adds over Pi's Models for side-effect-free status (absent on a plain Models). */
type StatusSource = {
	isUsingOAuth?(providerId: string): boolean;
	getProviderAuthStatus?(providerId: string): { configured: boolean; source?: string; label?: string };
	hasConfiguredAuth?(providerId: string): boolean;
};

export type LoginsOptions = {
	models: Models;
	db: AppDb;
	/** Pi's credential file, read only for the (non-secret) expiry of a stored OAuth login. */
	authPath?: string;
	/** Where the names of providers' keys are declared. */
	keySources?: KeyEnvSources;
	/** The providers this machine's own profiles are set to. */
	usedProviders?: () => ReadonlySet<string>;
	/** Whether a provider that is not here yet has its model list on the way. */
	listPending?: (providerId: string) => boolean;
	now?: () => number;
	/** Timer hooks, replaceable so tests need no real waiting. */
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
	/** Without a device code's expiry, a login is abandoned after this long. */
	timeoutMs?: number;
	/** How long a finished session stays readable. */
	keepMs?: number;
	/** Called once per failure episode when a provider's sign-in can no longer be refreshed. */
	onNeedsSignIn?: (provider: { id: string; name: string }) => void;
	/** Called when a provider's sign-in changes here: signed in or out, a sign-in or renewal failed, it works again, or its key changed. */
	onChange?: (providerId: string) => void;
	/** Called after a key change, or news of a model list, with the providers that may now need something else to be usable, or nothing more. */
	onNeedChange?: (providerIds: string[]) => void;
};

/**
 * Pi's request path turns a ModelsError with code "oauth" into the assistant message's errorMessage
 * (the code itself is gone by then), always one of these three texts from `auth/resolve.ts`. Matching
 * them keeps rate limits and API errors out of the sign-in record.
 */
export const OAUTH_FAILURE = /^OAuth (?:refresh failed for|refresh returned a token that expires too soon for|auth derivation failed for) (\S+)/;

export type ModelOutcome = { provider?: string; stopReason?: string; errorMessage?: string };

const NOTIFIED_KEY = "logins.notified.";

const text = (s: string): string => redact(s);

export class Logins {
	private readonly models: Models;
	private readonly db: AppDb;
	private readonly authPath?: string;
	private readonly keySources: KeyEnvSources;
	private readonly usedProviders: () => ReadonlySet<string>;
	private readonly listPending?: (providerId: string) => boolean;
	private readonly sessions: SignInSessions<{ provider: string }>;
	private readonly onNeedsSignIn?: (provider: { id: string; name: string }) => void;
	private readonly onChange?: (providerId: string) => void;
	private readonly onNeedChange?: (providerIds: string[]) => void;
	/** Done once the statuses reflect every key change so far. */
	private rechecked: Promise<void> = Promise.resolve();
	private readonly lastErrors = new Map<string, string>();

	constructor(o: LoginsOptions) {
		this.models = o.models;
		this.db = o.db;
		this.authPath = o.authPath;
		this.keySources = o.keySources ?? {};
		this.usedProviders = o.usedProviders ?? (() => new Set());
		this.listPending = o.listPending;
		this.sessions = new SignInSessions({ keyOf: (x) => x.provider, noun: "login", now: o.now, setTimer: o.setTimer, clearTimer: o.clearTimer, timeoutMs: o.timeoutMs, keepMs: o.keepMs });
		this.onNeedsSignIn = o.onNeedsSignIn;
		this.onChange = o.onChange;
		this.onNeedChange = o.onNeedChange;
	}

	/** What a finished model call says about its provider's sign-in: a refresh failure is recorded, a success clears it. */
	modelOutcome(m: ModelOutcome): void {
		if (!m.provider) return;
		if (m.stopReason === "error") {
			const match = m.errorMessage ? OAUTH_FAILURE.exec(m.errorMessage) : null;
			if (match) this.recordFailure(m.provider, m.errorMessage!);
		} else if (m.stopReason !== "aborted") {
			// A working call ends the episode. After a restart only the told mark is left of it.
			const known = this.lastErrors.has(m.provider);
			if (known || this.told(m.provider)) this.clearFailure(m.provider);
			if (known) this.changed(m.provider);
		}
	}

	private told(providerId: string): boolean {
		return this.db.get("SELECT 1 FROM settings WHERE key = ?", NOTIFIED_KEY + providerId) !== undefined;
	}

	/** Records that a provider needs signing in again; the owner is told once until it is cleared. */
	recordFailure(providerId: string, message: string): void {
		const known = this.lastErrors.has(providerId);
		this.lastErrors.set(providerId, text(message).slice(0, 300) || "sign-in needed");
		if (!known) this.changed(providerId);
		if (this.told(providerId)) return;
		this.db.run("INSERT INTO settings (key, value) VALUES (?, '1') ON CONFLICT(key) DO NOTHING", NOTIFIED_KEY + providerId);
		const name = this.models.getProvider(providerId)?.name ?? providerId;
		log.warn("provider needs signing in again", { provider: providerId });
		try {
			this.onNeedsSignIn?.({ id: providerId, name: text(name) });
		} catch (error) {
			log.warn("sign-in notification failed", { error: String(error).slice(0, 200) });
		}
	}

	private clearFailure(providerId: string): void {
		this.lastErrors.delete(providerId);
		this.db.run("DELETE FROM settings WHERE key = ?", NOTIFIED_KEY + providerId);
	}

	/** Announces a provider: its sign-in, key or presence here changed. */
	changed(providerId: string): void {
		try {
			this.onChange?.(providerId);
		} catch (error) {
			log.warn("sign-in change not announced", { error: String(error).slice(0, 200) });
		}
	}

	/** A provider appeared with its model list, or that list did not come: it, and what a profile on it needs, may differ now. */
	providerListed(providerId: string): void {
		this.changed(providerId);
		try {
			this.onNeedChange?.([providerId]);
		} catch (error) {
			log.warn("sign-in change not announced", { error: String(error).slice(0, 200) });
		}
	}

	/**
	 * What keeps a provider from being used: no working sign-in (no credential, no key, or a failed refresh) of
	 * one that can be signed in to or takes a key, or no such provider here. No network.
	 */
	signInNeeded(providerId: string): SignInNeed | undefined {
		const p = this.models.getProviders().find((x) => x.id === providerId);
		if (!p) return this.absentNeed(providerId);
		if (!p.auth.oauth?.login && p.auth.apiKey === undefined) return undefined;
		const need = { provider: providerId, name: p.name, kind: p.auth.oauth?.login ? ("oauth" as const) : ("key" as const) };
		if (this.lastErrors.has(providerId)) return { ...need, reason: "needs signing in again" };
		if (this.status(providerId).kind === "none") return { ...need, reason: "not signed in" };
		return undefined;
	}

	/** A provider that is not here: it lacks the key declared for it, or nothing says what would bring it. */
	private absentNeed(providerId: string): SignInNeed | undefined {
		const declared = declaredProviders(this.keySources).get(providerId);
		const need = { provider: providerId, name: declared?.name ?? providerId, kind: "key" as const };
		if (declared?.keyEnv && !process.env[declared.keyEnv]) return { ...need, reason: "not signed in" };
		// With its key set, a list on its way is not a problem yet.
		return this.listPending?.(providerId) ? undefined : { ...need, reason: "provider not available" };
	}

	/**
	 * Call just before a key changes, and what it returns once it has. Pi answers a status from its last
	 * availability pass, so that pass is run again; the providers that read the key, and any whose status
	 * differs, are announced.
	 */
	keyChanging(name: string): () => void {
		const before = this.states();
		return () => {
			this.rechecked = this.rechecked
				.then(() => this.recheck(name, before))
				.catch((error: unknown) => log.warn("providers not checked again after a key change", { name, error: String(error).slice(0, 200) }));
		};
	}

	/** Resolves once `list` and `signInNeeded` answer for every key change made so far. */
	settled(): Promise<void> {
		return this.rechecked;
	}

	/** Of every provider here, and of the declared ones that are not: a key change can bring or take one. */
	private states(): Map<string, { status: string; need: string }> {
		const ids = new Set([...this.models.getProviders().map((p) => p.id), ...declaredProviders(this.keySources).keys()]);
		return new Map([...ids].map((id) => [id, { status: JSON.stringify(this.status(id)), need: JSON.stringify(this.signInNeeded(id) ?? null) }]));
	}

	private async recheck(name: string, before: ReturnType<Logins["states"]>): Promise<void> {
		await this.checkAvailability();
		const after = this.states();
		const keyEnv = keyEnvLookup(this.keySources);
		const declared = declaredProviders(this.keySources);
		const needs: string[] = [];
		for (const id of new Set([...before.keys(), ...after.keys()])) {
			const p = this.models.getProvider(id);
			const reads = p ? await keyEnv(p) : declared.get(id)?.keyEnv;
			if (before.get(id)?.status !== after.get(id)?.status || reads === name) this.changed(id);
			if (before.get(id)?.need !== after.get(id)?.need) needs.push(id);
		}
		if (needs.length > 0) this.onNeedChange?.(needs);
	}

	/**
	 * Pi's availability pass over every provider (no network, no key command run, no token renewed). A pass
	 * that a later one overtakes keeps nothing and ends first, so it is run again until Pi's answers are current.
	 */
	private async checkAvailability(): Promise<void> {
		const src = this.models as unknown as StatusSource;
		for (let attempt = 0; attempt < 3; attempt++) {
			await this.models.getAvailable();
			const current = await Promise.all(this.models.getProviders().map(async (p) => !src.hasConfiguredAuth || ((await this.models.checkAuth(p.id)) !== undefined) === src.hasConfiguredAuth(p.id)));
			if (current.every(Boolean)) return;
		}
	}

	/** The key each provider here reads, where one can be told. `awaited`: a profile uses the provider and it has no credential. */
	async providerKeys(): Promise<ReadKey[]> {
		await this.settled();
		const used = this.usedProviders();
		const keyEnv = keyEnvLookup(this.keySources);
		const out: ReadKey[] = [];
		for (const p of this.models.getProviders()) {
			const name = await keyEnv(p);
			if (name) out.push({ name, provider: p.id, providerName: p.name, awaited: used.has(p.id) && this.status(p.id).kind === "none" });
		}
		return out;
	}

	/**
	 * Providers that can be signed in to (OAuth) or hold a key, with their status, and a catalog's that a profile
	 * waits for the key of. Makes no network call.
	 */
	async list(): Promise<LoginProvider[]> {
		await this.settled();
		this.sessions.sweep();
		const out: LoginProvider[] = [];
		const keyEnv = keyEnvLookup(this.keySources);
		for (const p of this.models.getProviders()) {
			const oauth = p.auth.oauth?.login ? { label: p.auth.oauth.loginLabel, subscription: p.auth.oauth.isSubscription === true } : null;
			const apiKey = p.auth.apiKey !== undefined;
			if (!oauth && !apiKey) continue;
			const entry: LoginProvider = { id: p.id, name: p.name, oauth, apiKey, status: this.status(p.id) };
			const name = await keyEnv(p);
			if (name) entry.keyEnv = name;
			const err = this.lastErrors.get(p.id);
			if (err) entry.lastError = err;
			const open = this.sessions.openFor(p.id);
			if (open) entry.open = open.session.id;
			out.push(entry);
		}
		out.push(...this.awaitedCatalogProviders());
		return out;
	}

	/** A catalog's provider is not here while its key is unset: one a profile is set to is listed all the same, so the key can be asked for. */
	private awaitedCatalogProviders(): LoginProvider[] {
		const used = this.usedProviders();
		const declared = declaredProviders(this.keySources);
		const out: LoginProvider[] = [];
		for (const { provider: id } of this.keySources.catalogs ?? []) {
			const d = declared.get(id);
			if (!used.has(id) || this.models.getProvider(id) || !d?.keyEnv || process.env[d.keyEnv]) continue;
			out.push({ id, name: d.name ?? id, oauth: null, apiKey: true, keyEnv: d.keyEnv, status: { kind: "none" } });
		}
		return out;
	}

	/** Whether a provider is used through a sign-in (a subscription) rather than a key billed by the token. */
	usesSignIn(providerId: string): boolean {
		return this.status(providerId).kind === "oauth";
	}

	/** Stored or ambient credentials only; never refreshes a token. */
	private status(providerId: string): LoginStatus {
		const src = this.models as unknown as StatusSource;
		try {
			if (src.isUsingOAuth?.(providerId)) return { kind: "oauth", expires: this.storedExpiry(providerId) };
			const s = src.getProviderAuthStatus?.(providerId);
			if (s?.configured) return { kind: "key", source: s.label ?? s.source ?? "configured" };
		} catch {
			// an unreadable status reads as not signed in
		}
		return { kind: "none" };
	}

	private storedExpiry(providerId: string): number | undefined {
		if (!this.authPath) return undefined;
		try {
			const file = JSON.parse(readFileSync(this.authPath, "utf8")) as Record<string, { type?: unknown; expires?: unknown }>;
			const c = file[providerId];
			// Pi writes the largest safe integer for a sign-in that never runs out (OpenRouter's).
			return c?.type === "oauth" && typeof c.expires === "number" && c.expires < Number.MAX_SAFE_INTEGER ? c.expires : undefined;
		} catch {
			return undefined;
		}
	}

	/** The stable id OpenAI's ChatGPT flow sends as this installation's agent host id. */
	private deviceId(): string {
		const key = "logins.deviceId";
		const have = this.db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)?.value;
		if (have) return have;
		const id = randomUUID();
		this.db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING", key, id);
		return this.db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)?.value ?? id;
	}

	/** Starts a login in the background. `by`: "app", "panel", "cli" or "member:<name>". */
	start(provider: string, by: string): LoginSession {
		const p = this.models.getProviders().find((x) => x.id === provider);
		// A catalog's provider takes only a key, also while it is not here.
		const catalog = this.keySources.catalogs?.find((c) => c.provider === provider);
		if (!p && !catalog) throw new LoginError(404, `unknown provider "${provider}"`);
		if (!p?.auth.oauth?.login) throw new LoginError(400, `${p?.name ?? catalog?.providerName ?? provider} has no sign-in; set its key under Keys instead`);
		this.sessions.sweep();
		if (this.sessions.openFor(provider)) throw new LoginError(409, `a login for ${p.name} is already open`);
		const entry = this.sessions.open({ provider });
		log.info("login started", { provider, by });

		const interaction: AuthInteraction = {
			signal: entry.controller.signal,
			notify: (event) => this.sessions.notify(entry, event),
			prompt: (prompt) => this.sessions.ask(entry, prompt),
		};
		void this.models.login(provider, "oauth", interaction, { getDeviceId: () => this.deviceId() }).then(
			() => {
				this.clearFailure(provider);
				this.sessions.finish(entry, "done", `Signed in to ${text(p.name)}`);
				this.changed(provider);
				log.info("login finished", { provider, by, outcome: "done" });
			},
			(error: unknown) => {
				if (entry.stopped) {
					this.sessions.finish(entry, entry.stopped.state, entry.stopped.message);
					log.info("login finished", { provider, by, outcome: entry.stopped.state });
					return;
				}
				// The attempt's own failure: a stored sign-in may well still work, so the provider is not marked.
				const message = plainFailure(text(error instanceof Error ? error.message : String(error))) || "sign-in failed";
				this.sessions.finish(entry, "failed", message);
				this.changed(provider);
				log.warn("login finished", { provider, by, outcome: "failed", error: message });
			},
		);
		return this.sessions.view(entry);
	}

	get(id: string): LoginSession {
		return this.sessions.get(id);
	}

	/** Answers the pending prompt. A secret answer is registered for redaction and kept nowhere. */
	answer(id: string, value: string): LoginSession {
		return this.sessions.answer(id, value);
	}

	cancel(id: string, by = "panel"): LoginSession {
		const e = this.sessions.entry(id);
		if (this.sessions.cancel(e)) log.info("login cancelled", { provider: e.session.provider, by });
		return this.sessions.view(e);
	}

	/** Removes the stored login for a provider (and stops an open login for it). */
	async logout(provider: string, by = "panel"): Promise<{ ok: true }> {
		const p = this.models.getProviders().find((x) => x.id === provider);
		if (!p) throw new LoginError(404, `unknown provider "${provider}"`);
		const open = this.sessions.openFor(provider);
		if (open) this.sessions.cancel(open);
		await this.models.logout(provider);
		this.clearFailure(provider);
		this.changed(provider);
		log.info("logout", { provider, by });
		return { ok: true };
	}

	/** Cancels every open login (shutdown). */
	close(): void {
		this.sessions.close();
	}
}
