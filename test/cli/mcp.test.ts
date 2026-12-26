// `nhermes mcp` (src/cli-mcp.ts): what the OAuth options mean for a server's settings, and the sign-in that waits
// at the terminal (link shown, a pasted address answered while the session is polled, the exit result).
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { type AdminCall, mcpCommand, mcpFields } from "../../src/cli-mcp.ts";
import { ConfigError } from "../../src/config.ts";

const message = (fn: () => unknown): string => {
	try {
		fn();
	} catch (error) {
		return error instanceof ConfigError ? error.message : "wrong error";
	}
	return "no error";
};

test("the OAuth options become the server's auth settings, and sign-in shows the link, answers a pasted address while polling and ends by the session's result", async () => {
	assert.deepEqual(mcpFields({ oauth: true, "client-id": "app-1", "client-secret": "{{secret:APP_SECRET}}", scope: "read write", "callback-port": "49200" }), { auth: { type: "oauth", clientId: "app-1", clientSecret: "{{secret:APP_SECRET}}", scope: "read write", callbackPort: 49200 } });
	assert.deepEqual(mcpFields({ oauth: true }), { auth: { type: "oauth" } });
	assert.deepEqual(mcpFields({ oauth: true, scope: "read" }, { type: "oauth", clientId: "kept", scope: "old" }), { auth: { type: "oauth", clientId: "kept", scope: "read" } }, "an edit keeps what it does not name");
	assert.deepEqual(mcpFields({ "no-oauth": true }), { auth: null });
	assert.deepEqual(mcpFields({ description: "x" }), { description: "x" }, "no OAuth option leaves auth alone");
	assert.deepEqual(mcpFields({ "accept-any-certificate": true }), { acceptAnyCertificate: true });
	assert.deepEqual(mcpFields({ "check-certificate": true }), { acceptAnyCertificate: false });
	assert.match(message(() => mcpFields({ "accept-any-certificate": true, "check-certificate": true })), /cannot be used together/);
	assert.match(message(() => mcpFields({ scope: "read" })), /need --oauth/);
	assert.match(message(() => mcpFields({ "no-oauth": true, scope: "read" })), /turns sign-in off/);
	assert.match(message(() => mcpFields({ oauth: true, "no-oauth": true })), /cannot be used together/);
	assert.match(message(() => mcpFields({ oauth: true, "callback-port": "http" })), /port number/);

	// The sign-in waits at the terminal.
	const calls: string[] = [];
	const bodies: unknown[] = [];
	const events = [{ type: "progress", message: "Starting" }, { type: "auth_url", url: "https://auth.example.com/authorize?x=1" }];
	let polls = 0;
	let answered = false;
	const call: AdminCall = async (method, path, body) => {
		calls.push(`${method} ${path}`);
		if (body !== undefined) bodies.push(body);
		if (path === "/admin/mcp/pay") return { auth: { type: "oauth", signedIn: false, settings: {} } };
		if (path.endsWith("/answer")) return (answered = true), { id: "s1", state: "waiting", events };
		if (method === "POST") return { id: "s1", state: "waiting", events: events.slice(0, 1) };
		polls++;
		if (answered) return { id: "s1", state: "done", events, message: "Signed in to pay" };
		return { id: "s1", state: "prompt", events, prompt: { message: "paste" } };
	};
	const input = new PassThrough();
	const out: string[] = [];
	const run = mcpCommand(call, ["sign-in", "pay"], {}, { out: (t) => void out.push(t), err: (t) => void out.push(t), input, pollMs: 5, onInterrupt: () => {} });
	while (polls < 2) await new Promise((r) => setTimeout(r, 5));
	input.write("  http://127.0.0.1:49200/callback?code=abc&state=def \n");
	await run;
	assert.ok(out.join("").includes("https://auth.example.com/authorize?x=1"), "the link is shown");
	assert.deepEqual(bodies, [{ value: "http://127.0.0.1:49200/callback?code=abc&state=def" }], "the pasted address is trimmed and sent as the answer");
	assert.ok(out.join("").endsWith("Signed in to pay\n"));

	const failing: AdminCall = async (_m, path) => (path === "/admin/mcp/pay" ? { auth: { settings: {} } } : { id: "s2", state: "failed", events: [], message: "The server refused the sign-in" });
	await assert.rejects(mcpCommand(failing, ["sign-in", "pay"], {}, { out: () => {}, err: () => {}, input: new PassThrough(), pollMs: 5, onInterrupt: () => {} }), /refused the sign-in/);

	const seen: string[] = [];
	await mcpCommand(async (m, p, b) => (seen.push(`${m} ${p} ${JSON.stringify(b ?? null)}`), {}), ["add", "pay"], { url: "https://mcp.example.com/mcp", oauth: true, scope: "read" });
	await mcpCommand(async (m, p) => (seen.push(`${m} ${p}`), {}), ["sign-out", "pay"], {});
	assert.deepEqual(seen, ['POST /admin/mcp {"name":"pay","url":"https://mcp.example.com/mcp","auth":{"type":"oauth","scope":"read"}}', "DELETE /admin/mcp/pay/sign-in"]);
});
