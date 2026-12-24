// Persistent bots on the client API (docs/API.md "Bots"): a bot, its opportunities, cycles and activity as JSON.
// Times are Unix milliseconds; what the bot wrote is its summaries and evidence, never the model's reasoning.
import type { BotView } from "../../bots/bots.ts";
import { type ActivityRow, type CycleRow, type OpportunityRow, parseEvidence, parseList, type SourceConfig } from "../../bots/store.ts";

const ms = (s: number | null) => (s === null ? null : Math.round(s * 1000));

export const sourceJson = (s: SourceConfig) => ({ kind: s.kind, profileIds: s.profiles });

export function botJson(v: BotView) {
	const r = v.row;
	return {
		id: r.id,
		name: r.name,
		role: r.role,
		focus: r.focus,
		profileId: r.profile,
		model: r.model,
		effectiveModel: v.effectiveModel,
		intervalMinutes: Math.round(r.interval_s / 60),
		enabled: r.enabled === 1,
		state: v.state,
		statusText: v.statusText,
		sources: v.sources.map(sourceJson),
		mcpServers: v.servers,
		builtinTools: v.builtin.map((g) => ({ name: g.name, write: g.write === true })),
		canWrite: r.can_write === 1,
		backgroundWrite: r.background_write === 1,
		wakeLimit: r.wake_limit,
		// `rest` says nothing any more: apps already installed cannot read a bot without it.
		nextLook: v.ahead ? { at: ms(v.ahead.at), reason: v.ahead.reason, rest: false } : null,
		dailyTokens: r.daily_tokens,
		appearance: v.appearance,
		notes: r.notes,
		chatId: v.chatId,
		replying: v.replying,
		reachOut: r.reach_out === 1,
		unread: v.unread,
		openOpportunities: v.openOpportunities,
		lastActivityAt: ms(v.lastActivityAt),
		lastCycleAt: ms(r.last_cycle_at),
		lastCheckedAt: ms(r.last_checked_at),
		nextRunAt: r.enabled ? ms(r.next_run_at) : null,
		lastError: r.last_error || null,
		failures: r.failures,
		usage24h: { inputTokens: v.usage24h.input, outputTokens: v.usage24h.output, costUsd: v.usage24h.cost, cycles: v.usage24h.cycles },
		createdAt: ms(r.created_at),
		updatedAt: ms(r.updated_at),
	};
}

export function opportunityJson(o: OpportunityRow) {
	return {
		id: o.id,
		botId: o.bot_id,
		title: o.title,
		description: o.description,
		relevance: o.relevance,
		nextAction: o.next_action,
		priority: o.priority,
		status: o.status,
		evidence: parseEvidence(o).map((e) => ({ ref: e.ref, sessionId: e.sessionId ?? null, title: e.title, quote: e.quote, at: ms(e.at) })),
		reviewAt: ms(o.review_at),
		expiresAt: ms(o.expires_at),
		feedback: o.feedback ? { rating: o.feedback, note: o.feedback_note, at: ms(o.feedback_at) } : null,
		mergedInto: o.merged_into,
		toldAt: ms(o.told_at),
		closedReason: o.closed_reason || null,
		createdAt: ms(o.created_at),
		updatedAt: ms(o.updated_at),
		closedAt: ms(o.closed_at),
	};
}

export function cycleJson(c: CycleRow) {
	return {
		id: String(c.id),
		trigger: c.trigger,
		status: c.status,
		startedAt: ms(c.started_at),
		finishedAt: ms(c.finished_at),
		chats: c.chats,
		steps: c.steps,
		servers: parseList(c.servers),
		created: c.created,
		updated: c.updated,
		closed: c.closed,
		summary: c.summary,
		model: c.model,
		usage: { inputTokens: c.input_tokens, outputTokens: c.output_tokens, costUsd: c.cost_usd },
		error: c.error || null,
	};
}

export function activityJson(a: ActivityRow) {
	return { id: String(a.id), at: ms(a.at), kind: a.kind, text: a.text, opportunityId: a.opportunity_id, cycleId: a.cycle_id === null ? null : String(a.cycle_id) };
}
