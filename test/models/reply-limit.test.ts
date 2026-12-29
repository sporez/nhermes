// The longest reply asked for (src/models/reply-limit.ts), over Pi's real client for OpenRouter against a local server that
// turns down what the account's credit does not cover, as OpenRouter does.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { LONGEST_REPLY, withReplyLimit } from "../../src/models/reply-limit.ts";
import { collect, tempDir, testConfig, testCore } from "../helpers.ts";

const LONG = "google/gemini-4-neon";

/** An account with credit for `affords` tokens of reply; `asked` has the length each request asked for. */
async function account(affords: number) {
	const asked: number[] = [];
	const server = createServer((req, res) => {
		let text = "";
		req.on("data", (d) => (text += d));
		req.on("end", () => {
			const body = JSON.parse(text) as { model: string; max_tokens?: number; max_completion_tokens?: number };
			const length = body.max_completion_tokens ?? body.max_tokens ?? Number.POSITIVE_INFINITY;
			asked.push(length);
			if (length > affords) {
				const message = `This request requires more credits, or fewer max_tokens. You requested up to ${length} tokens, but can only afford ${affords}.`;
				res.writeHead(402, { "content-type": "application/json" }).end(JSON.stringify({ error: { message, code: 402 } }));
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = (choice: object, more = {}) => res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, ...choice }], ...more })}\n\n`);
			chunk({ delta: { role: "assistant", content: "Good evening." }, finish_reason: null });
			chunk({ delta: {}, finish_reason: "stop" }, { usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } });
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const auth = { apiKey: { name: "key", resolve: async () => ({ auth: { apiKey: "test-key" }, source: "test" }) } };
	const models = createModels();
	const list = openrouterProvider().getModels().map((m) => ({ ...m, baseUrl }));
	models.setProvider(createProvider({ id: "openrouter", auth, models: list, api: openAICompletionsApi() }));
	// The same model from a provider that is not paid beforehand.
	models.setProvider(createProvider({ id: "elsewhere", auth, models: list.map((m) => ({ ...m, provider: "elsewhere" })), api: openAICompletionsApi() }));
	return { asked, models, close: () => (server.closeAllConnections(), new Promise<void>((resolve) => server.close(() => resolve()))) };
}

const hello = { messages: [{ role: "user" as const, content: "Good evening", timestamp: 1 }] };

test("OpenRouter: a model that can write very long replies answers on a credit that covers an ordinary one", async () => {
	const { dir, cleanup } = await tempDir();
	const a = await account(698_332);
	const config = testConfig(dir, [{ name: "main", displayName: "Main", default: true, model: `openrouter/${LONG}`, tools: [] }]);
	const core = await testCore(dir, { config, models: a.models });
	try {
		assert.ok(a.models.getModel("openrouter", LONG)!.maxTokens > 698_332, "the model's own limit is more than the credit covers");
		const s = await core.sessions.create("main");
		const c = collect(core.hub, s.id);
		await core.sessions.submit(s.id, "Good evening");
		const done = await c.until((e) => e.type === "run.finished", 15_000);
		c.off();
		assert.ok(done.type === "run.finished");
		assert.deepEqual([done.status, done.text, a.asked], ["complete", "Good evening.", [LONGEST_REPLY]]);
		// What is asked beside a chat (its title, a suggested reply) goes the same way.
		const side = await core.engine.models.completeSimple(a.models.getModel("openrouter", LONG)!, hello, { maxRetries: 0 });
		assert.deepEqual([side.stopReason, a.asked.at(-1)], ["stop", LONGEST_REPLY]);
	} finally {
		await core.close();
		await a.close();
		await cleanup();
	}
});

test("a shorter limit stands, the model's or the request's, and other providers are asked for all the model can write", async () => {
	const a = await account(Number.POSITIVE_INFINITY);
	try {
		const models = withReplyLimit(a.models);
		const short = a.models.getModels("openrouter").find((m) => m.maxTokens > 1000 && m.maxTokens < 20_000 && m.contextWindow > 100_000)!;
		const long = a.models.getModel("openrouter", LONG)!;
		await models.streamSimple(short, hello).result();
		await models.streamSimple(long, hello, { maxTokens: 500 }).result();
		await models.streamSimple(long, hello, { maxTokens: 200_000 }).result();
		await models.streamSimple(a.models.getModel("elsewhere", LONG)!, hello).result();
		assert.deepEqual(a.asked, [short.maxTokens, 500, LONGEST_REPLY, long.maxTokens]);
	} finally {
		await a.close();
	}
});
