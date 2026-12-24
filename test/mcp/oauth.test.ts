// MCP servers that sign in with OAuth (src/mcp/connection.ts, auth-store.ts): the token is sent and renewed,
// a server with no sign-in is not contacted at all, and tokens stay out of everything that is shown or logged.
// The fake server (oauth-server.ts) rotates refresh tokens, so a renewal that reuses one fails loudly.
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Core } from "../../src/app.ts";
import type { McpServerConfig } from "../../src/config.ts";
import { redact, setLogLevel, setLogSink } from "../../src/log.ts";
import { McpAuthStore } from "../../src/mcp/auth-store.ts";
import { mcpServerView } from "../../src/mcp/manage.ts";
import { McpServers } from "../../src/mcp/servers.ts";
import { AppDb } from "../../src/store/db.ts";
import { mcpServerConfig, tempDir } from "../helpers.ts";
import { FakeOAuthServer, signInTo } from "./oauth-server.ts";
import { reach } from "./wait.ts";

const FAST = { connectBudgetMs: 2000, probeBudgetMs: 1500, probeGapMs: 0, pingTimeoutMs: 500, pingMisses: 2, backoffBaseMs: 20, backoffCapMs: 80, slowRetryMs: 30 * 60_000 };
const TOOLS = [{ name: "echo" }, { name: "other" }];

async function setup(fake: FakeOAuthServer, extra: Partial<McpServerConfig> = {}) {
	const t = await tempDir();
	const db = new AppDb(join(t.dir, "app.sqlite"));
	const path = join(t.dir, "mcp-auth.json");
	const auth = new McpAuthStore(path);
	const state = { configs: [mcpServerConfig("pay", fake.url, { auth: { type: "oauth" }, ...extra })] };
	const servers = new McpServers({ db, servers: () => state.configs, version: "test", tuning: FAST, random: () => 1, auth });
	return {
		auth,
		path,
		state,
		servers,
		store: auth.forServer("pay"),
		signIn: () => signInTo(fake, auth.forServer("pay")),
		refreshes: () => fake.tokenRequests.filter((r) => r.grant === "refresh_token"),
		cleanup: async () => {
			await servers.close();
			db.close();
			await t.cleanup();
		},
	};
}

test("a server that signs in sends its token, and renews it before it runs out and after a 401", async () => {
	const fake = await FakeOAuthServer.start(TOOLS);
	const s = await setup(fake);
	try {
		await s.signIn();
		// Once online the server is asked, on the side, whether it has events: that request counts too.
		const probed = fake.mcp.next("probe");
		s.servers.start();
		await reach(s.servers, "pay", "online");
		await probed;
		assert.ok((await s.servers.call("pay", "echo", {}, { readOnly: true })).ok);
		assert.equal(fake.mcp.lastHeaders.authorization, `Bearer ${fake.accessToken}`);
		assert.equal(s.refreshes().length, 0, "a token that is good is not renewed");

		// The server stops accepting the token: the 401 renews it and the call goes through.
		fake.accessToken = "stale-token-the-server-forgot";
		assert.ok((await s.servers.call("pay", "echo", {}, { readOnly: true })).ok);
		assert.equal(fake.rejected, 1);
		assert.equal(s.refreshes().length, 1);
		assert.equal(fake.mcp.callsOf("echo").length, 2, "the rejected request ran nothing");

		// The stored token is about to expire: the next call renews it first, without a 401.
		await s.store.save({ ...(await s.store.load())!, tokensExpireAt: Date.now() + 10_000 });
		assert.ok((await s.servers.call("pay", "echo", {}, { readOnly: true })).ok);
		assert.equal(fake.rejected, 1);
		assert.equal(s.refreshes().length, 2);
		assert.equal(fake.mcp.lastHeaders.authorization, `Bearer ${fake.accessToken}`);
	} finally {
		await s.cleanup();
		await fake.stop();
	}
});

test("a renewal that rotates the refresh token is saved, and calls at the same time share one renewal", async () => {
	const fake = await FakeOAuthServer.start(TOOLS);
	const s = await setup(fake);
	try {
		await s.signIn();
		s.servers.start();
		await reach(s.servers, "pay", "online");
		const first = fake.currentRefreshToken;

		// Expire the stored token, then call three times at once.
		const state = (await s.store.load())!;
		await s.store.save({ ...state, tokensExpireAt: Date.now() - 1000 });
		const results = await Promise.all([1, 2, 3].map(() => s.servers.call("pay", "echo", {}, { readOnly: true })));
		assert.ok(results.every((r) => r.ok));
		assert.equal(s.refreshes().length, 1, "one renewal for the three calls");
		assert.ok(s.refreshes().every((r) => r.ok), "no used refresh token was presented again");
		const saved = (await s.store.load())!;
		assert.equal(saved.tokens?.refresh_token, fake.currentRefreshToken);
		assert.notEqual(saved.tokens?.refresh_token, first);
		assert.equal(saved.tokens?.access_token, fake.accessToken);
		// The file on disk holds the rotated token, and is for the owner only.
		assert.equal(JSON.parse(readFileSync(s.path, "utf8")).pay.tokens.refresh_token, fake.currentRefreshToken);
		assert.equal(statSync(s.path).mode & 0o777, 0o600);
	} finally {
		await s.cleanup();
		await fake.stop();
	}
});

test("a renewal the server refuses sends the server to needs_sign_in, keeps its tools, and signing in again brings it back", async () => {
	const fake = await FakeOAuthServer.start(TOOLS);
	const s = await setup(fake);
	try {
		await s.signIn();
		s.servers.start();
		await reach(s.servers, "pay", "online");
		fake.refuseRefresh = true;
		fake.accessToken = "stale-token-the-server-forgot";
		const r = await s.servers.call("pay", "echo", {}, { readOnly: true });
		assert.ok(!r.ok && r.outcome.kind === "needs_sign_in" && r.outcome.sent === "no");
		await reach(s.servers, "pay", "needs_sign_in");
		const st = s.servers.status()[0]!;
		assert.equal(st.toolCount, 2, "the tools it had stay known");
		assert.deepEqual(s.servers.snapshot("pay")?.tools.map((t) => t.name), ["echo", "other"]);

		// Calls now fail at once and send nothing.
		const requests = fake.mcp.requests;
		const again = await s.servers.call("pay", "echo", {}, { readOnly: true });
		assert.ok(!again.ok && again.outcome.kind === "needs_sign_in" && /Sign In/.test(again.outcome.message));
		assert.equal(fake.mcp.requests, requests);

		fake.refuseRefresh = false;
		await s.signIn();
		await s.servers.reconnect("pay");
		await reach(s.servers, "pay", "online");
		assert.ok((await s.servers.call("pay", "echo", {}, { readOnly: true })).ok);
	} finally {
		await s.cleanup();
		await fake.stop();
	}
});

for (const mode of ["401", "silent"] as const) {
	test(`with no sign-in nothing is sent, for a server that answers unsigned requests with ${mode === "401" ? "a 401" : "a normal result"}`, async () => {
		const fake = await FakeOAuthServer.start(TOOLS, { unauthorized: mode });
		const s = await setup(fake);
		try {
			s.servers.start();
			await reach(s.servers, "pay", "needs_sign_in");
			const r = await s.servers.call("pay", "echo", {}, { readOnly: true });
			assert.ok(!r.ok && r.outcome.kind === "needs_sign_in" && r.outcome.sent === "no");
			assert.equal(r.outcome.message, "this server needs a sign-in (MCP, Sign In)");
			assert.equal(fake.mcp.requests, 0, "the server was not contacted at all");
			assert.equal(s.servers.connection("pay")?.state, "needs_sign_in");

			await s.signIn();
			await s.servers.reconnect("pay");
			await reach(s.servers, "pay", "online");
			const ok = await s.servers.call("pay", "echo", {}, { readOnly: true });
			assert.ok(ok.ok && ok.result.content?.[0]?.type === "text" && ok.result.content[0].text === "echo ok");
		} finally {
			await s.cleanup();
			await fake.stop();
		}
	});
}

test("tokens are dropped when the server's address changes or its sign-in is turned off", async () => {
	const fake = await FakeOAuthServer.start(TOOLS);
	const s = await setup(fake);
	try {
		await s.signIn();
		s.servers.start();
		await reach(s.servers, "pay", "online");
		assert.deepEqual(s.auth.info("pay", fake.url).signedIn, true);

		const moved = `${fake.url}?other=1`;
		s.state.configs = [{ ...s.state.configs[0]!, url: moved }];
		s.servers.apply();
		assert.deepEqual(s.auth.names(), []);
		assert.equal(JSON.parse(readFileSync(s.path, "utf8")).pay, undefined);
		await reach(s.servers, "pay", "needs_sign_in");

		s.state.configs = [{ ...s.state.configs[0]!, url: fake.url }];
		s.servers.apply();
		await s.signIn();
		assert.deepEqual(s.auth.names(), ["pay"]);
		const { auth: _off, ...plain } = s.state.configs[0]!;
		s.state.configs = [plain];
		s.servers.apply();
		assert.deepEqual(s.auth.names(), []);
	} finally {
		await s.cleanup();
		await fake.stop();
	}
});

test("tokens and the client secret never appear in logs, the server's view or the redactor's output", async () => {
	process.env.PAY_CLIENT_SECRET = "client-secret-value-0123456789";
	const lines: string[] = [];
	setLogSink((l) => lines.push(l));
	setLogLevel("debug");
	const fake = await FakeOAuthServer.start(TOOLS);
	const s = await setup(fake, { auth: { type: "oauth", clientId: "fixed-client", clientSecret: "{{secret:PAY_CLIENT_SECRET}}" } });
	try {
		await s.signIn();
		s.servers.start();
		await reach(s.servers, "pay", "online");
		fake.expiresIn = 20;
		fake.accessToken = "stale-token-the-server-forgot";
		assert.ok((await s.servers.call("pay", "echo", {}, { readOnly: true })).ok);
		const secrets = [fake.accessToken!, fake.currentRefreshToken!, process.env.PAY_CLIENT_SECRET];
		const file = readFileSync(s.path, "utf8");
		assert.ok(file.includes(fake.accessToken!) && file.includes(fake.currentRefreshToken!), "the file holds the tokens (so the checks below mean something)");

		const view = JSON.stringify(mcpServerView({ mcp: s.servers, mcpSignIns: { openFor: () => undefined }, profiles: { list: () => [] } } as unknown as Core, s.state.configs[0]!));
		const parsed = JSON.parse(view) as { auth: { signedIn: boolean; expiresAt: number; settings: { clientSecret: string } } };
		assert.equal(parsed.auth.signedIn, true);
		assert.equal(typeof parsed.auth.expiresAt, "number");
		assert.equal(parsed.auth.settings.clientSecret, "{{secret:PAY_CLIENT_SECRET}}", "only the reference is shown");
		for (const x of secrets) {
			assert.ok(!view.includes(x!), "not in the view");
			assert.ok(!lines.some((l) => l.includes(x!)), "not in the logs");
		}

		// A new process registers what the file holds, before anything is logged.
		const reread = new McpAuthStore(s.path);
		const state = (await reread.forServer("pay").load())!;
		assert.equal(redact(`token ${state.tokens?.access_token} and ${state.tokens?.refresh_token}`), "token [redacted] and [redacted]");
	} finally {
		setLogSink((line) => process.stderr.write(`${line}\n`));
		setLogLevel("info");
		delete process.env.PAY_CLIENT_SECRET;
		await s.cleanup();
		await fake.stop();
	}
});
