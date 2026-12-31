// Sparse pointers into a conversation's append-only history. Pi owns visibility (including forks).
// Keep only positions and the same short handles cards use. Always fetch content through the engine.
import { setImmediate } from "node:timers/promises";
import type { Engine, EntryRecord } from "../engine/engine.ts";
import { logger } from "../log.ts";
import type { AppDb } from "../store/db.ts";
import { cardHandle } from "./cards.ts";
import { compactionItem, opensTurn, type RunRecord } from "./turns.ts";

const log = logger("history");

type Position = { entry: number; boundary: number; summary: number | null };
type Tool = { role: string; content?: string | { type: string; id?: string }[]; toolCallId?: string };

export class HistoryIndex {
	private readonly db: AppDb;
	private readonly engine: Engine;
	private stopped = false;
	private readonly working = new Map<number, Promise<void>>();

	constructor(db: AppDb, engine: Engine) {
		this.db = db;
		this.engine = engine;
	}

	/** One-time backfill on upgrade, resumed at the last committed batch after an interruption. */
	async prepare(): Promise<void> {
		let after = 0;
		while (!this.stopped) {
			await setImmediate();
			if (this.stopped) return;
			const rows = this.db.all<{ conversation_id: number }>(`SELECT conversation_id FROM sessions
				LEFT JOIN history_position ON conversation = conversation_id
				WHERE conversation_id > ? AND deleted = 0 AND remote_node IS NULL AND (ready IS NULL OR ready = 0)
				ORDER BY conversation_id LIMIT 64`, after);
			if (!rows.length) return;
			for (const row of rows) {
				if (this.stopped) return;
				after = row.conversation_id;
				await this.catchUp(after);
			}
		}
	}

	stop(): void {
		this.stopped = true;
	}

	async catchUp(id: number): Promise<void> {
		try {
			await this.sync(id);
		} catch (error) {
			if (!this.stopped) log.warn("could not index conversation", { id, error: error instanceof Error ? error.name : "unknown" });
		}
	}

	/** Serialize readers with the run-finished catch-up. A reader also covers writes made since that event. */
	sync(id: number): Promise<void> {
		const next = (this.working.get(id)?.catch(() => {}) ?? Promise.resolve()).then(() => this.advance(id)).finally(() => {
			if (this.working.get(id) === next) this.working.delete(id);
		});
		this.working.set(id, next);
		return next;
	}

	private async advance(id: number): Promise<void> {
		if (this.stopped) return;
		const pos = this.db.get<Position>("SELECT entry, boundary, summary FROM history_position WHERE conversation = ?", id)
			?? { entry: 0, boundary: 0, summary: null };
		const start = pos.entry;
		// Include the checkpoint on the first read. A shorter restored store invalidates the derived positions.
		for await (const batch of this.engine.scan(id, 500, { min: start || undefined })) {
			if (this.stopped || !this.db.get("SELECT 1 FROM sessions WHERE conversation_id = ? AND deleted = 0", id)) return;
			if (start && pos.entry === start && batch[0]?.id !== start) {
				this.db.run("DELETE FROM history_position WHERE conversation = ?", id);
				return this.advance(id);
			}
			if (start && batch.at(-1)?.id === start) break;
			this.db.tx(() => {
				if (!pos.entry) this.db.run("INSERT OR IGNORE INTO history_position VALUES (?, 0, 0, NULL, 0)", id);
				for (const e of batch) {
					if (e.id === start) continue;
					if (opensTurn(e) || e.kind === "nh.notice" || e.kind === "pi.compaction") pos.boundary = e.id;
					if (e.kind === "pi.compaction" && compactionItem(e).summary) pos.summary = e.id;
					if (e.kind === "nh.run") {
						// A record in its own turn is already in every window that could need it.
						const turn = (e.data as RunRecord).turn;
						const user = typeof turn === "string" ? Number(turn.slice(1)) : NaN;
						if (Number.isSafeInteger(user) && user > 0 && user < pos.boundary && turn === "t" + user) this.db.run("INSERT OR REPLACE INTO late_runs VALUES (?, ?, ?)", id, user, e.id);
					}
					const m = e.model?.[0] as Tool | undefined;
					if (m?.role === "assistant" && Array.isArray(m.content)) {
						for (const b of m.content) if (b.type === "toolCall" && b.id) this.db.run("INSERT OR IGNORE INTO tool_entries VALUES (?, ?, ?, 0)", id, cardHandle(b.id), e.id);
					} else if (m?.role === "toolResult" && m.toolCallId) {
						this.db.run("INSERT INTO tool_entries VALUES (?, ?, ?, 1)", id, cardHandle(m.toolCallId), e.id);
					}
					pos.entry = e.id;
				}
				this.db.run("UPDATE history_position SET entry = ?, boundary = ?, summary = ?, ready = 0 WHERE conversation = ?", pos.entry, pos.boundary, pos.summary, id);
			});
			if (batch.length === 500) await setImmediate();
		}
		if (this.stopped) return;
		this.db.run("UPDATE history_position SET ready = 1 WHERE conversation = ? AND ready = 0", id);
	}

	async late(id: number, first: number, end: number): Promise<EntryRecord[]> {
		await this.sync(id);
		return this.load(id, this.db.all("SELECT entry FROM late_runs WHERE conversation = ? AND user BETWEEN ? AND ? AND entry > ? ORDER BY entry", id, first, end, end));
	}

	async summary(id: number) {
		await this.sync(id);
		const entry = this.db.get<Position>("SELECT summary FROM history_position WHERE conversation = ?", id)?.summary;
		if (entry) return this.engine.entry(id, entry);
	}

	/** Include every collision. Callers check actual call ids or reject ambiguous card handles. */
	async tools(id: number, handle: string) {
		await this.sync(id);
		return this.load(id, this.db.all("SELECT entry FROM tool_entries WHERE conversation = ? AND handle = ? ORDER BY entry", id, handle));
	}

	/** Stop at the first visible call, even if a provider has reused its id many times. */
	async *calls(id: number, handle: string) {
		await this.sync(id);
		let after = 0;
		for (;;) {
			const row = this.db.get<{ entry: number }>(`SELECT entry FROM tool_entries WHERE conversation = ? AND handle = ?
				AND result = 0 AND entry > ? ORDER BY entry LIMIT 1`, id, handle, after);
			if (!row) return;
			after = row.entry;
			yield after;
		}
	}

	async recentTools(id: number, limit: number) {
		await this.sync(id);
		// One model reply can make many calls. Include all their results at the cutoff.
		return this.load(id, this.db.all(`SELECT DISTINCT entry FROM tool_entries WHERE conversation = ?
			AND entry >= (SELECT min(entry) FROM (SELECT entry FROM tool_entries WHERE conversation = ?
				AND result = 0 ORDER BY entry DESC LIMIT ?)) ORDER BY entry`, id, id, limit));
	}

	private async load(id: number, rows: { entry: number }[]) {
		const out: EntryRecord[] = [];
		for (const row of rows) {
			const entry = await this.engine.entry(id, row.entry);
			if (entry) out.push(entry);
		}
		return out;
	}
}
