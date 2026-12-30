// The browser tools' `space` argument, with a real headless Chromium behind the fake cua (fake-cua.mjs) and the real local
// pi-env daemon: the protocol goes over the browser's own pipes, as in a real space. A `chromium` on PATH stands in for the
// space's; its home folder is the tests' own (test/safety.ts).
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { localDaemon } from "@earendil-works/pi-env";
import type { SessionEvent } from "../../src/core/events.ts";
import { SPACE_NOTICE } from "../../src/core/secret-requests.ts";
import { fileName, messages } from "../../src/spaces/browser.ts";
import { collect, fauxModels, tempDir, testConfig, testCore } from "../helpers.ts";

const PASSWORD = "hunter2-and-more";

const PAGES: Record<string, string> = {
	"/login": `<title>Login</title><form method="post" action="/in"><label>Code <input id="code" name="code"></label><label>Password <input id="pw" type="password" name="pw"></label><button>Sign in</button></form>`,
	"/in": "<h1>Signed in</h1>",
	// The field is hidden behind the site's own button, as most sites do; a second one is in a frame.
	"/files": `<title>Files</title><button onclick="f.click()">Add files</button><input id="f" type="file" multiple style="display:none" onchange="o.textContent=[...f.files].map(x=>x.name+':'+x.size).join(' ')"><p id="o">nothing</p><button onclick="1">Other</button><iframe src="/one"></iframe><a href="/report" download="report.txt">Get the report</a>`,
	"/one": `<label>One file <input id="g" type="file" onchange="p.textContent='one '+g.files[0].name"></label><p id="p"></p>`,
};

/** Playwright's own headless Chromium, the newest there is. */
function headlessChromium(): string {
	const root = process.env.PLAYWRIGHT_BROWSERS_PATH!;
	const builds = existsSync(root) ? readdirSync(root).filter((d) => d.startsWith("chromium_headless_shell-")).sort() : [];
	const programs = builds.flatMap((b) => readdirSync(join(root, b)).flatMap((d) => ["chrome-headless-shell", "headless_shell"].map((f) => join(root, b, d, f)))).filter((f) => existsSync(f));
	assert.ok(programs.length > 0, "Playwright's headless Chromium is not installed: npx playwright-core install chromium-headless-shell");
	return programs.at(-1)!;
}

async function setup() {
	const real = headlessChromium();
	const t = await tempDir();
	const got: string[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (d) => (body += d));
		req.on("end", () => {
			if (body) got.push(body);
			if (req.url === "/report") return void res.setHeader("content-disposition", "attachment; filename=report.txt").end("all is well");
			res.setHeader("content-type", "text/html; charset=utf-8");
			res.end(PAGES[req.url ?? ""] ?? "<h1>Not here</h1>");
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const bin = join(t.dir, "bin");
	mkdirSync(bin);
	mkdirSync(join(t.dir, "sandboxes"));
	writeFileSync(join(bin, "chromium"), `#!/bin/sh\necho "$@" >> '${join(t.dir, "chromium.log")}'\nexec '${real}' "$@"\n`);
	chmodSync(join(bin, "chromium"), 0o755);
	const saved = { dir: process.env.FAKE_CUA_DIR, path: process.env.PATH };
	process.env.FAKE_CUA_DIR = join(t.dir, "sandboxes");
	process.env.PATH = `${bin}:${process.env.PATH}`;
	const skew = { ms: 0 };
	const { models, faux } = fauxModels();
	const config = testConfig(t.dir, [{ name: "main", default: true, instructions: "test", tools: ["spaces"] }], {
		spaces: { cua: join(dirname(fileURLToPath(import.meta.url)), "fake-cua.mjs"), image: "linux", perProfile: 2, total: 3, idleMinutes: 30 },
	});
	const core = await testCore(t.dir, { models, config, spaces: { daemonBinary: () => localDaemon(), now: () => Date.now() + skew.ms } });
	const session = await core.sessions.create("main");
	const c = collect(core.hub, session.id);
	let n = 0;
	return {
		core,
		skew,
		got,
		session,
		events: c,
		base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		starts: () => readFileSync(join(t.dir, "chromium.log"), "utf8").trim().split("\n"),
		/** Runs the calls one after the other in one turn; answers their results. `during`: what happens meanwhile. */
		async run(calls: [name: string, args: Record<string, unknown>][], during?: () => Promise<void>) {
			const ids = calls.map(() => `c${++n}`);
			const from = c.events.length;
			faux.setResponses([...calls.map(([name, args], i) => fauxAssistantMessage([fauxToolCall(name, args as never, { id: ids[i]! })], { stopReason: "toolUse" })), fauxAssistantMessage([fauxText("done")])]);
			await core.sessions.submit(session.id, "go");
			await during?.();
			await c.until((e) => e.type === "run.finished" && c.events.indexOf(e) >= from, 60_000);
			return ids.map((id) => c.events.find((e) => e.type === "tool.finished" && e.callId === id) as Extract<SessionEvent, { type: "tool.finished" }>);
		},
		async cleanup() {
			await core.close();
			server.closeAllConnections();
			server.close();
			if (saved.dir === undefined) delete process.env.FAKE_CUA_DIR;
			else process.env.FAKE_CUA_DIR = saved.dir;
			process.env.PATH = saved.path;
			await t.cleanup();
		},
	};
}

test("a password the owner fills in for a space goes to that site in that space, and no tool there reads it back", async () => {
	const s = await setup();
	try {
		const { id } = await s.core.spaces.open("main");
		let r = await s.run([["browser_open", { space: id, url: `${s.base}/login` }]]);
		assert.match(r[0]!.resultText, /textbox "Password"/);
		assert.match(s.starts()[0]!, /^--remote-debugging-pipe --user-data-dir=\S+ about:blank$/);

		const secret = { caption: "Sign in", reason: "To test.", site: s.base, fields: [{ name: "code", label: "Code" }, { name: "pw", label: "Password" }] };
		r = await s.run(
			[
				["request_secret", secret],
				["request_secret", { ...secret, space: "s-0000" }],
				["request_secret", { ...secret, space: id }],
				["browser_type", { space: id, selector: "#code", value: "{{private:code}}" }],
				["browser_type", { space: id, selector: "#pw", value: "{{private:pw}}", submit: true }],
				["space_shell", { space: id, command: "echo the code is 4821" }],
			],
			async () => {
				const asked = await s.events.until((e) => e.type === "approval.requested", 30_000);
				assert.ok(asked.type === "approval.requested" && asked.request.kind === "secret");
				assert.deepEqual(asked.request.use, { type: "space", space: id, site: s.base, minutes: 30, notice: SPACE_NOTICE });
				// The owner may take longer than a space lasts unused.
				s.skew.ms += 3 * 60 * 60_000;
				assert.deepEqual(await s.core.spaces.deleteIdle(), []);
				s.core.approvals.answer(asked.request.requestId, "answer", { code: "4821", pw: PASSWORD });
			},
		);
		assert.match(r[0]!.resultText, /only use a password in the browser of a space/, "it has no browser of its own");
		assert.match(r[1]!.resultText, /You have no open space s-0000/);
		assert.match(r[2]!.resultText, new RegExp(`in the browser of space ${id}, for 30 minutes: .*space: "${id}"\\)\\.$`));
		assert.match(r[3]!.resultText, /textbox "Code" [^\n]*\[code\]/);
		assert.match(r[4]!.resultText, /Signed in/);
		assert.match(r[5]!.resultText, /^the code is \[code\]\n/);
		assert.deepEqual(s.got.map((b) => Object.fromEntries(new URLSearchParams(b))), [{ code: "4821", pw: PASSWORD }]);
		assert.ok(!JSON.stringify(await s.core.engine.entries(s.session.conversation_id)).includes("hunter2"));

		// Closing the space ends its browser and forgets what was filled in for it.
		await s.core.spaces.close("main", id);
		const other = await s.core.spaces.open("main");
		r = await s.run([["browser_open", { space: other.id, url: `${s.base}/login` }], ["browser_type", { space: other.id, selector: "#pw", value: "{{private:pw}}" }]]);
		assert.match(r[1]!.resultText, /nothing named "pw"/);
		assert.equal(s.starts().length, 2);
	} finally {
		await s.cleanup();
	}
});

test("a page in a space is given files that are there, and its downloads are kept there", async () => {
	const s = await setup();
	try {
		const { id } = await s.core.spaces.open("main");
		writeFileSync(join(homedir(), "a.txt"), "12345");
		writeFileSync(join(homedir(), "b.txt"), "1");
		let r = await s.run([
			["browser_open", { space: id, url: `${s.base}/files` }],
			["browser_upload", { space: id, text: "Add files", files: ["a.txt", "~/b.txt"] }],
			["browser_upload", { space: id, selector: "#f", files: [join(homedir(), "b.txt")] }],
			["browser_upload", { space: id, ref: "f1e3", files: ["a.txt"] }],
			["browser_upload", { space: id, selector: "#f", files: ["nope.txt"] }],
		]);
		assert.match(r[0]!.resultText, /button "One file" \[ref=f1e3\]/);
		assert.match(r[1]!.resultText, /a\.txt:5 b\.txt:1/);
		assert.match(r[2]!.resultText, /paragraph[^\n]*: b\.txt:1/);
		assert.match(r[3]!.resultText, /one a\.txt/, "a field in a frame");
		assert.match(r[4]!.resultText, /there is no file nope\.txt in the space; put it there with space_copy/);

		r = await s.run([["browser_click", { space: id, text: "Get the report" }], ["browser_open", { space: id, url: `${s.base}/report` }]]);
		const folder = join(homedir(), "Downloads");
		assert.ok(r[0]!.resultText.startsWith(`Downloaded ${folder}/report.txt.`), r[0]!.resultText);
		assert.ok(r[1]!.resultText.startsWith(`Downloaded ${folder}/report (2).txt.`), r[1]!.resultText);
		assert.match(r[1]!.resultText, /That address is a file\./);
		assert.equal(readFileSync(join(folder, "report (2).txt"), "utf8"), "all is well");
		assert.deepEqual(readdirSync(folder).sort(), ["report (2).txt", "report.txt"]);

		// The window is closed (the owner can, too): the next call opens it again.
		const main = s.core.profiles.require("main");
		const browser = await s.core.spaces.use("main", id, (env) => s.core.browsers.spaceSession(main, id, env));
		const gone = new Promise<void>((done) => browser.inSpace!.onGone(done));
		await browser.close();
		await gone;
		r = await s.run([["browser_open", { space: id, url: `${s.base}/in` }]]);
		assert.match(r[0]!.resultText, /Signed in/);
		assert.equal(s.starts().length, 2);
		assert.ok(!existsSync(join(s.core.config.dataDir, "browser", "main", "profile")), "the profile's own browser never started");
	} finally {
		await s.cleanup();
	}
});

test("messages are put together from any chunks, and a download's name is one plain file name", () => {
	const seen: object[] = [];
	const read = messages((m) => seen.push(m));
	const bytes = Buffer.from(`{"a":"日本"}\0{"b":2}\0{"c":`);
	for (const b of bytes) read(Uint8Array.of(b));
	read(Buffer.from('3}\0{"d":4}\0'));
	assert.deepEqual(seen, [{ a: "日本" }, { b: 2 }, { c: 3 }, { d: 4 }]);
	assert.equal(fileName("../../.ssh/authorized_keys"), "authorized_keys");
	assert.equal(fileName("..\\..\\x\n.txt"), "_.._x_.txt");
	assert.equal(fileName(".bashrc"), "bashrc");
	assert.equal(fileName("/"), "download");
});
