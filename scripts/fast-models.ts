// Writes src/models/fast-models.json: which models have fast mode, and what it costs as a multiple of the normal price.
// From models.dev, the catalog Pi's own model lists are built from. `npm run update-pi` runs it, since new models come
// with a new Pi; `npm run fast-models` runs it alone.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type FastModels, HOW } from "../src/models/fast.ts";

const URL = "https://models.dev/api.json";
export const FAST_MODELS_FILE = "src/models/fast-models.json";

type Mode = { cost?: { output?: number }; provider?: { body?: Record<string, unknown>; headers?: Record<string, string> } };
export type Catalog = Record<string, { models?: Record<string, { cost?: { output?: number }; experimental?: { modes?: Record<string, Mode> } }> } | undefined>;

/** Leaves out a model whose fast mode is asked for in another way than ours, such as one still behind a beta header. */
export function fastModels(catalog: Catalog): FastModels {
	const out: FastModels = {};
	for (const [provider, how] of Object.entries(HOW)) {
		const found: Record<string, number> = {};
		for (const [id, model] of Object.entries(catalog[provider]?.models ?? {})) {
			const fast = model.experimental?.modes?.fast;
			const body = Object.entries(fast?.provider?.body ?? {});
			const ours = body.length === 1 && body[0]![0] === how.field && body[0]![1] === how.value && fast?.provider?.headers === undefined;
			if (ours && model.cost?.output && fast?.cost?.output) found[id] = Math.round((fast.cost.output / model.cost.output) * 100) / 100;
		}
		// An empty list means the catalog changed, not that a provider dropped fast mode everywhere.
		if (Object.keys(found).length === 0) throw new Error(`models.dev lists no fast mode for ${provider}: its format may have changed (scripts/fast-models.ts).`);
		out[provider] = Object.fromEntries(Object.entries(found).sort(([a], [b]) => (a < b ? -1 : 1)));
	}
	return out;
}

export async function writeFastModels(root = join(import.meta.dirname, "..")): Promise<void> {
	const r = await fetch(URL, { signal: AbortSignal.timeout(60_000) });
	if (!r.ok) throw new Error(`models.dev answered ${r.status}.`);
	writeFileSync(join(root, FAST_MODELS_FILE), `${JSON.stringify(fastModels((await r.json()) as Catalog), null, "\t")}\n`);
}

if (import.meta.main) await writeFastModels();
