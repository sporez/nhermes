// Persistent bots (docs/PERSISTENT-BOTS.md): standing assistants made from a profile. A bot has two conversations,
// both run by Pi Durable: its one ongoing chat with the owner (a session of kind `bot`), and its background looks (kind
// `bot-work`), which start from a fresh context each time and never show in the chat. This file owns the
// heartbeat that starts looks, and how a look reaches the owner. Settings are checked in src/bots/settings.ts, tools are
// src/bots/tools.ts, prompts src/bots/prompts.ts.
//
// Guarantees and limits:
// - A bot has its own few tools, and those the owner turned on for it; what it may change, and where, is decided in
//   src/bots/access.ts and asked at every call (`refuse`). Unless the owner says otherwise it only reads.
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
import { botOwner, type MemoryStore } from "../memory/memory.ts";
import type { AppDb } from "../store/db.ts";
import { BotError, type BotInput, BotSettings, distinctHue, LIMITS } from "./settings.ts";
import { identityPrompt, lookPrompt, statePrompt, TELL_HEADER, TELLING, tellMessage } from "./prompts.ts";
import type { BotAccess, Where } from "./access.ts";
import { lookupOf, LOOKS, repeated } from "./looks.ts";
import type { BotServers, ServerView } from "./servers.ts";
import { type BotSource, ChatSource, chatRef, type News, parseChatRef } from "./sources.ts";
import {
	type Appearance,
	type BotRow,
	type BotState,
	BotStore,
	type CycleRow,
	EYES,
	KEEP_CYCLES,
	type OpportunityRow,
	type OwnerChange,
	type LookAhead,
	OpportunityError,
	parseAhead,
	type BuiltinGrant,
	parseAppearance,
	parseBuiltin,
	parseList,
	parseServers,
	parseSources,
	type SourceConfig,
	type Usage,
} from "./store.ts";
import { BOT_TOOLS, botToolNames, NOTE_TOOLS } from "./tools.ts";

const log = logger("bots");

/** A bot as clients see it: its row and what is worked out from it. */
export type BotView = {
	row: BotRow;
	state: BotState;
	statusText: string;
	/** The soonest look it set itself, and why. */
	ahead: LookAhead | null;
	openOpportunities: number;
	lastActivityAt: number | null;
	effectiveModel: string | null;
	usage24h: { input: number; output: number; cost: number; cycles: number };
	sources: SourceConfig[];
	servers: ServerView[];
	builtin: BuiltinGrant[];
	appearance: Appearance;
	/** Its ongoing chat, once there is one, and whether it is answering there now. */
	chatId: string | null;
	replying: boolean;
	/** Times it wrote first since the owner last had its chat open. */
	unread: number;
};

export type BotsDeps = {
	db: AppDb;
	profiles: Profiles;
	sessions: () => Sessions;
	engine: Engine;
	chatIndex: ChatIndex;
	/** Every tool of its own a bot can have (src/bots/tools.ts), and those its chat has like any chat (wake_me, ask, show). */
	tools: readonly ToolRegistration[];
	chatTools: readonly ToolRegistration[];
	/** The MCP servers it can be given, and what it may do with them and with the gateway's own tools. */
	servers: BotServers;
	access: BotAccess;
	memory: MemoryStore;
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

export class Bots {
	readonly store: BotStore;
	private readonly d: BotsDeps;
	private readonly settings: BotSettings;
	readonly servers: BotServers;
	readonly access: BotAccess;
	private readonly sources: BotSource[];
	private readonly chats: ChatSource;
	private readonly opening = new Map<string, Promise<SessionRow>>();
	private readonly running = new Map<string, Running>();
	private timer: NodeJS.Timeout | undefined;
	private ticking = false;
	private stopped = false;
	private readonly unfollow: () => void;

	constructor(deps: BotsDeps) {
		this.d = deps;
		this.store = new BotStore(deps.db);
		this.servers = deps.servers;
		this.access = deps.access;
		this.settings = new BotSettings(deps.profiles, deps.modelExists);
		this.chats = new ChatSource(() => deps.chatIndex, deps.sessions, deps.profiles);
		this.sources = [this.chats];
		// Clients show a bot at work wherever they show it, also while its chat is closed.
		this.unfollow = deps.hub.subscribeAll((sessionId, e) => {
			if (e.type !== "run.started" && e.type !== "run.finished") return;
			const row = deps.sessions().get(sessionId);
			if (row?.kind === "bot" && row.bot_id && this.store.get(row.bot_id)) this.changed(row.bot_id);
		});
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
		this.unfollow();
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

	create(input: BotInput): BotView {
		const profile = this.settings.localProfile(this.settings.text(input.profile, "profileId", 80, true)!);
		const name = this.settings.text(input.name, "name", LIMITS.name, true)!;
		const model = this.settings.checkModel(input.model) ?? null;
		const at = this.now();
		const id = this.store.newId(name);
		// A look of its own: the hue farthest from the other bots' (ties broken by the id), and a shape and eyes drawn
		// from other bits of the id, so two bots rarely look alike.
		const seed = [...id].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);
		const hue = distinctHue(this.store.list().map((r) => parseAppearance(r).hue), seed);
		const row: BotRow = {
			id,
			name,
			role: this.settings.text(input.role, "role", LIMITS.role) ?? "",
			focus: this.settings.text(input.focus, "focus", LIMITS.focus) ?? "",
			profile: profile.name,
			model,
			interval_s: this.settings.interval(input.intervalMinutes) ?? LIMITS.defaultIntervalS,
			enabled: input.enabled === false ? 0 : 1,
			sources: JSON.stringify(input.sources ? this.settings.checkSources(input.sources) : [{ kind: "chats", profiles: [profile.name] }]),
			daily_tokens: this.settings.budget(input.dailyTokens) ?? LIMITS.defaultDailyTokens[this.d.usesSignIn(model ? splitModel(model).provider : profile.model.provider) ? "subscription" : "key"],
			appearance: JSON.stringify(this.settings.appearance(input.appearance, { hue, shape: (seed >>> 8) % 4, eyes: EYES[(seed >>> 16) % EYES.length]! })),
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
			mcp: JSON.stringify(input.servers ?? []),
			ahead: "[]",
			can_write: input.canWrite ? 1 : 0,
			background_write: input.backgroundWrite ? 1 : 0,
			builtin: JSON.stringify(input.builtin ?? []),
			wake_limit: this.settings.wakes(input.wakeLimit) ?? LIMITS.wakes,
			keys: "[]",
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
		const name = this.settings.text(input.name, "name", LIMITS.name);
		if (name !== undefined) {
			if (!name) throw new BotError("invalid", "name cannot be empty.");
			fields.name = name;
		}
		if (input.role !== undefined) fields.role = this.settings.text(input.role, "role", LIMITS.role);
		if (input.focus !== undefined) fields.focus = this.settings.text(input.focus, "focus", LIMITS.focus);
		if (input.profile !== undefined) fields.profile = this.settings.localProfile(input.profile).name;
		if (input.model !== undefined) fields.model = this.settings.checkModel(input.model) ?? null;
		if (input.sources !== undefined) fields.sources = JSON.stringify(this.settings.checkSources(input.sources));
		if (input.dailyTokens !== undefined) fields.daily_tokens = this.settings.budget(input.dailyTokens);
		if (input.appearance !== undefined) fields.appearance = JSON.stringify(this.settings.appearance(input.appearance, parseAppearance(row)));
		if (input.servers !== undefined) fields.mcp = JSON.stringify(input.servers);
		if (input.reachOut !== undefined) fields.reach_out = input.reachOut ? 1 : 0;
		if (input.builtin !== undefined) fields.builtin = JSON.stringify(input.builtin);
		if (input.canWrite !== undefined) fields.can_write = input.canWrite ? 1 : 0;
		if (input.backgroundWrite !== undefined) fields.background_write = input.backgroundWrite ? 1 : 0;
		if (input.wakeLimit !== undefined) fields.wake_limit = this.settings.wakes(input.wakeLimit);
		const interval = this.settings.interval(input.intervalMinutes);
		const at = this.now();
		if (interval !== undefined) {
			fields.interval_s = interval;
			fields.next_run_at = Math.min(row.next_run_at ?? at, (row.last_checked_at ?? at) + interval);
		}
		// Something new to look into: at once, as when it was made.
		if (input.servers?.some((g) => !parseServers(row).some((h) => h.name === g.name))) fields.next_run_at = at;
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

	/** Every bot, with the keys it was given (src/core/profile-keys.ts, which decides who may have one). */
	withKeys(): { id: string; keys: string[] }[] {
		return this.store.list().map((b) => ({ id: b.id, keys: parseList(b.keys) }));
	}

	setKeys(id: string, keys: string[]): void {
		this.require(id);
		this.store.update(id, { keys: JSON.stringify(keys), updated_at: this.now() });
		this.store.activity(id, "settings", "Settings changed.");
		this.changed(id);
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
		// Its own memory goes with it. What it saved for its profile stays there.
		this.d.memory.clear(botOwner(id));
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
			else {
				const [first] = parseAhead(row);
				if (first && first.at <= row.next_run_at) statusText = `Next look at ${this.hhmm(first.at)}: ${first.reason}`;
				else statusText = `Next look at ${this.hhmm(row.next_run_at)}.`;
			}
		}
		const p = this.d.profiles.get(row.profile);
		return {
			row,
			state,
			statusText,
			ahead: parseAhead(row)[0] ?? null,
			openOpportunities: this.store.openCount(id),
			lastActivityAt: this.store.lastActivityAt(id),
			effectiveModel: row.model ?? (p ? `${p.model.provider}/${p.model.modelId}` : null),
			usage24h: this.store.usageSince(id, at - DAY),
			sources: parseSources(row),
			servers: this.servers.view(row),
			builtin: parseBuiltin(row),
			appearance: parseAppearance(row),
			chatId: row.chat_session && this.liveSession(row.chat_session) ? row.chat_session : null,
			replying: row.chat_session !== null && this.d.sessions().isRunning(row.chat_session),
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

	/** How a bot's conversation runs: its own model or its profile's, the profile's thinking level, its own tools and those turned on for it. */
	agent(session: SessionRow): AgentChange | undefined {
		const bot = session.bot_id ? this.store.get(session.bot_id) : undefined;
		const profile = bot && this.d.profiles.get(bot.profile);
		if (!bot || !profile) return undefined;
		const names = botToolNames(session.kind === "bot-work" ? "work" : "chat", bot);
		const where: Where = session.kind === "bot-work" ? "look" : "chat";
		const tools = [...this.d.tools.filter((t) => names.includes(t.name)), ...(where === "chat" ? this.d.chatTools : []), ...this.access.tools(bot, where)];
		return { model: bot.model ? splitModel(bot.model) : profile.model, thinkingLevel: profile.thinking as AgentChange["thinkingLevel"], cwd: undefined, tools: [...new Map(tools.map((t) => [t.name, t])).values()] };
	}

	/**
	 * A bot as a profile, for its conversations: the profile it was made from, under its own name and role, with the tool
	 * groups turned on for it and the keys given to it (never its profile's), and in Smart mode unless the owner chose another
	 * for its chat. Whatever asks which profile a conversation runs as (tools, approvals, Jev) needs to know nothing of bots.
	 */
	asProfile(session: SessionRow, profile: Profile): Profile {
		const bot = session.bot_id ? this.store.get(session.bot_id) : undefined;
		if (!bot) return profile;
		const job = [bot.role, bot.focus].filter(Boolean).join(". ");
		return { ...profile, displayName: bot.name, description: job.length > 1000 ? `${job.slice(0, 999)}…` : job, toolGroups: this.access.groupNames(bot), approvals: { mode: "smart" }, config: { ...profile.config, secrets: parseList(bot.keys) } };
	}

	/** The same with only the gateway's own tool groups, for what its prompt says about them; undefined when it has none. */
	withBuiltin(session: SessionRow, profile: Profile): Profile | undefined {
		const bot = session.bot_id ? this.store.get(session.bot_id) : undefined;
		const toolGroups = bot ? this.access.groupNames(bot, true) : [];
		return toolGroups.length ? { ...profile, toolGroups } : undefined;
	}

	/** Whether it may save memories from this conversation. */
	saves(session: SessionRow): boolean {
		const bot = session.bot_id ? this.store.get(session.bot_id) : undefined;
		return bot !== undefined && this.access.writable(bot, session.kind === "bot-work" ? "look" : "chat").includes("memory");
	}

	/** The bot's chat with the owner, where what its looks need answered is asked too. */
	chatOf(session: SessionRow): string | undefined {
		return session.bot_id ? (this.liveSession(this.store.get(session.bot_id)?.chat_session ?? null)?.id) : undefined;
	}

	/** How often in a row its chat may be woken. */
	wakeLimit(session: SessionRow): number | undefined {
		return session.bot_id ? this.store.get(session.bot_id)?.wake_limit : undefined;
	}

	/** Until when (ms) a card from a look waits: the look must still have time to end by itself. */
	lookDeadline(session: SessionRow): number | undefined {
		const cycle = session.kind === "bot-work" && session.bot_id ? this.store.runningCycle(session.bot_id) : undefined;
		return cycle && cycle.started_at * 1000 + LIMITS.lookMs * 0.75;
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
		const out: { from: string; at: number; text: string }[] = [];
		let cursor: string | undefined;
		do {
			const page = await this.d.sessions().turnsPage(chat.id, cursor, Math.max(16, limit));
			if (!page) break;
			const older: typeof out = [];
			for (const t of page.turns) {
				const said = t.user && !t.user.from ? t.user.content.map((b) => (b.type === "text" ? b.text : `(sent ${b.attachment.name})`)).join("\n").trim() : "";
				if (said) older.push({ from: "owner", at: t.user!.at / 1000, text: said });
				const answer = t.items.flatMap((i) => (i.type === "text" ? [i.text] : i.type === "card" ? [`(card: ${i.caption})`] : [])).join("\n").trim();
				if (answer) older.push({ from: "you", at: t.startedAt / 1000, text: answer });
			}
			out.unshift(...older);
			cursor = page.nextCursor ?? undefined;
		} while (cursor && out.length < limit);
		return out.slice(-limit);
	}

	identity(session: SessionRow, today: string): string | undefined {
		const bot = session.bot_id ? this.store.get(session.bot_id) : undefined;
		if (!bot) return undefined;
		const kind = session.kind === "bot-work" ? "work" : "chat";
		const writes = this.access.writable(bot, kind === "work" ? "look" : "chat").length > 0;
		return identityPrompt(bot, kind, { today, timezone: this.d.timezone, reachOut: bot.reach_out === 1, writes, writesInChat: this.access.writable(bot, "chat").length > 0 });
	}

	/** Whether the bot's chat is on the turn that writes to the owner first: its latest message is the look's. */
	private async telling(session: SessionRow): Promise<boolean> {
		if (session.kind !== "bot") return false;
		for await (const e of this.d.sessions().newestEntries(session.conversation_id)) {
			const m = e.model?.[0] as { role?: string; content?: string | { type: string; text?: string }[] } | undefined;
			if (m?.role !== "user") continue;
			return (typeof m.content === "string" ? m.content : (m.content?.[0]?.text ?? "")).startsWith(TELL_HEADER);
		}
		return false;
	}

	async statePrompt(session: SessionRow): Promise<string | undefined> {
		if (await this.telling(session)) return TELLING;
		const bot = session.bot_id ? this.store.get(session.bot_id) : undefined;
		const profile = bot && this.d.profiles.get(bot.profile);
		if (!bot || !profile) return undefined;
		const where: Where = session.kind === "bot-work" ? "look" : "chat";
		const writable = this.access.writable(bot, where);
		return statePrompt({ kind: where === "look" ? "work" : "chat", bot, profile, open: this.store.opportunities(bot.id, "open", 60), closed: this.store.recentlyClosed(bot.id), told: this.store.told(bot.id), servers: this.servers.prompt(bot, (name) => writable.includes(`mcp:${name}`), where === "chat"), builtin: this.access.groupNames(bot, true).map((name) => ({ name, write: writable.includes(name), ...(name === "web" ? { keys: parseList(bot.keys) } : {}) })), ahead: parseAhead(bot), missing: [...this.access.missing(bot).map((g) => `${g.label}: ${g.description}`), ...this.servers.missing(bot)], mentions: this.store.mentions(bot.id), looks: where === "chat" ? this.store.finished(bot.id, LOOKS.inChat) : [], timezone: this.d.timezone });
	}

	// ── What a bot may do ───────────────────────────────────────────────────────────────────

	/**
	 * Why a bot may not make a call, or undefined when it may: its own tools, and those the owner turned on for it within
	 * what it may change (checked now, not when it was offered them); and a look only within its budget.
	 */
	async refuse(session: SessionRow, tool: string, args: unknown): Promise<string | undefined> {
		const bot = session.bot_id ? this.store.get(session.bot_id) : undefined;
		if (!bot) return "this bot was deleted";
		const work = session.kind === "bot-work";
		if (await this.telling(session)) return "you are writing to the owner now: no lookups, just the message";
		const own = this.owns(tool);
		if (own && !botToolNames(work ? "work" : "chat", bot).includes(tool)) return tool === "save_notes" ? "you cannot write all your notes again now; change the lines that differ with edit_notes" : `${tool} is not one of your tools here`;
		const given = own || (!work && this.d.chatTools.some((t) => t.name === tool)) ? undefined : this.access.check(bot, work ? "look" : "chat", tool, (args ?? {}) as Record<string, unknown>);
		if (given && "refused" in given) return given.refused;
		if (!work) return undefined;
		const cycle = this.store.runningCycle(bot.id);
		if (!cycle) return "this look is over; reply with one sentence";
		if (given?.server) this.store.usedServer(cycle.id, given.server);
		const steps = this.store.step(cycle.id, await this.used(cycle, session.id));
		const looked = lookupOf(tool, (args ?? {}) as Record<string, unknown>, own);
		if (looked) this.store.lookedUp(cycle.id, looked, LOOKS.perLook);
		// Saving its notes is always allowed, so a look that must stop leaves itself what it learned.
		if (NOTE_TOOLS.includes(tool)) return undefined;
		if (steps > LIMITS.steps) return `you made ${LIMITS.steps} calls in this look, which is the most; update your notes if something changed, and finish`;
		if (this.store.tokensSince(bot.id, this.now() - DAY).tokens >= bot.daily_tokens) return "today's token budget is used up; update your notes if something changed, and finish";
		return undefined;
	}

	/** A tool every bot has, which nobody has to approve. */
	owns(tool: string): boolean {
		return BOT_TOOLS.has(tool);
	}

	/** The chats a bot may read: those the owner chose for it, and always its own. */
	chatAccess(bot: BotRow): ChatAccess {
		const cfg = parseSources(bot).find((s) => s.kind === "chats");
		return { ...(cfg ? this.chats.access(cfg) : { profiles: [], bots: true }), own: bot.id };
	}

	/** What a ref names, in the bot's own chat or any of its sources. In its own chat only the owner's words are evidence. */
	resolve(bot: BotRow, ref: string): ReturnType<BotSource["resolve"]> {
		const at = parseChatRef(ref);
		const own = at && this.d.chatIndex.message({ profiles: [], own: bot.id }, at.sessionId, at.row);
		if (own) {
			if (own.role !== "owner") throw new OpportunityError(`${ref} is not something the owner said; from your own chat, cite only their messages`);
			// Without its chat's id: the owner is in that chat already, and it is not one of a profile's.
			return { text: own.text, evidence: { ref: chatRef(own.session_id, own.row), title: `Your chat with ${bot.name}`, at: own.at } };
		}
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

	/** How often it may still write to the owner first, and, when it may not, from when it can again. */
	private tellsLeft(bot: BotRow, at = this.now()): { left: number; from: number | null } {
		const told = this.store.told(bot.id, LIMITS.tellsPerDay).filter((m) => m.at > at - DAY);
		const left = LIMITS.tellsPerDay - told.length;
		return { left, from: left > 0 ? null : told.at(-1)!.at + DAY };
	}

	/**
	 * A look wants to tell the owner something: the bot's chat gets it as a note, and the bot answers there in its own
	 * words, with the chat's context. That reply is what the owner sees and is notified of (src/notify/push.ts).
	 */
	async tell(bot: BotRow, cycleId: number, note: string, ids: readonly string[]): Promise<void> {
		const at = this.now();
		if (!bot.reach_out) throw new OpportunityError("the owner does not want you to write first; keep it on your list");
		const { from } = this.tellsLeft(bot, at);
		if (from !== null) throw new OpportunityError(`you wrote to the owner ${LIMITS.tellsPerDay} times in the last day, which is the most until ${this.hhmm(from)}; keep it for when they write, with mention_later`);
		for (const id of ids) {
			const o = this.store.opportunity(bot.id, id);
			if (!o) throw new OpportunityError(`no opportunity ${id} on your list`);
			if (o.told_at !== null && at - o.told_at < LIMITS.retellS) throw new OpportunityError(`you told them about "${o.title}" less than a day ago; leave it`);
		}
		const chat = await this.ensureChat(bot.id);
		if (!this.store.tell(bot.id, cycleId, note, ids)) throw new OpportunityError("you already wrote to the owner in this look");
		const header = tellMessage();
		await this.d.sessions().submit(chat.id, `${header}${note}`, { requestId: `bot-tell:${bot.id}:${cycleId}`, from: { from: { kind: "bot", bot: bot.id }, header } });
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

	/**
	 * When a bot looks next: its interval, or sooner at a time it set itself. A server turned on during a look, which was
	 * not told of it, is looked into right after.
	 */
	private nextRun(id: string, intervalS: number, from = this.now()): number {
		const row = this.store.get(id);
		if (row && this.servers.fresh(row).length) return this.now();
		return Math.min(from + intervalS, ...(row ? parseAhead(row).map((a) => Math.max(a.at, this.now())) : []));
	}

	/** The bot sets itself a look. Answers what it has set now. */
	lookAgain(id: string, look: LookAhead): LookAhead[] {
		const row = this.require(id);
		const all = [...parseAhead(row).filter((a) => a.at !== look.at), look].sort((a, b) => a.at - b.at);
		if (all.length > LIMITS.ahead) throw new OpportunityError(`you have ${LIMITS.ahead} looks set already, which is the most`);
		this.store.update(id, { ahead: JSON.stringify(all), next_run_at: Math.min(row.next_run_at ?? look.at, look.at) });
		this.changed(id);
		return all;
	}

	/** The bot takes back a look it set itself. Answers what it has set now. */
	cancelLook(id: string, at: number): LookAhead[] {
		const row = this.require(id);
		const all = parseAhead(row);
		const gone = all.filter((a) => Math.abs(a.at - at) < 60);
		if (gone.length === 0) throw new OpportunityError("you have no look set at that time");
		const kept = all.filter((a) => !gone.includes(a));
		this.store.update(id, { ahead: JSON.stringify(kept) });
		if (gone.some((a) => a.at === row.next_run_at)) this.store.update(id, { next_run_at: this.nextRun(id, row.interval_s, row.last_checked_at ?? this.now()) });
		this.changed(id);
		return kept;
	}

	private async look(row: BotRow, trigger: "schedule" | "manual", run: Running): Promise<void> {
		const start = this.now();
		const news = await this.news(row);
		const due = this.store.dueReviews(row.id, start);
		const set = parseAhead(row).filter((a) => a.at <= start);
		if (run.controller.signal.aborted || this.stopped) return;
		// What it cannot see from here is what a server has: with one, it looks every time.
		const curious = this.servers.has(row);
		// Nothing new, nothing due, nothing marked and no reason of its own: no model call, no cycle row.
		if (trigger === "schedule" && !curious && set.length === 0 && news.items.length === 0 && due.length === 0 && this.store.newMarks(row.id).length === 0) {
			this.store.advance(row.id, news.advance);
			this.store.update(row.id, { last_checked_at: this.now(), next_run_at: this.nextRun(row.id, row.interval_s), waiting_since: null });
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
			// Read again: what was turned on before this look began is counted as told when it finishes (`follow`).
			const servers = this.servers.fresh(this.store.get(row.id) ?? row);
			const prompt = lookPrompt({ news: news.items, more: news.more, due, marks: this.store.newMarks(row.id), set, servers, thread, looks: this.store.finished(row.id, LOOKS.inLook), repeated: repeated(this.store.finished(row.id, KEEP_CYCLES).filter((c) => c.started_at > start - LOOKS.countedS)), ...(row.reach_out ? { tells: this.tellsLeft(row, start) } : {}), now: start, timezone: this.d.timezone });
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
				const summary = redact(await sessions.answerText(work.conversation_id, end.answer as number)).replace(/\s+/g, " ").trim();
				this.store.endCycle(cycleId, "ok", { summary: summary.length > 500 ? `${summary.slice(0, 499)}…` : summary, usage });
				const at = this.now();
				// The looks it had set itself up to now are done, and the servers turned on by then are known to it; one that
				// failed would have found them again.
				const kept = this.store.get(row.id);
				if (kept) {
					const mcp = parseServers(kept).map(({ since, ...g }) => (since !== undefined && since > cycle.started_at ? { ...g, since } : g));
					this.store.update(row.id, { ahead: JSON.stringify(parseAhead(kept).filter((a) => a.at > cycle.started_at)), mcp: JSON.stringify(mcp) });
				}
				this.store.update(row.id, { last_cycle_at: at, last_checked_at: at, failures: 0, last_error: "", next_run_at: more ? at + LIMITS.moreS : this.nextRun(row.id, this.store.get(row.id)?.interval_s ?? row.interval_s), waiting_since: null });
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
