// Signing in to an MCP server that uses OAuth, and out again (src/mcp/sign-in.ts): the callback and pasted-address
// paths, the limits and timeouts that close the callback server, renewing instead of signing in, the scope asked
// for, sign out with revocation, and a refused renewal told once per episode. The fake OAuth server plays the
// authorization server; the test plays the browser. Everything is on 127.0.0.1 with free ports.
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { SignInError } from "../../src/core/sign-in-session.ts";
import type { McpServerConfig } from "../../src/config.ts";
import { McpAuthStore } from "../../src/mcp/auth-store.ts";
import { McpServers } from "../../src/mcp/servers.ts";
import { type McpSignInSession, McpSignIns } from "../../src/mcp/sign-in.ts";
import { AppDb } from "../../src/store/db.ts";
import { mcpServerConfig, tempDir } from "../helpers.ts";
import { FakeOAuthServer } from "./oauth-server.ts";
import { reach } from "./wait.ts";

const FAST = { connectBudgetMs: 2000, probeBudgetMs: 1500, probeGapMs: 0, pingTimeoutMs: 500, pingMisses: 2, backoffBaseMs: 20, backoffCapMs: 80, slowRetryMs: 30 * 60_000 };
const TOOLS = [{ name: "echo" }, { name: "other" }];

async function setup(fake: FakeOAuthServer, extra: Partial<McpServerConfig> = {}, options: Partial<ConstructorParameters<typeof McpSignIns>[0]> = {}) {
	const t = await tempDir();
	const db = new AppDb(join(t.dir, "app.sqlite"));
	const state = { configs: [mcpServerConfig("pay", fake.url, { auth: { type: "oauth" }, ...extra })] };
	const servers = new McpServers({ db, servers: () => state.configs, version: "test", tuning: FAST, random: () => 1, auth: new McpAuthStore(join(t.dir, "mcp-auth.json")) });
	const told: string[] = [];
	const waiting: (() => void)[] = [];
	const signIns = new McpSignIns({
		servers,
		configs: () => state.configs,
		db,
		onNeedsSignIn: (name) => void told.push(name),
		onChange: () => waiting.splice(0).forEach((f) => f()),
		...options,
	});
	/** Resolves once `ready` holds, checked now and after every change the sign-ins announce. */
	const until = (ready: () => boolean) =>
		new Promise<void>((resolve) => {
			const check = () => (ready() ? resolve() : void waiting.push(check));
			check();
		});
	const link = async (id: string) => {
		await until(() => signIns.get("pay", id).events.some((e) => e.type === "auth_url"));
		const e = signIns.get("pay", id).events.find((x) => x.type === "auth_url");
		return e?.type === "auth_url" ? e.url : "";
	};
	const ended = async (id: string) => {
		await until(() => signIns.get("pay", id).finishedAt !== undefined);
		return signIns.get("pay", id);
	};
	/** A sign-in finished by a browser on this machine, through the loopback callback. */
	const viaCallback = async (): Promise<McpSignInSession> => {
		const s = signIns.start("pay", "test");
		const redirect = await fake.authorize(await link(s.id));
		const page = await (await fetch(redirect)).text();
		assert.equal(page, "Signed in. You can close this page.");
		return ended(s.id);
	};
	return {
		state,
		servers,
		signIns,
		told,
		link,
		ended,
		viaCallback,
		db,
		cleanup: async () => {
			signIns.close();
			await servers.close();
			db.close();
			await t.cleanup();
		},
	};
}

/** Whether something listens on the 127.0.0.1 port the authorization link names as its redirect. */
function listening(authorizationUrl: string): Promise<boolean> {
	const port = Number(new URL(new URL(authorizationUrl).searchParams.get("redirect_uri")!).port);
	return new Promise((resolve) => {
		const c = createConnection({ port, host: "127.0.0.1" }, () => (c.destroy(), resolve(true)));
		c.on("error", () => resolve(false));
	});
}

const refusal = (fn: () => unknown): SignInError => {
	try {
		fn();
	} catch (error) {
		assert.ok(error instanceof SignInError);
		return error;
	}
	throw new Error("expected a refusal");
};

test("a browser on the gateway's machine finishes the sign-in through the callback, and the server comes online with its tools", async () => {
	const fake = await FakeOAuthServer.start(TOOLS);
	const s = await setup(fake);
	try {
		s.servers.start();
		await reach(s.servers, "pay", "needs_sign_in");
		const done = await s.viaCallback();
		assert.equal(done.state, "done");
		assert.equal(done.server, "pay");
		await reach(s.servers, "pay", "online");
		assert.deepEqual(s.servers.snapshot("pay")?.tools.map((t) => t.name), ["echo", "other"]);
		assert.equal(fake.registered.length, 1);
		assert.equal(s.signIns.openFor("pay"), undefined);
		assert.deepEqual(s.told, [], "never signed in is not a lost sign-in");
	} finally {
		await s.cleanup();
		await fake.stop();
	}
});

test("a pasted address finishes the sign-in, also without http://, and a wrong one is refused with the prompt kept", async () => {
	const fake = await FakeOAuthServer.start(TOOLS);
	const s = await setup(fake);
	try {
		const open = s.signIns.start("pay", "app");
		const url = await s.link(open.id);
		const redirect = await fake.authorize(url);
		await Promise.resolve();
		assert.equal(s.signIns.get("pay", open.id).prompt?.type, "manual_code");
		assert.equal(refusal(() => s.signIns.start("pay", "app")).status, 409);
		assert.equal(s.signIns.openFor("pay"), open.id);

		// Another sign-in's state, another path, and not an address: each is refused and the prompt stays.
		const wrongState = new URL(redirect);
		wrongState.searchParams.set("state", "from-another-sign-in");
		const wrongPath = new URL(redirect);
		wrongPath.pathname = "/elsewhere";
		for (const bad of [wrongState.href, wrongPath.href, "not an address"]) {
			const e = refusal(() => s.signIns.answer("pay", open.id, bad));
			assert.equal(e.status, 400);
			assert.ok(!e.message.includes("from-another-sign-in") && !e.message.includes(redirect), "the pasted address is not echoed");
			assert.equal(s.signIns.get("pay", open.id).state, "prompt");
		}

		// Safari copies the address without its scheme.
		s.signIns.answer("pay", open.id, redirect.replace("http://", ""));
		const done = await s.ended(open.id);
		assert.equal(done.state, "done");
		assert.equal(await listening(url), false, "the callback server is closed once the sign-in ends");
		assert.ok(s.servers.auth.hasTokens("pay", fake.url));
	} finally {
		await s.cleanup();
		await fake.stop();
	}
});

test("cancelling and timing out end the sign-in and close the callback server", async () => {
	const fake = await FakeOAuthServer.start(TOOLS);
	const timers: (() => void)[] = [];
	const s = await setup(fake, {}, { setTimer: (fn) => void timers.push(fn), clearTimer: () => undefined });
	try {
		const first = s.signIns.start("pay", "panel");
		const url = await s.link(first.id);
		assert.equal(await listening(url), true);
		assert.equal(s.signIns.cancel("pay", first.id, "panel").state, "cancelled");
		assert.equal(await listening(url), false);
		assert.equal(s.signIns.openFor("pay"), undefined);

		const second = s.signIns.start("pay", "panel");
		const url2 = await s.link(second.id);
		assert.equal(await listening(url2), true);
		timers.at(-1)!();
		const timedOut = await s.ended(second.id);
		assert.equal(timedOut.state, "failed");
		assert.match(timedOut.message ?? "", /Timed out/);
		assert.equal(await listening(url2), false);
		assert.equal(refusal(() => s.signIns.get("pay", "nope")).status, 404);
		assert.equal(refusal(() => s.signIns.start("other", "panel")).status, 404);
	} finally {
		await s.cleanup();
		await fake.stop();
	}
});

test("starting a sign-in renews the stored tokens instead of asking again when it can", async () => {
	const fake = await FakeOAuthServer.start(TOOLS);
	const s = await setup(fake);
	try {
		await s.viaCallback();
		const authorizations = fake.authorizations.length;
		const store = s.servers.auth.forServer("pay");
		await store.save({ ...(await store.load())!, tokensExpireAt: Date.now() - 1000 });
		const renewed = s.signIns.start("pay", "panel");
		const done = await s.ended(renewed.id);
		assert.equal(done.state, "done");
		assert.equal(done.message, "Signed in again");
		assert.equal(fake.authorizations.length, authorizations, "no browser step");
		assert.equal(fake.tokenRequests.filter((r) => r.grant === "refresh_token").length, 1);
		assert.equal(done.events.some((e) => e.type === "auth_url"), false);
	} finally {
		await s.cleanup();
		await fake.stop();
	}
});

test("the sign-in asks for offline_access when the server names no scope, and the configured scope wins", async () => {
	const fake = await FakeOAuthServer.start(TOOLS);
	const s = await setup(fake);
	try {
		await s.viaCallback();
		assert.equal(fake.authorizations.at(-1)?.scope, "offline_access");
		assert.ok(fake.currentRefreshToken, "so the sign-in got a refresh token and can renew");

		await s.signIns.signOut("pay", "test");
		s.state.configs = [{ ...s.state.configs[0]!, auth: { type: "oauth", scope: "read" } }];
		await s.viaCallback();
		assert.equal(fake.authorizations.at(-1)?.scope, "read");
	} finally {
		await s.cleanup();
		await fake.stop();
	}
});

test("signing out revokes the tokens, keeps the registered client, and puts the server in needs_sign_in", async () => {
	const fake = await FakeOAuthServer.start(TOOLS);
	const s = await setup(fake);
	try {
		await s.viaCallback();
		s.servers.start();
		await reach(s.servers, "pay", "online");
		const refresh = fake.currentRefreshToken!;
		const access = fake.accessToken!;

		assert.deepEqual(await s.signIns.signOut("pay", "panel"), { signedOut: true });
		assert.deepEqual(fake.revoked.sort(), [access, refresh].sort());
		assert.equal(s.servers.auth.hasTokens("pay", fake.url), false);
		await reach(s.servers, "pay", "needs_sign_in");
		const requests = fake.mcp.requests;
		await s.servers.reconnect("pay");
		assert.equal(fake.mcp.requests, requests, "the server is not contacted without a sign-in");
		assert.deepEqual(s.told, [], "signing out on purpose is not a lost sign-in");
		assert.equal(refusal(() => s.signIns.start("pay", "panel") && s.signIns.start("pay", "panel")).status, 409);
		s.signIns.cancel("pay", s.signIns.openFor("pay")!);

		await s.viaCallback();
		assert.equal(fake.registered.length, 1, "the next sign-in does not register again");
		await reach(s.servers, "pay", "online");
	} finally {
		await s.cleanup();
		await fake.stop();
	}
});

test("a sign-in that was refused is told once per episode, and signing in again or working again ends it", async () => {
	const fake = await FakeOAuthServer.start(TOOLS);
	const s = await setup(fake);
	try {
		await s.viaCallback();
		s.servers.start();
		await reach(s.servers, "pay", "online");
		const lose = async () => {
			fake.refuseRefresh = true;
			fake.accessToken = "stale-token-the-server-forgot";
			await s.servers.call("pay", "echo", {}, { readOnly: true });
			await reach(s.servers, "pay", "needs_sign_in");
		};
		await lose();
		assert.deepEqual(s.told, ["pay"]);
		// The same episode: another attempt that is refused again is not told again.
		await s.servers.reconnect("pay");
		await reach(s.servers, "pay", "needs_sign_in");
		assert.deepEqual(s.told, ["pay"]);

		// Signing in again ends it; the next refusal is a new episode.
		fake.refuseRefresh = false;
		await s.viaCallback();
		await reach(s.servers, "pay", "online");
		await lose();
		assert.deepEqual(s.told, ["pay", "pay"]);

		// A restart in the middle of an episode does not repeat it: the mark is in the database.
		assert.ok(s.db.get("SELECT 1 FROM settings WHERE key = 'mcp.signin.notified.pay'"));
		await s.signIns.signOut("pay", "panel");
		assert.equal(s.db.get("SELECT 1 FROM settings WHERE key = 'mcp.signin.notified.pay'"), undefined, "signing out ends the episode");
		assert.deepEqual(s.told, ["pay", "pay"]);
	} finally {
		await s.cleanup();
		await fake.stop();
	}
});
