// Owner project edits, item boundaries, cross-device updates, lifecycle and member access.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { Project } from "../../src/core/projects.ts";
import { registerSecret } from "../../src/log.ts";
import { ApiClient } from "../../src/remote/api-client.ts";
import { ApiSocketClient } from "./client.ts";
import { code, gateways } from "./network.ts";

type Result = { project: Project };
type Page = { items: Project[]; nextCursor: string | null };

test("projects: a second device learns of edits, including files, notes and project settings", async () => {
	const n = await gateways(["alpha"]);
	const g = n.list[0]!;
	const app = await ApiSocketClient.connect(g.port);
	try {
		assert.ok((await g.api<{ features: string[] }>("GET /")).features.includes("projects"));
		assert.deepEqual(await g.api("GET /projects"), { items: [], nextCursor: null });
		const { project } = await g.api<Result>("POST /projects", { name: "  Workshop " });
		assert.deepEqual((await app.waitEvent("projects.changed")).data, {});
		const { id } = project;
		assert.deepEqual(project, {
			id, name: "Workshop", instructions: "", defaultProfileId: null, mode: "standard", icon: "folder", color: "caramel", archived: false, pinned: false, botsCanRead: false, items: [],
		});
		const edits = { instructions: "Use metric units.", defaultProfileId: "alphamain", mode: "project", icon: "hammer", color: "green", pinned: true, botsCanRead: true };
		assert.deepEqual((await app.call<Result>("projects.update", { id, ...edits })).project, { ...project, ...edits });
		const path = `/projects/${id}`;
		const { project: archived } = await g.api<Result>(`PATCH ${path}`, { archived: true, defaultProfileId: null });
		assert.deepEqual(archived, { ...project, ...edits, archived: true, defaultProfileId: null });
		const file = { title: "Layout.md", kind: "file", body: "    Cabinet plan\n" };
		const upload = await g.api<Result>(`POST ${path}/items`, file);
		const itemId = upload.project.items[0]!.id;
		assert.deepEqual(upload.project.items, [{ id: itemId, ...file, pinned: false }]);
		const note = { title: "Width", kind: "note", body: "Six metres", pinned: true };
		const added = await app.call<Result>("projects.save", { id, ...note });
		assert.deepEqual(added.project.items.map((x) => x.kind), ["note", "file"]);
		const noteId = added.project.items[0]!.id;
		const edited = await app.call<Result>("projects.save", { id, itemId: noteId, kind: "note", title: note.title, body: "Five metres" });
		assert.deepEqual(edited.project.items[0], { ...note, id: noteId, body: "Five metres" });
		assert.deepEqual((await app.call<Page>("projects.list")).items, [edited.project]);
		assert.deepEqual((await g.api<Result>(`DELETE ${path}/items/${noteId}`)).project, upload.project);
		assert.deepEqual((await app.call<Result>("projects.remove", { id, itemId })).project, archived);
		assert.equal(app.eventsOf("projects.changed").length, 8);
	} finally {
		await app.close();
		await n.close();
	}
});

test("project deletion waits for a reply, then removes references and preserves the owner's chat", async () => {
	const n = await gateways(["alpha"]);
	const g = n.list[0]!;
	const app = await ApiSocketClient.connect(g.port);
	const release = Promise.withResolvers<void>();
	try {
		const { project: { id } } = await app.call<Result>("projects.create", { name: "Garden" });
		await app.call("projects.save", { id, title: "Plan", body: "Plant mint in a pot.", kind: "note" });
		const { session } = await app.call<{ session: { id: string } }>("sessions.create", { projectId: id, projectPrivate: true });
		await app.call("sessions.subscribe", { id: session.id });
		g.faux.setResponses([async () => {
			await release.promise;
			return fauxAssistantMessage("Mint.");
		}]);
		await app.call("sessions.submit", { id: session.id, text: "What should I plant?" });
		await app.waitEvent("turn.started");
		assert.equal(await code(app.call("projects.delete", { id })), "conflict");
		assert.equal(g.core.sessions.require(session.id).project_id, id);
		assert.equal(g.core.projects.require(id).items.length, 1);
		release.resolve();
		await app.waitEvent("turn.finished");
		assert.deepEqual(await g.api(`DELETE /projects/${id}`), { deleted: true });
		await app.waitEvent((e) => {
			const s = e.data.session as { id: string; projectId: string | null; projectPrivate: boolean } | undefined;
			return e.event === "session.updated" && s?.id === session.id && s.projectId === null && !s.projectPrivate;
		});
		assert.strictEqual(g.core.db.get("SELECT id FROM project_items WHERE project_id = ?", id), undefined);
		assert.ok((await g.core.sessions.rows(session.id)).some((x) => x.text === "Mint."));
		assert.equal(await code(app.call("projects.delete", { id })), "not_found");
	} finally {
		release.resolve();
		await app.close();
		await n.close();
	}
});

test("projects: scope item ids, page the catalogue, reject unknown profiles and oversized text, redact secrets", async () => {
	const n = await gateways(["alpha"]);
	const g = n.list[0]!;
	try {
		const secret = "private-test-value";
		registerSecret(secret);
		const { project: a } = await g.api<Result>("POST /projects", { name: "Garden", instructions: secret });
		const { project: b } = await g.api<Result>("POST /projects", { name: "Workshop", pinned: true });
		const note = { title: secret, body: `Memo ${secret}`, kind: "note" };
		const { project } = await g.api<Result>(`POST /projects/${a.id}/items`, note);
		const item = project.items[0]!;
		assert.deepEqual([project.instructions, item.title, item.body], ["[redacted]", "[redacted]", "Memo [redacted]"]);
		const wrong = `/projects/${b.id}/items`;
		assert.equal(await code(g.api(`DELETE ${wrong}/${item.id}`)), "not_found");
		assert.equal(await code(g.api(`POST ${wrong}`, { ...note, itemId: item.id })), "not_found");
		await assert.rejects(g.api("POST /projects", { name: "Shed", defaultProfileId: secret }), (e: Error) => !e.message.includes(secret));
		for (const [params, error] of [
			[{ name: " " }, "invalid_params"],
			[{ name: "House", mode: "shared" }, "invalid_params"],
			[{ name: "Hill", defaultProfileId: "nobody" }, "profile_not_found"],
			[{ name: "Mill", instructions: "x".repeat(16_001) }, "too_large"],
		] as const) {
			assert.equal(await code(g.api("POST /projects", params)), error);
		}
		assert.equal(await code(g.api(`POST ${wrong}`, { ...note, body: "x".repeat(200_001) })), "too_large");
		assert.equal(await code(g.api(`POST ${wrong}`, { ...note, body: "\0" })), "invalid_params");
		for (let i = 0; i < 7; i++) g.core.projects.create({ name: `New ${i}` });
		const first = await g.api<Page>("GET /projects");
		assert.equal(first.items[0]?.id, b.id);
		assert.deepEqual(first.items[1], project);
		assert.equal(first.nextCursor, "8");
		const second = await g.api<Page>("GET /projects", { cursor: first.nextCursor });
		assert.equal(second.nextCursor, null);
		assert.equal(new Set([...first.items, ...second.items].map((x) => x.id)).size, 9);
		assert.equal(await code(g.api("GET /projects", { cursor: "-1" })), "invalid_params");
	} finally {
		await n.close();
	}
});

test("the project text budget counts an edited document only once and released space can be reused", async () => {
	const n = await gateways(["alpha"]);
	const { projects } = n.list[0]!.core;
	try {
		const { id } = projects.create({ name: "Library" });
		const file = { kind: "file" as const, title: "Chapter", body: "x".repeat(200_000) };
		for (let i = 0; i < 5; i++) projects.save(id, file);
		const itemId = projects.require(id).items[0]!.id;
		assert.throws(() => projects.save(id, { ...file, body: "y" }), { status: 413 });
		projects.save(id, { ...file, itemId, body: file.body.slice(1) });
		assert.equal(projects.save(id, { ...file, body: "y" }).items.length, 6);
	} finally {
		await n.close();
	}
});

test("a network member cannot browse, change or listen for project edits", async () => {
	const n = await gateways(["alpha", "beta"]);
	const [a, b] = n.list;
	const member = await ApiClient.open(b!.core.members.target(a!.core.members.self().id)!, "alpha");
	try {
		const events: string[] = [];
		member.onEvent((e) => events.push(e.event));
		const { project } = await a!.api<Result>("POST /projects", { name: "Workshop", defaultProfileId: "betamain-beta" });
		assert.equal(project.defaultProfileId, "betamain-beta");
		for (const op of ["projects.create", "projects.update", "projects.delete", "projects.list", "projects.save", "projects.remove"]) {
			assert.equal(await code(member.call(op, { id: project.id, name: "Rename" })), "unknown_op", op);
		}
		assert.ok(!events.includes("projects.changed"));
	} finally {
		member.close();
		await n.close();
	}
});
