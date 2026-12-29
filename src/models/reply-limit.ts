// The longest reply asked of a provider that wants it paid for beforehand. OpenRouter turns a request down (402) unless the
// account's credit covers a reply of the length asked for, however short the real one is, and Pi asks for the most the model
// can write: for a model that can write 900,000 tokens, "Good evening" needed $14 of credit.
import type { Api, Model, Models, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { overlay } from "./overlay.ts";

const PREPAID = new Set(["openrouter"]);

/** Reasoning included. About 48,000 words. */
export const LONGEST_REPLY = 65_536;

function limited(model: Model<Api>, options: SimpleStreamOptions | undefined): SimpleStreamOptions | undefined {
	const asked = options?.maxTokens ?? model.maxTokens;
	return PREPAID.has(model.provider) && asked > LONGEST_REPLY ? { ...options, maxTokens: LONGEST_REPLY } : options;
}

export function withReplyLimit(models: Models): Models {
	return overlay(models, {
		streamSimple: (model, context, options) => models.streamSimple(model, context, limited(model, options)),
		completeSimple: (model, context, options) => models.completeSimple(model, context, limited(model, options)),
	});
}
