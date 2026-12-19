// The bookkeeping of a sign-in that runs in the background and is polled by the panel, the app and the CLI:
// a session with an id, a state, events (a link, a code, progress), at most one prompt, start and finish times,
// a timeout, a limit on how many are open at once, cancel, and an answer to the prompt. Provider logins
// (`logins.ts`) and MCP server sign-ins (`src/mcp/sign-in.ts`) both build on it, each with its own instance (so
// each has its own limit). Sessions live in memory only. A prompt's answer is never stored; a secret answer
// (and a pasted address) is also registered for log redaction. Every string that comes from the flow is
// redacted before it is kept.
import { randomUUID } from "node:crypto";
import type { AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";
import { redact, registerSecret } from "../log.ts";

export type SignInPrompt = {
	type: "text" | "secret" | "select" | "manual_code";
	message: string;
	placeholder?: string;
	options?: { id: string; label: string; description?: string }[];
};
export type SignInEvent = { at: number } & (
	| { type: "info"; message: string; links?: { url: string; label?: string }[] }
	| { type: "auth_url"; url: string; instructions?: string }
	| { type: "device_code"; userCode: string; verificationUri: string; expiresInSeconds?: number }
	| { type: "progress"; message: string }
);
export type SignInState = "waiting" | "prompt" | "done" | "failed" | "cancelled";
/** What every session has; a kind of sign-in adds what it is for (`provider`, `server`). */
export type SessionBase = {
	id: string;
	state: SignInState;
	events: SignInEvent[];
	prompt?: SignInPrompt;
	startedAt: number;
	finishedAt?: number;
	message?: string;
};

export class SignInError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

/**
 * A pasted callback address as Pi's flows read it (`new URL()`). Safari copies a local address without its scheme
 * (`127.0.0.1:1455/auth/callback?code=…`), which `new URL()` refuses, so a local one gets `http://`.
 */
export function callbackAddress(value: string): string {
	const v = value.trim();
	return /^(?:127\.0\.0\.1|localhost|\[::1\]):\d+\//i.test(v) ? `http://${v}` : value;
}

export type SessionEntry<X extends object> = {
	session: SessionBase & X;
	controller: AbortController;
	pending?: { prompt: SignInPrompt; resolve: (value: string) => void; reject: (reason: unknown) => void };
	timer?: unknown;
	/** Why the flow was stopped from here, so the abort is reported as that and not as the flow's own error. */
	stopped?: { state: "cancelled" | "failed"; message: string };
	/** Runs once when the session ends, however it ends (the MCP callback server closes here). */
	onEnd?: () => void;
};

export type SessionsOptions<X extends object> = {
	/** The thing a session is for, as a key: at most one is open per key. */
	keyOf: (x: X) => string;
	/** Plain-language name used in errors ("login", "sign-in"). */
	noun: string;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
	/** Without a device code's expiry, a session is abandoned after this long. */
	timeoutMs?: number;
	/** How long a finished session stays readable. */
	keepMs?: number;
	maxOpen?: number;
};

const MAX_OPEN = 4;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEVICE_CODE_MARGIN_MS = 30_000;
const DEFAULT_KEEP_MS = 10 * 60_000;

const text = (s: string): string => redact(s);

export class SignInSessions<X extends object> {
	readonly now: () => number;
	private readonly o: SessionsOptions<X>;
	private readonly setTimer: (fn: () => void, ms: number) => unknown;
	private readonly clearTimer: (handle: unknown) => void;
	private readonly timeoutMs: number;
	private readonly keepMs: number;
	private readonly maxOpen: number;
	private readonly entries = new Map<string, SessionEntry<X>>();

	constructor(o: SessionsOptions<X>) {
		this.o = o;
		this.now = o.now ?? (() => Date.now());
		this.setTimer = o.setTimer ?? ((fn, ms) => {
			const t = setTimeout(fn, ms);
			t.unref();
			return t;
		});
		this.clearTimer = o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
		this.timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.keepMs = o.keepMs ?? DEFAULT_KEEP_MS;
		this.maxOpen = o.maxOpen ?? MAX_OPEN;
	}

	isOpen(e: SessionEntry<X>): boolean {
		return e.session.state === "waiting" || e.session.state === "prompt";
	}

	openFor(key: string): SessionEntry<X> | undefined {
		for (const e of this.entries.values()) if (this.o.keyOf(e.session) === key && this.isOpen(e)) return e;
		return undefined;
	}

	sweep(): void {
		const cutoff = this.now() - this.keepMs;
		for (const [id, e] of this.entries) if (e.session.finishedAt !== undefined && e.session.finishedAt <= cutoff) this.entries.delete(id);
	}

	/** Opens a session (429 when too many are open) and starts its timeout. */
	open(extra: X): SessionEntry<X> {
		this.sweep();
		if ([...this.entries.values()].filter((e) => this.isOpen(e)).length >= this.maxOpen) throw new SignInError(429, `too many ${this.o.noun}s are open; finish or cancel one first`);
		const entry: SessionEntry<X> = { session: { id: randomUUID(), state: "waiting", events: [], startedAt: this.now(), ...extra }, controller: new AbortController() };
		this.entries.set(entry.session.id, entry);
		this.armTimer(entry, this.timeoutMs);
		return entry;
	}

	/** The session with `id` (404 when unknown). */
	entry(id: string): SessionEntry<X> {
		const e = this.entries.get(id);
		if (!e) throw new SignInError(404, `unknown ${this.o.noun}`);
		return e;
	}

	get(id: string): SessionBase & X {
		this.sweep();
		return this.view(this.entry(id));
	}

	/**
	 * Answers the pending prompt. A secret answer or a pasted address is registered for redaction and kept
	 * nowhere. `check` may refuse the answer (throw a SignInError): the prompt then stays open.
	 */
	answer(id: string, value: string, check?: (given: string) => void): SessionBase & X {
		const e = this.entry(id);
		const pending = e.pending;
		if (!pending || e.session.state !== "prompt") throw new SignInError(409, `this ${this.o.noun} is not waiting for an answer`);
		if (pending.prompt.type === "select" && !pending.prompt.options?.some((o) => o.id === value)) throw new SignInError(400, "choose one of the offered options");
		const given = pending.prompt.type === "manual_code" ? callbackAddress(value) : value;
		if (pending.prompt.type === "secret" || pending.prompt.type === "manual_code") {
			registerSecret(value);
			registerSecret(given);
		}
		check?.(given);
		e.pending = undefined;
		e.session.state = "waiting";
		e.session.prompt = undefined;
		pending.resolve(given);
		return this.view(e);
	}

	/** Stops an open session as cancelled; returns whether it was open. */
	cancel(e: SessionEntry<X>): boolean {
		if (!this.isOpen(e)) return false;
		this.stop(e, "cancelled", "Cancelled");
		return true;
	}

	/** Cancels every open session (shutdown). */
	close(): void {
		for (const e of this.entries.values()) this.cancel(e);
	}

	view(e: SessionEntry<X>): SessionBase & X {
		const s = e.session;
		return { ...s, events: s.events.map((x) => ({ ...x })), prompt: s.prompt ? { ...s.prompt, options: s.prompt.options?.map((o) => ({ ...o })) } : undefined };
	}

	armTimer(e: SessionEntry<X>, ms: number): void {
		if (e.timer !== undefined) this.clearTimer(e.timer);
		e.timer = this.setTimer(() => {
			if (this.isOpen(e)) this.stop(e, "failed", "Timed out waiting for the sign-in to finish");
		}, ms);
	}

	/** Ends the flow from this side: the abort makes the flow reject, which then reports `stopped`. */
	stop(e: SessionEntry<X>, state: "cancelled" | "failed", message: string): void {
		e.stopped = { state, message };
		const pending = e.pending;
		e.pending = undefined;
		pending?.reject(new Error(message));
		e.controller.abort(new Error(message));
		// Mark it at once: a flow that ignores the abort must not stay open.
		this.finish(e, state, message);
	}

	finish(e: SessionEntry<X>, state: SignInState, message: string): void {
		if (e.timer !== undefined) this.clearTimer(e.timer);
		e.timer = undefined;
		if (e.session.finishedAt !== undefined) return;
		e.session.state = state;
		e.session.message = message;
		e.session.prompt = undefined;
		e.session.finishedAt = this.now();
		const end = e.onEnd;
		e.onEnd = undefined;
		end?.();
	}

	notify(e: SessionEntry<X>, event: AuthEvent): void {
		if (!this.isOpen(e)) return;
		const at = this.now();
		switch (event.type) {
			case "info":
				e.session.events.push({ at, type: "info", message: text(event.message), ...(event.links ? { links: event.links.map((l) => ({ url: text(l.url), ...(l.label ? { label: text(l.label) } : {}) })) } : {}) });
				break;
			case "auth_url":
				e.session.events.push({ at, type: "auth_url", url: text(event.url), ...(event.instructions ? { instructions: text(event.instructions) } : {}) });
				break;
			case "device_code":
				e.session.events.push({ at, type: "device_code", userCode: text(event.userCode), verificationUri: text(event.verificationUri), ...(event.expiresInSeconds ? { expiresInSeconds: event.expiresInSeconds } : {}) });
				if (event.expiresInSeconds) this.armTimer(e, event.expiresInSeconds * 1000 + DEVICE_CODE_MARGIN_MS);
				break;
			case "progress":
				e.session.events.push({ at, type: "progress", message: text(event.message) });
				break;
		}
	}

	ask(e: SessionEntry<X>, prompt: AuthPrompt): Promise<string> {
		if (!this.isOpen(e)) return Promise.reject(new Error(`${this.o.noun} is over`));
		const shown: SignInPrompt = {
			type: prompt.type,
			message: text(prompt.message),
			...("placeholder" in prompt && prompt.placeholder ? { placeholder: text(prompt.placeholder) } : {}),
			...(prompt.type === "select" ? { options: prompt.options.map((o) => ({ id: o.id, label: text(o.label), ...(o.description ? { description: text(o.description) } : {}) })) } : {}),
		};
		return new Promise<string>((resolve, reject) => {
			const pending = { prompt: shown, resolve, reject };
			e.pending = pending;
			e.session.state = "prompt";
			e.session.prompt = shown;
			// The flow withdraws a prompt it no longer needs (a callback won the race against a pasted code).
			prompt.signal?.addEventListener(
				"abort",
				() => {
					if (e.pending !== pending) return;
					e.pending = undefined;
					if (this.isOpen(e)) {
						e.session.state = "waiting";
						e.session.prompt = undefined;
					}
					reject(new Error("prompt withdrawn"));
				},
				{ once: true },
			);
		});
	}
}
