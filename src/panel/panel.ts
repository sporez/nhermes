// The web control panel at /panel: static files (src/panel/static) and a JSON API under /panel/api that
// calls the gateway's services in-process. The gateway token never reaches the browser. Without a panel
// password anyone on the LAN can use it (the owner's choice); with one, a login cookie is required.
// Either way, every change must come from the panel's own page: a custom header that cross-site pages
// cannot send without a CORS preflight (never granted), a matching Origin, and a Host that is an address
// or a local name (so a public DNS name pointed at this machine cannot reach it from a browser).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { configView } from "../admin.ts";
import type { Core } from "../app.ts";
import { APPROVAL_MODES, type ApprovalMode, type ProfileConfig, ConfigError } from "../config.ts";
import type { Profile } from "../core/profiles.ts";
import { updateAllJson } from "../api/shapes/network.ts";
import { loadAction, pruneActions, startPiUpdate } from "../core/actions.ts";
import { clientAddresses, gatewayToken } from "../core/connect.ts";
import { describeSpec } from "../core/schedule.ts";
import { specOf } from "../core/scheduler.ts";
import type { SessionSpend } from "../core/sessions.ts";
import { ProfileKeyError } from "../core/profile-keys.ts";
import { SecretError } from "../core/secrets.ts";
import { UpdateError } from "../core/updates.ts";
import type { ProfilePatch, GatewayPatch } from "../core/settings.ts";
import { loginCall, remoteLoginRoutes } from "../federation/logins.ts";
import { mcpSignInRoutes } from "../federation/mcp-sign-in.ts";
import { manageCall } from "../federation/manage-client.ts";
import { sendKey, sendSavedKey } from "../federation/secrets.ts";
import { RemoteError } from "../remote/api-client.ts";
import { FederationError } from "../federation/members.ts";
import { HttpError, obj, readJson, type Req, Router, sendJson } from "../http.ts";
import { logger } from "../log.ts";
import { MemoryAccessError, ownerScope } from "../memory/memory.ts";
import { mcpAction, mcpDetail, mcpEdit, mcpList, mcpPatch } from "../mcp/manage.ts";
import { PanelAuth } from "./auth.ts";
import { modelChoices, promptView, skillsView } from "./views.ts";

const log = logger("panel");
const STATIC_DIR = join(import.meta.dirname, "static");
const SCRIPTS = ["panel.js", "core.js", "profiles.js", "network.js", "sessions.js", "memory.js", "keys.js", "status.js", "gateway.js", "logins.js", "signin.js", "mcp.js", "mcp-shared.js"];
const FILES: Record<string, string> = { "": "index.html", "index.html": "index.html", "panel.css": "panel.css", ...Object.fromEntries(SCRIPTS.map((n) => [n, n])) };
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8" };
const OPEN = new Set(["/panel/api/session", "/panel/api/login"]);

/** Splits a Host header into host and port; null when it is not a well-formed `host`, `host:port` or `[v6]:port`. */
function parseHost(value: string): string | null {
	if (/[\x00-\x20\x7f/\\@?#]/.test(value)) return null;
	const bracket = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(value);
	if (bracket) return bracket[1]!.includes(":") ? bracket[1]!.toLowerCase() : null;
	const m = /^([^:]+)(?::(\d{1,5}))?$/.exec(value);
	return m ? m[1]!.toLowerCase() : null;
}

/** Host names a browser on the LAN or tailnet uses for this machine. */
export function localHost(hostHeader: string | undefined, nodeUrl?: string): boolean {
	if (!hostHeader) return false;
	const host = parseHost(hostHeader);
	if (host === null) return false;
	if (host.includes(":")) return true;
	if (/^\d+(\.\d+){3}$/.test(host)) return host.split(".").every((o) => o.length <= 3 && Number(o) <= 255);
	if (host === "localhost" || !host.includes(".")) return true;
	if (/\.(local|lan|home|home\.arpa|internal|ts\.net)$/.test(host)) return true;
	return nodeUrl !== undefined && new URL(nodeUrl).hostname.toLowerCase() === host;
}

/** Whether a proxy in front says the browser used HTTPS (the cookie then gets `Secure`). */
function viaHttps(req: IncomingMessage): boolean {
	const proto = req.headers["x-forwarded-proto"];
	return (Array.isArray(proto) ? proto[0] : proto)?.split(",")[0]?.trim().toLowerCase() === "https";
}

function str(v: unknown, what: string): string {
	if (typeof v !== "string" || !v.trim()) throw new HttpError(400, `${what} is required`);
	return v;
}

export class Panel {
	private readonly core: Core;
	readonly auth: PanelAuth;
	private readonly api: Router;
	/** A chat's spend, read again only when the chat changed. */
	private readonly spends = new Map<string, { key: string; spend: SessionSpend }>();

	constructor(core: Core) {
		this.core = core;
		this.auth = new PanelAuth(core.db);
		this.api = this.routes();
	}

	async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
		const method = req.method ?? "GET";
		try {
			if (!this.core.config.panel.enabled) throw new HttpError(404, "Not Found");
			if (!localHost(req.headers.host, this.core.config.node.url)) throw new HttpError(403, "open the panel by this machine's address or local name");
			if (url.pathname === "/panel") {
				res.writeHead(301, { location: "/panel/" });
				return void res.end();
			}
			if (!url.pathname.startsWith("/panel/api/")) return this.file(res, url.pathname);
			if (method !== "GET") this.checkWrite(req);
			if (!OPEN.has(url.pathname) && !this.auth.allowed(req.headers.cookie)) throw new HttpError(401, "sign in to the panel");
			const matched = this.api.match(method, url.pathname);
			if (matched === undefined) throw new HttpError(404, "Not Found");
			if (matched === "method") throw new HttpError(405, "Method Not Allowed");
			const body = await readJson(req);
			const result = await matched.handler({ method, path: url.pathname, query: url.searchParams, params: matched.params, body, raw: req });
			if (result && typeof result === "object" && "setCookie" in result) {
				const { setCookie, ...rest } = result as { setCookie: string };
				res.setHeader("set-cookie", setCookie);
				return sendJson(res, 200, rest);
			}
			sendJson(res, 200, result ?? {});
		} catch (error) {
			const e = translate(error);
			if (e.status >= 500) log.error("panel request failed", { method, path: url.pathname, error: e.message });
			sendJson(res, e.status, { detail: e.message });
		}
	}

	/** A change must come from the panel's own page (see the file comment). */
	private checkWrite(req: IncomingMessage): void {
		if (req.headers["x-nhermes-panel"] !== "1") throw new HttpError(403, "changes must come from the panel page");
		const origin = req.headers.origin;
		if (origin !== undefined && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) throw new HttpError(403, "changes must come from the panel page");
		const type = req.headers["content-type"] ?? "";
		if (req.headers["content-length"] !== "0" && req.headers["content-length"] !== undefined && !type.includes("application/json")) throw new HttpError(415, "send JSON");
	}

	private file(res: ServerResponse, path: string): void {
		const name = FILES[path.replace(/^\/panel\/?/, "")];
		if (!name) throw new HttpError(404, "Not Found");
		const data = readFileSync(join(STATIC_DIR, name));
		res.writeHead(200, {
			"content-type": TYPES[extname(name)] ?? "application/octet-stream",
			"cache-control": "no-store",
			"content-security-policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
			"x-content-type-options": "nosniff",
			"referrer-policy": "no-referrer",
		});
		res.end(data);
	}

	private profile(name: string): Profile {
		const profile = this.core.profiles.get(name);
		if (!profile) throw new HttpError(404, `no profile named "${name}"`);
		return profile;
	}

	private localProfile(name: string): Profile {
		const profile = this.profile(name);
		if (profile.remote) throw new HttpError(409, `${profile.displayName} is on ${profile.remote.node}`);
		return profile;
	}

	/** Calls a member's profile management API. Its 401 (it no longer knows this machine) must not read as "sign in to the panel". */
	private async remote(node: string, method: string, path: string, body?: unknown, timeoutMs?: number): Promise<Record<string, unknown>> {
		return manageCall(this.core, node, method, path, body, timeoutMs);
	}

	/** A change on a member: its roster here is refreshed so names and descriptions follow. */
	private async remoteWrite(node: string, method: string, path: string, body: unknown): Promise<Record<string, unknown>> {
		const r = await this.remote(node, method, path, body);
		void this.core.roster.sync().catch(() => {});
		return r;
	}

	/** Who a memory belongs to: a local profile, a shared space ("shared:<space>") or a bot ("bot:<id>"). */
	private memoryScope(owner: string): ReturnType<typeof ownerScope> {
		if (owner.startsWith("bot:")) {
			if (!this.core.bots.store.get(owner.slice(4))) throw new HttpError(404, "that bot is not here any more");
		} else if (!owner.startsWith("shared:")) {
			const profile = this.profile(owner);
			if (profile.remote) throw new HttpError(409, `${profile.displayName}'s memory is on ${profile.remote.node}`);
		}
		return ownerScope(owner);
	}

	private routes(): Router {
		const r = new Router();
		const c = this.core;
		const auth = this.auth;

		// Sign-in
		r.on("GET", "/panel/api/session", (q) => ({ passwordSet: auth.passwordSet, signedIn: auth.allowed(q.raw.headers.cookie) }));
		r.on("POST", "/panel/api/login", (q) => {
			const from = q.raw.socket.remoteAddress ?? "";
			if (auth.passwordSet) {
				const wait = auth.waitSeconds(from);
				if (wait > 0) throw new HttpError(429, `too many tries; wait ${wait} seconds`);
			}
			const ok = auth.checkPassword(str(obj(q.body).password ?? "-", "password"));
			if (auth.passwordSet) auth.loginResult(from, ok);
			if (!ok) throw new HttpError(401, "wrong password");
			return { ok: true, setCookie: PanelAuth.cookie(auth.issue(), viaHttps(q.raw)) };
		});
		r.on("POST", "/panel/api/logout", (q) => ({ ok: true, setCookie: PanelAuth.clearCookie(viaHttps(q.raw)) }));
		r.on("POST", "/panel/api/password", (q) => {
			const p = obj(q.body).password;
			auth.setPassword(typeof p === "string" && p ? p : null);
			return { ok: true, passwordSet: auth.passwordSet, setCookie: auth.passwordSet ? PanelAuth.cookie(auth.issue(), viaHttps(q.raw)) : PanelAuth.clearCookie(viaHttps(q.raw)) };
		});

		// Overview, profiles and gateway settings
		r.on("GET", "/panel/api/state", async () => {
			const view = configView(c);
			const { models, fastModels, providers } = await modelChoices(c);
			return {
				node: c.members.self(),
				gateway: view.gateway,
				configPath: view.configPath,
				toolGroups: view.toolGroups,
				models,
				fastModels,
				modelProviders: providers,
				profiles: view.profiles.filter((b) => !c.profiles.get(b.name)?.remote).map((b) => {
					const signIn = c.logins.signInNeeded(b.effective.model.slice(0, b.effective.model.indexOf("/")));
					return signIn ? { ...b, signIn } : b;
				}),
				remoteProfiles: c.profiles.list().filter((b) => b.remote).map((b) => ({ name: b.name, displayName: b.displayName, description: b.description, node: b.remote!.node, reachable: b.remote!.reachable, model: `${b.model.provider}/${b.model.modelId}` })),
				spaces: [...new Set(c.config.profiles.flatMap((b) => b.sharedMemory ?? []))].sort(),
				bots: c.bots.store.list().map((b) => ({ id: b.id, name: b.name })),
				panel: { passwordSet: auth.passwordSet },
				review: { ...c.config.review, keySet: Boolean(process.env[c.config.review.keyEnv]), active: c.reviewer.active() },
			};
		});
		r.on("POST", "/panel/api/reload", () => c.settings.reload());
		r.on("POST", "/panel/api/profiles", async (q) => {
			const b = obj(q.body);
			await c.profileKeys.checkEdit(undefined, b.secrets);
			return c.settings.addProfile({ ...(b as ProfileConfig), name: str(b.name, "name") });
		});
		r.on("PATCH", "/panel/api/profiles/:name", async (q) => {
			const b = obj(q.body);
			await c.profileKeys.checkEdit(q.params.name!, b.secrets);
			return c.settings.editProfile(q.params.name!, b as ProfilePatch);
		});
		r.on("DELETE", "/panel/api/profiles/:name", (q) => c.settings.removeProfile(q.params.name!));
		r.on("GET", "/panel/api/profiles/:name/prompt", (q) => promptView(c, this.localProfile(q.params.name!)));
		r.on("GET", "/panel/api/profiles/:name/skills", (q) => skillsView(c, this.localProfile(q.params.name!)));
		r.on("PUT", "/panel/api/profiles/:name/skills/:skill", (q) => {
			const enabled = obj(q.body).enabled;
			if (typeof enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
			c.skills.setEnabled(c.profiles, this.localProfile(q.params.name!), q.params.skill!, enabled);
			return { ok: true, enabled };
		});
		r.on("PATCH", "/panel/api/gateway", (q) => c.settings.editGateway(obj(q.body) as GatewayPatch, c.models));

		// MCP servers (src/mcp/manage.ts); profiles get one through its tool group in the profile editor.
		r.on("GET", "/panel/api/mcp", () => mcpList(c));
		r.on("GET", "/panel/api/mcp/:name", (q) => mcpDetail(c, q.params.name!));
		r.on("POST", "/panel/api/mcp", (q) => {
			const b = obj(q.body);
			return c.settings.addMcpServer(str(b.name, "name"), mcpPatch(b));
		});
		r.on("PATCH", "/panel/api/mcp/:name", (q) => mcpEdit(c, q.params.name!, () => c.settings.editMcpServer(q.params.name!, mcpPatch(obj(q.body)))));
		r.on("DELETE", "/panel/api/mcp/:name", (q) => mcpEdit(c, q.params.name!, () => c.settings.removeMcpServer(q.params.name!)));
		// Sign-ins to servers that use OAuth (before the generic action route, which would take `sign-in` for an action).
		mcpSignInRoutes(c, r, "/panel/api/mcp", () => "panel");
		r.on("POST", "/panel/api/mcp/:name/:action", (q) => mcpAction(c, q.params.name!, q.params.action!));

		// Members' profiles, edited on their own machines (src/federation/manage.ts) when those allow it.
		r.on("GET", "/panel/api/remote", async () => ({
			members: await Promise.all(
				c.members.list().map(async (m) => {
					const base = { node: m.name, reachable: m.reachable };
					try {
						return { ...base, reachable: true, editable: true, ...(await this.remote(m.name, "GET", "/federation/manage", undefined, 5000)) };
					} catch (error) {
						const e = translate(error);
						// 403: it answered, but its owner has not allowed edits from other machines.
						return { ...base, reachable: e.status !== 502, editable: false, error: e.message };
					}
				}),
			),
		}));
		r.on("POST", "/panel/api/remote/:node/profiles", (q) => this.remoteWrite(q.params.node!, "POST", "/federation/manage/profiles", obj(q.body)));
		r.on("PATCH", "/panel/api/remote/:node/profiles/:name", (q) => this.remoteWrite(q.params.node!, "PATCH", `/federation/manage/profiles/${encodeURIComponent(q.params.name!)}`, obj(q.body)));
		r.on("DELETE", "/panel/api/remote/:node/profiles/:name", (q) => this.remoteWrite(q.params.node!, "DELETE", `/federation/manage/profiles/${encodeURIComponent(q.params.name!)}`, {}));
		r.on("GET", "/panel/api/remote/:node/profiles/:name/skills", (q) => this.remote(q.params.node!, "GET", `/federation/manage/profiles/${encodeURIComponent(q.params.name!)}/skills`));
		r.on("PUT", "/panel/api/remote/:node/profiles/:name/skills/:skill", (q) =>
			this.remote(q.params.node!, "PUT", `/federation/manage/profiles/${encodeURIComponent(q.params.name!)}/skills/${encodeURIComponent(q.params.skill!)}`, obj(q.body)),
		);
		// A member's MCP servers, managed on that machine (src/federation/manage.ts).
		r.on("GET", "/panel/api/remote/:node/mcp", (q) => this.remote(q.params.node!, "GET", "/federation/manage/mcp", undefined, 5000));
		r.on("GET", "/panel/api/remote/:node/mcp/:name", (q) => this.remote(q.params.node!, "GET", `/federation/manage/mcp/${encodeURIComponent(q.params.name!)}`));
		r.on("POST", "/panel/api/remote/:node/mcp", (q) => this.remoteWrite(q.params.node!, "POST", "/federation/manage/mcp", obj(q.body)));
		r.on("PATCH", "/panel/api/remote/:node/mcp/:name", (q) => this.remoteWrite(q.params.node!, "PATCH", `/federation/manage/mcp/${encodeURIComponent(q.params.name!)}`, obj(q.body)));
		r.on("DELETE", "/panel/api/remote/:node/mcp/:name", (q) => this.remoteWrite(q.params.node!, "DELETE", `/federation/manage/mcp/${encodeURIComponent(q.params.name!)}`, {}));
		// Signing in to a member's server: the session runs on that machine; only its link, prompt and progress come back.
		const memberSignIn = (q: Req, method: string, tail: string, body?: unknown) =>
			this.remote(q.params.node!, method, `/federation/manage/mcp/${encodeURIComponent(q.params.name!)}/sign-in${tail}`, body, 20_000);
		const sid = (q: Req) => `/${encodeURIComponent(q.params.id!)}`;
		r.on("POST", "/panel/api/remote/:node/mcp/:name/sign-in", (q) => memberSignIn(q, "POST", "", {}));
		r.on("DELETE", "/panel/api/remote/:node/mcp/:name/sign-in", (q) => memberSignIn(q, "DELETE", ""));
		r.on("GET", "/panel/api/remote/:node/mcp/:name/sign-in/:id", (q) => memberSignIn(q, "GET", sid(q)));
		r.on("POST", "/panel/api/remote/:node/mcp/:name/sign-in/:id/answer", (q) => memberSignIn(q, "POST", `${sid(q)}/answer`, { value: obj(q.body).value }));
		r.on("DELETE", "/panel/api/remote/:node/mcp/:name/sign-in/:id", (q) => memberSignIn(q, "DELETE", sid(q)));
		r.on("POST", "/panel/api/remote/:node/mcp/:name/:action", (q) => this.remote(q.params.node!, "POST", `/federation/manage/mcp/${encodeURIComponent(q.params.name!)}/${encodeURIComponent(q.params.action!)}`, {}, 20_000));
		r.on("GET", "/panel/api/remote/:node/settings", (q) => this.remote(q.params.node!, "GET", "/federation/manage/settings"));
		r.on("PATCH", "/panel/api/remote/:node/settings", (q) => this.remote(q.params.node!, "PATCH", "/federation/manage/settings", obj(q.body)));
		r.on("GET", "/panel/api/remote/:node/profiles/:name/prompt", (q) => this.remote(q.params.node!, "GET", `/federation/manage/profiles/${encodeURIComponent(q.params.name!)}/prompt`));

		// Network
		r.on("GET", "/panel/api/network", () => ({ self: c.members.self(), pskPort: c.members.pskPort(), members: c.members.list(), managed: c.members.managed() }));
		r.on("POST", "/panel/api/network/invite", (q) => {
			const url = obj(q.body).url;
			return c.members.invite({ url: typeof url === "string" && url ? url : undefined });
		});
		r.on("POST", "/panel/api/network/preview", (q) => c.members.preview(str(obj(q.body).code, "code")));
		r.on("POST", "/panel/api/network/join", async (q) => ({ members: await c.members.join(str(obj(q.body).code, "code")) }));
		r.on("POST", "/panel/api/network/leave", async () => (await c.members.leave(), { ok: true }));
		r.on("DELETE", "/panel/api/network/members/:name", async (q) => (await c.members.remove(q.params.name!), { ok: true }));
		r.on("POST", "/panel/api/network/members/:name/rotate", async (q) => (await c.members.rotate(q.params.name!), { ok: true }));
		r.on("POST", "/panel/api/network/refresh", async () => (await Promise.all([c.members.flush(), c.roster.sync()]), { ok: true }));

		// Connecting a client (the nHermes app): the addresses to use, and the gateway token shown on request.
		r.on("GET", "/panel/api/connect", () => ({ addresses: clientAddresses(c), tokenEnv: c.config.tokenEnv }));
		r.on("POST", "/panel/api/connect/token", () => gatewayToken(c));

		// Software: version, what is new on GitHub, update (restarts the gateway) and going back.
		r.on("GET", "/panel/api/software", () => ({ ...c.updates.status(), running: c.sessions.runningCount() }));
		r.on("POST", "/panel/api/software/check", () => ({ ...c.updates.check(), running: c.sessions.runningCount() }));
		r.on("POST", "/panel/api/software/update", () => c.updates.update());
		r.on("POST", "/panel/api/software/rollback", () => c.updates.rollback());
		// Every machine in the network, this one last (src/federation/update-all.ts).
		const all = () => ({ ...updateAllJson(c.updateAll.status()), members: c.members.list().length });
		r.on("GET", "/panel/api/software/all", all);
		r.on("POST", "/panel/api/software/all", () => (c.updateAll.start(), all()));
		r.on("DELETE", "/panel/api/software/all", () => (c.updateAll.cancel(), all()));

		// Pi, the engine's packages: the release here, the newest one, and an update tried in a test copy first.
		const piView = () => {
			const s = c.piUpdates.status();
			return { ...s, managed: c.updates.canRestart, chats: c.sessions.runningCount(), action: s.lastAction ? (loadAction(c, s.lastAction) ?? null) : null };
		};
		r.on("GET", "/panel/api/pi", () => piView());
		r.on("POST", "/panel/api/pi/check", async () => (await c.piUpdates.check(), piView()));
		r.on("POST", "/panel/api/pi/dismiss", (q) => (c.piUpdates.dismiss(str(obj(q.body).version, "version")), piView()));
		r.on("POST", "/panel/api/pi/update", () => {
			pruneActions(c);
			startPiUpdate(c, `run.${randomUUID()}`, "piUpdate");
			return piView();
		});

		// Jev permission reviews, newest first, with totals for the last day.
		r.on("GET", "/panel/api/reviews", (q) => {
			const outcome = q.query.get("outcome") ?? undefined;
			const limit = Number(q.query.get("limit") ?? 100);
			return {
				reviews: c.reviewLog.list({ limit: Number.isFinite(limit) ? limit : 100, outcome }),
				lastDay: c.reviewLog.counts(Date.now() / 1000 - 86_400),
				active: c.reviewer.active(),
			};
		});

		const keyUse = (name: string) => ({ profiles: c.profileKeys.profilesWith(name), bots: c.profileKeys.botsWith(name), sites: c.profileKeys.sites(name) });
		// Keys (secrets.env): names, status and where they are used; values go in, never come back out.
		r.on("GET", "/panel/api/secrets", async () => ({
			secrets: (await c.secrets.list()).map((k) => ({ ...k, ...keyUse(k.name) })),
			bots: c.bots.store.list().map((b) => ({ id: b.id, name: b.name })),
			profiles: c.config.profiles.map((b) => ({ name: b.name, displayName: c.profiles.get(b.name)?.displayName ?? b.name })),
			acceptsFromMembers: c.members.managed(),
			members: c.members.list().map((m) => ({ name: m.name, reachable: m.reachable })),
		}));
		const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
		r.on("PUT", "/panel/api/secrets/:name", async (q) => {
			const b = obj(q.body);
			const name = q.params.name!;
			const value = String(b.value ?? "");
			const alsoOn = names(b.alsoOn);
			if (alsoOn.length > 0 && name === c.config.tokenEnv) throw new HttpError(400, "each machine keeps its own gateway token");
			const result = c.secrets.set(name, value);
			await c.logins.settled();
			return { ...result, members: await sendKey(c, name, value, alsoOn) };
		});
		// Sends a key this machine already has; the value is read here and never reaches the browser.
		r.on("POST", "/panel/api/secrets/:name/send", async (q) => ({ members: await sendSavedKey(c, q.params.name!, names(obj(q.body).to)) }));
		r.on("DELETE", "/panel/api/secrets/:name", async (q) => {
			const result = await c.profileKeys.remove(q.params.name!);
			await c.logins.settled();
			return result;
		});
		r.on("POST", "/panel/api/secrets/:name/hint", (q) => ({ hint: c.secrets.hint(q.params.name!) }));
		// Which of this machine's profiles and bots may use the key in web requests, and with which sites.
		r.on("PUT", "/panel/api/secrets/:name/profiles", async (q) => {
			const { profiles, bots, sites } = obj(q.body);
			const list = (v: unknown, what: string): string[] | undefined => {
				if (v === undefined) return undefined;
				if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new HttpError(400, `${what} must be a list`);
				return v;
			};
			const name = q.params.name!;
			await c.profileKeys.setUsers(name, { profiles: list(profiles, "profiles"), bots: list(bots, "bots") });
			const only = list(sites, "sites");
			if (only) c.profileKeys.setSites(name, only);
			return keyUse(name);
		});
		r.on("POST", "/panel/api/token/new", () => c.secrets.newToken());
		r.on("PATCH", "/panel/api/network/settings", (q) => {
			const { managed } = obj(q.body);
			if (typeof managed !== "boolean") throw new HttpError(400, "managed must be true or false");
			c.members.setManaged(managed);
			return { managed: c.members.managed() };
		});

		// Provider sign-ins: on this machine, or on a member (forwarded; the member must allow it).
		r.on("GET", "/panel/api/logins", async () => ({ providers: await c.logins.list() }));
		r.on("POST", "/panel/api/logins", (q) => {
			const provider = obj(q.body).provider;
			if (typeof provider !== "string" || !provider) throw new HttpError(400, "provider required");
			return loginCall(() => c.logins.start(provider, "panel"));
		});
		r.on("DELETE", "/panel/api/logins/providers/:provider", (q) => loginCall(() => c.logins.logout(q.params.provider!, "panel")));
		r.on("GET", "/panel/api/logins/:id", (q) => loginCall(() => c.logins.get(q.params.id!)));
		r.on("POST", "/panel/api/logins/:id/answer", (q) => {
			const value = obj(q.body).value;
			if (typeof value !== "string") throw new HttpError(400, "value required");
			return loginCall(() => c.logins.answer(q.params.id!, value));
		});
		r.on("DELETE", "/panel/api/logins/:id", (q) => loginCall(() => c.logins.cancel(q.params.id!, "panel")));
		remoteLoginRoutes(c, r, "/panel/api/remote");

		// Sessions (minimal: list, rename, archive, stop, delete; reading chats is the app's)
		r.on("GET", "/panel/api/sessions", async (q) => {
			const name = q.query.get("profile");
			const archived = (q.query.get("archived") ?? "exclude") as "exclude" | "only" | "include";
			const profiles = name ? [this.profile(name)] : c.profiles.list();
			const rows = profiles.flatMap((b) => c.sessions.list(b.name, { limit: 100, offset: 0, archived, order: "recent" }).rows);
			rows.sort((a, b) => b.last_active - a.last_active);
			const shown = rows.slice(0, 200);
			// A chat on a member's machine keeps its ledger there: no spend to show here.
			const spend = async (s: (typeof shown)[number]): Promise<SessionSpend | null> => {
				if (s.remote_node !== null) return null;
				const key = `${s.message_count}:${s.last_active}:${s.model_calls}`;
				let hit = this.spends.get(s.id);
				if (hit?.key !== key) {
					hit = { key, spend: await c.sessions.spend(s.id) };
					this.spends.set(s.id, hit);
				}
				return hit.spend.total > 0 ? hit.spend : null;
			};
			const spends = await Promise.all(shown.map(spend));
			return {
				sessions: shown.map((s, i) => ({
					id: s.id,
					profile: s.profile,
					kind: s.kind,
					title: s.title,
					preview: s.preview,
					source: s.source,
					lastActive: s.last_active,
					messages: s.message_count,
					archived: s.archived === 1,
					pinned: s.pinned === 1,
					running: c.sessions.isRunning(s.id),
					remote: s.remote_node !== null,
					usage: spends[i],
					recap: s.recap || null,
				})),
			};
		});
		r.on("PATCH", "/panel/api/sessions/:id", (q) => {
			const b = obj(q.body);
			const s = c.sessions.update(q.params.id!, {
				title: typeof b.title === "string" ? b.title : undefined,
				archived: typeof b.archived === "boolean" ? b.archived : undefined,
				pinned: typeof b.pinned === "boolean" ? b.pinned : undefined,
			});
			return { ok: true, title: s.title, archived: s.archived === 1, pinned: s.pinned === 1 };
		});
		r.on("POST", "/panel/api/sessions/:id/stop", async (q) => {
			const id = q.params.id!;
			const row = c.sessions.require(id);
			if (row.remote_node) return { stopped: (await c.memberChats.forward(row, "sessions.interrupt", {})).interrupted === true };
			return { stopped: await c.sessions.interrupt(id) };
		});
		r.on("DELETE", "/panel/api/sessions/:id", async (q) => {
			this.spends.delete(q.params.id!);
			return { deleted: await c.sessions.delete(q.params.id!) };
		});

		// Memory (minimal: search, view, add, edit, pin, delete)
		r.on("GET", "/panel/api/memory", (q) => {
			const { scope, space } = this.memoryScope(str(q.query.get("owner"), "owner"));
			const term = q.query.get("q")?.trim();
			return { items: term ? c.memory.search(scope, term, { limit: 50, space }) : c.memory.list(scope, { limit: 300, space }) };
		});
		r.on("POST", "/panel/api/memory", (q) => {
			const b = obj(q.body);
			const { scope, space } = this.memoryScope(str(b.owner, "owner"));
			return c.memory.add(scope, { body: str(b.body, "body"), title: typeof b.title === "string" ? b.title : undefined, pinned: b.pinned === true, space, source: "owner" });
		});
		r.on("PATCH", "/panel/api/memory/:id", (q) => {
			const b = obj(q.body);
			const { scope } = this.memoryScope(str(b.owner, "owner"));
			return c.memory.update(scope, Number(q.params.id), {
				body: typeof b.body === "string" ? b.body : undefined,
				title: typeof b.title === "string" ? b.title : undefined,
				pinned: typeof b.pinned === "boolean" ? b.pinned : undefined,
			});
		});
		r.on("DELETE", "/panel/api/memory/:id", (q) => {
			const { scope } = this.memoryScope(str(q.query.get("owner"), "owner"));
			return { deleted: c.memory.forget(scope, Number(q.params.id)) };
		});

		// Status: what is running, what waits for the owner, scheduled jobs
		r.on("GET", "/panel/api/status", () => ({
			running: c.sessions.runningCount(),
			// Questions are answered in the app; the panel lists the approvals.
			approvals: c.approvals.allPending().flatMap((a) => (a.kind !== "approval" ? [] : [{ id: a.requestId, sessionId: a.sessionId, profile: a.profile, tool: a.toolName, command: a.command, description: a.description, choices: a.choices, chatLabel: a.chatLabel ?? null, allowLabel: a.allowLabel ?? null, createdAt: a.createdAt }])),
			// Running spaces (times in seconds, like everything else here); the owner can delete one below.
			spaces: c.spaces.list().map((x) => ({ id: x.id, profile: x.profile, createdAt: x.createdAt / 1000, lastUsed: x.lastUsed / 1000, watching: x.watching, controlling: x.controlling, idleMinutes: c.config.spaces.idleMinutes })),
			jobs: c.scheduler.list().map((j) => {
				const last = c.scheduler.lastRun(j.id);
				return {
					id: j.id, name: j.name, profile: j.profile, schedule: describeSpec(specOf(j)), timezone: j.timezone, context: j.context, deliver: j.deliver, notify: j.notify,
					mode: j.mode, enabled: j.enabled === 1, nextRunAt: j.next_run_at, running: c.scheduler.isRunning(j.id), lastStatus: last?.status ?? null, lastError: last?.error || null, lastRunAt: last?.started_at ?? null,
				};
			}),
		}));
		r.on("DELETE", "/panel/api/spaces/:id", async (q) => {
			const space = c.spaces.list().find((x) => x.id === q.params.id);
			if (!space) throw new HttpError(404, "That space is already gone.");
			await c.spaces.close(space.profile, space.id, { byOwner: true });
			return { deleted: true };
		});
		// A live view of a running space (src/spaces/viewer.ts): the path to open on this gateway.
		r.on("POST", "/panel/api/spaces/:id/view", async (q) => {
			const space = c.spaces.list().find((x) => x.id === q.params.id);
			if (!space) throw new HttpError(404, "That space is already gone.");
			return c.viewer.open(space.profile, space.id, { control: obj(q.body).control === true });
		});
		r.on("POST", "/panel/api/approvals/:id", (q) => {
			const choice = obj(q.body).choice;
			if (choice !== "once" && choice !== "chat" && choice !== "deny") throw new HttpError(400, "choice must be once, chat or deny");
			return { answered: c.approvals.answer(q.params.id!, choice) };
		});
		r.on("POST", "/panel/api/jobs/:id/:action", (q) => {
			const id = q.params.id!;
			if (q.params.action === "pause") c.scheduler.setEnabled(id, false);
			else if (q.params.action === "resume") c.scheduler.setEnabled(id, true);
			else throw new HttpError(404, "Not Found");
			return { ok: true };
		});
		// A task's own mode (docs/SECURITY.md "Scheduled tasks"); null runs it in its profile's mode.
		r.on("PATCH", "/panel/api/jobs/:id", (q) => {
			const mode = obj(q.body).mode;
			if (mode !== null && !APPROVAL_MODES.includes(mode as ApprovalMode)) throw new HttpError(400, "mode must be ask, smart, yolo or null (the profile's mode)");
			const job = c.scheduler.get(q.params.id!);
			if (!job) throw new HttpError(404, "That scheduled task is gone.");
			return { mode: c.scheduler.update(job.id, { mode: mode as ApprovalMode | null }).mode };
		});
		r.on("DELETE", "/panel/api/jobs/:id", (q) => ({ deleted: c.scheduler.delete(q.params.id!) }));
		return r;
	}
}

function translate(error: unknown): { status: number; message: string } {
	if (error instanceof HttpError) return { status: error.status, message: error.message };
	if (error instanceof ConfigError || error instanceof ProfileKeyError) return { status: 400, message: error.message };
	if (error instanceof FederationError) return { status: error.status, message: error.message };
	if (error instanceof RemoteError) return { status: 502, message: error.message };
	if (error instanceof MemoryAccessError) return { status: 403, message: error.message };
	if (error instanceof SecretError) return { status: error.status, message: error.message };
	if (error instanceof UpdateError) return { status: error.status, message: error.message };
	if (error instanceof Error && error.name === "UnknownSession") return { status: 404, message: "Session not found" };
	if (error instanceof Error && error.name === "UnknownSkill") return { status: 404, message: error.message };
	if (error instanceof Error && error.name === "UnknownMcpServer") return { status: 404, message: error.message };
	if (error instanceof Error && error.name === "JobError") return { status: (error as Error & { status: number }).status ?? 400, message: error.message };
	if (error instanceof Error && /panel password/.test(error.message)) return { status: 400, message: error.message };
	return { status: 500, message: error instanceof Error ? error.message : String(error) };
}
