// Persistent bots (docs/PERSISTENT-BOTS.md): standing assistants made from a profile. A bot has two conversations,
// both run by Pi Durable: its one ongoing chat with the owner (a session of kind `bot`), and its background looks (kind
// `bot-work`), which start from a fresh context each time and never show in the chat. This file owns their settings, the
// heartbeat that starts looks, and how a look reaches the owner. Tools are src/bots/tools.ts, prompts src/bots/prompts.ts.
//
// Guarantees and limits:
// - A bot reads and keeps its own list; it cannot act. The guard refuses it every tool but its own (`refuse`).
// - No model call without news. A look runs at most once per occurrence (bot_cycles.occurrence is unique) and one at a
//   time per bot. A gateway that stops mid-look continues it at the next start, like any Durable run.
// - A look's changes to the list apply as it makes them; its cursors move only when it finishes, so an unfinished look's
//   news is new again.
// - The daily token budget is checked before a look and at each of its steps: one that runs out is told to finish.
// - Provider error text can carry private text: only a fixed category is stored or logged.
import type { Models } from "@earendil-works/pi-ai";
import { splitModel } from "../config.ts";
import type { ChatAccess, ChatIndex } from "../core/chat-index.ts";
import type { Hub, SessionEvent } from "../core/events.ts";
import { OAUTH_FAILURE } from "../core/logins.ts";
import type { Profile, Profiles } from "../core/profiles.ts";
import type { SessionRow, Sessions } from "../core/sessions.ts";
import type { AgentChange, Engine } from "../engine/engine.ts";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { logger, redact } from "../log.ts";
import type { AppDb } from "../store/db.ts";
import { identityPrompt, lookPrompt, statePrompt, tellMessage } from "./prompts.ts";
import { type BotSource, ChatSource, type News } from "./sources.ts";
import {
	type Appearance,
	type BotRow,
	type BotState,
	BotStore,
	type CycleRow,
	EYES,
	type OpportunityRow,
	type OwnerChange,
	OpportunityError,
	parseAppearance,
	parseSources,
	type SourceConfig,
	type Usage,
} from "./store.ts";
import { botToolNames } from "./tools.ts";

const log = logger("bots");

export const LIMITS = {
	minIntervalS: 5 * 60,
	maxIntervalS: 7 * 86400,
	defaultIntervalS: 3600,
	/** A guard against a bot that runs away, not a ration: a heavy look takes about 100,000 tokens, and there are 24 a day.
	 * On a subscription that costs nothing more, so the default leaves room for all of them; a key is billed by the token. */
	defaultDailyTokens: { subscription: 5_000_000, key: 1_000_000 },
	minDailyTokens: 10_000,
	maxDailyTokens: 20_000_000,
	/** A due look waits this long at most for running chats to finish. */
	foregroundWaitS: 15 * 60,
	/** Only for a look that hangs: it must not hold up the other bots for good. */
	lookMs: 60 * 60_000,
	/** Tool calls in one look before it is told to finish. */
	steps: 80,
	/** Looks running at once on this gateway. */
	concurrent: 1,
	/** Times a day a bot may write to the owner first, and how soon it may raise the same thing again. */
	tellsPerDay: 4,
	retellS: 20 * 3600,
	/** Messages from the end of its chat a look is shown. */
	thread: 12,
	/** After this many failures in a row the bot shows its error. */
	errorAfter: 3,
	/** When there was more news than one look lists, the next one comes this soon. */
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
	/** It may write to the owner first, in its chat. */
	reachOut?: boolean;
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
	/** Its ongoing chat, once there is one. */
	chatId: string | null;
	/** Times it wrote first since the owner last had its chat open. */
	unread: number;
};

export type BotsDeps = {
	db: AppDb;
	profiles: Profiles;
	sessions: () => Sessions;
	engine: Engine;
	chatIndex: ChatIndex;
	/** Every tool a bot can have (src/bots/tools.ts). */
	tools: readonly ToolRegistration[];
	models: Models;
	hub: Hub;
	timezone: string;
	modelExists: (ref: string) => boolean;
	/** Whether a provider is used through a sign-in (a subscription) rather than a key. */
	usesSignIn: (provider: string) => boolean;
	/** How often due bots are looked for (tests drive `tick()` themselves). */
	tickMs?: number;
	now?: () => number;
};

type Running = { controller: AbortController; done: Promise<void>; phase: "observing" | "reflecting"; cycleId?: number };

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

export class Bots {
	readonly store: BotStore;
	private readonly d: BotsDeps;
	private readonly sources: BotSource[];
	private readonly chats: ChatSource;
	private readonly opening = new Map<string, Promise<SessionRow>>();
	private readonly running = new Map<string, Running>();
	private timer: NodeJS.Timeout | undefined;
	private ticking = false;
	private stopped = false;

	constructor(deps: BotsDeps) {
		this.d = deps;
		this.store = new BotStore(deps.db);
		this.chats = new ChatSource(() => deps.chatIndex, deps.sessions, deps.profiles);
		this.sources = [this.chats];
	}

	private now(): number {
		return this.d.now?.() ?? Date.now() / 1000;
	}

	changed(botId: string, deleted = false): void {
		this.d.hub.publishGlobal({ type: "bot.changed", botId, ...(deleted ? { deleted } : {}) });
	}

	// ── Lifecycle ───────────────────────────────────────────────────────────────────────────

	start(): void {
		for (const c of this.store.runningCycles()) this.recover(c);
		for (const bot of this.store.list()) void this.ensureChat(bot.id).catch((error) => log.warn("could not open a bot's chat", { bot: bot.id, error: String(error) }));
		if (this.d.tickMs !== 0) {
			this.timer = setInterval(() => void this.tick(), this.d.tickMs ?? 30_000);
			this.timer.unref();
		}
	}

	/** Looks going on are left to Durable, which continues them at the next start. */
	stop(): void {
		this.stopped = true;
		if (this.timer) clearInterval(this.timer);
	}

	/** Resolves when no look is running (tests). */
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
		const model = this.checkModel(input.model) ?? null;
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
			model,
			interval_s: this.interval(input.intervalMinutes) ?? LIMITS.defaultIntervalS,
			enabled: input.enabled === false ? 0 : 1,
			sources: JSON.stringify(input.sources ? this.checkSources(input.sources) : [{ kind: "chats", profiles: [profile.name] }]),
			daily_tokens: this.budget(input.dailyTokens) ?? LIMITS.defaultDailyTokens[this.d.usesSignIn(model ? splitModel(model).provider : profile.model.provider) ? "subscription" : "key"],
			appearance: JSON.stringify(this.appearance(input.appearance, { hue, shape: (seed >>> 8) % 4, eyes: EYES[(seed >>> 16) % EYES.length]! })),
			notes: "",
			// Its first look is at once.
			next_run_at: at,
			waiting_since: null,
			last_cycle_at: null,
			last_checked_at: null,
			failures: 0,
			last_error: "",
			chat_session: null,
			work_session: null,
			reach_out: input.reachOut === false ? 0 : 1,
			chat_seen_at: null,
			created_at: at,
			updated_at: at,
		};
		this.store.insert(row);
		if (!row.reach_out) this.store.update(id, { reach_out: 0 });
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
		if (input.reachOut !== undefined) fields.reach_out = input.reachOut ? 1 : 0;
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
			} else this.abortLook(id);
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
		for (const sid of [row.chat_session, row.work_session]) {
			if (!sid) continue;
			if (fields.profile) this.d.db.run("UPDATE sessions SET profile = ? WHERE id = ?", fields.profile, sid);
			if (fields.name) this.d.db.run("UPDATE sessions SET title = ? WHERE id = ?", fields.name, sid);
		}
		const settingKeys = Object.keys(fields).filter((k) => !["enabled", "next_run_at", "failures", "last_error", "updated_at"].includes(k));
		if (settingKeys.length) this.store.activity(id, "settings", "Settings changed.");
		this.changed(id);
		return this.view(id);
	}

	private abortLook(id: string): void {
		this.running.get(id)?.controller.abort();
	}

	async remove(id: string): Promise<void> {
		const row = this.require(id);
		const r = this.running.get(id);
		if (r) {
			r.controller.abort();
			await r.done;
		}
		for (const sid of [row.chat_session, row.work_session]) if (sid) await this.d.sessions().delete(sid);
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
			statusText = run.phase === "observing" ? "Checking what is new." : "Looking through your chats.";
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
			chatId: row.chat_session && this.liveSession(row.chat_session) ? row.chat_session : null,
			unread: this.store.toldSince(id, row.chat_seen_at ?? 0),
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

	// ── Conversations ───────────────────────────────────────────────────────────────────────

	private liveSession(id: string | null): SessionRow | undefined {
		const row = id ? this.d.sessions().get(id) : undefined;
		return row && !row.deleted ? row : undefined;
	}

	/** How a bot's conversation runs: its own model or its profile's, the profile's thinking level, and only its tools. */
	agent(session: SessionRow): AgentChange | undefined {
		const bot = session.bot_id ? this.store.get(session.bot_id) : undefined;
		const profile = bot && this.d.profiles.get(bot.profile);
		if (!bot || !profile) return undefined;
		const names = botToolNames(session.kind === "bot-work" ? "work" : "chat", bot.reach_out === 1);
		return { model: bot.model ? splitModel(bot.model) : profile.model, thinkingLevel: profile.thinking as AgentChange["thinkingLevel"], cwd: undefined, tools: this.d.tools.filter((t) => names.includes(t.name)) };
	}

	private async open(id: string, kind: "bot" | "bot-work"): Promise<SessionRow> {
		const bot = this.require(id);
		const column = kind === "bot" ? "chat_session" : "work_session";
		const existing = this.liveSession(bot[column]);
		if (existing) return existing;
		const row = await this.d.sessions().createForBot(bot.profile, { kind, botId: id, title: bot.name });
		this.store.update(id, { [column]: row.id });
		return row;
	}

	/** The bot's one ongoing chat, made when there is none (or when the owner deleted it to start over). */
	ensureChat(id: string): Promise<SessionRow> {
		const going = this.opening.get(id);
		if (going) return going;
		const p = this.open(id, "bot").finally(() => this.opening.delete(id));
		this.opening.set(id, p);
		return p;
	}

	/** The owner has the bot's chat open: what it wrote is seen. */
	seen(id: string): BotView {
		const row = this.require(id);
		const unread = this.store.toldSince(id, row.chat_seen_at ?? 0) > 0;
		this.store.update(id, { chat_seen_at: this.now() });
		if (unread) this.changed(id);
		return this.view(id);
	}

	/** The end of the bot's chat with the owner, oldest first. */
	async thread(bot: BotRow, limit: number): Promise<{ from: string; at: number; text: string }[]> {
		const chat = this.liveSession(bot.chat_session);
		if (!chat) return [];
		const { turns } = await this.d.sessions().turns(chat.id);
		const out: { from: string; at: number; text: string }[] = [];
		for (const t of turns) {
			const said = t.user && !t.user.from ? t.user.content.map((b) => (b.type === "text" ? b.text : `(sent ${b.attachment.name})`)).join("\n").trim() : "";
			if (said) out.push({ from: "owner", at: t.user!.at / 1000, text: said });
			const answer = t.items.flatMap((i) => (i.type === "text" ? [i.text] : i.type === "card" ? [`(card: ${i.caption})`] : [])).join("\n").trim();
			if (answer) out.push({ from: "you", at: t.startedAt / 1000, text: answer });
		}
		return out.slice(-limit);
	}

	identity(session: SessionRow, today: string): string | undefined {
		const bot = session.bot_id ? this.store.get(session.bot_id) : undefined;
		return bot && identityPrompt(bot, session.kind === "bot-work" ? "work" : "chat", { today, timezone: this.d.timezone, reachOut: bot.reach_out === 1 });
	}

	statePrompt(session: SessionRow): string | undefined {
		const bot = session.bot_id ? this.store.get(session.bot_id) : undefined;
		const profile = bot && this.d.profiles.get(bot.profile);
		if (!bot || !profile) return undefined;
		return statePrompt({ bot, profile, open: this.store.opportunities(bot.id, "open", 60), closed: this.store.recentlyClosed(bot.id), told: this.store.told(bot.id), timezone: this.d.timezone });
	}

	// ── What a bot may do ───────────────────────────────────────────────────────────────────

	/** Why a bot may not make a call, or undefined when it may: only its own tools, and a look only within its budget. */
	async refuse(session: SessionRow, tool: string): Promise<string | undefined> {
		const bot = session.bot_id ? this.store.get(session.bot_id) : undefined;
		if (!bot) return "this bot was deleted";
		const work = session.kind === "bot-work";
		if (!botToolNames(work ? "work" : "chat", bot.reach_out === 1).includes(tool)) return `${tool} is not one of your tools: a bot only reads and keeps its own list`;
		if (!work) return undefined;
		const cycle = this.store.runningCycle(bot.id);
		if (!cycle) return "this look is over; reply with one sentence";
		const steps = this.store.step(cycle.id, await this.used(cycle, session.id));
		// Saving its notes is always allowed, so a look that must stop leaves itself what it learned.
		if (tool === "save_notes") return undefined;
		if (steps > LIMITS.steps) return `you made ${LIMITS.steps} calls in this look, which is the most; save your notes if they changed, and finish`;
		if (this.store.tokensSince(bot.id, this.now() - DAY).tokens >= bot.daily_tokens) return "today's token budget is used up; save your notes if they changed, and finish";
		return undefined;
	}

	/** The chats a bot may read. */
	chatAccess(bot: BotRow): ChatAccess {
		const cfg = parseSources(bot).find((s) => s.kind === "chats");
		return cfg ? this.chats.access(cfg) : { profiles: [], bots: true };
	}

	/** What a ref names, in any of the bot's sources. */
	resolve(bot: BotRow, ref: string) {
		for (const cfg of parseSources(bot)) {
			const found = this.sources.find((s) => s.kind === cfg.kind)?.resolve(cfg, ref);
			if (found) return found;
		}
		return undefined;
	}

	/** The profiles a bot can offer to hand something to: its own and those whose chats it reads, on this machine. */
	handoffProfiles(bot: BotRow): Profile[] {
		return [...new Set([bot.profile, ...this.chatAccess(bot).profiles])].map((n) => this.d.profiles.get(n)).filter((p): p is Profile => p !== undefined && !p.remote && !p.isPeer);
	}

	/**
	 * A look wants to tell the owner something: the bot's chat gets it as a note, and the bot answers there in its own
	 * words, with the chat's context. That reply is what the owner sees and is notified of (src/notify/push.ts).
	 */
	async tell(bot: BotRow, cycleId: number, note: string, ids: readonly string[]): Promise<void> {
		const at = this.now();
		if (!bot.reach_out) throw new OpportunityError("the owner does not want you to write first; keep it on your list");
		if (this.store.toldSince(bot.id, at - DAY) >= LIMITS.tellsPerDay) throw new OpportunityError(`you wrote to the owner ${LIMITS.tellsPerDay} times in the last day, which is the most; keep it on your list`);
		for (const id of ids) {
			const o = this.store.opportunity(bot.id, id);
			if (!o) throw new OpportunityError(`no opportunity ${id} on your list`);
			if (o.told_at !== null && at - o.told_at < LIMITS.retellS) throw new OpportunityError(`you told them about "${o.title}" less than a day ago; leave it`);
		}
		const chat = await this.ensureChat(bot.id);
		if (!this.store.tell(bot.id, cycleId, note, ids)) throw new OpportunityError("you already wrote to the owner in this look");
		const about = ids.length ? `\n\n(On your list: ${ids.join(", ")})` : "";
		const header = tellMessage();
		await this.d.sessions().submit(chat.id, `${header}${note}${about}`, { requestId: `bot-tell:${bot.id}:${cycleId}`, from: { from: { kind: "bot", bot: bot.id }, header } });
		this.changed(bot.id);
	}

	// ── A look ──────────────────────────────────────────────────────────────────────────────

	private track(id: string, entry: Running, work: Promise<void>): void {
		this.running.set(id, entry);
		entry.done = work
			.catch((error) => {
				if (!this.stopped) log.warn("a bot's look failed unexpectedly", { bot: id, error: error instanceof Error ? error.message : String(error) });
			})
			.finally(() => {
				this.running.delete(id);
				if (!this.stopped && this.store.get(id)) this.changed(id);
			});
		this.changed(id);
	}

	private begin(row: BotRow, trigger: "schedule" | "manual"): void {
		const entry: Running = { controller: new AbortController(), phase: "observing", done: Promise.resolve() };
		this.track(row.id, entry, this.look(row, trigger, entry));
	}

	/** A look going on when the gateway stopped: Durable carries it on, and it is followed again. */
	private recover(c: CycleRow): void {
		const bot = this.store.get(c.bot_id);
		const work = bot && this.liveSession(bot.work_session);
		if (!bot || !work || c.submission_id === null) {
			this.store.endCycle(c.id, "interrupted", { error: "The gateway stopped as this look began." });
			return;
		}
		const entry: Running = { controller: new AbortController(), phase: "reflecting", done: Promise.resolve(), cycleId: c.id };
		if (!bot.enabled) entry.controller.abort();
		this.track(bot.id, entry, this.follow(bot, c.id, work, c.submission_id, entry, false));
	}

	private async news(row: BotRow): Promise<News> {
		const all: News = { items: [], advance: [], more: false };
		for (const cfg of parseSources(row)) {
			const source = this.sources.find((s) => s.kind === cfg.kind);
			if (!source) continue;
			const got = await source.news(row, cfg, this.store.cursors(row.id, source.kind));
			all.items.push(...got.items);
			all.advance.push(...got.advance);
			all.more ||= got.more;
		}
		return all;
	}

	/** A conversation's tokens and cost so far (cache reads are in the cost, not the tokens). */
	private async spent(sessionId: string): Promise<Usage> {
		const s = await this.d.sessions().spend(sessionId);
		return { input: s.input + s.cacheWrite, output: s.output, cost: s.costUsd };
	}

	private async used(c: CycleRow, sessionId: string): Promise<Usage> {
		const total = await this.spent(sessionId);
		const before = JSON.parse(c.usage_before || '{"input":0,"output":0,"cost":0}') as Usage;
		return { input: Math.max(0, total.input - before.input), output: Math.max(0, total.output - before.output), cost: Math.max(0, total.cost - before.cost) };
	}

	private async look(row: BotRow, trigger: "schedule" | "manual", run: Running): Promise<void> {
		const start = this.now();
		const news = await this.news(row);
		const due = this.store.dueReviews(row.id, start);
		if (run.controller.signal.aborted || this.stopped) return;
		// Nothing new, nothing to review and nothing marked: no model call, no cycle row.
		if (news.items.length === 0 && due.length === 0 && this.store.newMarks(row.id).length === 0) {
			this.store.advance(row.id, news.advance);
			this.store.update(row.id, { last_checked_at: this.now(), next_run_at: this.now() + row.interval_s, waiting_since: null });
			return;
		}
		const profile = this.d.profiles.get(row.profile)!;
		const ref = row.model ?? `${profile.model.provider}/${profile.model.modelId}`;
		const { sessions, engine } = { sessions: this.d.sessions(), engine: this.d.engine };
		const work = await this.open(row.id, "bot-work");
		const occurrence = trigger === "schedule" ? `${row.id}:${row.next_run_at}` : `${row.id}:manual:${Date.now()}`;
		const cycleId = this.store.startCycle({ botId: row.id, occurrence, trigger, model: ref, news: news.items.length, cursors: news.advance, usageBefore: await this.spent(work.id) });
		if (cycleId === undefined) {
			this.store.update(row.id, { next_run_at: this.now() + row.interval_s, waiting_since: null });
			return;
		}
		run.cycleId = cycleId;
		run.phase = "reflecting";
		this.changed(row.id);
		try {
			if (!this.d.modelExists(ref)) return this.failed(row, cycleId, `The model ${ref} is not available on this machine.`);
			await sessions.followProfile(work.id);
			await sessions.live(work.id);
			await engine.reset(work.conversation_id);
			const thread = await this.thread(row, LIMITS.thread);
			const prompt = lookPrompt({ news: news.items, more: news.more, due, marks: this.store.newMarks(row.id), thread, now: start, timezone: this.d.timezone, reachOut: row.reach_out === 1 });
			const sub = await engine.submit(work.conversation_id, redact(prompt), { requestId: `bot:${occurrence}`, whenBusy: "followUp", from: { from: { kind: "bot", bot: row.id }, header: "" } });
			this.store.submitted(cycleId, sub.submissionId);
			await this.follow(row, cycleId, work, sub.submissionId, run, news.more);
		} catch (error) {
			if (this.stopped) return;
			this.failed(row, cycleId, this.category(error instanceof Error ? error.message : "", ref));
		}
	}

	/** Waits for a look's run and records how it ended. */
	private async follow(row: BotRow, cycleId: number, work: SessionRow, submissionId: number, run: Running, more: boolean): Promise<void> {
		const { sessions, engine } = { sessions: this.d.sessions(), engine: this.d.engine };
		const ref = this.store.cycle(cycleId)?.model ?? "";
		let error = "";
		await sessions.live(work.id);
		const off = this.d.hub.subscribe(work.id, (_sid, e: SessionEvent) => {
			if (e.type === "run.finished" && e.error) error = e.error;
		});
		let hung = false;
		const abort = () => void engine.abort(work.conversation_id).catch((e: unknown) => log.warn("could not stop a look", { bot: row.id, error: String(e) }));
		const timer = setTimeout(() => ((hung = true), abort()), LIMITS.lookMs);
		timer.unref();
		run.controller.signal.addEventListener("abort", abort, { once: true });
		if (run.controller.signal.aborted) abort();
		try {
			const end = await engine.waitSubmission(submissionId);
			if (this.stopped) return;
			const cycle = this.store.cycle(cycleId);
			if (!cycle) return;
			const usage = await this.used(cycle, work.id);
			if (end.type === "input" && end.status === "done") {
				const summary = redact(await engine.answerText(work.conversation_id, end.answer as number)).replace(/\s+/g, " ").trim();
				this.store.endCycle(cycleId, "ok", { summary: summary.length > 500 ? `${summary.slice(0, 499)}…` : summary, usage });
				const at = this.now();
				this.store.update(row.id, { last_cycle_at: at, last_checked_at: at, failures: 0, last_error: "", next_run_at: at + (more ? LIMITS.moreS : (this.store.get(row.id)?.interval_s ?? row.interval_s)), waiting_since: null });
				const c = this.store.cycle(cycleId);
				log.info("a bot looked", { bot: row.id, chats: c?.chats, steps: c?.steps, created: c?.created, updated: c?.updated, closed: c?.closed });
				return;
			}
			const detail = end.status === "unanswered" ? (typeof end.detail === "string" ? end.detail : "") : "";
			if (hung) this.failed(row, cycleId, "The model took too long to answer.", usage);
			else if (run.controller.signal.aborted || (end.status === "unanswered" && end.reason === "aborted")) {
				// Paused, deleted or stopped by hand: not a failure. What it changed so far stays; its news is new again.
				this.store.endCycle(cycleId, "cancelled", { error: "Stopped before it finished.", usage });
				this.store.update(row.id, { next_run_at: this.now() + row.interval_s, waiting_since: null });
			} else this.failed(row, cycleId, this.category(`${error} ${detail}`, ref), usage);
		} finally {
			clearTimeout(timer);
			off();
		}
	}

	private category(message: string, ref: string): string {
		if (OAUTH_FAILURE.test(message.trim())) return `The model ${ref} needs signing in again.`;
		return "The model request failed.";
	}

	private failed(row: BotRow, cycleId: number, category: string, usage?: Usage): void {
		const failures = (this.store.get(row.id)?.failures ?? 0) + 1;
		this.store.endCycle(cycleId, "failed", { error: category, usage });
		this.store.update(row.id, { failures, last_error: category, last_checked_at: this.now(), next_run_at: this.now() + backoffS(failures), waiting_since: null });
		this.store.activity(row.id, "error", category, null, cycleId);
		log.warn("a bot's look failed", { bot: row.id, reason: category, failures });
	}
}
