// Persistent bots' storage (docs/PERSISTENT-BOTS.md): the bots, what each has read (cursors), its reflection cycles,
// the opportunities it keeps and its activity. A bot's rows go with it (ON DELETE CASCADE). The lifecycle rules of an
// opportunity live here, so the owner's changes and a cycle's changes go through the same checks.
import { randomBytes } from "node:crypto";
import type { AppDb } from "../store/db.ts";

export type BotState = "paused" | "sleeping" | "observing" | "reflecting" | "error";
export type OpportunityStatus = "discovered" | "active" | "resolved" | "dismissed" | "expired";
export type Priority = "low" | "medium" | "high";
export type Feedback = "useful" | "not_useful";
export type CycleStatus = "running" | "ok" | "failed" | "cancelled" | "interrupted";
export type CycleTrigger = "schedule" | "manual";

export const OPEN: readonly OpportunityStatus[] = ["discovered", "active"];
export const PRIORITIES: readonly Priority[] = ["low", "medium", "high"];

/** Where a bot looks. Only chats today; a new kind is a new ObservationSource (src/bots/sources.ts). */
export type SourceConfig = { kind: "chats"; profiles: string[] };
/**
 * An MCP server a bot has (src/bots/servers.ts): whether it may also make changes there, and where the server was when the
 * owner agreed. `since` is when it was turned on, kept until a look that was told of it has finished.
 */
export type ServerGrant = { name: string; write?: boolean; at: string; since?: number };
/** One of the gateway's own tool groups (src/tools/index.ts) a bot has, and whether it may also make changes with it. */
export type BuiltinGrant = { name: string; write?: boolean };
/** A look the bot set itself, beside its usual ones. */
export type LookAhead = { at: number; reason: string };
export type Appearance = { hue: number; shape: number; eyes: "round" | "sleepy" | "bright" };
export const EYES: readonly Appearance["eyes"][] = ["round", "sleepy", "bright"];

export type BotRow = {
	id: string;
	name: string;
	role: string;
	focus: string;
	profile: string;
	/** `provider/modelId`; null follows the profile's model. */
	model: string | null;
	interval_s: number;
	enabled: number;
	sources: string;
	daily_tokens: number;
	appearance: string;
	/** The bot's own working notes, rewritten by each cycle (bounded). */
	notes: string;
	next_run_at: number | null;
	/** When a due cycle began waiting for the gateway's chats to finish (foreground priority). */
	waiting_since: number | null;
	last_cycle_at: number | null;
	last_checked_at: number | null;
	failures: number;
	last_error: string;
	/** Its ongoing chat with the owner, and the conversation its background work runs in (sessions of kind bot, bot-work). */
	chat_session: string | null;
	work_session: string | null;
	/** It may write to the owner first, in its chat. */
	reach_out: number;
	/** When the owner last had its chat open. */
	chat_seen_at: number | null;
	/** ServerGrant[]. */
	mcp: string;
	/** LookAhead[], soonest first. */
	ahead: string;
	/** It may make changes, where a server's or tool group's own switch says so too; and in its background looks as well. */
	can_write: number;
	background_write: number;
	/** BuiltinGrant[]. */
	builtin: string;
	/** How often in a row it may be woken in its chat before the owner writes. */
	wake_limit: number;
	/** The keys the owner gave it for its web requests: names, a JSON list (src/core/profile-keys.ts). */
	keys: string;
	created_at: number;
	updated_at: number;
};

export type Evidence = { ref: string; sessionId?: string; title: string; quote: string; at: number };

export type OpportunityRow = {
	id: string;
	bot_id: string;
	title: string;
	description: string;
	relevance: string;
	next_action: string;
	priority: Priority;
	status: OpportunityStatus;
	evidence: string;
	review_at: number | null;
	expires_at: number | null;
	feedback: Feedback | null;
	feedback_note: string;
	feedback_at: number | null;
	merged_into: string | null;
	closed_reason: string;
	/** When the bot last raised it with the owner in its chat. */
	told_at: number | null;
	created_at: number;
	updated_at: number;
	closed_at: number | null;
};

export type CycleRow = {
	id: number;
	bot_id: string;
	occurrence: string;
	trigger: CycleTrigger;
	status: CycleStatus;
	started_at: number;
	finished_at: number | null;
	observations: number;
	chats: number;
	created: number;
	updated: number;
	closed: number;
	ignored: number;
	summary: string;
	model: string;
	input_tokens: number;
	output_tokens: number;
	cost_usd: number;
	error: string;
	submission_id: number | null;
	/** What it read up to (CursorUpdate[]), moved only when it finishes; and its conversation's usage before it (Usage). */
	cursors: string;
	usage_before: string;
	/** Tool calls so far, and the MCP servers they read (names). */
	steps: number;
	servers: string;
	/** What it looked up, each once (src/bots/looks.ts). */
	lookups: string;
};

export type ActivityKind = "created" | "cycle" | "nothing" | "opportunity.created" | "opportunity.updated" | "opportunity.closed" | "feedback" | "told" | "paused" | "resumed" | "settings" | "error";
export type ActivityRow = { id: number; bot_id: string; at: number; kind: ActivityKind; text: string; opportunity_id: string | null; cycle_id: number | null };

export type CursorUpdate = { source: string; key: string; cursor: string };
export type Usage = { input: number; output: number; cost: number };
/** A time the bot wrote to the owner first, from a background look. */
export type BotMessageRow = { id: number; bot_id: string; cycle_id: number; at: number; note: string; opportunities: string };

/** Something a look kept to bring up the next time the owner writes. */
export type MentionRow = { id: number; bot_id: string; at: number; note: string; opportunities: string; settled_at: number | null };

export type NewOpportunity = { title: string; description: string; relevance: string; nextAction: string; priority: Priority; evidence: Evidence[]; reviewAt?: number; expiresAt?: number };
export type OpportunityPatch = { title?: string; description?: string; relevance?: string; nextAction?: string; priority?: Priority; status?: "active"; evidence?: Evidence[]; reviewAt?: number; expiresAt?: number };
export type Outcome = "resolved" | "expired" | "dismissed" | "merged";

/** Kept per bot; older rows are trimmed when a cycle finishes. */
export const KEEP_CYCLES = 200;
export const KEEP_ACTIVITY = 500;
/** How long a closed title is shown to the bot so it does not find the same thing again. */
export const CLOSED_MEMORY_S = 30 * 86400;
/** When an opportunity has no review time of its own, the bot looks at it again after this. */
export const DEFAULT_REVIEW_S = 7 * 86400;
/** One with an end comes back this long before it, so that it does not run out unseen. */
export const LAST_CALL_S = 86400;
/** How long something kept for the owner waits for them to write. */
export const MENTION_S = 14 * 86400;

const now = () => Date.now() / 1000;

function reviewBefore(review: number | null, expires: number | null, at: number): number | null {
	const lastCall = expires === null ? 0 : expires - LAST_CALL_S;
	return review !== null && lastCall > at ? Math.min(review, lastCall) : review;
}

export function parseSources(row: Pick<BotRow, "sources">): SourceConfig[] {
	try {
		const v = JSON.parse(row.sources) as SourceConfig[];
		return Array.isArray(v) ? v.filter((s) => s && s.kind === "chats" && Array.isArray(s.profiles)) : [];
	} catch {
		return [];
	}
}

export function parseAppearance(row: Pick<BotRow, "appearance">): Appearance {
	try {
		const v = JSON.parse(row.appearance) as Partial<Appearance>;
		return { hue: Number(v.hue) || 0, shape: Number(v.shape) || 0, eyes: EYES.includes(v.eyes as Appearance["eyes"]) ? (v.eyes as Appearance["eyes"]) : "round" };
	} catch {
		return { hue: 0, shape: 0, eyes: "round" };
	}
}

/** A stored list of names. */
export function parseList(v: string | undefined): string[] {
	try {
		const l = JSON.parse(v || "[]") as unknown;
		return Array.isArray(l) ? l.filter((x): x is string => typeof x === "string") : [];
	} catch {
		return [];
	}
}

export function parseServers(row: Pick<BotRow, "mcp">): ServerGrant[] {
	try {
		const l = JSON.parse(row.mcp || "[]") as ServerGrant[];
		return Array.isArray(l) ? l : [];
	} catch {
		return [];
	}
}

export function parseBuiltin(row: Pick<BotRow, "builtin">): BuiltinGrant[] {
	try {
		const l = JSON.parse(row.builtin || "[]") as BuiltinGrant[];
		// The desktop outside a space went away (2026-12-30): a bot that still has it saved can be edited all the same.
		return Array.isArray(l) ? l.filter((g) => g.name !== "desktop") : [];
	} catch {
		return [];
	}
}

export function parseAhead(row: Pick<BotRow, "ahead">): LookAhead[] {
	try {
		const l = JSON.parse(row.ahead || "[]") as LookAhead[];
		return Array.isArray(l) ? l : [];
	} catch {
		return [];
	}
}

export function parseEvidence(row: Pick<OpportunityRow, "evidence">): Evidence[] {
	try {
		const v = JSON.parse(row.evidence) as Evidence[];
		return Array.isArray(v) ? v : [];
	} catch {
		return [];
	}
}

/** The owner's change to an opportunity: its status, and/or feedback. */
export type OwnerChange = { status?: "active" | "resolved" | "dismissed"; feedback?: Feedback | null; note?: string };

export class OpportunityError extends Error {
	override name = "OpportunityError";
}

export class BotStore {
	private readonly db: AppDb;

	constructor(db: AppDb) {
		this.db = db;
	}

	// ── Bots ────────────────────────────────────────────────────────────────────────────────

	newId(name: string): string {
		const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "bot";
		return `${base}-${randomBytes(3).toString("hex")}`;
	}

	insert(row: BotRow): void {
		this.db.run(
			`INSERT INTO bots (id, name, role, focus, profile, model, interval_s, enabled, sources, daily_tokens, appearance, notes, next_run_at, reach_out, mcp, can_write, background_write, builtin, wake_limit, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			row.id, row.name, row.role, row.focus, row.profile, row.model, row.interval_s, row.enabled, row.sources, row.daily_tokens, row.appearance, row.notes, row.next_run_at, row.reach_out, row.mcp, row.can_write, row.background_write, row.builtin, row.wake_limit, row.created_at, row.updated_at,
		);
	}

	get(id: string): BotRow | undefined {
		return this.db.get<BotRow>("SELECT * FROM bots WHERE id = ?", id);
	}

	list(): BotRow[] {
		return this.db.all<BotRow>("SELECT * FROM bots ORDER BY created_at, id");
	}

	/** Fields of a bot by column; only the named ones change. */
	update(id: string, fields: Partial<Omit<BotRow, "id" | "created_at">>): void {
		const keys = Object.keys(fields).filter((k) => (fields as Record<string, unknown>)[k] !== undefined);
		if (keys.length === 0) return;
		const values = keys.map((k) => (fields as Record<string, string | number | null>)[k]!);
		this.db.run(`UPDATE bots SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...values, id);
	}

	delete(id: string): boolean {
		return this.db.run("DELETE FROM bots WHERE id = ?", id).changes > 0;
	}

	/** Enabled bots whose next look is due. */
	due(at: number): BotRow[] {
		return this.db.all<BotRow>("SELECT * FROM bots WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at", at);
	}

	// ── Cursors ─────────────────────────────────────────────────────────────────────────────

	cursors(botId: string, source: string): Map<string, string> {
		const rows = this.db.all<{ key: string; cursor: string }>("SELECT key, cursor FROM bot_cursors WHERE bot_id = ? AND source = ?", botId, source);
		return new Map(rows.map((r) => [r.key, r.cursor]));
	}

	private moveCursors(botId: string, updates: readonly CursorUpdate[]): void {
		for (const u of updates) {
			this.db.run(
				"INSERT INTO bot_cursors (bot_id, source, key, cursor, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(bot_id, source, key) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at",
				botId, u.source, u.key, u.cursor, now(),
			);
		}
	}

	/** Cursors moved without a cycle: what is new held no message to read. */
	advance(botId: string, updates: readonly CursorUpdate[]): void {
		if (updates.length) this.db.tx(() => this.moveCursors(botId, updates));
	}

	// ── Cycles ──────────────────────────────────────────────────────────────────────────────

	/** Starts a cycle for an occurrence; undefined when that occurrence already has one. */
	startCycle(c: { botId: string; occurrence: string; trigger: CycleTrigger; model: string; news?: number; cursors?: readonly CursorUpdate[]; usageBefore?: Usage }): number | undefined {
		const r = this.db.run(
			"INSERT OR IGNORE INTO bot_cycles (bot_id, occurrence, trigger, status, started_at, model, chats, cursors, usage_before) VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?)",
			c.botId, c.occurrence, c.trigger, now(), c.model, c.news ?? 0, JSON.stringify(c.cursors ?? []), JSON.stringify(c.usageBefore ?? { input: 0, output: 0, cost: 0 }),
		);
		return r.changes ? r.lastInsertRowid : undefined;
	}

	submitted(cycleId: number, submissionId: number): void {
		this.db.run("UPDATE bot_cycles SET submission_id = ? WHERE id = ?", submissionId, cycleId);
	}

	/** The cycle a bot has going, and every bot's (to follow them again after a restart). */
	runningCycle(botId: string): CycleRow | undefined {
		return this.db.get<CycleRow>("SELECT * FROM bot_cycles WHERE bot_id = ? AND status = 'running' ORDER BY id DESC", botId);
	}

	runningCycles(): CycleRow[] {
		return this.db.all<CycleRow>("SELECT * FROM bot_cycles WHERE status = 'running' ORDER BY id");
	}

	/** Notes that a look read a server. */
	usedServer(cycleId: number, server: string): void {
		const had = parseList(this.cycle(cycleId)?.servers);
		if (!had.includes(server)) this.db.run("UPDATE bot_cycles SET servers = ? WHERE id = ?", JSON.stringify([...had, server]), cycleId);
	}

	/** Notes what a look looked up; the same thing twice in a look counts once. */
	lookedUp(cycleId: number, what: string, max: number): void {
		const had = parseList(this.cycle(cycleId)?.lookups);
		if (!had.includes(what) && had.length < max) this.db.run("UPDATE bot_cycles SET lookups = ? WHERE id = ?", JSON.stringify([...had, what]), cycleId);
	}

	/** Its finished looks, newest first. */
	finished(botId: string, limit: number): CycleRow[] {
		return this.db.all<CycleRow>("SELECT * FROM bot_cycles WHERE bot_id = ? AND status = 'ok' ORDER BY id DESC LIMIT ?", botId, limit);
	}

	/** Counts a tool call of a running cycle and records what it has used so far; answers the calls made. */
	step(cycleId: number, usage: Usage): number {
		this.db.run("UPDATE bot_cycles SET steps = steps + 1, input_tokens = ?, output_tokens = ?, cost_usd = ? WHERE id = ?", usage.input, usage.output, usage.cost, cycleId);
		return this.cycle(cycleId)?.steps ?? 0;
	}

	cycle(id: number): CycleRow | undefined {
		return this.db.get<CycleRow>("SELECT * FROM bot_cycles WHERE id = ?", id);
	}

	cycles(botId: string, opts: { before?: number; limit: number }): CycleRow[] {
		return this.db.all<CycleRow>("SELECT * FROM bot_cycles WHERE bot_id = ? AND id < ? ORDER BY id DESC LIMIT ?", botId, opts.before ?? Number.MAX_SAFE_INTEGER, opts.limit);
	}

	/** Ends a running cycle. Only one that finished moves the cursors: after any other the same news is new again. */
	endCycle(id: number, status: Exclude<CycleStatus, "running">, o: { error?: string; summary?: string; usage?: Usage } = {}): CycleRow | undefined {
		return this.db.tx(() => {
			const c = this.cycle(id);
			if (!c || c.status !== "running") return undefined;
			this.db.run(
				"UPDATE bot_cycles SET status = ?, finished_at = ?, error = ?, summary = ?, input_tokens = ?, output_tokens = ?, cost_usd = ? WHERE id = ?",
				status, now(), o.error ?? "", o.summary ?? "", o.usage?.input ?? c.input_tokens, o.usage?.output ?? c.output_tokens, o.usage?.cost ?? c.cost_usd, id,
			);
			if (status === "ok") {
				// Reviews that came due were looked at; without a new time they come back in a week.
				const at = now();
				for (const o of this.dueReviews(c.bot_id, c.started_at)) this.db.run("UPDATE opportunities SET review_at = ? WHERE id = ?", reviewBefore(at + DEFAULT_REVIEW_S, o.expires_at, at), o.id);
				this.moveCursors(c.bot_id, JSON.parse(c.cursors) as CursorUpdate[]);
				const changed = c.created + c.updated + c.closed > 0;
				this.activity(c.bot_id, changed ? "cycle" : "nothing", o.summary || (changed ? "Looked through what is new." : "Looked through what is new; nothing worth noting."), null, id);
				this.trim(c.bot_id);
			}
			return this.cycle(id);
		});
	}

	/** Tokens a bot's cycles used since `since` (for its daily budget), and the oldest such cycle's start. */
	tokensSince(botId: string, since: number): { tokens: number; oldest: number | null } {
		const r = this.db.get<{ tokens: number | null; oldest: number | null }>(
			"SELECT SUM(input_tokens + output_tokens) AS tokens, MIN(started_at) AS oldest FROM bot_cycles WHERE bot_id = ? AND started_at >= ? AND (input_tokens + output_tokens) > 0",
			botId, since,
		);
		return { tokens: r?.tokens ?? 0, oldest: r?.oldest ?? null };
	}

	usageSince(botId: string, since: number): { input: number; output: number; cost: number; cycles: number } {
		const r = this.db.get<{ input: number | null; output: number | null; cost: number | null; cycles: number }>(
			"SELECT SUM(input_tokens) AS input, SUM(output_tokens) AS output, SUM(cost_usd) AS cost, COUNT(*) AS cycles FROM bot_cycles WHERE bot_id = ? AND started_at >= ?",
			botId, since,
		);
		return { input: r?.input ?? 0, output: r?.output ?? 0, cost: r?.cost ?? 0, cycles: r?.cycles ?? 0 };
	}

	// ── Opportunities ───────────────────────────────────────────────────────────────────────

	opportunity(botId: string, id: string): OpportunityRow | undefined {
		return this.db.get<OpportunityRow>("SELECT * FROM opportunities WHERE bot_id = ? AND id = ?", botId, id);
	}

	opportunities(botId: string, filter: "open" | "closed" | "all", limit = 200): OpportunityRow[] {
		const where = filter === "open" ? "AND status IN ('discovered','active')" : filter === "closed" ? "AND status NOT IN ('discovered','active')" : "";
		const order = filter === "closed" ? "closed_at DESC" : "CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, updated_at DESC";
		return this.db.all<OpportunityRow>(`SELECT * FROM opportunities WHERE bot_id = ? ${where} ORDER BY ${order} LIMIT ?`, botId, limit);
	}

	openCount(botId: string): number {
		return this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM opportunities WHERE bot_id = ? AND status IN ('discovered','active')", botId)?.n ?? 0;
	}

	/** Closed in the last 30 days: shown to the bot so it does not discover them again. */
	recentlyClosed(botId: string, at = now()): OpportunityRow[] {
		return this.db.all<OpportunityRow>("SELECT * FROM opportunities WHERE bot_id = ? AND status NOT IN ('discovered','active') AND closed_at >= ? ORDER BY closed_at DESC LIMIT 20", botId, at - CLOSED_MEMORY_S);
	}

	/** What the owner marked since the bot's last finished look began: news to its next one. */
	newMarks(botId: string): OpportunityRow[] {
		return this.db.all<OpportunityRow>(
			"SELECT * FROM opportunities WHERE bot_id = ? AND feedback IS NOT NULL AND feedback_at > (SELECT COALESCE(MAX(started_at), 0) FROM bot_cycles WHERE bot_id = ? AND status = 'ok') ORDER BY feedback_at DESC LIMIT 20",
			botId, botId,
		);
	}

	/** Open opportunities whose review time has come. */
	dueReviews(botId: string, at = now()): OpportunityRow[] {
		return this.db.all<OpportunityRow>("SELECT * FROM opportunities WHERE bot_id = ? AND status IN ('discovered','active') AND review_at IS NOT NULL AND review_at <= ?", botId, at);
	}

	/** Closes open opportunities whose expiry passed, without a model call. Returns the bots that changed. */
	expire(at = now()): string[] {
		return this.db.tx(() => {
			const rows = this.db.all<OpportunityRow>("SELECT * FROM opportunities WHERE status IN ('discovered','active') AND expires_at IS NOT NULL AND expires_at <= ?", at);
			for (const r of rows) {
				this.db.run("UPDATE opportunities SET status = 'expired', closed_reason = 'Its expiry date passed.', closed_at = ?, updated_at = ? WHERE id = ?", at, at, r.id);
				this.activity(r.bot_id, "opportunity.closed", `Expired: ${r.title}`, r.id);
			}
			return [...new Set(rows.map((r) => r.bot_id))];
		});
	}

	/** The owner changes an opportunity's status or feedback. Only the owner dismisses or reopens. Not useful closes it. */
	ownerChange(botId: string, id: string, change: OwnerChange): OpportunityRow {
		return this.db.tx(() => {
			const o = this.opportunity(botId, id);
			if (!o) throw new OpportunityError("No opportunity with that id.");
			const at = now();
			const open = OPEN.includes(o.status);
			if (change.feedback !== undefined) {
				this.db.run("UPDATE opportunities SET feedback = ?, feedback_note = ?, feedback_at = ?, updated_at = ? WHERE id = ?", change.feedback, (change.note ?? "").trim().slice(0, 500), change.feedback ? at : null, at, id);
				if (change.feedback) this.activity(botId, "feedback", `You marked "${o.title}" ${change.feedback === "useful" ? "useful" : "not useful"}.`, id);
				// Calling it useful confirms what the bot found.
				if (change.feedback === "useful" && o.status === "discovered" && change.status === undefined) this.db.run("UPDATE opportunities SET status = 'active' WHERE id = ?", id);
				if (change.feedback === "not_useful" && open && change.status === undefined) this.db.run("UPDATE opportunities SET status = 'dismissed', closed_reason = 'You marked it not useful.', closed_at = ? WHERE id = ?", at, id);
			}
			if (change.status === "active") {
				if (!open) {
					this.db.run("UPDATE opportunities SET status = 'active', closed_reason = '', closed_at = NULL, merged_into = NULL, updated_at = ? WHERE id = ?", at, id);
					// Wanted after all: the mark no longer holds.
					if (o.feedback === "not_useful") this.db.run("UPDATE opportunities SET feedback = NULL, feedback_note = '', feedback_at = NULL WHERE id = ?", id);
					this.activity(botId, "opportunity.updated", `You reopened "${o.title}".`, id);
				} else if (o.status === "discovered") this.db.run("UPDATE opportunities SET status = 'active', updated_at = ? WHERE id = ?", at, id);
			} else if (change.status === "resolved" || change.status === "dismissed") {
				if (!open) throw new OpportunityError("That opportunity is already closed. Reopen it first.");
				const reason = change.status === "dismissed" ? "You dismissed it." : "You marked it resolved.";
				this.db.run("UPDATE opportunities SET status = ?, closed_reason = ?, closed_at = ?, updated_at = ? WHERE id = ?", change.status, reason, at, at, id);
				this.activity(botId, "opportunity.closed", `${change.status === "dismissed" ? "You dismissed" : "You resolved"} "${o.title}".`, id);
			}
			const after = this.opportunity(botId, id)!;
			// The owner has dealt with it: nothing about it needs bringing up any more.
			if (open && !OPEN.includes(after.status)) this.db.run("UPDATE bot_mentions SET settled_at = ? WHERE bot_id = ? AND settled_at IS NULL AND EXISTS (SELECT 1 FROM json_each(opportunities) WHERE value = ?)", at, botId, id);
			return after;
		});
	}

	// ── The bot's own changes ───────────────────────────────────────────────────────────────

	private counted(cycleId: number | null, what: "created" | "updated" | "closed"): void {
		if (cycleId !== null) this.db.run(`UPDATE bot_cycles SET ${what} = ${what} + 1 WHERE id = ?`, cycleId);
	}

	create(botId: string, cycleId: number | null, o: NewOpportunity): OpportunityRow {
		return this.db.tx(() => {
			const at = now();
			const id = `op-${randomBytes(4).toString("hex")}`;
			this.db.run(
				`INSERT INTO opportunities (id, bot_id, title, description, relevance, next_action, priority, status, evidence, review_at, expires_at, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, 'discovered', ?, ?, ?, ?, ?)`,
				id, botId, o.title, o.description, o.relevance, o.nextAction, o.priority, JSON.stringify(o.evidence), reviewBefore(o.reviewAt ?? at + DEFAULT_REVIEW_S, o.expiresAt ?? null, at), o.expiresAt ?? null, at, at,
			);
			this.counted(cycleId, "created");
			this.activity(botId, "opportunity.created", `Found: ${o.title}`, id, cycleId);
			return this.opportunity(botId, id)!;
		});
	}

	private requireOpen(botId: string, id: string): OpportunityRow {
		const o = this.opportunity(botId, id);
		if (!o) throw new OpportunityError(`No opportunity ${id} on your list.`);
		if (!OPEN.includes(o.status)) throw new OpportunityError(`${id} is already closed (${o.status}).`);
		return o;
	}

	/** Changes an open opportunity; new evidence is added to what it has. */
	revise(botId: string, cycleId: number | null, id: string, p: OpportunityPatch): OpportunityRow {
		return this.db.tx(() => {
			const o = this.requireOpen(botId, id);
			const at = now();
			const had = parseEvidence(o);
			const evidence = [...had, ...(p.evidence ?? []).filter((e) => !had.some((x) => x.ref === e.ref))].slice(-12);
			this.db.run(
				"UPDATE opportunities SET title = ?, description = ?, relevance = ?, next_action = ?, priority = ?, status = ?, evidence = ?, review_at = ?, expires_at = ?, updated_at = ? WHERE id = ?",
				p.title ?? o.title, p.description ?? o.description, p.relevance ?? o.relevance, p.nextAction ?? o.next_action, p.priority ?? o.priority, p.status ?? o.status, JSON.stringify(evidence),
				reviewBefore(p.reviewAt ?? (o.review_at !== null && o.review_at <= at ? at + DEFAULT_REVIEW_S : o.review_at), p.expiresAt ?? o.expires_at, at), p.expiresAt ?? o.expires_at, at, id,
			);
			this.counted(cycleId, "updated");
			this.activity(botId, "opportunity.updated", `${p.status === "active" && o.status === "discovered" ? "Confirmed" : "Updated"}: ${p.title ?? o.title}`, id, cycleId);
			return this.opportunity(botId, id)!;
		});
	}

	/** Closes an open opportunity; `into` (merged) takes over its evidence. */
	close(botId: string, cycleId: number | null, id: string, outcome: Outcome, reason: string, intoId?: string): OpportunityRow {
		return this.db.tx(() => {
			const o = this.requireOpen(botId, id);
			const at = now();
			if (outcome === "merged") {
				if (!intoId || intoId === id) throw new OpportunityError("Say which other open opportunity it merges into.");
				const into = this.requireOpen(botId, intoId);
				const had = parseEvidence(into);
				const evidence = [...had, ...parseEvidence(o).filter((e) => !had.some((x) => x.ref === e.ref))].slice(-12);
				this.db.run("UPDATE opportunities SET evidence = ?, updated_at = ? WHERE id = ?", JSON.stringify(evidence), at, into.id);
				this.db.run("UPDATE opportunities SET status = 'resolved', merged_into = ?, closed_reason = ?, closed_at = ?, updated_at = ? WHERE id = ?", into.id, `Merged into "${into.title}".`, at, at, id);
			} else this.db.run("UPDATE opportunities SET status = ?, closed_reason = ?, closed_at = ?, updated_at = ? WHERE id = ?", outcome, reason, at, at, id);
			this.counted(cycleId, "closed");
			const did = { resolved: "Resolved", expired: "No longer relevant", dismissed: "Dismissed", merged: "Merged" }[outcome];
			this.activity(botId, "opportunity.closed", `${did}: ${o.title}`, id, cycleId);
			return this.opportunity(botId, id)!;
		});
	}

	// ── Writing to the owner first ──────────────────────────────────────────────────────────

	/** Records that a cycle writes to the owner; undefined when it already did. */
	tell(botId: string, cycleId: number, note: string, opportunities: readonly string[]): BotMessageRow | undefined {
		return this.db.tx(() => {
			const at = now();
			const r = this.db.run("INSERT OR IGNORE INTO bot_messages (bot_id, cycle_id, at, note, opportunities) VALUES (?, ?, ?, ?, ?)", botId, cycleId, at, note, JSON.stringify(opportunities));
			if (!r.changes) return undefined;
			for (const id of opportunities) this.db.run("UPDATE opportunities SET told_at = ? WHERE bot_id = ? AND id = ?", at, botId, id);
			this.activity(botId, "told", `Wrote to you: ${note}`, opportunities[0] ?? null, cycleId);
			return this.db.get<BotMessageRow>("SELECT * FROM bot_messages WHERE id = ?", r.lastInsertRowid);
		});
	}

	/** The latest times the bot wrote first, newest first. */
	told(botId: string, limit = 5): BotMessageRow[] {
		return this.db.all<BotMessageRow>("SELECT * FROM bot_messages WHERE bot_id = ? ORDER BY id DESC LIMIT ?", botId, limit);
	}

	toldSince(botId: string, since: number): number {
		return this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM bot_messages WHERE bot_id = ? AND at > ?", botId, since)?.n ?? 0;
	}

	// ── Kept for the next time the owner writes ─────────────────────────────────────────────

	mention(botId: string, note: string, opportunities: readonly string[]): MentionRow {
		const r = this.db.run("INSERT INTO bot_mentions (bot_id, at, note, opportunities) VALUES (?, ?, ?, ?)", botId, now(), note, JSON.stringify(opportunities));
		return this.db.get<MentionRow>("SELECT * FROM bot_mentions WHERE id = ?", r.lastInsertRowid)!;
	}

	/** What still waits, oldest first. */
	mentions(botId: string, at = now()): MentionRow[] {
		return this.db.all<MentionRow>("SELECT * FROM bot_mentions WHERE bot_id = ? AND settled_at IS NULL AND at > ? ORDER BY id", botId, at - MENTION_S);
	}

	/** Takes one off; `said`: the owner has heard it, and with it of what it was about. */
	settleMention(botId: string, id: number, said: boolean): MentionRow {
		return this.db.tx(() => {
			const m = this.mentions(botId).find((x) => x.id === id);
			if (!m) throw new OpportunityError(`nothing with the number ${id} is waiting`);
			const at = now();
			this.db.run("UPDATE bot_mentions SET settled_at = ? WHERE id = ?", at, id);
			if (said) for (const o of parseList(m.opportunities)) this.db.run("UPDATE opportunities SET told_at = ? WHERE bot_id = ? AND id = ?", at, botId, o);
			return m;
		});
	}

	// ── Activity ────────────────────────────────────────────────────────────────────────────

	activity(botId: string, kind: ActivityKind, text: string, opportunityId: string | null = null, cycleId: number | null = null): void {
		this.db.run("INSERT INTO bot_activity (bot_id, at, kind, text, opportunity_id, cycle_id) VALUES (?, ?, ?, ?, ?, ?)", botId, now(), kind, text.slice(0, 500), opportunityId, cycleId);
	}

	activities(botId: string, opts: { before?: number; limit: number }): ActivityRow[] {
		return this.db.all<ActivityRow>("SELECT * FROM bot_activity WHERE bot_id = ? AND id < ? ORDER BY id DESC LIMIT ?", botId, opts.before ?? Number.MAX_SAFE_INTEGER, opts.limit);
	}

	lastActivityAt(botId: string): number | null {
		return this.db.get<{ at: number | null }>("SELECT MAX(at) AS at FROM bot_activity WHERE bot_id = ?", botId)?.at ?? null;
	}

	private trim(botId: string): void {
		this.db.run("DELETE FROM bot_mentions WHERE bot_id = ? AND (settled_at IS NOT NULL OR at <= ?)", botId, now() - MENTION_S);
		this.db.run("DELETE FROM bot_cycles WHERE bot_id = ? AND id NOT IN (SELECT id FROM bot_cycles WHERE bot_id = ? ORDER BY id DESC LIMIT ?)", botId, botId, KEEP_CYCLES);
		this.db.run("DELETE FROM bot_activity WHERE bot_id = ? AND id NOT IN (SELECT id FROM bot_activity WHERE bot_id = ? ORDER BY id DESC LIMIT ?)", botId, botId, KEEP_ACTIVITY);
	}
}
