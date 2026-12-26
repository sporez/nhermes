// A server whose TLS certificate is not trusted (src/mcp/certificate.ts): said in words, nothing sent, and connected to
// only once the owner chose not to check that server's certificate. No other host loses its check with it.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { McpServerConfig } from "../../src/config.ts";
import { certificateProblem, trustingFetch } from "../../src/mcp/certificate.ts";
import { McpServers } from "../../src/mcp/servers.ts";
import { AppDb } from "../../src/store/db.ts";
import { mcpServerConfig, tempDir } from "../helpers.ts";
import { SELF_SIGNED } from "./self-signed.ts";
import { FakeMcpServer } from "./server.ts";
import { reach } from "./wait.ts";

test("a self-signed server is refused in plain words with nothing sent, and used once its certificate is not checked", async () => {
	const t = await tempDir();
	const db = new AppDb(join(t.dir, "app.sqlite"));
	const fake = await FakeMcpServer.start([{ name: "read_note" }], { token: "test-token", tls: SELF_SIGNED });
	const config = (extra: Partial<McpServerConfig> = {}) => [mcpServerConfig("notes", fake.url, { headers: { Authorization: "Bearer test-token" }, ...extra })];
	const state = { configs: config() };
	const servers = new McpServers({ db, servers: () => state.configs, version: "test" });
	try {
		servers.start();
		await reach(servers, "notes", "untrusted_certificate");
		assert.match(servers.status()[0]!.lastError ?? "", /^The server's certificate is self-signed.*\(DEPTH_ZERO_SELF_SIGNED_CERT\)\.$/);
		const refused = await servers.call("notes", "read_note", {}, { readOnly: true });
		assert.ok(!refused.ok && refused.outcome.kind === "untrusted_certificate" && refused.outcome.sent === "no");
		assert.equal((await servers.test("notes")).ok, false);
		assert.equal(fake.requests, 0, "the key never left");

		// The choice applies at once, and so does taking it back.
		state.configs = config({ acceptAnyCertificate: true });
		servers.apply();
		await reach(servers, "notes", "online");
		assert.ok((await servers.call("notes", "read_note", {}, { readOnly: true })).ok);
		state.configs = config();
		servers.apply();
		await reach(servers, "notes", "untrusted_certificate");
	} finally {
		await servers.close();
		await fake.stop();
		db.close();
		await t.cleanup();
	}
});

test("the unchecked fetch still checks every other host", async () => {
	const fake = await FakeMcpServer.start([], { tls: SELF_SIGNED });
	try {
		const f = trustingFetch(fake.url);
		assert.ok((await f(fake.url, { method: "DELETE" })).status > 0);
		const seen = fake.requests;
		await assert.rejects(f(fake.url.replace("127.0.0.1", "localhost")), (e: { cause?: { code?: string } }) => e.cause?.code === "DEPTH_ZERO_SELF_SIGNED_CERT");
		assert.equal(fake.requests, seen);
	} finally {
		await fake.stop();
	}
});

test("certificate problems are told apart from other connection errors", () => {
	assert.match(certificateProblem("CERT_HAS_EXPIRED") ?? "", /has expired/);
	assert.match(certificateProblem("ERR_TLS_CERT_ALTNAME_INVALID") ?? "", /another address/);
	assert.equal(certificateProblem("ECONNREFUSED"), undefined);
	assert.equal(certificateProblem("toString"), undefined);
});
