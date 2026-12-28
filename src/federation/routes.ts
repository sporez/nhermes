// Federation HTTP API. `/federation/hello` and `/federation/join` are open (a join proves itself with the
// invite secret); every other `/federation/*` route needs a member, checked by the server before the
// handler runs (`req.member`): by its TLS-PSK handshake. They are served on the encrypted port only; the main
// port answers 404 for all of `/federation/*`. The owner's side lives under `/admin/` (token).
import type { Core } from "../app.ts";
import { HttpError, obj, type Req, Router } from "../http.ts";
import { SecretError } from "../core/secrets.ts";
import { logger } from "../log.ts";
import { FederationError, type MemberRow } from "./members.ts";

const log = logger("federation");
import { publish } from "./roster.ts";

export const OPEN_FEDERATION_PATHS = new Set(["/federation/hello", "/federation/join"]);

/** Routes that change the network or this gateway's settings: a connection made with a replaced pair key cannot use them. */
export const KEY_CHANGING_PATHS = new Set(["/federation/rotate", "/federation/secrets", "/federation/introduce", "/federation/forget", "/federation/removed", "/federation/moved"]);

/** Path prefixes with the same restriction: these routes are only open to a connection made with the current pair key. */
export const KEY_CHANGING_PREFIXES = ["/federation/manage", "/federation/logins"];

function member(q: Req): MemberRow {
	if (!q.member) throw new HttpError(401, "Unauthorized");
	return q.member;
}

/** Turns membership errors into HTTP answers. */
export async function federationCall<T>(fn: () => T | Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof FederationError) throw new HttpError(error.status, error.message);
		throw error;
	}
}

export function federationRoutes(core: Core): Router {
	const r = new Router();
	const m = core.members;
	r.on("GET", "/federation/hello", () => m.hello());
	r.on("POST", "/federation/join", (q) => federationCall(() => m.acceptJoin(obj(q.body), q.psk ?? "")));
	r.on("GET", "/federation/ping", (q) => ({ name: m.self().name, from: member(q).name }));
	r.on("GET", "/federation/roster", (q) => (member(q), publish(core.profiles.list())));
	// What this machine shares with the caller, and the caller's nudge that the list it holds of ours is stale.
	// They read and refresh; neither changes a setting, so a connection on a replaced key may use them.
	r.on("GET", "/federation/mcp/shared", (q) => core.sharedMcp.view(member(q).name));
	r.on("POST", "/federation/mcp/call", async (q) => {
		const b = obj(q.body);
		if (typeof b.server !== "string" || typeof b.tool !== "string") throw new HttpError(400, "server and tool are required");
		return core.sharedMcp.call(member(q).name, b.server, b.tool, obj(b.args), q.signal);
	});
	r.on("POST", "/federation/mcp/events", (q) => {
		const b = obj(q.body);
		if (typeof b.server !== "string" || typeof b.event !== "string") throw new HttpError(400, "server and event are required");
		return core.sharedMcp.pollEvents(member(q).name, b.server, b.event, obj(b.args), typeof b.cursor === "string" ? b.cursor : null, q.signal);
	});
	r.on("POST", "/federation/mcp/changed", (q) => (void core.mcpRoster.refresh(member(q).node_id).catch(() => {}), { ok: true }));
	r.on("POST", "/federation/jobs/changed", (q) => (void core.jobRoster.refresh(member(q).node_id).catch(() => {}), { ok: true }));
	r.on("POST", "/federation/introduce", (q) => federationCall(() => (m.introduce(member(q), obj(q.body)), { ok: true })));
	r.on("POST", "/federation/forget", (q) => federationCall(() => (m.forget(member(q), obj(q.body)), { ok: true })));
	r.on("POST", "/federation/removed", (q) => (m.removed(member(q)), { ok: true }));
	r.on("POST", "/federation/rotate", (q) => federationCall(() => (m.acceptRotate(member(q), obj(q.body)), { ok: true })));
	r.on("POST", "/federation/moved", (q) => federationCall(() => (m.moved(member(q), obj(q.body)), { ok: true })));
	// A member with no notification transport asks this gateway to deliver for it. Only the local notifier is
	// used, never the network forwarder, so it cannot loop.
	r.on("POST", "/federation/notify", async (q) => {
		const from = member(q);
		const b = obj(q.body);
		const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : undefined);
		const title = str(b.title, 250)?.trim();
		const message = str(b.message, 1024);
		if (!title || message === undefined) throw new HttpError(400, "title and message are required");
		const priority = b.priority === -1 || b.priority === 0 || b.priority === 1 ? b.priority : undefined;
		if (core.localNotifier.name === "none") throw new HttpError(409, `${m.self().name} has no notification transport either`);
		// The name this gateway shows for that member's profile, so a client can place it; the member's session id is meaningless here.
		const profileName = str(b.profile, 100) ? `${str(b.profile, 100)}-${from.name}` : undefined;
		const profile = profileName && core.profiles.get(profileName) ? profileName : undefined;
		// A provider of that member's that needs signing in: the machine is the caller itself, whatever it says.
		const provider = str(obj(b.signIn).provider, 100);
		const mcpServer = str(obj(b.signIn).mcpServer, 100);
		const signIn = provider ? { provider, node: from.name } : mcpServer ? { mcpServer, node: from.name } : undefined;
		await core.localNotifier.send({ title, message, priority, url: str(b.url, 512), urlTitle: str(b.urlTitle, 100), profile, signIn });
		log.info("notification forwarded", { from: from.name, title: title.slice(0, 80) });
		return { ok: true };
	});
	// Another member sets a key here (only when this gateway's owner allowed it).
	r.on("POST", "/federation/secrets", async (q) => {
		const from = member(q);
		const b = obj(q.body);
		if (!m.managed()) throw new HttpError(403, `${m.self().name} does not accept keys from other machines; turn on "Let my other machines manage this one" in its Network settings`);
		const name = String(b.name ?? "");
		if (name === core.config.tokenEnv) throw new HttpError(400, "each machine keeps its own gateway token");
		try {
			const r = core.secrets.set(name, String(b.value ?? ""));
			log.info("key set by a member", { name, by: from.name });
			await core.logins.settled();
			return r;
		} catch (error) {
			if (error instanceof SecretError) throw new HttpError(error.status, error.message);
			throw error;
		}
	});
	return r;
}

export function federationAdminRoutes(core: Core): Router {
	const r = new Router();
	const m = core.members;
	r.on("GET", "/admin/members", () => ({ self: m.self(), members: m.list() }));
	r.on("POST", "/admin/federation/invite", (q) => {
		const url = obj(q.body).url;
		return federationCall(() => m.invite({ url: typeof url === "string" && url ? url : undefined }));
	});
	r.on("POST", "/admin/federation/preview", (q) => federationCall(() => m.preview(String(obj(q.body).code ?? ""))));
	r.on("POST", "/admin/federation/join", (q) => federationCall(async () => ({ members: await m.join(String(obj(q.body).code ?? "")) })));
	r.on("POST", "/admin/federation/leave", () => federationCall(async () => (await m.leave(), { ok: true })));
	r.on("DELETE", "/admin/members/:name", (q) => federationCall(async () => (await m.remove(q.params.name!), { ok: true })));
	r.on("POST", "/admin/members/:name/rotate", (q) => federationCall(async () => (await m.rotate(q.params.name!), { ok: true })));
	return r;
}
