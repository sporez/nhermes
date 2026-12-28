// Fast mode: the same model, answering faster at a higher price ("priority processing" at OpenAI's API). Pi has no
// setting for it that reaches a Durable conversation, so this owns which models have it (fast-models.json), how a request asks for it, and
// what happens when the provider will not run one fast. Whether a chat wants it is Sessions.fast; fastExtension
// (src/agent/extensions.ts) puts it in the request.
import { type Api, type AssistantMessage, type AssistantMessageEvent, calculateCost, createAssistantMessageEventStream, isContextOverflow, type Model, type Models } from "@earendil-works/pi-ai";
import { logger } from "../log.ts";
import models from "./fast-models.json" with { type: "json" };

const log = logger("fast");

type ModelName = Pick<Model<Api>, "provider" | "id">;

/** By the provider's name in models.dev, then model id: what fast costs there, as a multiple of the normal price. */
export type FastModels = Record<string, Record<string, number>>;

/** How a request to each provider asks for it. */
export const HOW: Record<string, { field: string; value: string }> = {
	openai: { field: "service_tier", value: "priority" },
	anthropic: { field: "speed", value: "fast" },
};

/** Written by scripts/fast-models.ts, never by hand. */
const MODELS: FastModels = models;

/** What a model's fast mode costs and how to ask for it; undefined when it has none. ChatGPT's models are OpenAI's. */
function fastOf(model: ModelName): { field: string; value: string; price: number } | undefined {
	const provider = model.provider === "openai-codex" ? "openai" : model.provider;
	const how = Object.hasOwn(HOW, provider) ? HOW[provider] : undefined;
	const price = MODELS[provider]?.[model.id];
	return how && price ? { ...how, price } : undefined;
}

/** A model whose provider refused fast but answered at normal speed is not asked for fast again this long: changing speed loses the prompt cache. */
const REST_MS = 10 * 60_000;

/** A refusal that may be about the speed: a limit or capacity of its own, or an account without it. */
const REFUSED = /\b(?:400|403|429|529)\b|overloaded|rate.?limit|service_tier|\bspeed\b|fast mode/i;

export function hasFast(model: ModelName): boolean {
	return fastOf(model) !== undefined;
}

/** A request body asking for fast; undefined when the model does not have it. */
export function fastPayload(model: ModelName, payload: unknown): Record<string, unknown> | undefined {
	const how = fastOf(model);
	return how && { ...(payload as Record<string, unknown>), [how.field]: how.value };
}

/** The surcharge, in the message's cost. `chatgpt`: OpenAI's models over a ChatGPT sign-in, by either of Pi's providers. */
function countFast(model: Model<Api>, message: AssistantMessage, price: number, chatgpt: boolean): void {
	// With a key, OpenAI says which speed it ran at, and Pi counts that.
	if (model.provider === "openai" && !chatgpt) return;
	// ChatGPT says "default" for a request it ran fast, so Pi may count it or not: start again from the normal price.
	if (chatgpt) calculateCost(model, message.usage);
	// Another model took over a refused request, at a speed the answer does not say.
	else if (message.responseModel && !message.responseModel.startsWith(model.id)) return;
	const { cost } = message.usage;
	for (const k of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) cost[k] *= price;
}

/**
 * The models as the engine calls them. A fast request the provider refuses before answering is sent once more at normal
 * speed, within the same attempt, so fast mode never fails a turn; and a fast answer's cost includes its surcharge.
 */
export function withFastFallback(models: Models): Models {
	const restsUntil = new Map<string, number>();
	const streamSimple: Models["streamSimple"] = (model, context, options) => {
		const how = fastOf(model);
		const onPayload = options?.onPayload;
		if (!how || !onPayload) return models.streamSimple(model, context, options);
		const name = `${model.provider}/${model.id}`;
		let fast = false;
		const send = (allowed: boolean) =>
			models.streamSimple(model, context, {
				...options,
				onPayload: async (payload, m) => {
					const body = { ...((await onPayload(payload, m)) ?? payload) as Record<string, unknown> };
					fast = allowed && body[how.field] === how.value;
					if (!fast && body[how.field] === how.value) delete body[how.field];
					return body;
				},
			});
		// Pi's ModelRuntime knows how a provider is signed in; a plain Models does not have it.
		const signedIn = (models as { isUsingOAuth?(provider: string): boolean }).isUsingOAuth?.(model.provider) === true;
		const chatgpt = model.provider === "openai-codex" || (model.provider === "openai" && signedIn);
		const out = createAssistantMessageEventStream();
		const pass = (e: AssistantMessageEvent) => {
			if (fast && e.type === "done") countFast(model, e.message, how.price, chatgpt);
			if (fast && e.type === "error") countFast(model, e.error, how.price, chatgpt);
			out.push(e);
		};
		const first = send((restsUntil.get(name) ?? 0) <= Date.now());
		void (async () => {
			let answering = false;
			for await (const e of first) {
				const why = e.type === "error" && e.reason === "error" ? (e.error.errorMessage ?? "") : "";
				if (e.type !== "error" || !fast || answering || !REFUSED.test(why) || isContextOverflow(e.error)) {
					if (e.type !== "start") answering = true;
					pass(e);
					continue;
				}
				log.info("not available fast, sent at normal speed", { model: name, error: why });
				try {
					for await (const again of send(false)) {
						if (again.type === "done") restsUntil.set(name, Date.now() + REST_MS);
						pass(again);
					}
				} catch {
					out.push(e);
				}
			}
			out.end();
		})();
		return out;
	};
	return new Proxy(models, {
		get(target, key) {
			if (key === "streamSimple") return streamSimple;
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
