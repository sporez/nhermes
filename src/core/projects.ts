// A project owns a brief and reference documents. Its chats remain ordinary sessions, even after deletion.
import { randomUUID } from "node:crypto";
import { redact } from "../log.ts";
import type { AppDb } from "../store/db.ts";
import type { Hub } from "./events.ts";
import type { Sessions } from "./sessions.ts";

export type ProjectItem = { id: string; title: string; body: string; kind: "file" | "note"; pinned: boolean };
export type Project = {
	id: string;
	name: string;
	instructions: string;
	defaultProfileId: string | null;
	mode: "standard" | "project";
	icon: string;
	color: string;
	pinned: boolean;
	archived: boolean;
	/** Bots may read the project's shared chats, never its private ones. */
	botsCanRead: boolean;
	items: ProjectItem[];
};

type Fields = Omit<Project, "id" | "items">;
type ProjectRow = Omit<Project, "items" | "pinned" | "archived" | "botsCanRead"> & { pinned: number; archived: number; botsCanRead: number };
type ItemRow = Omit<ProjectItem, "pinned"> & { pinned: number };
type SaveItem = Pick<ProjectItem, "title" | "body" | "kind"> & { pinned?: boolean; itemId?: string };

// Even with JSON escaping, a page of full projects stays below the socket's 64 MiB frame limit.
const PAGE_SIZE = 8;
const MAX_ITEMS = 256;
const MAX_TOTAL = 1_000_000;

export class ProjectError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

function checked(label: string, raw: string, max: number, allowBlank = false): string {
	const value = redact(raw);
	if (!allowBlank && !value.trim()) throw new ProjectError(400, `${label} cannot be blank.`);
	if (value.includes("\0")) throw new ProjectError(400, `${label} must be text.`);
	if (value.length > max) throw new ProjectError(413, `${label} must be at most ${max} characters.`);
	return value;
}

export class Projects {
	private readonly db: AppDb;
	private readonly hub: Hub;
	private readonly sessions: () => Sessions;

	constructor(db: AppDb, hub: Hub, sessions: () => Sessions) {
		this.db = db;
		this.hub = hub;
		this.sessions = sessions;
	}

	list(offset = 0): { items: Project[]; nextCursor: string | null } {
		const rows = this.db.all<{ id: string }>("SELECT id FROM projects ORDER BY pinned DESC, name COLLATE NOCASE, id LIMIT ? OFFSET ?", PAGE_SIZE + 1, offset);
		return {
			items: rows.slice(0, PAGE_SIZE).map(({ id }) => this.require(id)),
			nextCursor: rows.length > PAGE_SIZE ? String(offset + PAGE_SIZE) : null,
		};
	}

	get(id: string): Project | undefined {
		const row = this.db.get<ProjectRow>("SELECT id, name, instructions, default_profile_id AS defaultProfileId, mode, icon, color, pinned, archived, bots_can_read AS botsCanRead FROM projects WHERE id = ?", id);
		if (!row) return undefined;
		const items = this.db.all<ItemRow>("SELECT id, title, body, kind, pinned FROM project_items WHERE project_id = ? ORDER BY pinned DESC, rowid DESC", id);
		// Known secrets can change after a document was saved. Filter again before an app or profile sees it.
		return {
			...row,
			name: redact(row.name),
			instructions: redact(row.instructions),
			icon: redact(row.icon),
			color: redact(row.color),
			pinned: Boolean(row.pinned),
			archived: Boolean(row.archived),
			botsCanRead: Boolean(row.botsCanRead),
			items: items.map((item) => ({ ...item, title: redact(item.title), body: redact(item.body), pinned: Boolean(item.pinned) })),
		};
	}

	require(id: string): Project {
		const project = this.get(id);
		if (!project) throw new ProjectError(404, "This project no longer exists.");
		return project;
	}

	create(fields: Partial<Fields> & { name: string }): Project {
		const id = randomUUID();
		this.write(id, {
			instructions: "", defaultProfileId: null, mode: "standard", icon: "folder", color: "caramel", pinned: false, archived: false, botsCanRead: false,
			...fields,
		});
		return this.changed(id);
	}

	update(id: string, patch: Partial<Fields>): Project {
		const existing = this.require(id);
		this.write(id, { ...existing, ...patch });
		return this.changed(id);
	}

	private write(id: string, fields: Fields): void {
		this.db.run(
			`INSERT INTO projects(id, name, instructions, default_profile_id, mode, icon, color, pinned, archived, bots_can_read)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET name = excluded.name, instructions = excluded.instructions, default_profile_id = excluded.default_profile_id,
			 mode = excluded.mode, icon = excluded.icon, color = excluded.color, pinned = excluded.pinned, archived = excluded.archived, bots_can_read = excluded.bots_can_read`,
			id,
			checked("Project name", fields.name.trim(), 120),
			checked("Instructions", fields.instructions, 16_000, true),
			fields.defaultProfileId,
			fields.mode,
			checked("Icon", fields.icon.trim(), 64),
			checked("Color", fields.color.trim(), 64),
			Number(fields.pinned),
			Number(fields.archived),
			Number(fields.botsCanRead),
		);
	}

	save(id: string, item: SaveItem): Project {
		const { items } = this.require(id);
		const prior = items.find((x) => x.id === item.itemId);
		if (item.itemId !== undefined && !prior) throw new ProjectError(404, "No such item in this project.");
		if (!prior && items.length >= MAX_ITEMS) throw new ProjectError(413, `A project can hold up to ${MAX_ITEMS} files and notes.`);
		const title = checked("Title", item.title.trim(), 200);
		const body = checked("Document", item.body, 200_000);
		const total = items.reduce((sum, x) => sum + (x === prior ? 0 : x.body.length), body.length);
		if (total > MAX_TOTAL) throw new ProjectError(413, "The files and notes in this project would exceed one million characters.");
		const pinned = Number(item.pinned ?? prior?.pinned ?? false);
		if (prior) {
			this.db.run("UPDATE project_items SET title = ?, body = ?, kind = ?, pinned = ? WHERE project_id = ? AND id = ?", title, body, item.kind, pinned, id, prior.id);
		} else {
			this.db.run("INSERT INTO project_items(id, project_id, title, body, kind, pinned) VALUES (?, ?, ?, ?, ?, ?)", randomUUID(), id, title, body, item.kind, pinned);
		}
		return this.changed(id);
	}

	remove(id: string, itemId: string): Project {
		if (!this.db.run("DELETE FROM project_items WHERE project_id = ? AND id = ?", id, itemId).changes) throw new ProjectError(404, "No such item in this project.");
		return this.changed(id);
	}

	private changed(id: string): Project {
		this.hub.publishGlobal({ type: "projects.changed" });
		return this.require(id);
	}

	delete(id: string): void {
		const chats = this.db.tx(() => {
			const linked = this.db.all<{ id: string; profile: string }>("SELECT id, profile FROM sessions WHERE project_id = ? AND deleted = 0", id);
			if (linked.some((s) => this.sessions().isRunning(s.id))) throw new ProjectError(409, "Wait for the project's chats to finish before deleting it.");
			this.db.run("UPDATE sessions SET project_id = NULL, project_private = 0, recap = NULL WHERE project_id = ?", id);
			if (!this.db.run("DELETE FROM projects WHERE id = ?", id).changes) throw new ProjectError(404, "This project no longer exists.");
			return linked;
		});
		for (const chat of chats) this.hub.publishGlobal({ type: "sessions.changed", profile: chat.profile, sessionId: chat.id });
		this.hub.publishGlobal({ type: "projects.changed" });
	}
}
