// Page boundaries are real user entries. Only the projector determines whether a notice is a turn.
import type { HistoryIndex } from "./history-index.ts";
import type { Engine, EntryRecord } from "../engine/engine.ts";
import type { LiveSession } from "./live.ts";
import { opensTurn, projectTurns, type Turn } from "./turns.ts";

type Page = { turns: Turn[]; nextCursor: string | null };

/** A nonempty notice is either a turn itself or evidence of a user turn before it. */
function notice(entry: EntryRecord): boolean {
	return entry.kind === "pi.compaction" || (entry.kind === "nh.notice" && Boolean((entry.data as { text?: string } | undefined)?.text));
}

export class TurnPages {
	private readonly engine: Engine;
	private readonly history: HistoryIndex;

	constructor(engine: Engine, history: HistoryIndex) {
		this.engine = engine;
		this.history = history;
	}

	/** Oldest first, excluding the cursor. Only the projector can decide whether a notice is a turn. */
	async read(live: LiveSession, limit: number, cursor?: string): Promise<Page | undefined> {
		const end = cursor ? Number(cursor.slice(1)) : undefined;
		if (cursor && (!/^[tn][1-9]\d*$/.test(cursor) || !Number.isSafeInteger(end))) return;
		const { entries, more } = await this.window(live.convId, limit, end);
		const newest = entries.at(-1);
		if (!newest) return cursor ? undefined : { turns: [], nextCursor: null };
		if (cursor && (newest.id !== end || !(cursor.startsWith("t") ? opensTurn(newest) : notice(newest)))) return;
		// A record past the cursor determines the status at close, but must not end a turn before a notice.
		if (end !== undefined) entries.push(...await this.history.late(live.convId, entries[0]!.id, end));
		const turns = projectTurns(entries, cursor ? undefined : { running: live.running, partial: live.partial() });
		if (cursor && turns.pop()?.id !== cursor) return;
		const start = Math.max(0, turns.length - limit);
		return { turns: turns.slice(start), nextCursor: more || start > 0 ? turns[start]!.id : null };
	}

	/** A user always opens a turn. Read through at most limit users before the cursor, then look
	 * for proof that another turn exists without projecting it. Keep the cursor for validation. */
	private async window(id: number, limit: number, end: number | undefined) {
		const entries: EntryRecord[] = [];
		let users = 0;
		const size = Math.min(500, Math.max(16, 2 * (limit + 1) + (end === undefined ? 0 : 1)));
		for await (const batch of this.engine.entriesBackwards(id, size, { max: end })) {
			if (!entries.length && end !== undefined && batch[0]?.id !== end) break;
			for (const entry of batch) {
				if (users === limit) {
					if (opensTurn(entry) || notice(entry)) return { entries: entries.reverse(), more: true };
					continue;
				}
				entries.push(entry);
				if (entry.id !== end && opensTurn(entry)) users++;
			}
		}
		return { entries: entries.reverse(), more: false };
	}
}
