// Forward migrations of app.sqlite that move data, run on a database stopped at the version before them.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { AppDb } from "../../src/store/db.ts";
import { tempDir } from "../helpers.ts";

/** A database at `version` with `prepare` applied, then opened again so the later migrations run on it. */
function upgradeFrom(path: string, version: number, prepare: (db: AppDb) => void): AppDb {
	const db = new AppDb(path);
	// Recreate the older schema before replaying migrations that add columns.
	if (version < 38) db.db.exec("DROP TABLE bot_mentions; ALTER TABLE bot_cycles DROP COLUMN lookups;");
	if (version < 37) db.db.exec("ALTER TABLE memories DROP COLUMN bot_id");
	if (version < 36) db.db.exec("ALTER TABLE sessions DROP COLUMN fast; ALTER TABLE sessions DROP COLUMN remote_fast; ALTER TABLE remote_profiles DROP COLUMN fast;");
	if (version < 34) db.db.exec("ALTER TABLE bots DROP COLUMN keys");
	if (version < 35) db.db.exec("DROP TABLE remote_jobs");
	if (version < 32) db.db.exec("DROP TABLE side_requests");
	if (version < 31) db.db.exec("ALTER TABLE mcp_snapshots DROP COLUMN events");
	if (version < 30) db.db.exec("ALTER TABLE bots DROP COLUMN mcp; ALTER TABLE bots DROP COLUMN ahead; ALTER TABLE bot_cycles DROP COLUMN servers;");
	if (version < 29) db.db.exec("ALTER TABLE projects DROP COLUMN bots_can_read");
	if (version < 28) db.db.exec(`
		DROP TABLE bot_messages;
		ALTER TABLE opportunities DROP COLUMN told_at;
		${["submission_id", "cursors", "usage_before", "steps"].map((c) => `ALTER TABLE bot_cycles DROP COLUMN ${c};`).join("")}
		${["chat_session", "work_session", "reach_out", "chat_seen_at"].map((c) => `ALTER TABLE bots DROP COLUMN ${c};`).join("")}
		ALTER TABLE sessions DROP COLUMN bot_id;
	`);
	if (version < 27) db.db.exec("DROP TRIGGER sessions_unindex; DROP TABLE chat_messages_fts; DROP TABLE chat_messages; DROP TABLE chat_index;");
	if (version < 26) db.db.exec("DROP TABLE bot_activity; DROP TABLE opportunities; DROP TABLE bot_cycles; DROP TABLE bot_cursors; DROP TABLE bots;");
	if (version < 25) db.db.exec(`
		ALTER TABLE sessions RENAME COLUMN profile TO bot;
		DROP INDEX sessions_profile_recent;
		CREATE INDEX sessions_bot_recent ON sessions(bot, deleted, last_active DESC);
		ALTER TABLE profile_overrides RENAME COLUMN profile TO bot;
		ALTER TABLE profile_overrides RENAME TO bot_overrides;
		ALTER TABLE audit RENAME COLUMN profile TO bot;
		ALTER TABLE skill_usage RENAME COLUMN profile TO bot;
		ALTER TABLE jobs RENAME COLUMN profile TO bot;
		ALTER TABLE remote_profiles RENAME COLUMN profile TO bot;
		ALTER TABLE remote_profiles RENAME TO remote_bots;
		ALTER TABLE reviews RENAME COLUMN profile TO bot;
		ALTER TABLE attachments RENAME COLUMN profile TO bot;
		ALTER TABLE projects RENAME COLUMN default_profile_id TO default_bot_id;
	`);
	if (version < 24) db.db.exec("DROP TABLE remote_mcp");
	if (version < 23) db.db.exec(`
		ALTER TABLE sessions DROP COLUMN ephemeral;
		ALTER TABLE sessions DROP COLUMN context;
	`);
	if (version < 22) db.db.exec(`
		DROP INDEX sessions_project_recent;
		ALTER TABLE sessions DROP COLUMN project_id;
		ALTER TABLE sessions DROP COLUMN project_private;
		ALTER TABLE sessions DROP COLUMN project_relay;
		DROP TABLE project_items;
		DROP TABLE projects;
	`);
	db.run("UPDATE schema_version SET version = ?", version);
	prepare(db);
	db.close();
	return new AppDb(path);
}

test("existing chats have no project and keep their history on upgrade", async () => {
	const { dir, cleanup } = await tempDir();
	try {
		const db = upgradeFrom(join(dir, "chats.sqlite"), 21, (prior) => {
			prior.run("INSERT INTO sessions (id, conversation_id, bot, title, created_at, last_active) VALUES ('chat', 7, 'main', 'Workshop', 1, 2)");
		});
		const chat = db.get<object>("SELECT conversation_id, title, project_id, project_private, project_relay FROM sessions WHERE id = 'chat'");
		assert.deepEqual({ ...chat }, { conversation_id: 7, title: "Workshop", project_id: null, project_private: 0, project_relay: 0 });
		db.close();
	} finally {
		await cleanup();
	}
});

test("existing chats are kept and see the owner's memory on upgrade", async () => {
	const { dir, cleanup } = await tempDir();
	try {
		const db = upgradeFrom(join(dir, "quick.sqlite"), 22, (prior) => {
			prior.run("INSERT INTO sessions (id, conversation_id, bot, title, created_at, last_active) VALUES ('chat', 7, 'main', 'Workshop', 1, 2)");
		});
		assert.deepEqual({ ...db.get<object>("SELECT title, ephemeral, context FROM sessions WHERE id = 'chat'") }, { title: "Workshop", ephemeral: 0, context: 1 });
		db.close();
	} finally {
		await cleanup();
	}
});

test("the three network switches become one, on only if all three were on", async () => {
	const { dir, cleanup } = await tempDir();
	try {
		const flags = (on: string[]) => (db: AppDb) => {
			db.run("DELETE FROM settings WHERE key LIKE 'federation.%'");
			for (const k of ["acceptSecrets", "acceptBotEdits", "acceptLogins"]) db.run("INSERT INTO settings (key, value) VALUES (?, ?)", `federation.${k}`, on.includes(k) ? "1" : "0");
		};
		const managed = (db: AppDb) => db.all<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key LIKE 'federation.%'").map((r) => [r.key, r.value]);
		const all = upgradeFrom(join(dir, "all.sqlite"), 20, flags(["acceptSecrets", "acceptBotEdits", "acceptLogins"]));
		assert.deepEqual(managed(all), [["federation.managed", "1"]]);
		all.close();
		const some = upgradeFrom(join(dir, "some.sqlite"), 20, flags(["acceptBotEdits", "acceptLogins"]));
		assert.deepEqual(managed(some), [["federation.managed", "0"]]);
		some.close();
	} finally {
		await cleanup();
	}
});

test("what was called a bot is a profile: chats, tasks, members' lists and projects keep their rows", async () => {
	const { dir, cleanup } = await tempDir();
	try {
		const db = upgradeFrom(join(dir, "rename.sqlite"), 24, (prior) => {
			prior.run("INSERT INTO sessions (id, conversation_id, bot, title, created_at, last_active) VALUES ('chat', 7, 'main', 'Workshop', 1, 2)");
			prior.run("INSERT INTO remote_bots (node_id, bot, display_name, description, model, updated_at) VALUES ('n1', 'nas', 'NAS', '', 'faux/faux-1', 1)");
			prior.run("INSERT INTO projects (id, name, instructions, default_bot_id, mode, icon, color, pinned, archived) VALUES ('p', 'Home', '', 'main', 'standard', 'house', 'blue', 0, 0)");
		});
		assert.deepEqual({ ...db.get<object>("SELECT profile, title FROM sessions WHERE id = 'chat'") }, { profile: "main", title: "Workshop" });
		assert.deepEqual({ ...db.get<object>("SELECT node_id, profile FROM remote_profiles") }, { node_id: "n1", profile: "nas" });
		assert.deepEqual({ ...db.get<object>("SELECT default_profile_id, bots_can_read FROM projects WHERE id = 'p'") }, { default_profile_id: "main", bots_can_read: 0 }, "and stay closed to bots");
		assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'sessions_profile_recent'"));
		db.close();
	} finally {
		await cleanup();
	}
});

test("a memory a bot saved in its profile's memory is marked as that bot's on upgrade", async () => {
	const { dir, cleanup } = await tempDir();
	try {
		const db = upgradeFrom(join(dir, "bots.sqlite"), 36, (prior) => {
			for (const [id, bot] of [["bots-chat", "wren-1"], ["chat", null]]) prior.run("INSERT INTO sessions (id, conversation_id, profile, title, created_at, last_active, bot_id) VALUES (?, ?, 'main', '', 1, 2, ?)", id!, id!.length, bot!);
			for (const source of ["session:bots-chat", "session:chat", "session:gone", "owner", ""]) prior.run("INSERT INTO memories (owner, kind, title, body, tags, source, pinned, created_at, updated_at) VALUES ('main', 'fact', '', ?, '', ?, 0, 1, 2)", `from ${source}`, source);
		});
		assert.deepEqual(db.all<{ source: string; bot_id: string | null }>("SELECT source, bot_id FROM memories ORDER BY id").map((m) => [m.source, m.bot_id]), [["session:bots-chat", "wren-1"], ["session:chat", null], ["session:gone", null], ["owner", null], ["", null]]);
		assert.equal(db.all("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'chat'").length, 2, "still found by its words");
		db.close();
	} finally {
		await cleanup();
	}
});
