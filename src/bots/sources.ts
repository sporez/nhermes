// What a persistent bot observes (docs/PERSISTENT-BOTS.md "Sources"). A source reads only what is new since its
// cursors and only what the bot's configuration allows, rechecked at every read; it never moves a cursor itself: the
// cycle applies the cursor updates together with its result, so a failed cycle reads the same messages again.
// Today the one source is chats: the owner's chats with chosen profiles of this gateway, by the Recent chats rules.
import { NOT_THE_OWNER } from "../agent/extensions.ts";
import { redact } from "../log.ts";
import type { Profiles } from "../core/profiles.ts";
import type { SessionRow, Sessions } from "../core/sessions.ts";
import type { BotRow, CursorUpdate, SourceConfig } from "./store.ts";

/** One thing a bot saw: for chats, one message. `ref` is unique and stable; evidence cites it. */
export type Observation = { ref: string; source: string; title: string; at: number; from: string; text: string; sessionId?: string };

export type Collected = {
	observations: Observation[];
	/** Applied only when the cycle succeeds (or at once when nothing was worth a model call). */
	advance: CursorUpdate[];
	/** Chats whose earlier new messages were left out to stay within the budget. */
	clipped: string[];
	/** Something is left for a later cycle (more chats than one cycle reads). */
	more: boolean;
};

export interface ObservationSource {
	kind: SourceConfig["kind"];
	collect(bot: BotRow, cfg: SourceConfig, cursors: ReadonlyMap<string, string>, budget: number): Promise<Collected>;
}

/** Bounds of one cycle's reading. */
export const CHAT_LIMITS = { chats: 8, perChat: 4000, perMessage: 800, budget: 16000, backfillS: 7 * 86400 };

type ChatCursor = { row: number; at: number };

function parseCursor(v: string | undefined): ChatCursor | undefined {
	if (!v) return undefined;
	try {
		const c = JSON.parse(v) as ChatCursor;
		return typeof c.row === "number" && typeof c.at === "number" ? c : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The owner's chats with the listed profiles (local ones only), by `Sessions.ownerChats`: no jobs, delegated work,
 * rooms, archived, ephemeral or project chats, chats with a member's profile, or work a member started. Chats with
 * memory off are left out too, and so is a chat with a run going (it is read once that finishes). A chat is read from
 * a week before the bot was made.
 */
export class ChatSource implements ObservationSource {
	readonly kind = "chats" as const;
	private readonly sessions: () => Sessions;
	private readonly profiles: Profiles;

	constructor(sessions: () => Sessions, profiles: Profiles) {
		this.sessions = sessions;
		this.profiles = profiles;
	}

	/** The profiles a bot may read: only this gateway's own. */
	allowed(cfg: SourceConfig): string[] {
		return cfg.profiles.filter((name) => {
			const p = this.profiles.get(name);
			return p !== undefined && !p.remote && !p.isPeer;
		});
	}

	private readable(profile: string, id: string): SessionRow | undefined {
		const row = this.sessions().ownerChat(profile, id);
		return row && row.context !== 0 ? row : undefined;
	}

	async collect(bot: BotRow, cfg: SourceConfig, cursors: ReadonlyMap<string, string>, budget: number): Promise<Collected> {
		const sessions = this.sessions();
		const since = bot.created_at - CHAT_LIMITS.backfillS;
		const candidates: SessionRow[] = [];
		for (const profile of this.allowed(cfg)) {
			for (const row of sessions.ownerChats(profile, { limit: 50 })) {
				if (row.context === 0 || row.last_active < since) continue;
				const c = parseCursor(cursors.get(row.id));
				if (c && row.last_active <= c.at) continue;
				candidates.push(row);
			}
		}
		candidates.sort((a, b) => b.last_active - a.last_active);
		const out: Collected = { observations: [], advance: [], clipped: [], more: false };
		let left = budget;
		let read = 0;
		for (const row of candidates) {
			if (read >= CHAT_LIMITS.chats || left < 200) {
				out.more = true;
				break;
			}
			if (sessions.isRunning(row.id)) continue;
			const cursor = parseCursor(cursors.get(row.id));
			const rows = await sessions.rows(row.id);
			// Access is checked again after the read: the chat may have been archived, deleted or moved meanwhile.
			const now = this.readable(row.profile, row.id);
			if (!now) continue;
			const fresh = rows.filter((r) => (r.role === "user" || r.role === "assistant") && r.row_id > (cursor?.row ?? -1) && r.text.trim());
			const last = rows.reduce((m, r) => Math.max(m, r.row_id), cursor?.row ?? -1);
			out.advance.push({ source: this.kind, key: row.id, cursor: JSON.stringify({ row: last, at: now.last_active } satisfies ChatCursor) });
			if (fresh.length === 0) continue;
			read++;
			const profileName = this.profiles.get(row.profile)?.displayName ?? row.profile;
			const room = Math.min(CHAT_LIMITS.perChat, left);
			const picked: Observation[] = [];
			let used = 0;
			// The newest part of a long chat first.
			for (const r of [...fresh].reverse()) {
				const body = redact(r.text.trim());
				const text = body.length > CHAT_LIMITS.perMessage ? `${body.slice(0, CHAT_LIMITS.perMessage)}…` : body;
				if (used + text.length > room && picked.length > 0) break;
				used += text.length;
				const from = r.role === "assistant" ? profileName : NOT_THE_OWNER.test(r.text) ? "gateway note" : "owner";
				picked.unshift({ ref: `chat:${row.id}#${r.row_id}`, source: this.kind, title: now.title || "Untitled chat", at: r.timestamp, from, text, sessionId: row.id });
			}
			if (picked.length < fresh.length) out.clipped.push(row.id);
			out.observations.push(...picked);
			left -= used;
		}
		return out;
	}
}
