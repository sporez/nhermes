// Persistent bots (docs/PERSISTENT-BOTS.md): background assistants made from a profile, their settings, and the
// heartbeat that runs their reflection cycles inside the gateway process. A cycle reads what is new (no model), and
// only when something is makes one bounded, tool-free completion whose checked answer changes the bot's own rows.
//
// Guarantees and limits:
// - Read-only by construction: a cycle has no tools, and its answer is applied only as the operations in reflect.ts.
// - A cycle runs at most once per occurrence (bot_cycles.occurrence is unique) and one at a time per bot. A cycle left
//   running by a stopped gateway is marked interrupted at start; its cursors did not move, so nothing is lost.
// - No model call without news, a token budget per rolling day, a wait while chats run, backoff after failures.
// - Provider error text can carry private text: only a fixed category is stored or logged.
import type { Models } from "@earendil-works/pi-ai";
import { splitModel } from "../config.ts";
import type { Hub } from "../core/events.ts";
import { OAUTH_FAILURE } from "../core/logins.ts";
import type { Profile, Profiles } from "../core/profiles.ts";
import type { Sessions } from "../core/sessions.ts";
import { textOf } from "../core/transcript.ts";
import { logger } from "../log.ts";
import type { MemoryStore } from "../memory/memory.ts";
import type { AppDb } from "../store/db.ts";
import { parseReflection, systemPrompt, userPrompt } from "./reflect.ts";
import { ChatSource, CHAT_LIMITS, type Collected, type ObservationSource } from "./sources.ts";
import {
	type Appearance,
	type BotRow,
	type BotState,
	BotStore,
	EYES,
	type OpportunityRow,
	type OwnerChange,
	parseAppearance,
	parseSources,
	type SourceConfig,
	type Usage,
} from "./store.ts";

const log = logger("bots");

export const LIMITS = {
	minIntervalS: 5 * 60,
	maxIntervalS: 7 * 86400,
	defaultIntervalS: 3600,
	defaultDailyTokens: 200_000,
	minDailyTokens: 10_000,
	maxDailyTokens: 5_000_000,
	/** A due cycle waits this long at most for running chats to finish. */
	foregroundWaitS: 15 * 60,
	/** Only for a request that hangs: a cycle may think as long as it needs, but must not hold up the other bots for good. */
	completionTimeoutMs: 30 * 60_000,
	/** Cycles running at once on this gateway. */
	concurrent: 1,
	/** After this many failures in a row the bot shows its error. */
	errorAfter: 3,
	/** When a cycle left chats unread, the next one comes this soon. */
	moreS: 120,
	name: 40,
	role: 80,
	focus: 2000,
};

export class BotError extends Error {
	override name = "BotError";
	readonly kind: "invalid" | "not_found" | "conflict";
	constructor(kind: BotError["kind"], message: string) {
		super(message);
		this.kind = kind;
	}
}

export type BotInput = {
	profile?: string;
	name?: string;
	role?: string;
	focus?: string;
	model?: string | null;
	intervalMinutes?: number;
	sources?: SourceConfig[];
	dailyTokens?: number;
	appearance?: Partial<Appearance>;
	enabled?: boolean;
};

/** A bot as clients see it: its row and what is worked out from it. */
export type BotView = {
	row: BotRow;
	state: BotState;
	statusText: string;
	openOpportunities: number;
	lastActivityAt: number | null;
	effectiveModel: string | null;
	usage24h: { input: number; output: number; cost: number; cycles: number };
	sources: SourceConfig[];
	appearance: Appearance;
};

export type BotsDeps = {
	db: AppDb;
	profiles: Profiles;
	sessions: () => Sessions;
	memory: MemoryStore;
	models: Models;
	hub: Hub;
	timezone: string;
	modelExists: (ref: string) => boolean;
	/** How often due bots are looked for (tests drive `tick()` themselves). */
	tickMs?: number;
	now?: () => number;
};

type Running = { controller: AbortController; done: Promise<void>; phase: "observing" | "reflecting" };

const DAY = 86400;

function backoffS(failures: number): number {
	return Math.min(300 * 2 ** Math.max(0, failures - 1), 6 * 3600);
}

/** Of 24 hues 15° apart, one farthest (around the colour wheel) from every hue already taken; `seed` picks among equals. */
export function distinctHue(taken: readonly number[], seed: number): number {
	const candidates = Array.from({ length: 24 }, (_, i) => (i * 15 + (seed % 15)) % 360);
	const gap = (h: number) => Math.min(360, ...taken.map((t) => Math.min(Math.abs(h - t), 360 - Math.abs(h - t))));
	const best = Math.max(...candidates.map(gap));
	const ties = candidates.filter((h) => gap(h) === best);
	return ties[seed % ties.length]!;
}

/** Words of the observations worth a memory search: the longer, more frequent ones. */
export function searchWords(texts: readonly string[], n = 10): string {
	const counts = new Map<string, number>();
	for (const t of texts) for (const w of t.toLowerCase().split(/[^\p{L}\p{N}]+/u)) if (w.length > 4) counts.set(w, (counts.get(w) ?? 0) + 1);
	return [...counts].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length).slice(0, n).map(([w]) => w).join(" ");
}

export class Bots {
	readonly store: BotStore;
	private readonly d: BotsDeps;
	private readonly sources: ObservationSource[];
	private readonly chats: ChatSource;
	private readonly running = new Map<string, Running>();
	private timer: NodeJS.Timeout | undefined;
	private ticking = false;
	private stopped = false;

	constructor(deps: BotsDeps) {
		this.d = deps;
		this.store = new BotStore(deps.db);
		this.chats = new ChatSource(deps.sessions, deps.profiles);
		this.sources = [this.chats];
	}

	private now(): number {
		return this.d.now?.() ?? Date.now() / 1000;
	}

	private changed(botId: string, deleted = false): void {
		this.d.hub.publishGlobal({ type: "bot.changed", botId, ...(deleted ? { deleted } : {}) });
	}

	// ── Lifecycle ───────────────────────────────────────────────────────────────────────────

	start(): void {
		const n = this.store.markInterrupted();
		if (n > 0) log.info("marked cycles interrupted by the last stop", { count: n });
		if (this.d.tickMs !== 0) {
			this.timer = setInterval(() => void this.tick(), this.d.tickMs ?? 30_000);
			this.timer.unref();
		}
	}

	async stop(): Promise<void> {
		this.stopped = true;
		if (this.timer) clearInterval(this.timer);
		for (const r of this.running.values()) r.controller.abort();
		await this.idle();
	}

	/** Resolves when no cycle is running (tests). */
	async idle(): Promise<void> {
		while (this.running.size > 0) await Promise.all([...this.running.values()].map((r) => r.done));
	}

	isRunning(id: string): boolean {
		return this.running.has(id);
	}

	// ── Settings ────────────────────────────────────────────────────────────────────────────

	private localProfile(name: string): Profile {
		const p = this.d.profiles.get(name);
		if (!p) throw new BotError("invalid", `There is no profile named "${name}".`);
		if (p.remote || p.isPeer) throw new BotError("invalid", `${p.displayName} is on another machine. A bot can only be made from this machine's profiles.`);
		return p;
	}

	private checkSources(sources: SourceConfig[]): SourceConfig[] {
		if (!Array.isArray(sources) || sources.length > 4) throw new BotError("invalid", "sources must be a list of at most 4 sources.");
		return sources.map((s) => {
			if (!s || s.kind !== "chats" || !Array.isArray(s.profiles)) throw new BotError("invalid", 'A source is {"kind": "chats", "profiles": [...]}.');
			const names = [...new Set(s.profiles.map(String))];
			for (const n of names) this.localProfile(n);
			return { kind: "chats", profiles: names };
		});
	}

	private checkModel(model: string | null | undefined): string | null | undefined {
		if (model === undefined || model === null || model === "") return model === "" ? null : model;
		if (!this.d.modelExists(model)) throw new BotError("invalid", `The model ${model} is not available on this machine.`);
		return model;
	}

	private text(v: string | undefined, field: string, max: number, required = false): string | undefined {
		if (v === undefined) {
			if (required) throw new BotError("invalid", `${field} is required.`);
			return undefined;
		}
		if (typeof v !== "string") throw new BotError("invalid", `${field} must be text.`);
		const t = v.trim();
		if (required && !t) throw new BotError("invalid", `${field} cannot be empty.`);
		if (t.length > max) throw new BotError("invalid", `${field} can be at most ${max} characters.`);
		return t;
	}

	private interval(minutes: number | undefined): number | undefined {
		if (minutes === undefined) return undefined;
		const s = Math.round(Number(minutes) * 60);
		if (!Number.isFinite(s) || s < LIMITS.minIntervalS || s > LIMITS.maxIntervalS) throw new BotError("invalid", "intervalMinutes must be between 5 and 10080 (a week).");
		return s;
	}

	private budget(tokens: number | undefined): number | undefined {
		if (tokens === undefined) return undefined;
		const n = Math.round(Number(tokens));
		if (!Number.isFinite(n) || n < LIMITS.minDailyTokens || n > LIMITS.maxDailyTokens) throw new BotError("invalid", `dailyTokens must be between ${LIMITS.minDailyTokens} and ${LIMITS.maxDailyTokens}.`);
		return n;
	}

	private appearance(a: Partial<Appearance> | undefined, base: Appearance): Appearance {
		if (!a) return base;
		const hue = a.hue === undefined ? base.hue : Number(a.hue);
		const shape = a.shape === undefined ? base.shape : Number(a.shape);
		const eyes = a.eyes ?? base.eyes;
		if (!Number.isFinite(hue) || hue < 0 || hue >= 360) throw new BotError("invalid", "appearance.hue must be from 0 to 359.");
		if (!Number.isInteger(shape) || shape < 0 || shape > 3) throw new BotError("invalid", "appearance.shape must be 0, 1, 2 or 3.");
		if (!EYES.includes(eyes)) throw new BotError("invalid", "appearance.eyes must be round, sleepy or bright.");
		return { hue, shape, eyes };
	}

	create(input: BotInput): BotView {
		const profile = this.localProfile(this.text(input.profile, "profileId", 80, true)!);
		const name = this.text(input.name, "name", LIMITS.name, true)!;
		const at = this.now();
		const id = this.store.newId(name);
		// A look of its own: the hue farthest from the other bots' (ties broken by the id), and a shape and eyes drawn
		// from other bits of the id, so two bots rarely look alike.
		const seed = [...id].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);
		const hue = distinctHue(this.store.list().map((r) => parseAppearance(r).hue), seed);
		const row: BotRow = {
			id,
			name,
			role: this.text(input.role, "role", LIMITS.role) ?? "",
			focus: this.text(input.focus, "focus", LIMITS.focus) ?? "",
			profile: profile.name,
			model: this.checkModel(input.model) ?? null,
			interval_s: this.interval(input.intervalMinutes) ?? LIMITS.defaultIntervalS,
			enabled: input.enabled === false ? 0 : 1,
			sources: JSON.stringify(input.sources ? this.checkSources(input.sources) : [{ kind: "chats", profiles: [profile.name] }]),
			daily_tokens: this.budget(input.dailyTokens) ?? LIMITS.defaultDailyTokens,
			appearance: JSON.stringify(this.appearance(input.appearance, { hue, shape: (seed >>> 8) % 4, eyes: EYES[(seed >>> 16) % EYES.length]! })),
			notes: "",
			// Its first look is at once.
			next_run_at: at,
			waiting_since: null,
			last_cycle_at: null,
			last_checked_at: null,
			failures: 0,
			last_error: "",
			created_at: at,
			updated_at: at,
		};
		this.store.insert(row);
		this.store.activity(id, "created", `Made from ${profile.displayName}.`);
		log.info("bot created", { bot: id, profile: profile.name });
		this.changed(id);
		return this.view(id);
	}

	require(id: string): BotRow {
		const row = this.store.get(id);
		if (!row) throw new BotError("not_found", "No bot with that id.");
		return row;
	}

	update(id: string, input: BotInput): BotView {
		const row = this.require(id);
		const fields: Partial<BotRow> = {};
		const name = this.text(input.name, "name", LIMITS.name);
		if (name !== undefined) {
			if (!name) throw new BotError("invalid", "name cannot be empty.");
			fields.name = name;
		}
		if (input.role !== undefined) fields.role = this.text(input.role, "role", LIMITS.role);
		if (input.focus !== undefined) fields.focus = this.text(input.focus, "focus", LIMITS.focus);
		if (input.profile !== undefined) fields.profile = this.localProfile(input.profile).name;
		if (input.model !== undefined) fields.model = this.checkModel(input.model) ?? null;
		if (input.sources !== undefined) fields.sources = JSON.stringify(this.checkSources(input.sources));
		if (input.dailyTokens !== undefined) fields.daily_tokens = this.budget(input.dailyTokens);
		if (input.appearance !== undefined) fields.appearance = JSON.stringify(this.appearance(input.appearance, parseAppearance(row)));
		const interval = this.interval(input.intervalMinutes);
		const at = this.now();
		if (interval !== undefined) {
			fields.interval_s = interval;
			fields.next_run_at = Math.min(row.next_run_at ?? at, (row.last_checked_at ?? at) + interval);
		}
		if (input.enabled !== undefined && Boolean(row.enabled) !== input.enabled) {
			fields.enabled = input.enabled ? 1 : 0;
			if (input.enabled) {
				// Resumed: look at once, with a clean slate of failures.
				fields.next_run_at = at;
				fields.failures = 0;
				fields.last_error = "";
			} else this.running.get(id)?.controller.abort();
			this.store.activity(id, input.enabled ? "resumed" : "paused", input.enabled ? "Resumed." : "Paused.");
		}
		// A fixed profile clears its error at once.
		if (fields.profile) {
			fields.failures = 0;
			fields.last_error = "";
		}
		if (Object.keys(fields).length === 0) return this.view(id);
		fields.updated_at = at;
		this.store.update(id, fields);
		const settingKeys = Object.keys(fields).filter((k) => !["enabled", "next_run_at", "failures", "last_error", "updated_at"].includes(k));
		if (settingKeys.length) this.store.activity(id, "settings", "Settings changed.");
		this.changed(id);
		return this.view(id);
	}

	async remove(id: string): Promise<void> {
		this.require(id);
		const r = this.running.get(id);
		if (r) {
			r.controller.abort();
			await r.done;
		}
		this.store.delete(id);
		log.info("bot deleted", { bot: id });
		this.changed(id, true);
	}

	changeOpportunity(id: string, opportunityId: string, change: OwnerChange): OpportunityRow {
		this.require(id);
		const o = this.store.ownerChange(id, opportunityId, change);
		this.changed(id);
		return o;
	}

	// ── State ───────────────────────────────────────────────────────────────────────────────

	private hhmm(at: number): string {
		try {
			return new Date(at * 1000).toLocaleTimeString("en-GB", { timeZone: this.d.timezone, hour: "2-digit", minute: "2-digit" });
		} catch {
			return new Date(at * 1000).toISOString().slice(11, 16);
		}
	}

	private profileProblem(row: BotRow): string | undefined {
		const p = this.d.profiles.get(row.profile);
		if (!p || p.remote || p.isPeer) return `Its profile ${row.profile} was removed. Choose another profile.`;
	}

	/** When the daily budget is used up: the time it frees up again. */
	private budgetResumes(row: BotRow, at = this.now()): number | undefined {
		const used = this.store.tokensSince(row.id, at - DAY);
		if (used.tokens < row.daily_tokens) return undefined;
		return (used.oldest ?? at) + DAY;
	}

	view(id: string): BotView {
		const row = this.require(id);
		const at = this.now();
		const run = this.running.get(id);
		const problem = this.profileProblem(row);
		let state: BotState;
		let statusText: string;
		if (run) {
			state = run.phase;
			statusText = run.phase === "observing" ? "Reading new messages." : "Thinking about what it read.";
		} else if (!row.enabled) {
			state = "paused";
			statusText = "Paused.";
		} else if (problem) {
			state = "error";
			statusText = problem;
		} else if (row.failures >= LIMITS.errorAfter) {
			state = "error";
			statusText = `${row.last_error} Trying again at ${this.hhmm(row.next_run_at ?? at)}.`;
		} else {
			state = "sleeping";
			const resumes = this.budgetResumes(row, at);
			if (resumes !== undefined) statusText = `Daily token budget reached; resumes at ${this.hhmm(resumes)}.`;
			else if (row.waiting_since !== null) statusText = "Waiting for a running chat to finish.";
			else if (row.next_run_at === null || row.next_run_at <= at) statusText = "Looking soon.";
			else statusText = `Next look at ${this.hhmm(row.next_run_at)}.`;
		}
		const p = this.d.profiles.get(row.profile);
		return {
			row,
			state,
			statusText,
			openOpportunities: this.store.openCount(id),
			lastActivityAt: this.store.lastActivityAt(id),
			effectiveModel: row.model ?? (p ? `${p.model.provider}/${p.model.modelId}` : null),
			usage24h: this.store.usageSince(id, at - DAY),
			sources: parseSources(row),
			appearance: parseAppearance(row),
		};
	}

	list(): BotView[] {
		return this.store.list().map((r) => this.view(r.id));
	}

	// ── The heartbeat ───────────────────────────────────────────────────────────────────────

	/** One look for due bots. Runs on the timer; tests call it directly. */
	async tick(): Promise<void> {
		if (this.ticking || this.stopped) return;
		this.ticking = true;
		try {
			const at = this.now();
			for (const id of this.store.expire(at)) this.changed(id);
			for (const row of this.store.due(at)) {
				if (this.running.has(row.id)) continue;
				if (this.running.size >= LIMITS.concurrent) break;
				const problem = this.profileProblem(row);
				if (problem) {
					if (row.last_error !== problem) this.changed(row.id);
					this.store.update(row.id, { next_run_at: at + row.interval_s, last_error: problem });
					continue;
				}
				// Its profile is back (config.yaml edited by hand): the old error no longer holds.
				if (row.failures === 0 && row.last_error) this.store.update(row.id, { last_error: "" });
				// Chats come first: a due cycle waits for running ones, up to a limit.
				if (this.d.sessions().runningCount() > 0) {
					if (row.waiting_since === null) {
						this.store.update(row.id, { waiting_since: at });
						this.changed(row.id);
					}
					if (at - (row.waiting_since ?? at) < LIMITS.foregroundWaitS) continue;
				}
				const resumes = this.budgetResumes(row, at);
				if (resumes !== undefined) {
					this.store.update(row.id, { next_run_at: Math.max(resumes, at + 60), waiting_since: null });
					this.changed(row.id);
					continue;
				}
				this.begin(row, "schedule");
			}
		} catch (error) {
			log.warn("bot heartbeat failed", { error: error instanceof Error ? error.message : String(error) });
		} finally {
			this.ticking = false;
		}
	}

	/** "Reflect now": ignores the interval and running chats, not the budget. */
	reflectNow(id: string): BotView {
		const row = this.require(id);
		if (this.running.has(id)) throw new BotError("conflict", `${row.name} is already reflecting.`);
		const problem = this.profileProblem(row);
		if (problem) throw new BotError("conflict", problem);
		const resumes = this.budgetResumes(row);
		if (resumes !== undefined) throw new BotError("conflict", `${row.name} has used its daily token budget; it resumes at ${this.hhmm(resumes)}.`);
		this.begin(row, "manual");
		return this.view(id);
	}

	private begin(row: BotRow, trigger: "schedule" | "manual"): void {
		const controller = new AbortController();
		const entry: Running = { controller, phase: "observing", done: Promise.resolve() };
		this.running.set(row.id, entry);
		entry.done = this.cycle(row, trigger, entry)
			.catch((error) => log.warn("bot cycle failed unexpectedly", { bot: row.id, error: error instanceof Error ? error.message : String(error) }))
			.finally(() => {
				this.running.delete(row.id);
				if (this.store.get(row.id)) this.changed(row.id);
			});
		this.changed(row.id);
	}

	private async collect(row: BotRow): Promise<Collected> {
		const all: Collected = { observations: [], advance: [], clipped: [], more: false };
		let budget = CHAT_LIMITS.budget;
		for (const cfg of parseSources(row)) {
			const source = this.sources.find((s) => s.kind === cfg.kind);
			if (!source || budget <= 0) continue;
			const got = await source.collect(row, cfg, this.store.cursors(row.id, source.kind), budget);
			all.observations.push(...got.observations);
			all.advance.push(...got.advance);
			all.clipped.push(...got.clipped);
			all.more ||= got.more;
			budget -= got.observations.reduce((n, o) => n + o.text.length, 0);
		}
		return all;
	}

	private async cycle(row: BotRow, trigger: "schedule" | "manual", run: Running): Promise<void> {
		const signal = run.controller.signal;
		const start = this.now();
		const collected = await this.collect(row);
		const due = this.store.dueReviews(row.id, start);
		if (signal.aborted) return;
		const next = (s: number) => this.now() + s;
		// Nothing new and nothing to review: no model call, no cycle row.
		if (collected.observations.length === 0 && due.length === 0) {
			this.store.advance(row.id, collected.advance);
			this.store.update(row.id, { last_checked_at: this.now(), next_run_at: next(row.interval_s), waiting_since: null });
			return;
		}
		const profile = this.d.profiles.get(row.profile)!;
		const ref = row.model ?? `${profile.model.provider}/${profile.model.modelId}`;
		const occurrence = trigger === "schedule" ? `${row.id}:${row.next_run_at}` : `${row.id}:manual:${Date.now()}`;
		const cycleId = this.store.startCycle(row.id, occurrence, trigger, ref);
		if (cycleId === undefined) {
			this.store.update(row.id, { next_run_at: next(row.interval_s), waiting_since: null });
			return;
		}
		run.phase = "reflecting";
		this.changed(row.id);
		const chats = new Set(collected.observations.map((o) => o.sessionId)).size;
		const fail = (category: string, usage?: Usage) => {
			const failures = (this.store.get(row.id)?.failures ?? 0) + 1;
			this.store.endCycle(cycleId, "failed", category, usage, collected.observations.length, chats);
			this.store.update(row.id, { failures, last_error: category, last_checked_at: this.now(), next_run_at: next(backoffS(failures)), waiting_since: null });
			this.store.activity(row.id, "error", category, null, cycleId);
			log.warn("bot cycle failed", { bot: row.id, reason: category, failures });
		};
		try {
			const { provider, modelId } = splitModel(ref);
			const timeout = AbortSignal.any([signal, AbortSignal.timeout(LIMITS.completionTimeoutMs)]);
			const model = (await this.d.models.getAvailable(provider, { signal: timeout })).find((m) => m.provider === provider && m.id === modelId);
			if (signal.aborted) throw signal.reason;
			if (!model) return fail(`The model ${ref} is not available on this machine.`);
			const open = this.store.opportunities(row.id, "open", 60);
			const closed = this.store.recentlyClosed(row.id, start);
			const words = searchWords(collected.observations.map((o) => o.text));
			const memories = words ? this.d.memory.search(profile, words, { limit: 6 }).map((m) => ({ title: m.title, body: m.body })) : [];
			const input = { bot: { name: row.name, role: row.role, focus: row.focus }, profile: { name: profile.name, displayName: profile.displayName, instructions: profile.instructions }, notes: row.notes, open, closed, due, memories, observations: collected.observations, clipped: collected.clipped, now: start, timezone: this.d.timezone };
			// The profile's own thinking level (Pi clamps it to what the model has), and the model's own output limit.
			const response = await this.d.models.completeSimple(model, { systemPrompt: systemPrompt(input), messages: [{ role: "user", content: userPrompt(input), timestamp: Date.now() }] }, { signal: timeout, timeoutMs: LIMITS.completionTimeoutMs, maxRetries: 0, ...(profile.thinking !== "off" ? { reasoning: profile.thinking } : {}) });
			const usage: Usage = { input: (response.usage?.input ?? 0) + (response.usage?.cacheWrite ?? 0) + (response.usage?.cacheRead ?? 0), output: response.usage?.output ?? 0, cost: response.usage?.cost?.total ?? 0 };
			if (signal.aborted) throw signal.reason;
			if (response.stopReason !== "stop") {
				if (timeout.aborted) return fail("The model took too long to answer.", usage);
				if (OAUTH_FAILURE.test(response.errorMessage ?? "")) return fail(`The model ${ref} needs signing in again.`, usage);
				if (response.stopReason === "length") return fail("The answer was too long.", usage);
				return fail("The model request failed.", usage);
			}
			const reflection = parseReflection(textOf(response.content), { open, closed, observations: collected.observations, now: start });
			if (!reflection) return fail("The answer was not in the expected form.", usage);
			const counts = this.store.applyCycle({
				botId: row.id,
				cycleId,
				operations: reflection.operations,
				cursors: collected.advance,
				...(reflection.notes !== undefined ? { notes: reflection.notes } : {}),
				summary: reflection.summary,
				ignored: reflection.ignored,
				observations: collected.observations.length,
				chats,
				usage,
			});
			const at = this.now();
			this.store.update(row.id, { last_cycle_at: at, last_checked_at: at, failures: 0, last_error: "", next_run_at: at + (collected.more ? LIMITS.moreS : row.interval_s), waiting_since: null });
			log.info("bot reflected", { bot: row.id, observations: collected.observations.length, ...counts, ignored: reflection.ignored });
		} catch (error) {
			if (signal.aborted) {
				// Paused, deleted or the gateway stopping: not a failure, and nothing was applied.
				this.store.endCycle(cycleId, "cancelled", "Stopped before it finished.", undefined, collected.observations.length, chats);
				return;
			}
			fail(error instanceof Error && error.name === "TimeoutError" ? "The model took too long to answer." : "The model request failed.");
		}
	}
}
