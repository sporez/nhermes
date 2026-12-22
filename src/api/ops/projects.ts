// The owner manages projects on this gateway. Network members have no catalogue or editing access.
import type { Project } from "../../core/projects.ts";
import { redact } from "../../log.ts";
import { ApiError } from "../errors.ts";
import { profileOf } from "../lookup.ts";
import type { Op, OpContext } from "../ops.ts";
import type { Params } from "../params.ts";

function fields(p: Params, cx: OpContext) {
	const patch: Partial<Omit<Project, "id" | "items">> = {};
	for (const key of ["name", "instructions", "icon", "color"] as const) {
		const value = p.optStr(key);
		if (value !== undefined) patch[key] = value;
	}
	for (const key of ["pinned", "archived", "botsCanRead"] as const) {
		const value = p.optBool(key);
		if (value !== undefined) patch[key] = value;
	}
	const mode = p.optEnum("mode", ["standard", "project"] as const);
	if (mode !== undefined) patch.mode = mode;
	if (p.raw.defaultProfileId === null) patch.defaultProfileId = null;
	else if (p.has("defaultProfileId")) patch.defaultProfileId = profileOf(cx, redact(p.str("defaultProfileId"))).name;
	return patch;
}

export const projectOps: Op[] = [
	{
		name: "projects.list",
		http: "GET /projects",
		handle: (p, cx) => {
			const offset = Number(p.optStr("cursor") ?? "0");
			if (!Number.isSafeInteger(offset) || offset < 0) throw new ApiError("invalid_params", "Use the cursor returned by the last project list.");
			return cx.core.projects.list(offset);
		},
	},
	{
		name: "projects.create",
		http: "POST /projects",
		handle: (p, cx) => ({ project: cx.core.projects.create({ ...fields(p, cx), name: p.str("name") }) }),
	},
	{
		name: "projects.update",
		http: "PATCH /projects/:id",
		handle: (p, cx) => {
			const patch = fields(p, cx);
			if (!Object.keys(patch).length) throw new ApiError("invalid_params", "Choose a project setting to change.");
			return { project: cx.core.projects.update(p.str("id"), patch) };
		},
	},
	{
		name: "projects.delete",
		http: "DELETE /projects/:id",
		handle: (p, cx) => {
			cx.core.projects.delete(p.str("id"));
			return { deleted: true };
		},
	},
	{
		name: "projects.save",
		http: "POST /projects/:id/items",
		handle: (p, cx) => {
			const kind = p.optEnum("kind", ["file", "note"] as const);
			if (!kind) throw new ApiError("invalid_params", "Choose a file or a note.");
			const project = cx.core.projects.save(p.str("id"), {
				itemId: p.optStr("itemId"), kind, title: p.str("title"), body: p.str("body"), pinned: p.optBool("pinned"),
			});
			return { project };
		},
	},
	{
		name: "projects.remove",
		http: "DELETE /projects/:id/items/:itemId",
		handle: (p, cx) => ({ project: cx.core.projects.remove(p.str("id"), p.str("itemId")) }),
	},
];
