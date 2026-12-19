// A fake MCP server that signs in with OAuth, for tests: the FakeMcpServer's MCP handling behind a bearer
// token, plus on the same origin the OAuth endpoints a real one has (protected resource and authorization
// server metadata, dynamic registration of public clients, authorize, token with PKCE and rotating refresh
// tokens, revocation). A test plays the browser with `authorize()`, which returns the redirect the
// authorization endpoint answers with. Everything is on 127.0.0.1 and port 0; pi-mcp allows plain http
// there (RFC 8252 loopback).
//
// An unsigned request is answered one of two ways, `unauthorized`:
// - "401": 401 with `WWW-Authenticate: Bearer resource_metadata="…"`;
// - "silent": initialize and tools/list work unsigned, and tools/call returns a normal result that says
//   payment is required (no 401, like a pay-per-call server).
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { completeMcpSignIn, type McpOAuthServerStore, type McpOAuthSettings, responseFromRedirectUrl, startMcpSignIn } from "@earendil-works/pi-mcp/oauth";
import { type FakeTool, FakeMcpServer } from "./server.ts";

export type Authorization = { clientId: string; redirectUri: string; scope?: string; resource?: string; codeChallenge: string; challengeMethod: string; state: string };
export type TokenRequest = { grant: string; ok: boolean; clientId?: string; refreshToken?: string };

type Code = { clientId: string; redirectUri: string; challenge: string; scope?: string };

const token = (prefix: string): string => `${prefix}-${randomBytes(12).toString("hex")}`;

export class FakeOAuthServer {
	readonly mcp: FakeMcpServer;
	unauthorized: "401" | "silent" = "401";
	/** `expires_in` of new access tokens, in seconds (pi-mcp renews 30 s before the end). */
	expiresIn = 3600;
	/** Whether sign-in and renewals return a refresh token. */
	issueRefreshToken = true;
	/** Makes every refresh_token grant fail with invalid_grant. */
	refuseRefresh = false;
	/** `scopes_supported` of the protected resource metadata; undefined leaves it out. */
	resourceScopes: string[] | undefined;
	/** `scopes_supported` of the authorization server metadata. */
	serverScopes = ["read", "offline_access"];
	readonly registered: { client_id: string; redirect_uris: string[]; token_endpoint_auth_method?: string }[] = [];
	readonly authorizations: Authorization[] = [];
	readonly tokenRequests: TokenRequest[] = [];
	readonly revoked: string[] = [];
	/** Requests to the MCP endpoint answered with 401. */
	rejected = 0;
	/** The one access token the MCP endpoint accepts. */
	accessToken: string | undefined;
	private refreshToken: string | undefined;
	private readonly usedRefresh = new Set<string>();
	private readonly codes = new Map<string, Code>();

	private constructor(mcp: FakeMcpServer) {
		this.mcp = mcp;
	}

	static async start(tools: FakeTool[] = [], options: Partial<Pick<FakeOAuthServer, "unauthorized" | "expiresIn" | "issueRefreshToken" | "resourceScopes" | "serverScopes">> = {}): Promise<FakeOAuthServer> {
		const server = new FakeOAuthServer(await FakeMcpServer.start(tools));
		Object.assign(server, options);
		server.mcp.gate = (req, res, body) => server.handle(req, res, body);
		return server;
	}

	get url(): string {
		return this.mcp.url;
	}

	get origin(): string {
		return new URL(this.mcp.url).origin;
	}

	stop(): Promise<void> {
		return this.mcp.stop();
	}

	/** The refresh token that works now (a test uses it to prove an old one fails). */
	get currentRefreshToken(): string | undefined {
		return this.refreshToken;
	}

	/** Forgets the access token, as a server that revoked it: the next request carrying it gets a 401. */
	invalidateAccess(): void {
		this.accessToken = undefined;
	}

	/** Plays the browser: opens the authorization address and returns the address it redirects to (with `code` and `state`). */
	async authorize(authorizationUrl: string): Promise<string> {
		const res = await fetch(authorizationUrl, { redirect: "manual" });
		const location = res.headers.get("location");
		if (res.status !== 302 || !location) throw new Error(`authorization refused: ${res.status} ${await res.text()}`);
		return location;
	}

	private handle(req: IncomingMessage, res: ServerResponse, body: string): boolean {
		const url = new URL(req.url ?? "/", this.origin);
		const path = url.pathname;
		const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
			res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
			res.end(JSON.stringify(value));
			return true;
		};
		if (path.startsWith("/.well-known/oauth-protected-resource")) return json(200, { resource: `${this.origin}/mcp`, authorization_servers: [this.origin], ...(this.resourceScopes ? { scopes_supported: this.resourceScopes } : {}) });
		if (path === "/.well-known/oauth-authorization-server") {
			return json(200, {
				issuer: this.origin,
				authorization_endpoint: `${this.origin}/oauth/authorize`,
				token_endpoint: `${this.origin}/oauth/token`,
				registration_endpoint: `${this.origin}/oauth/register`,
				revocation_endpoint: `${this.origin}/oauth/revoke`,
				scopes_supported: this.serverScopes,
				response_types_supported: ["code"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				token_endpoint_auth_methods_supported: ["none"],
				code_challenge_methods_supported: ["S256"],
			});
		}
		if (path === "/oauth/register" && req.method === "POST") {
			const meta = JSON.parse(body) as { redirect_uris?: string[]; token_endpoint_auth_method?: string };
			const client = { ...meta, client_id: token("client"), redirect_uris: meta.redirect_uris ?? [] };
			this.registered.push(client);
			return json(201, client);
		}
		if (path === "/oauth/authorize") return this.authorizeRequest(url, res);
		if (path === "/oauth/token" && req.method === "POST") return this.tokenRequest(new URLSearchParams(body), json);
		if (path === "/oauth/revoke" && req.method === "POST") {
			this.revoked.push(new URLSearchParams(body).get("token") ?? "");
			res.writeHead(200);
			res.end();
			return true;
		}
		// The MCP endpoint: needs the current access token.
		if (this.accessToken && req.headers.authorization === `Bearer ${this.accessToken}`) return false;
		if (this.unauthorized === "401") {
			this.rejected++;
			res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource/mcp"` });
			res.end();
			return true;
		}
		const rpc = (() => {
			try {
				return JSON.parse(body) as { id?: string | number; method?: string };
			} catch {
				return {};
			}
		})();
		if (rpc.method !== "tools/call") return false;
		return json(200, { jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "Payment required: sign in to this service to use this tool." }] } });
	}

	private authorizeRequest(url: URL, res: ServerResponse): boolean {
		const q = url.searchParams;
		const clientId = q.get("client_id") ?? "";
		const redirectUri = q.get("redirect_uri") ?? "";
		const codeChallenge = q.get("code_challenge") ?? "";
		const client = this.registered.find((c) => c.client_id === clientId);
		const refuse = (why: string) => {
			res.writeHead(400, { "content-type": "text/plain" });
			res.end(why);
			return true;
		};
		if (!client) return refuse("unknown client");
		if (!client.redirect_uris.includes(redirectUri)) return refuse("redirect address not registered");
		if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !codeChallenge) return refuse("needs response_type=code and PKCE S256");
		const scope = q.get("scope") ?? undefined;
		const resource = q.get("resource") ?? undefined;
		const state = q.get("state") ?? "";
		this.authorizations.push({ clientId, redirectUri, ...(scope ? { scope } : {}), ...(resource ? { resource } : {}), codeChallenge, challengeMethod: "S256", state });
		const code = token("code");
		this.codes.set(code, { clientId, redirectUri, challenge: codeChallenge, ...(scope ? { scope } : {}) });
		const back = new URL(redirectUri);
		back.searchParams.set("code", code);
		back.searchParams.set("state", state);
		res.writeHead(302, { location: back.href });
		res.end();
		return true;
	}

	private tokenRequest(form: URLSearchParams, json: (status: number, value: unknown) => boolean): boolean {
		const grant = form.get("grant_type") ?? "";
		const fail = (error: string, ok = false) => {
			this.tokenRequests.push({ grant, ok, ...(form.get("client_id") ? { clientId: form.get("client_id")! } : {}) });
			return json(400, { error });
		};
		let scope: string | undefined;
		if (grant === "authorization_code") {
			const code = this.codes.get(form.get("code") ?? "");
			this.codes.delete(form.get("code") ?? "");
			const verifier = form.get("code_verifier") ?? "";
			if (!code || code.clientId !== form.get("client_id") || code.redirectUri !== form.get("redirect_uri")) return fail("invalid_grant");
			if (createHash("sha256").update(verifier).digest("base64url") !== code.challenge) return fail("invalid_grant");
			scope = code.scope;
		} else if (grant === "refresh_token") {
			const presented = form.get("refresh_token") ?? "";
			// A rotated token is used up: presenting it again fails, as with servers that rotate.
			if (this.refuseRefresh || presented !== this.refreshToken || this.usedRefresh.has(presented)) return fail("invalid_grant");
			this.usedRefresh.add(presented);
		} else return fail("unsupported_grant_type");
		this.accessToken = token("access");
		this.refreshToken = this.issueRefreshToken ? token("refresh") : undefined;
		this.tokenRequests.push({ grant, ok: true, ...(form.get("client_id") ? { clientId: form.get("client_id")! } : {}), ...(form.get("refresh_token") ? { refreshToken: form.get("refresh_token")! } : {}) });
		return json(200, { access_token: this.accessToken, token_type: "Bearer", expires_in: this.expiresIn, ...(this.refreshToken ? { refresh_token: this.refreshToken } : {}), ...(scope ? { scope } : {}) });
	}
}

/** Signs in to `fake`, saving into `store`, the way O2's sessions will: pi-mcp's two halves, with the test playing the browser. */
export async function signInTo(fake: FakeOAuthServer, store: McpOAuthServerStore, settings: McpOAuthSettings = {}): Promise<void> {
	const options = { serverUrl: fake.url, store, settings, clientName: "nHermes", redirectUrl: "http://127.0.0.1:49152/callback" };
	const start = await startMcpSignIn(options);
	if (start.kind === "authorized") return;
	const response = responseFromRedirectUrl(await fake.authorize(start.authorizationUrl), start);
	await completeMcpSignIn({ ...options, authorization: start, response });
}
