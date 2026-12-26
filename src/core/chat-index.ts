// The search index over the owner's chats: every message the owner or a profile wrote, by chat and position, in
// app.sqlite with FTS5 (ARCHITECTURE.md "Search index"). Derived from the Durable transcripts, never the
// source of truth: a chat is indexed again from where it stopped whenever it is newer than its index, and a deleted
// chat's messages leave by trigger. Tool output and reasoning are left out, known secrets are redacted before they
// are stored, and chats that are not kept are never indexed. The index holds every local chat: who may read one is
// decided at each query by the scope the caller passes: the Recent chats rules (`OWNER_CHAT`), or a bot's (`BOT_CHAT`).
import { NOT_THE_OWNER } from "../agent/extensions.ts";
import { logger } from "../log.ts";
import type { AppDb } from "../store/db.ts";
import type { Hub } from "./events.ts";
import { BOT_CHAT, OWNER_CHAT, type SessionRow, type Sessions } from "./sessions.ts";

const log = logger("chat-index");

/** Whose chats a search may see: the owner's with these profiles; `bots` for what a bot may read of them (`BOT_CHAT`). */
export type ChatAccess = { profiles: readonly string[]; bots?: boolean };
export type IndexedMessage = { session_id: string; row: number; role: "owner" | "profile" | "note"; at: number; text: string };
export type MessageHit = IndexedMessage & { title: string; profile: string; snippet: string };

/** The longest message kept: a pasted log is found by its beginning. */
const MAX_TEXT = 50_000;

/** An FTS5 query from free text: every word as a prefix, all of them or any of them. */
export function matchQuery(text: string, all: boolean): string {
	const words = [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean))].slice(0, 12);
	return words.map((w) => `"${w}"*`).join(all ? " AND " : " OR ");
}

export class ChatIndex {
	private readonly db: AppDb;
	private readonly sessions: () => Sessions;
	private readonly working = new Map<string, Promise<void>>();
	private off: (() => void) | undefined;
	private stopped = false;

	constructor(db: AppDb, sessions: () => Sessions) {
		this.db = db;
		this.sessions = sessions;
	}

	/** Indexes what is missing in the background, and each chat as its runs end. */
	start(hub: Hub): void {
		this.off = hub.subscribeAll((id, e) => {
			if (e.type === "run.finished") void this.update(id);
		});
		void this.refresh();
	}

	stop(): void {
		this.stopped = true;
		this.off?.();
	}

	private stale(where: string, params: (string | number)[]): string[] {
		return this.db
			.all<{ id: string }>(
				`SELECT s.id FROM sessions s LEFT JOIN chat_index i ON i.session_id = s.id
				 WHERE s.kind = 'chat' AND s.deleted = 0 AND s.ephemeral = 0 AND s.remote_node IS NULL AND (i.at IS NULL OR s.last_active > i.at) AND ${where}
				 ORDER BY s.last_active DESC`,
				...params,
			)
			.map((r) => r.id);
	}

	/** Brings the index up to date: every chat, or those with some profiles (before a search over them). */
	async refresh(profiles?: readonly string[]): Promise<void> {
		if (profiles?.length === 0) return;
		const ids = profiles ? this.stale(`s.profile IN (${profiles.map(() => "?").join(",")})`, [...profiles]) : this.stale("1 = 1", []);
		for (const id of ids) {
			if (this.stopped) return;
			await this.update(id);
		}
	}

	/** Indexes a chat's new messages; one at a time per chat. */
	update(id: string): Promise<void> {
		const next = (this.working.get(id) ?? Promise.resolve())
			.then(() => this.index(id))
			.catch((error: unknown) => {
				if (!this.stopped) log.warn("could not index a chat", { session: id, error: error instanceof Error ? error.name : "unknown" });
			})
			.finally(() => {
				if (this.working.get(id) === next) this.working.delete(id);
			});
		this.working.set(id, next);
		return next;
	}

	private indexable(id: string): SessionRow | undefined {
		const row = this.sessions().get(id);
		return row && row.kind === "chat" && !row.deleted && !row.ephemeral && !row.remote_node ? row : undefined;
	}

	private async index(id: string): Promise<void> {
		const before = this.indexable(id);
		if (!before || this.stopped) return;
		const rows = await this.sessions().rows(id);
		// Deleted while it was read: nothing of it is kept.
		if (this.stopped || !this.indexable(id)) return;
		const from = this.db.get<{ row: number }>("SELECT row FROM chat_index WHERE session_id = ?", id)?.row ?? 0;
		this.db.tx(() => {
			let last = from;
			for (const r of rows) {
				last = Math.max(last, r.row_id);
				if (r.row_id <= from || (r.role !== "user" && r.role !== "assistant") || !r.text.trim()) continue;
				const role = r.role === "assistant" ? "profile" : NOT_THE_OWNER.test(r.text) ? "note" : "owner";
				this.db.run("INSERT OR IGNORE INTO chat_messages (session_id, row, role, at, text) VALUES (?, ?, ?, ?, ?)", id, r.row_id, role, r.timestamp, r.text.trim().slice(0, MAX_TEXT));
			}
			this.db.run("INSERT INTO chat_index (session_id, row, at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET row = excluded.row, at = excluded.at", id, last, before.last_active);
		});
	}

	/** The SQL condition on `sessions` for what `access` may see, and its parameters. */
	private scope(access: ChatAccess): { sql: string; params: string[] } {
		if (access.profiles.length === 0) return { sql: "0 = 1", params: [] };
		const one = `(${access.bots ? BOT_CHAT : OWNER_CHAT})`;
		return { sql: `(${access.profiles.map(() => one).join(" OR ")})`, params: [...access.profiles] };
	}

	/** The best messages for some words: those with every word first, then (when few) those with any. */
	async search(access: ChatAccess, query: string, o: { limit?: number; perChat?: number; except?: string; after?: number; before?: number } = {}): Promise<MessageHit[]> {
		await this.refresh(access.profiles);
		const limit = Math.min(Math.max(1, o.limit ?? 10), 50);
		const perChat = o.perChat ?? 3;
		const scope = this.scope(access);
		const hits: MessageHit[] = [];
		const counts = new Map<string, number>();
		const seen = new Set<string>();
		for (const all of [true, false]) {
			const match = matchQuery(query, all);
			if (!match) return [];
			const rows = this.db.all<MessageHit>(
				`SELECT m.session_id, m.row, m.role, m.at, m.text, s.title, s.profile, snippet(chat_messages_fts, 0, '', '', '…', 48) AS snippet
				 FROM chat_messages_fts f JOIN chat_messages m ON m.id = f.rowid JOIN sessions s ON s.id = m.session_id
				 WHERE chat_messages_fts MATCH ? AND s.id != ? AND m.at >= ? AND m.at <= ? AND s.id IN (SELECT id FROM sessions WHERE ${scope.sql})
				 ORDER BY bm25(chat_messages_fts), m.at DESC LIMIT 400`,
				match, o.except ?? "", o.after ?? 0, o.before ?? Number.MAX_SAFE_INTEGER, ...scope.params,
			);
			for (const r of rows) {
				const key = `${r.session_id}#${r.row}`;
				const n = counts.get(r.session_id) ?? 0;
				if (hits.length >= limit) return hits;
				if (seen.has(key) || n >= perChat) continue;
				seen.add(key);
				counts.set(r.session_id, n + 1);
				hits.push(r);
			}
		}
		return hits;
	}

	/** A chat `access` may see. */
	chat(access: ChatAccess, id: string): SessionRow | undefined {
		const scope = this.scope(access);
		return this.db.get<SessionRow>(`SELECT * FROM sessions WHERE ${scope.sql} AND id = ?`, ...scope.params, id);
	}

	/** The chats `access` may see, latest first; `search`: words in the title or the last answer. */
	chats(access: ChatAccess, o: { limit: number; activeAfter?: number; before?: number; except?: string; search?: string }): SessionRow[] {
		const scope = this.scope(access);
		const words = o.search ? `%${o.search}%` : "%";
		return this.db.all<SessionRow>(`SELECT * FROM sessions WHERE ${scope.sql} AND id != ? AND last_active > ? AND last_active < ? AND (title LIKE ? OR preview LIKE ?) ORDER BY last_active DESC LIMIT ?`, ...scope.params, o.except ?? "", o.activeAfter ?? 0, o.before ?? Number.MAX_SAFE_INTEGER, words, words, o.limit);
	}

	/** One message, when its chat may be seen. */
	message(access: ChatAccess, sessionId: string, row: number): MessageHit | undefined {
		const chat = this.chat(access, sessionId);
		const m = chat && this.db.get<IndexedMessage>("SELECT session_id, row, role, at, text FROM chat_messages WHERE session_id = ? AND row = ?", sessionId, row);
		return m ? { ...m, title: chat.title, profile: chat.profile, snippet: "" } : undefined;
	}

	/** A chat's messages after or before a position, oldest first. The caller has checked the chat with `chat`. */
	messages(sessionId: string, o: { after?: number; before?: number; limit: number; newest?: boolean }): IndexedMessage[] {
		const rows = this.db.all<IndexedMessage>(
			`SELECT session_id, row, role, at, text FROM chat_messages WHERE session_id = ? AND row > ? AND row < ? ORDER BY row ${o.newest ? "DESC" : "ASC"} LIMIT ?`,
			sessionId, o.after ?? 0, o.before ?? Number.MAX_SAFE_INTEGER, o.limit,
		);
		return o.newest ? rows.reverse() : rows;
	}
}
