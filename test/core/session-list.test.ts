// Compare the optimized catalogue to the original LIKE filters and an explicit stable tie breaker.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ListOptions } from "../../src/core/sessions.ts";
import { fauxModels, tempDir, testCore } from "../helpers.ts";

test("catalogue candidates preserve LIKE, stable ties, exact totals and exceptions across edits and deletes", async (t) => {
	const { dir, cleanup } = await tempDir();
	const core = await testCore(dir, { models: fauxModels().models });
	t.after(async () => { await core.close(); await cleanup(); });
	await core.sessions.history.prepare();
	const { db, sessions } = core;
	const insert = db.db.prepare("INSERT INTO sessions(id, conversation_id, profile, kind, title, preview, archived, pinned, created_at, last_active, ephemeral) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
	db.tx(() => {
		for (let i = 1; i <= 1200; i++) insert.run("s" + i, i, i % 3 ? "main" : "ops", i === 11 ? "room" : "chat", "Title " + i, i % 13 ? "plain" : "Résumé and PDF abc_123", +(i % 7 === 0), +(i % 19 === 0), i % 4, i % 5, +(i % 41 === 0));
	});
	const verify = (o: ListOptions, profile?: string) => {
		const filter = ["deleted=0", "ephemeral=0", "(kind NOT IN ('room','delegate','bot','bot-work')" + (o.exceptUnless ? " OR id='s11')" : ")")];
		if (profile) filter.push("profile='ops'");
		if (o.archived !== "include") filter.push(o.archived === "exclude" ? "archived=0" : "archived=1");
		const order = o.order === "recent" ? "pinned DESC, last_active DESC" : "created_at DESC";
		const needle = "%" + o.search + "%";
		const expected = db.all<{ id: string }>(`SELECT id FROM sessions NOT INDEXED WHERE ${filter.join(" AND ")} AND (title LIKE ? OR preview LIKE ?) ORDER BY ${order}, rowid ASC`, needle, needle);
		const page = sessions.list(profile, o);
		assert.equal(page.total, expected.length);
		assert.deepEqual(page.rows.map((r) => r.id), expected.slice(o.offset, o.offset + o.limit).map((r) => r.id));
	};
	const base: ListOptions = { limit: 37, offset: 0, order: "recent", archived: "include", exceptKinds: ["room", "delegate", "bot", "bot-work"] };
	for (const search of ["", "tit", "Title 11", "it_e 1%", "résumé", "bc_", "A%C_1", "abc_123", "PDF", "p", "%_", 'a"b', "missing"]) {
		for (const archived of ["include", "only", "exclude"] as const) {
			verify({ ...base, search, archived });
			verify({ ...base, archived, order: "created", offset: 15, search, exceptUnless: ["s11"] });
			verify({ ...base, archived, offset: 38, search }, "ops");
		}
	}
	db.run("UPDATE sessions SET title = 'After rename', preview = 'new preview', pinned=1 WHERE id='s13'");
	verify({ ...base, search: "rename" });
	verify({ ...base, search: "new preview" });
	verify({ ...base, search: "abc_123" });
	db.run("UPDATE sessions SET deleted=1 WHERE id='s13'");
	verify({ ...base, search: "rename" });
	db.run("UPDATE sessions SET ephemeral=0, title='Kept chat' WHERE id='s41'");
	verify({ ...base, search: "Kept" });
});
