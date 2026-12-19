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
