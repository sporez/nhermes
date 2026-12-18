// Model calls that fail: every call has a limit on how long the provider may take to start answering, a dropped
// stream is retried after a short backoff, and the gateway log says what failed, how long it ran and when the
// retry runs, so a chat that stalls can be explained from the journal.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { MODEL_START_TIMEOUT_MS } from "../../src/engine/engine.ts";
import { setLogLevel, setLogSink } from "../../src/log.ts";
import { collect, fauxModels, tempDir, testCore } from "../helpers.ts";

const DROPPED = "OpenAI Responses stream ended before a terminal response event";

type Line = { msg: string; session?: string; [k: string]: unknown };

async function withLog(run: (lines: Line[]) => Promise<void>): Promise<void> {
	const lines: Line[] = [];
	setLogSink((line) => void lines.push(JSON.parse(line) as Line));
	setLogLevel("info");
	try {
		await run(lines);
	} finally {
		setLogLevel("error");
		setLogSink((line) => process.stderr.write(line + "\n"));
	}
}

test("a dropped stream is retried after a short backoff, and the failure and the retry are logged", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	try {
		await withLog(async (lines) => {
			const s = await core.sessions.create("main");
			const c = collect(core.hub, s.id);
			const calls: { at: number; timeoutMs: number | undefined }[] = [];
			faux.setResponses([
				(_ctx, options) => {
					calls.push({ at: Date.now(), timeoutMs: options?.timeoutMs });
					// A stream cut off while it was writing a tool call: the call never runs.
					return fauxAssistantMessage([fauxText("Looking."), fauxToolCall("bash", { command: "echo hi" })], { stopReason: "error", errorMessage: DROPPED });
				},
				(_ctx, options) => {
					calls.push({ at: Date.now(), timeoutMs: options?.timeoutMs });
					return fauxAssistantMessage("Found it.");
				},
			]);
			await core.sessions.submit(s.id, "search");
			const done = await c.until((e) => e.type === "run.finished");
			assert.equal(done.type === "run.finished" && done.status, "complete");
			assert.equal(calls.length, 2);
			assert.deepEqual(
				calls.map((call) => call.timeoutMs),
				[MODEL_START_TIMEOUT_MS, MODEL_START_TIMEOUT_MS],
				"every model call carries the start timeout",
			);
			assert.ok(calls[1]!.at - calls[0]!.at < 10_000, "the retry follows Durable's short backoff");

			const failed = lines.find((l) => l.msg === "model call failed");
			assert.ok(failed, "the failed call is logged");
			assert.equal(failed.session, s.id);
			assert.equal(failed.model, "faux/faux-1");
			assert.equal(failed.error, DROPPED);
			assert.equal(typeof failed.ms, "number");
			const retry = lines.find((l) => l.msg === "model call will be retried");
			assert.ok(retry, "the retry is logged");
			assert.equal(retry.session, s.id);
			assert.equal(retry.attempt, 1);
			assert.ok(typeof retry.inMs === "number" && retry.inMs <= 60_000);
			assert.ok(lines.indexOf(failed) < lines.indexOf(retry));
			assert.ok(!lines.some((l) => l.msg === "run did not complete"), "a run that recovered is not reported as failed");
		});
	} finally {
		await core.close();
		await cleanup();
	}
});

test("a model error that is not retried ends the run, and the log says so", async () => {
	const { dir, cleanup } = await tempDir();
	const { models, faux } = fauxModels();
	const core = await testCore(dir, { models });
	try {
		await withLog(async (lines) => {
			const s = await core.sessions.create("main");
			const c = collect(core.hub, s.id);
			faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 invalid request: unknown parameter" })]);
			await core.sessions.submit(s.id, "hello");
			const done = await c.until((e) => e.type === "run.finished");
			assert.equal(done.type === "run.finished" && done.status, "error");
			assert.equal(faux.state.callCount, 1);
			assert.ok(lines.some((l) => l.msg === "model call failed" && l.session === s.id));
			assert.ok(!lines.some((l) => l.msg === "model call will be retried"));
			const ended = lines.find((l) => l.msg === "run did not complete");
			assert.ok(ended, "the failed run is logged");
			assert.equal(ended.session, s.id);
			assert.equal(ended.status, "error");
			assert.match(String(ended.error), /unknown parameter/);
		});
	} finally {
		await core.close();
		await cleanup();
	}
});
