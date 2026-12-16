// Forward migrations of app.sqlite that move data, run on a database stopped at the version before them.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { AppDb } from "../../src/store/db.ts";
import { tempDir } from "../helpers.ts";

/** A database at `version` with `prepare` applied, then opened again so the later migrations run on it. */
function upgradeFrom(path: string, version: number, prepare: (db: AppDb) => void): AppDb {
	const db = new AppDb(path);
	db.run("UPDATE schema_version SET version = ?", version);
	prepare(db);
	db.close();
	return new AppDb(path);
}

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
