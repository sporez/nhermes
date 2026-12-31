// Exact FTS5 ranking can visit every matching message. Run it on one lazy, read-only connection
// per gateway. Only ids and snippets cross back. ChatIndex checks visibility again on the writer.
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { parentPort, Worker, workerData } from "node:worker_threads";
import type { AppDb } from "../store/db.ts";

type Query = {
	scope: { sql: string; params: string[] };
	matches: string[];
	limit: number;
	perChat: number;
	except: string;
	asking: string;
	after: number;
	before: number;
};
type Hit = { id: number; session_id: string; snippet: string };

function rank(db: DatabaseSync, q: Query): Hit[] {
	const { scope, matches, limit, perChat, asking } = q;
	const asked = asking ? db.prepare("SELECT MAX(row) AS last FROM chat_messages WHERE session_id = ? AND role != 'profile'").get(asking)?.last : undefined;
	const hits: Hit[] = [];
	const counts = new Map<string, number>();
	const seen = new Set<number>();
	// Node binds numbers as REAL. MATCH can ignore a REAL rowid constraint. Bind integers and
	// independently check the actual FTS row against the scoped winner.
	const snippet = db.prepare("SELECT rowid, snippet(chat_messages_fts, 0, '', '', '…', 48) AS text FROM chat_messages_fts WHERE chat_messages_fts MATCH ? AND rowid = ?");
	for (const match of matches) {
		for (;;) {
			const full = [...counts].filter(([, n]) => n >= perChat).map(([id]) => id);
			const skip = full.length ? "AND m.session_id NOT IN (" + full.map(() => "?").join(",") + ")" : "";
			const rows = db.prepare(
				`SELECT m.id, m.session_id FROM chat_messages_fts f CROSS JOIN chat_messages m ON m.id = f.rowid
				 WHERE chat_messages_fts MATCH ? AND m.session_id != ? AND NOT (m.session_id = ? AND m.row >= ?)
				 AND m.at >= ? AND m.at <= ? AND m.session_id IN (SELECT id FROM sessions WHERE ${scope.sql}) ${skip}
				 ORDER BY bm25(chat_messages_fts), m.at DESC LIMIT 400`,
			).all(match, q.except, asking, asked ?? 0, q.after, q.before, ...scope.params, ...full) as { id: number; session_id: string }[];
			for (const r of rows) {
				const n = counts.get(r.session_id) ?? 0;
				if (seen.has(r.id) || n >= perChat) continue;
				seen.add(r.id);
				counts.set(r.session_id, n + 1);
				const part = snippet.get(match, BigInt(r.id));
				if (part?.rowid !== r.id || typeof part.text !== "string") throw new Error("Could not read a search result.");
				hits.push({ ...r, snippet: part.text });
				if (hits.length >= limit) return hits;
			}
			// One busy chat can fill all 400 places. Repeat without saturated chats only if another can contribute.
			if (rows.length < 400 || !db.prepare(`SELECT 1 FROM sessions WHERE ${scope.sql} AND id NOT IN (${[...counts].map(() => "?").join(",")}) LIMIT 1`).get(...scope.params, ...counts.keys())) break;
		}
	}
	return hits;
}

if (parentPort && workerData?.kind === "chat-search") {
	const port = parentPort;
	const db = new DatabaseSync(workerData.path, { readOnly: true });
	db.exec("PRAGMA busy_timeout = 5000");
	port.on("message", (query: Query | null) => {
		if (!query) {
			db.close();
			port.close();
			return;
		}
		db.exec("BEGIN");
		try {
			port.postMessage(rank(db, query));
		} catch {
			port.postMessage(null);
		} finally {
			db.exec("ROLLBACK");
		}
	});
}

export class ChatSearch {
	private readonly db: AppDb;
	private worker?: Worker;
	private queue = Promise.resolve();
	private pending = 0;
	private closed = false;

	constructor(db: AppDb) {
		this.db = db;
	}

	async read(query: Query): Promise<Hit[]> {
		if (this.closed) return [];
		if (this.db.path === ":memory:") return rank(this.db.db, query);
		if (this.pending >= 32) throw new Error("Chat search is busy. Try again.");
		this.pending++;
		const next = this.queue.then(() => this.send(query));
		this.queue = next.then(() => {}, () => {});
		try {
			return await next;
		} finally {
			this.pending--;
		}
	}

	private async send(query: Query): Promise<Hit[]> {
		if (this.closed) return [];
		const worker = this.worker ??= new Worker(new URL("./chat-search.ts", import.meta.url), { workerData: { kind: "chat-search", path: this.db.path } });
		worker.ref();
		try {
			const hits = await new Promise<Hit[] | null>((resolve, reject) => {
				const failed = () => reject(new Error("Chat search stopped. Try again."));
				worker.once("error", failed);
				worker.once("exit", failed);
				worker.once("message", (rows: Hit[] | null) => {
					worker.off("error", failed);
					worker.off("exit", failed);
					resolve(rows);
				});
				worker.postMessage(query);
			});
			if (!hits) throw new Error("Chat search failed. Try again.");
			return hits;
		} catch (error) {
			this.worker = undefined;
			await worker.terminate();
			throw error;
		} finally {
			worker.unref();
		}
	}

	async close(): Promise<void> {
		this.closed = true;
		await this.queue;
		if (!this.worker) return;
		const worker = this.worker;
		this.worker = undefined;
		worker.ref();
		const exit = once(worker, "exit");
		worker.postMessage(null);
		await exit;
	}
}
