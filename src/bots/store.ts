// Persistent bots' storage (docs/PERSISTENT-BOTS.md): the bots, what each has read (cursors), its reflection cycles,
// the opportunities it keeps and its activity. A bot's rows go with it (ON DELETE CASCADE). The lifecycle rules of an
// opportunity live here, so the owner's changes and a cycle's changes go through the same checks.
import { randomBytes } from "node:crypto";
import type { AppDb } from "../store/db.ts";
import type { Operation } from "./reflect.ts";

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
};

export type ActivityKind = "created" | "cycle" | "nothing" | "opportunity.created" | "opportunity.updated" | "opportunity.closed" | "feedback" | "paused" | "resumed" | "settings" | "error";
export type ActivityRow = { id: number; bot_id: string; at: number; kind: ActivityKind; text: string; opportunity_id: string | null; cycle_id: number | null };

export type CursorUpdate = { source: string; key: string; cursor: string };
export type Usage = { input: number; output: number; cost: number };

/** Kept per bot; older rows are trimmed when a cycle finishes. */
export const KEEP_CYCLES = 200;
export const KEEP_ACTIVITY = 500;
/** How long a closed title is shown to the bot so it does not find the same thing again. */
export const CLOSED_MEMORY_S = 30 * 86400;
/** When an opportunity has no review time of its own, the next cycle that reads something looks at it again after this. */
export const DEFAULT_REVIEW_S = 7 * 86400;

const now = () => Date.now() / 1000;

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
			`INSERT INTO bots (id, name, role, focus, profile, model, interval_s, enabled, sources, daily_tokens, appearance, notes, next_run_at, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			row.id, row.name, row.role, row.focus, row.profile, row.model, row.interval_s, row.enabled, row.sources, row.daily_tokens, row.appearance, row.notes, row.next_run_at, row.created_at, row.updated_at,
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

	/** Cursors moved without a cycle (nothing worth a model call was new, for example only the bot's own skipped rows). */
	advance(botId: string, updates: readonly CursorUpdate[]): void {
		if (updates.length) this.db.tx(() => this.moveCursors(botId, updates));
	}

	// ── Cycles ──────────────────────────────────────────────────────────────────────────────

	/** Starts a cycle for an occurrence; undefined when that occurrence already has one. */
	startCycle(botId: string, occurrence: string, trigger: CycleTrigger, model: string): number | undefined {
		const r = this.db.run("INSERT OR IGNORE INTO bot_cycles (bot_id, occurrence, trigger, status, started_at, model) VALUES (?, ?, ?, 'running', ?, ?)", botId, occurrence, trigger, now(), model);
		return r.changes ? r.lastInsertRowid : undefined;
	}

	cycle(id: number): CycleRow | undefined {
		return this.db.get<CycleRow>("SELECT * FROM bot_cycles WHERE id = ?", id);
	}

	cycles(botId: string, opts: { before?: number; limit: number }): CycleRow[] {
		return this.db.all<CycleRow>("SELECT * FROM bot_cycles WHERE bot_id = ? AND id < ? ORDER BY id DESC LIMIT ?", botId, opts.before ?? Number.MAX_SAFE_INTEGER, opts.limit);
	}

	/** A cycle that did not finish (failed, cancelled): its operations and cursors were never applied. */
	endCycle(id: number, status: Exclude<CycleStatus, "running" | "ok">, error: string, usage?: Usage, observations = 0, chats = 0): void {
		this.db.run(
			"UPDATE bot_cycles SET status = ?, finished_at = ?, error = ?, input_tokens = ?, output_tokens = ?, cost_usd = ?, observations = ?, chats = ? WHERE id = ? AND status = 'running'",
			status, now(), error, usage?.input ?? 0, usage?.output ?? 0, usage?.cost ?? 0, observations, chats, id,
		);
	}

	/** Cycles left running by a gateway that stopped. Nothing was applied, so the next cycle reads the same messages. */
	markInterrupted(): number {
		return this.db.run("UPDATE bot_cycles SET status = 'interrupted', finished_at = ?, error = 'The gateway stopped during this cycle.' WHERE status = 'running'", now()).changes;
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

	/** The owner changes an opportunity's status or feedback. Only the owner dismisses or reopens. */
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
			}
			if (change.status === "active") {
				if (!open) {
					this.db.run("UPDATE opportunities SET status = 'active', closed_reason = '', closed_at = NULL, merged_into = NULL, updated_at = ? WHERE id = ?", at, id);
					this.activity(botId, "opportunity.updated", `You reopened "${o.title}".`, id);
				} else if (o.status === "discovered") this.db.run("UPDATE opportunities SET status = 'active', updated_at = ? WHERE id = ?", at, id);
			} else if (change.status === "resolved" || change.status === "dismissed") {
				if (!open) throw new OpportunityError("That opportunity is already closed. Reopen it first.");
				const reason = change.status === "dismissed" ? "You dismissed it." : "You marked it resolved.";
				this.db.run("UPDATE opportunities SET status = ?, closed_reason = ?, closed_at = ?, updated_at = ? WHERE id = ?", change.status, reason, at, at, id);
				this.activity(botId, "opportunity.closed", `${change.status === "dismissed" ? "You dismissed" : "You resolved"} "${o.title}".`, id);
			}
			return this.opportunity(botId, id)!;
		});
	}

	// ── Applying a cycle ────────────────────────────────────────────────────────────────────

	/**
	 * Applies a finished cycle in one transaction: its checked operations, the cursors it read up to, the bot's new
	 * notes, the cycle row and the activity lines. Operations were checked against this bot's open opportunities
	 * (src/bots/reflect.ts); the status guards here hold even if one closed since.
	 */
	applyCycle(input: { botId: string; cycleId: number; operations: readonly Operation[]; cursors: readonly CursorUpdate[]; notes?: string; summary: string; ignored: number; observations: number; chats: number; usage: Usage }): { created: number; updated: number; closed: number } {
		const { botId, cycleId } = input;
		return this.db.tx(() => {
			const at = now();
			const counts = { created: 0, updated: 0, closed: 0 };
			for (const op of input.operations) {
				if (op.op === "create") {
					const id = `op-${randomBytes(4).toString("hex")}`;
					this.db.run(
						`INSERT INTO opportunities (id, bot_id, title, description, relevance, next_action, priority, status, evidence, review_at, expires_at, created_at, updated_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, 'discovered', ?, ?, ?, ?, ?)`,
						id, botId, op.title, op.description, op.relevance, op.nextAction, op.priority, JSON.stringify(op.evidence), op.reviewAt ?? at + DEFAULT_REVIEW_S, op.expiresAt ?? null, at, at,
					);
					counts.created++;
					this.activity(botId, "opportunity.created", `Found: ${op.title}`, id, cycleId);
					continue;
				}
				const o = this.opportunity(botId, op.id);
				if (!o || !OPEN.includes(o.status)) continue;
				if (op.op === "update") {
					const evidence = [...parseEvidence(o), ...op.evidence.filter((e) => !parseEvidence(o).some((x) => x.ref === e.ref))].slice(-12);
					this.db.run(
						`UPDATE opportunities SET title = ?, description = ?, relevance = ?, next_action = ?, priority = ?, status = ?, evidence = ?, review_at = ?, expires_at = ?, updated_at = ? WHERE id = ?`,
						op.title ?? o.title, op.description ?? o.description, op.relevance ?? o.relevance, op.nextAction ?? o.next_action, op.priority ?? o.priority,
						op.status ?? o.status, JSON.stringify(evidence), op.reviewAt ?? (o.review_at !== null && o.review_at <= at ? at + DEFAULT_REVIEW_S : o.review_at), op.expiresAt !== undefined ? op.expiresAt : o.expires_at, at, o.id,
					);
					counts.updated++;
					this.activity(botId, "opportunity.updated", `${op.status === "active" && o.status === "discovered" ? "Confirmed" : "Updated"}: ${op.title ?? o.title}`, o.id, cycleId);
				} else if (op.op === "merge") {
					const into = this.opportunity(botId, op.into);
					if (!into || !OPEN.includes(into.status) || into.id === o.id) continue;
					const evidence = [...parseEvidence(into), ...parseEvidence(o).filter((e) => !parseEvidence(into).some((x) => x.ref === e.ref))].slice(-12);
					this.db.run("UPDATE opportunities SET evidence = ?, updated_at = ? WHERE id = ?", JSON.stringify(evidence), at, into.id);
					this.db.run("UPDATE opportunities SET status = 'resolved', merged_into = ?, closed_reason = ?, closed_at = ?, updated_at = ? WHERE id = ?", into.id, `Merged into "${into.title}".`, at, at, o.id);
					counts.closed++;
					this.activity(botId, "opportunity.closed", `Merged "${o.title}" into "${into.title}"`, o.id, cycleId);
				} else {
					const status = op.op === "resolve" ? "resolved" : "expired";
					this.db.run("UPDATE opportunities SET status = ?, closed_reason = ?, closed_at = ?, updated_at = ? WHERE id = ?", status, op.reason, at, at, o.id);
					counts.closed++;
					this.activity(botId, "opportunity.closed", `${op.op === "resolve" ? "Resolved" : "No longer relevant"}: ${o.title}`, o.id, cycleId);
				}
			}
			// Reviews that came due were looked at in this cycle; without a new time they come back in a week.
			this.db.run("UPDATE opportunities SET review_at = ? WHERE bot_id = ? AND status IN ('discovered','active') AND review_at IS NOT NULL AND review_at <= ?", at + DEFAULT_REVIEW_S, botId, at);
			this.moveCursors(botId, input.cursors);
			if (input.notes !== undefined) this.db.run("UPDATE bots SET notes = ? WHERE id = ?", input.notes, botId);
			this.db.run(
				`UPDATE bot_cycles SET status = 'ok', finished_at = ?, observations = ?, chats = ?, created = ?, updated = ?, closed = ?, ignored = ?, summary = ?, input_tokens = ?, output_tokens = ?, cost_usd = ? WHERE id = ?`,
				at, input.observations, input.chats, counts.created, counts.updated, counts.closed, input.ignored, input.summary, input.usage.input, input.usage.output, input.usage.cost, cycleId,
			);
			const changed = counts.created + counts.updated + counts.closed;
			this.activity(botId, changed ? "cycle" : "nothing", input.summary || (changed ? "Reflected on new messages." : "Read new messages; nothing worth noting."), null, cycleId);
			this.trim(botId);
			return counts;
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
		this.db.run("DELETE FROM bot_cycles WHERE bot_id = ? AND id NOT IN (SELECT id FROM bot_cycles WHERE bot_id = ? ORDER BY id DESC LIMIT ?)", botId, botId, KEEP_CYCLES);
		this.db.run("DELETE FROM bot_activity WHERE bot_id = ? AND id NOT IN (SELECT id FROM bot_activity WHERE bot_id = ? ORDER BY id DESC LIMIT ?)", botId, botId, KEEP_ACTIVITY);
	}
}
