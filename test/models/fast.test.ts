// Fast mode (src/models/fast.ts): what is sent to Anthropic and OpenAI, over their real clients against a local server;
// a refused fast request answered at normal speed in the same turn; the cost; and which chats ask for it.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { type Api, createAssistantMessageEventStream, createModels, createProvider, fauxAssistantMessage, fauxText, type Model, type Models } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import type { Core } from "../../src/app.ts";
import { fastModels } from "../../scripts/fast-models.ts";
import { hasFast, withFastFallback } from "../../src/models/fast.ts";
import { collect, tempDir, testConfig, testCore } from "../helpers.ts";

type Body = { model: string; speed?: string; service_tier?: string };

/** Anthropic's and OpenAI's endpoints: each request's body is kept, and `refuse` may turn one down. */
class FakeApi {
	readonly bodies: Body[] = [];
	refuse: (body: Body) => { status: number; message: string } | undefined = () => undefined;
	/** The speed OpenAI says it ran at, when not the one asked for. */
	tier: string | undefined;
	private server!: Server;

	async start(): Promise<string> {
		this.server = createServer((req, res) => {
			let text = "";
			req.on("data", (d) => (text += d));
			req.on("end", () => {
				const body = JSON.parse(text) as Body;
				this.bodies.push(body);
				const no = this.refuse(body);
				if (no) {
					res.writeHead(no.status, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: no.message } }));
					return;
				}
				res.writeHead(200, { "content-type": "text/event-stream" });
				for (const e of req.url!.includes("messages") ? anthropicAnswer(body) : openaiAnswer(body, this.tier ?? body.service_tier ?? "default")) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
				res.end();
			});
		});
		await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
		return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
	}

	close(): Promise<void> {
		this.server.closeAllConnections();
		return new Promise((resolve) => this.server.close(() => resolve()));
	}
}

const anthropicAnswer = (body: Body) => [
	{ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1_000_000, output_tokens: 0 } } },
	{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
	{ type: "content_block_stop", index: 0 },
	{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1_000_000 } },
	{ type: "message_stop" },
];

const openaiAnswer = (body: Body, tier: string) => {
	const item = { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done.", annotations: [] }] };
	return [
		{ type: "response.created", response: { id: "r1", status: "in_progress" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.content_part.added", output_index: 0, item_id: "m1", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
		{ type: "response.output_text.delta", output_index: 0, item_id: "m1", content_index: 0, delta: "Done." },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id: "r1", status: "completed", model: body.model, service_tier: tier, output: [item], usage: { input_tokens: 100_000, output_tokens: 100_000, total_tokens: 200_000, input_tokens_details: { cached_tokens: 0 } } } },
	];
};

function providers(baseUrl: string): Models {
	const models = createModels();
	const auth = { apiKey: { name: "key", resolve: async () => ({ auth: { apiKey: "test-key" }, source: "test" }) } };
	models.setProvider(createProvider({ id: "anthropic", auth, models: anthropicProvider().getModels().map((m) => ({ ...m, baseUrl })), api: anthropicMessagesApi() }));
	models.setProvider(createProvider({ id: "openai", auth, models: openaiProvider().getModels().map((m) => ({ ...m, baseUrl })), api: openAIResponsesApi() }));
	return models;
}

async function withGateway(model: string, run: (core: Core, api: FakeApi) => Promise<void>): Promise<void> {
	const { dir, cleanup } = await tempDir();
	const api = new FakeApi();
	const config = testConfig(dir, [{ name: "main", displayName: "Main", default: true, model, fast: true, tools: [] }]);
	const core = await testCore(dir, { config, models: providers(await api.start()) });
	try {
		await run(core, api);
	} finally {
		await core.close();
		await api.close();
		await cleanup();
	}
}

/** One turn; its reply, how it ended, and what the chat has cost so far. */
async function ask(core: Core, id: string) {
	const c = collect(core.hub, id);
	await core.sessions.submit(id, "go");
	const done = await c.until((e) => e.type === "run.finished", 15_000);
	c.off();
	assert.ok(done.type === "run.finished");
	return { status: done.status, text: done.text, cost: (await core.sessions.usage(id)).costUsd };
}

test("Anthropic: a fast profile's chat asks for it and its cost doubles; the chat can turn it off", async () => {
	await withGateway("anthropic/claude-opus-5-5", async (core, api) => {
		const s = await core.sessions.create("main");
		const normal = core.models.getModel("anthropic", "claude-opus-5-5")!.cost;
		const fast = await ask(core, s.id);
		assert.deepEqual([fast.status, fast.text, api.bodies[0]!.speed], ["complete", "Done.", "fast"]);
		assert.equal(fast.cost, 2 * (normal.input + normal.output));
		core.sessions.setFast(s.id, false);
		const slow = await ask(core, s.id);
		assert.equal("speed" in api.bodies[1]!, false);
		assert.equal(slow.cost - fast.cost, normal.input + normal.output);
	});
});

test("Anthropic: a refused fast request is answered at normal speed in the same turn, and fast then rests", async () => {
	await withGateway("anthropic/claude-opus-5-5", async (core, api) => {
		api.refuse = (b) => (b.speed ? { status: 429, message: "fast mode rate limit" } : undefined);
		const s = await core.sessions.create("main");
		const r = await ask(core, s.id);
		assert.deepEqual([r.status, r.text], ["complete", "Done."]);
		assert.deepEqual(api.bodies.map((b) => b.speed), ["fast", undefined]);
		const normal = core.models.getModel("anthropic", "claude-opus-5-5")!.cost;
		assert.equal(r.cost, normal.input + normal.output, "no surcharge for an answer at normal speed");
		const { turns } = await core.sessions.turns(s.id);
		assert.deepEqual(turns[0]!.items.map((i) => i.type), ["text"], "the refusal is not in the chat");
		await ask(core, s.id);
		assert.deepEqual(api.bodies.map((b) => b.speed), ["fast", undefined, undefined], "not asked for again right away");
	});
});

test("OpenAI: priority is asked for, and a request it ran at normal speed costs the normal price", async () => {
	await withGateway("openai/gpt-6.2-sol", async (core, api) => {
		const s = await core.sessions.create("main");
		const price = core.models.getModel("openai", "gpt-6.2-sol")!.cost;
		const normal = (price.input + price.output) / 10;
		const fast = await ask(core, s.id);
		assert.equal(api.bodies[0]!.service_tier, "priority");
		assert.ok(Math.abs(fast.cost - 2 * normal) < 1e-9, `${fast.cost}`);
		api.tier = "default";
		const downgraded = await ask(core, s.id);
		assert.ok(Math.abs(downgraded.cost - fast.cost - normal) < 1e-9);
	});
});

test("a model without fast mode is never asked for it", async () => {
	await withGateway("anthropic/claude-opus-5-6", async (core, api) => {
		const s = await core.sessions.create("main");
		assert.equal((await ask(core, s.id)).status, "complete");
		assert.equal("speed" in api.bodies[0]!, false);
	});
	assert.equal(hasFast({ provider: "openai-codex", id: "gpt-6.3-astra" }), true);
	assert.equal(hasFast({ provider: "openrouter", id: "gpt-6.3-astra" }), false);
});

test("the list is made from the models whose fast mode is asked for the way the gateway does", () => {
	const mode = (body: object, output: number, headers?: Record<string, string>) => ({ cost: { output: 10 }, experimental: { modes: { fast: { cost: { output }, provider: { body: body as Record<string, unknown>, ...(headers ? { headers } : {}) } } } } });
	const anthropic = { models: { b: mode({ speed: "fast" }, 20), preview: mode({ speed: "fast" }, 20, { "anthropic-beta": "x" }) } };
	const openai = { models: { z: mode({ service_tier: "priority" }, 25), a: mode({ service_tier: "priority" }, 17), other: mode({ service_tier: "warp" }, 20), plain: { cost: { output: 10 } } } };
	assert.deepEqual(fastModels({ anthropic, openai, xai: { models: { x: mode({ service_tier: "priority" }, 20) } } }), { openai: { a: 1.7, z: 2.5 }, anthropic: { b: 2 } });
	assert.throws(() => fastModels({ openai }), /no fast mode for anthropic/);
});

test("ChatGPT sign-in: the surcharge is counted once whether or not Pi counted it, and other errors are not sent again", async () => {
	const codex = { provider: "openai-codex", id: "gpt-6.2-sol", api: "openai-codex-responses", cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 } } as Model<Api>;
	const openai = { ...codex, provider: "openai", api: "openai-responses" } as Model<Api>;
	const sent: Body[] = [];
	const answer = (counted: number, error?: string, model = codex, signedIn = false) =>
		withFastFallback({
			isUsingOAuth: () => signedIn,
			streamSimple: (_m: unknown, _c: unknown, o: { onPayload: (p: unknown, m: unknown) => Promise<unknown> }) => {
				const out = createAssistantMessageEventStream();
				void (async () => {
					sent.push((await o.onPayload({ model: model.id }, model)) as Body);
					const message = fauxAssistantMessage([fauxText("Done.")], error ? { stopReason: "error", errorMessage: error } : {});
					message.usage = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1_000_000, cost: { input: counted, output: 0, cacheRead: 0, cacheWrite: 0, total: counted } };
					out.push(error ? { type: "error", reason: "error", error: message } : { type: "done", reason: "stop", message });
				})();
				return out;
			},
		} as unknown as Models)
			.streamSimple(model, { messages: [] }, { onPayload: (p) => ({ ...(p as object), service_tier: "priority" }) })
			.result();
	assert.equal((await answer(2)).usage.cost.total, 4);
	assert.equal((await answer(4)).usage.cost.total, 4);
	assert.equal((await answer(2, undefined, openai, true)).usage.cost.total, 4, "signed in with ChatGPT under OpenAI");
	assert.equal((await answer(2, undefined, openai, false)).usage.cost.total, 2, "with a key, what OpenAI said stands");
	sent.splice(2);
	assert.deepEqual(sent.map((b) => b.service_tier), ["priority", "priority"]);
	sent.length = 0;
	assert.equal((await answer(0, "fetch failed")).stopReason, "error");
	assert.equal(sent.length, 1);
});

test("scheduled tasks and bots, and what they hand on, are fast only when the owner turned it on there", async () => {
	await withGateway("anthropic/claude-opus-5-5", async (core) => {
		const { sessions } = core;
		const fast = (id: string) => sessions.fast(sessions.require(id));
		const chat = await sessions.create("main");
		const job = await sessions.create("main", { kind: "job", jobId: "j1" });
		const handed = await sessions.create("main", { kind: "delegate", parentId: job.id });
		const helper = await sessions.create("main", { kind: "delegate", parentId: chat.id });
		const bot = await sessions.create("main", { kind: "bot", botId: "b1" });
		const look = await sessions.create("main", { kind: "bot-work", botId: "b1" });
		assert.deepEqual([chat, helper, job, handed, bot, look].map((s) => fast(s.id)), [true, true, false, false, false, false]);
		sessions.setFast(job.id, true);
		sessions.setFast(bot.id, true);
		assert.deepEqual([job, handed, bot, look].map((s) => fast(s.id)), [true, true, true, true]);
		core.config.profiles[0]!.fast = false;
		assert.deepEqual([fast(chat.id), fast(helper.id), fast(job.id)], [false, false, true]);
	});
});
