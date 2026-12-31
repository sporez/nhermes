// The search index over the owner's chats: every message the owner, a profile or a bot wrote, by chat and position, in
// app.sqlite with FTS5 (ARCHITECTURE.md "Search index"). Derived from the Durable transcripts, never the
// source of truth: a chat is indexed again from where it stopped whenever it is newer than its index, and a deleted
// chat's messages leave by trigger. Tool output and reasoning are left out, known secrets are redacted before they
// are stored, and chats that are not kept are never indexed. The index holds every local chat: who may read one is
// decided at each query by the scope the caller passes: the Recent chats rules (`OWNER_CHAT`), or a bot's (`BOT_CHAT`,
// and `OWN_CHAT` for its one chat with the owner, which only that bot may read).
import { setImmediate } from "node:timers/promises";
import { NOT_THE_OWNER } from "../agent/extensions.ts";
import type { Engine } from "../engine/engine.ts";
import { projectTranscript } from "./transcript.ts";
import { logger, redact } from "../log.ts";
import type { AppDb } from "../store/db.ts";
import { ChatSearch } from "./chat-search.ts";
import type { Hub } from "./events.ts";
import { BOT_CHAT, OWN_CHAT, OWNER_CHAT, type SessionRow, type Sessions } from "./sessions.ts";

const log = logger("chat-index");

/** Whose chats a search may see: the owner's with these profiles; `bots` for what a bot may read of them (`BOT_CHAT`); `own`: a bot, for its own chat. */
export type ChatAccess = { profiles: readonly string[]; bots?: boolean; own?: string };
export type IndexedMessage = { session_id: string; row: number; role: "owner" | "profile" | "note"; at: number; text: string };
export type MessageHit = IndexedMessage & { title: string; profile: string; snippet: string };

/** The longest message indexed. A full read fetches the original from Durable when shortened. */
const MAX_TEXT = 50_000;

/** An FTS5 query from free text: every word as a prefix, all of them or any of them. */
export function matchQuery(text: string, all: boolean): string {
	const words = [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean))].slice(0, 12);
	return words.map((w) => `"${w}"*`).join(all ? " AND " : " OR ");
}

export class ChatIndex {
	private readonly db: AppDb;
	private readonly sessions: () => Sessions;
	private readonly engine: () => Engine;
	private readonly reader: ChatSearch;
	private readonly working = new Map<string, Promise<void>>();
	private off: (() => void) | undefined;
	private stopped = false;

	constructor(db: AppDb, sessions: () => Sessions, engine: () => Engine) {
		this.reader = new ChatSearch(db);
		this.engine = engine;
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

	async stop(): Promise<void> {
		this.stopped = true;
		this.off?.();
		await this.reader.close();
	}

	private stale(where: string, params: (string | number)[]): string[] {
		return this.db
			.all<{ id: string }>(
				`SELECT s.id FROM sessions s LEFT JOIN chat_index i ON i.session_id = s.id
				 WHERE s.kind IN ('chat', 'bot') AND s.deleted = 0 AND s.ephemeral = 0 AND s.remote_node IS NULL AND (i.entry_id IS NULL OR s.last_active > i.at) AND ${where}
				 ORDER BY s.last_active DESC`,
				...params,
			)
			.map((r) => r.id);
	}

	/** Brings the index up to date: every chat, or those `access` may see (before a search over them). */
	async refresh(access?: ChatAccess): Promise<void> {
		const scope = access ? this.scope(access) : { sql: "1 = 1", params: [] };
		const ids = this.stale(scope.sql, scope.params);
		for (const id of ids) {
			if (this.stopped) return;
			await this.update(id);
		}
	}

	/** Indexes a chat's new messages; one at a time per chat. */
	async update(id: string): Promise<void> {
		try {
			await this.enqueue(id);
		} catch (error) {
			if (!this.stopped) log.warn("could not index a chat", { session: id, error: error instanceof Error ? error.name : "unknown" });
		}
	}

	private enqueue(id: string): Promise<void> {
		const next = (this.working.get(id)?.catch(() => {}) ?? Promise.resolve())
			.then(() => this.index(id))
			.finally(() => {
				if (this.working.get(id) === next) this.working.delete(id);
			});
		this.working.set(id, next);
		return next;
	}

	private indexable(id: string): SessionRow | undefined {
		const row = this.sessions().get(id);
		return row && (row.kind === "chat" || row.kind === "bot") && !row.deleted && !row.ephemeral && !row.remote_node ? row : undefined;
	}

	private async index(id: string): Promise<void> {
		if (this.stopped) return;
		const before = this.indexable(id);
		if (!before) return;
		const progress = this.db.get<{ row: number; entry_id: number | null }>("SELECT row, entry_id FROM chat_index WHERE session_id = ?", id);
		const start = progress?.entry_id ?? 0;
		let ordinal = start ? progress!.row : 0;
		const insert = this.db.db.prepare("INSERT INTO chat_messages (session_id, row, role, at, text, original_entry) VALUES (?, ?, ?, ?, ?, ?)");
		let first = true;
		for await (const batch of this.engine().scan(before.conversation_id, 500, { min: start || undefined })) {
			if (this.stopped || this.indexable(id)?.conversation_id !== before.conversation_id) return;
			if (first && start && batch[0]?.id !== start) {
				// A truncated store cannot resume the old transcript. Discard its derived rows together.
				this.db.tx(() => {
					this.db.run("DELETE FROM chat_messages WHERE session_id = ?", id);
					this.db.run("DELETE FROM chat_index WHERE session_id = ?", id);
				});
				return this.index(id);
			}
			if (first && start && batch.length === 1) break;
			const entries = first && start ? batch.slice(1) : batch;
			const rows = projectTranscript(entries);
			this.db.tx(() => {
				// Legacy checkpoints have only a row number, which is not a Durable id.
				if (first && !start) this.db.run("DELETE FROM chat_messages WHERE session_id = ?", id);
				for (const r of rows) {
					if ((r.role !== "user" && r.role !== "assistant") || !r.text.trim()) continue;
					const role = r.role === "assistant" ? "profile" : NOT_THE_OWNER.test(r.text) ? "note" : "owner";
					const text = r.text.trim().slice(0, MAX_TEXT);
					insert.run(id, ordinal + r.row_id, role, r.timestamp, text, text === r.text ? null : entries[r.row_id - 1]!.id);
				}
				ordinal += entries.length; // Includes hidden entries and tools, even at batch boundaries.
				this.db.run("INSERT OR REPLACE INTO chat_index (session_id, row, at, entry_id) VALUES (?, ?, 0, ?)", id, ordinal, batch.at(-1)?.id ?? 0);
			});
			first = false;
			if (batch.length === 500) await setImmediate();
		}
		if (!this.stopped) this.db.run("UPDATE chat_index SET at = ? WHERE session_id = ? AND at != ?", before.last_active, id, before.last_active);
	}

	/** Raw spacing and full redacted words for a chat read, after checking access at the call site. */
	async words(id: string) {
		await this.enqueue(id);
		const chat = this.indexable(id);
		if (!chat) return [];
		const rows = this.db.all<{ role: string; text: string; original_entry: number | null }>(
			"SELECT role, text, original_entry FROM chat_messages WHERE session_id = ? ORDER BY row", id);
		const out: { role: string; text: string }[] = [];
		for (const r of rows) {
			let text = redact(r.text);
			if (r.original_entry !== null) {
				const original = await this.engine().entry(chat.conversation_id, r.original_entry);
				if (!original) throw new Error("The chat changed. Try again.");
				text = projectTranscript([original])[0]!.text;
			}
			out.push({ role: r.role === "profile" ? "assistant" : "user", text });
		}
		return out;
	}

	/** The SQL condition on `sessions` for what `access` may see, and its parameters. */
	private scope(access: ChatAccess): { sql: string; params: string[] } {
		const each = [...access.profiles.map(() => `(${access.bots ? BOT_CHAT : OWNER_CHAT})`), ...(access.own ? [`(${OWN_CHAT})`] : [])];
		return { sql: each.length ? `(${each.join(" OR ")})` : "0 = 1", params: [...access.profiles, ...(access.own ? [access.own] : [])] };
	}

	/**
	 * The best messages for some words: those with every word first, then (when few) those with any. `asking`: a chat that
	 * asks about itself, whose latest question and what came after it are left out, since they hold the words looked for.
	 */
	async search(access: ChatAccess, query: string, o: { limit?: number; perChat?: number; except?: string; asking?: string; after?: number; before?: number } = {}): Promise<MessageHit[]> {
		const matches = [...new Set([matchQuery(query, true), matchQuery(query, false)])].filter(Boolean);
		const perChat = o.perChat ?? 3;
		if (!matches.length || perChat <= 0) return [];
		await this.refresh(access);
		const scope = this.scope(access);
		const ranked = await this.reader.read({
			scope, matches, limit: Math.min(Math.max(1, o.limit ?? 10), 50), perChat,
			asking: o.asking ?? "", except: o.except ?? "", after: o.after ?? 0, before: o.before ?? Number.MAX_SAFE_INTEGER,
		});
		if (this.stopped || !ranked.length) return [];
		// A deletion, archive or project permission change could have committed during ranking.
		// Message ids are autoincrementing. Rebuilding the index cannot reuse a winning id.
		const get = this.db.db.prepare(`SELECT m.session_id, m.row, m.role, m.at, m.text, s.title, s.profile
			FROM chat_messages m JOIN sessions s ON s.id = m.session_id
			WHERE m.id = ? AND m.session_id = ? AND EXISTS (SELECT 1 FROM sessions WHERE id = m.session_id AND ${scope.sql})`);
		const hits: MessageHit[] = [];
		for (const r of ranked) {
			const hit = get.get(r.id, r.session_id, ...scope.params) as Omit<MessageHit, "snippet"> | undefined;
			if (hit) hits.push({ ...hit, text: redact(hit.text), snippet: redact(r.snippet) });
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
		return m ? { ...m, text: redact(m.text), title: chat.title, profile: chat.profile, snippet: "" } : undefined;
	}

	/** A chat's messages after or before a position, oldest first. The caller has checked the chat with `chat`. */
	messages(sessionId: string, o: { after?: number; before?: number; limit: number; newest?: boolean }): IndexedMessage[] {
		const rows = this.db.all<IndexedMessage>(
			`SELECT session_id, row, role, at, text FROM chat_messages WHERE session_id = ? AND row > ? AND row < ? ORDER BY row ${o.newest ? "DESC" : "ASC"} LIMIT ?`,
			sessionId, o.after ?? 0, o.before ?? Number.MAX_SAFE_INTEGER, o.limit,
		);
		for (const r of rows) r.text = redact(r.text);
		return o.newest ? rows.reverse() : rows;
	}
}
