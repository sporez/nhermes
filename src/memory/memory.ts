// Durable agent memory, separate from conversation history (which Pi Durable owns). Each item has one
// owner: a profile name, "shared:<space>" for a shared space, or "bot:<id>" for a bot. A profile reads and writes its own
// items and the shared spaces its config lists; nothing is merged across profiles automatically. A bot also reads what its
// profile reads, and keeps what it saves to itself unless it says otherwise; it changes only what it saved, wherever that
// is. Search is SQLite FTS5.
import type { AppDb } from "../store/db.ts";

export type MemoryKind = "fact" | "note";

export type MemoryItem = {
	id: number;
	owner: string;
	kind: MemoryKind;
	title: string;
	body: string;
	tags: string;
	source: string;
	pinned: number;
	/** The bot that saved it, in whoever's memory it is. */
	bot_id: string | null;
	created_at: number;
	updated_at: number;
};

export class MemoryAccessError extends Error {
	override name = "MemoryAccessError";
}

export const sharedOwner = (space: string) => `shared:${space}`;
export const botOwner = (id: string) => `bot:${id}`;

/** Whose memory is reached: a profile's, by its name, with its shared spaces; with `bot`, that bot's, made from the profile. */
export type MemoryScope = { name: string; sharedMemory: string[]; bot?: string };

/** How a bot names its profile's memory where a shared space can be named. */
export const PROFILE_SPACE = "profile";

/**
 * What the owner's own screens (the panel, the client API) may touch for one memory owner, a profile's name,
 * `shared:<space>` or `bot:<id>`: that one's own items. The caller checks that it exists.
 */
export function ownerScope(owner: string): { scope: MemoryScope; space?: string } {
	if (owner.startsWith("shared:")) {
		const space = owner.slice(7);
		return { scope: { name: "(panel)", sharedMemory: [space] }, space };
	}
	return { scope: { name: owner, sharedMemory: [] } };
}

/** Turns free text into an FTS5 query: each word as a prefix term, OR-ed, so partial matches still rank. */
export function ftsQuery(text: string): string {
	const words = text
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter((w) => w.length > 1)
		.slice(0, 12);
	return words.map((w) => `"${w}"*`).join(" OR ");
}

export class MemoryStore {
	private readonly db: AppDb;

	constructor(db: AppDb) {
		this.db = db;
	}

	/** Owners a profile may read and write: itself and its shared spaces. A bot reads its own too. */
	scopes(who: MemoryScope): string[] {
		return [...(who.bot ? [botOwner(who.bot)] : []), who.name, ...who.sharedMemory.map(sharedOwner)];
	}

	private check(who: MemoryScope, owner: string): void {
		if (!this.scopes(who).includes(owner)) throw new MemoryAccessError(`no access to memory "${owner}"`);
	}

	/** Whose memory `space` names for a caller: its own when it names none. */
	private named(who: MemoryScope, space: string | undefined): string {
		const own = who.bot ? botOwner(who.bot) : who.name;
		const owner = !space ? own : who.bot && space === PROFILE_SPACE ? who.name : sharedOwner(space);
		this.check(who, owner);
		return owner;
	}

	/** An item a caller may change: for a bot, only one it saved. */
	private changeable(who: MemoryScope, item: MemoryItem): void {
		this.check(who, item.owner);
		if (who.bot && item.bot_id !== who.bot) throw new MemoryAccessError(`memory #${item.id} was not saved by you; you can change and delete only what you saved`);
	}

	/** What a bot pins stays in front of that bot. In front of every chat with a profile is the owner's or the profile's to put it. */
	private pinnable(who: MemoryScope, owner: string): boolean {
		return !who.bot || owner === botOwner(who.bot);
	}

	add(who: MemoryScope, item: { body: string; title?: string; kind?: MemoryKind; tags?: string[]; pinned?: boolean; space?: string; source?: string }): MemoryItem {
		const owner = this.named(who, item.space);
		const now = Date.now() / 1000;
		const r = this.db.run(
			"INSERT INTO memories (owner, kind, title, body, tags, source, pinned, bot_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			owner,
			item.kind ?? "fact",
			(item.title ?? "").trim(),
			item.body.trim(),
			(item.tags ?? []).join(" "),
			item.source ?? "",
			item.pinned && this.pinnable(who, owner) ? 1 : 0,
			who.bot ?? null,
			now,
			now,
		);
		return this.get(r.lastInsertRowid)!;
	}

	get(id: number): MemoryItem | undefined {
		return this.db.get<MemoryItem>("SELECT * FROM memories WHERE id = ?", id);
	}

	update(who: MemoryScope, id: number, patch: { body?: string; title?: string; pinned?: boolean; tags?: string[] }): MemoryItem {
		const item = this.get(id);
		if (!item) throw new MemoryAccessError(`no memory #${id}`);
		this.changeable(who, item);
		if (patch.pinned && !this.pinnable(who, item.owner)) throw new MemoryAccessError("you can pin only what is in your own memory");
		this.db.run(
			"UPDATE memories SET body = ?, title = ?, pinned = ?, tags = ?, updated_at = ? WHERE id = ?",
			patch.body?.trim() ?? item.body,
			patch.title?.trim() ?? item.title,
			patch.pinned === undefined ? item.pinned : patch.pinned ? 1 : 0,
			patch.tags ? patch.tags.join(" ") : item.tags,
			Date.now() / 1000,
			id,
		);
		return this.get(id)!;
	}

	forget(who: MemoryScope, id: number): boolean {
		const item = this.get(id);
		if (!item) return false;
		this.changeable(who, item);
		return this.db.run("DELETE FROM memories WHERE id = ?", id).changes > 0;
	}

	/** Puts an item in another's memory, for the owner's screens. Who saved it stays, so a bot can still change its own. */
	move(id: number, owner: string): MemoryItem {
		this.db.run("UPDATE memories SET owner = ? WHERE id = ?", owner, id);
		return this.get(id)!;
	}

	/** Deletes everything one owner has. */
	clear(owner: string): void {
		this.db.run("DELETE FROM memories WHERE owner = ?", owner);
	}

	search(who: MemoryScope, query: string, opts: { limit?: number; space?: string } = {}): MemoryItem[] {
		const owners = opts.space ? [this.named(who, opts.space)] : this.scopes(who);
		const limit = Math.min(opts.limit ?? 8, 50);
		const marks = owners.map(() => "?").join(",");
		const q = ftsQuery(query);
		if (!q) return this.list(who, { limit, space: opts.space });
		return this.db.all<MemoryItem>(
			`SELECT m.* FROM memories_fts f JOIN memories m ON m.id = f.rowid
			 WHERE memories_fts MATCH ? AND m.owner IN (${marks})
			 ORDER BY bm25(memories_fts, 3.0, 1.0, 2.0), m.updated_at DESC LIMIT ?`,
			q,
			...owners,
			limit,
		);
	}

	list(who: MemoryScope, opts: { limit?: number; space?: string; pinnedOnly?: boolean } = {}): MemoryItem[] {
		const owners = opts.space ? [this.named(who, opts.space)] : this.scopes(who);
		const marks = owners.map(() => "?").join(",");
		return this.db.all<MemoryItem>(
			`SELECT * FROM memories WHERE owner IN (${marks}) ${opts.pinnedOnly ? "AND pinned = 1" : ""} ORDER BY pinned DESC, updated_at DESC LIMIT ?`,
			...owners,
			Math.min(opts.limit ?? 50, 500),
		);
	}

	/** The shared spaces that hold at least one item, whether or not a profile still lists them. */
	spacesInUse(): string[] {
		return this.db.all<{ owner: string }>("SELECT DISTINCT owner FROM memories WHERE owner LIKE 'shared:%'").map((r) => r.owner.slice(7));
	}

	count(who: MemoryScope): number {
		const owners = this.scopes(who);
		return this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM memories WHERE owner IN (${owners.map(() => "?").join(",")})`, ...owners)?.n ?? 0;
	}
}

/** One item on a line. For a bot (`who`), also which are its profile's and not its own. */
export function formatItem(m: MemoryItem, who?: MemoryScope): string {
	const where = m.owner.startsWith("shared:") || (who?.bot && m.owner === who.name) ? ` [${m.owner}]` : "";
	const title = m.title ? `${m.title}: ` : "";
	return `#${m.id}${where}${m.pinned ? " (pinned)" : ""} ${title}${m.body}`;
}
