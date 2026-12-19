// The routes that sign in to this machine's MCP servers, for the two callers that are not this gateway's own
// client API: another member (`/federation/manage/mcp/:name/sign-in`, under the same "Let my other machines
// manage this one" switch as the rest of /federation/manage) and this machine's CLI (`/admin/mcp/:name/sign-in`).
// The session runs here, through core.mcpSignIns: only its link, prompt, progress and the pasted address
// travel; tokens are kept by this machine and never sent. Register them before the generic `/mcp/:name/:action`
// route, which would take `sign-in` for an action. `who` checks the caller and names it for the log (`by`).
import type { Core } from "../app.ts";
import { HttpError, obj, type Req, type Router } from "../http.ts";
import { loginCall } from "./logins.ts";

export function mcpSignInRoutes(core: Core, r: Router, base: string, who: (q: Req) => string): void {
	const path = `${base}/:name/sign-in`;
	r.on("POST", path, (q) => loginCall(() => core.mcpSignIns.start(q.params.name!, who(q))));
	r.on("DELETE", path, (q) => loginCall(() => core.mcpSignIns.signOut(q.params.name!, who(q))));
	r.on("GET", `${path}/:id`, (q) => (who(q), loginCall(() => core.mcpSignIns.get(q.params.name!, q.params.id!))));
	r.on("POST", `${path}/:id/answer`, (q) => {
		who(q);
		const value = obj(q.body).value;
		if (typeof value !== "string") throw new HttpError(400, "value required");
		return loginCall(() => core.mcpSignIns.answer(q.params.name!, q.params.id!, value));
	});
	r.on("DELETE", `${path}/:id`, (q) => loginCall(() => core.mcpSignIns.cancel(q.params.name!, q.params.id!, who(q))));
}
