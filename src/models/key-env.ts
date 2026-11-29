// Which environment variable (key) a provider reads its API key from, so a client can name the one to set.
// A catalog's is declared (catalogs.ts), models.json's is what its apiKey refers to, and Pi's own providers
// are asked: their key resolver runs over an environment that is empty and only notes the names it reads.
// Nothing is read, run or sent. A provider whose key is written into models.json, or comes from a command,
// has no name: setting a variable would do nothing.
import { readFileSync } from "node:fs";
import type { Provider } from "@earendil-works/pi-ai";

export type KeyEnvSources = {
	/** Pi's models.json. */
	modelsPath?: string;
	/** The keys provider catalogs read. */
	catalogs?: { name: string; provider: string; providerName?: string }[];
};

/** A whole-value reference, `$NAME` or `${NAME}`. */
const REFERENCE = /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/;

/** `apiKey` per provider models.json gives one. */
function configuredKeys(path: string | undefined): Map<string, unknown> {
	const out = new Map<string, unknown>();
	if (!path) return out;
	try {
		const doc = JSON.parse(readFileSync(path, "utf8")) as { providers?: Record<string, { apiKey?: unknown } | null> };
		for (const [id, def] of Object.entries(doc.providers ?? {})) if (def?.apiKey !== undefined) out.set(id, def.apiKey);
	} catch {
		// No models.json, or not JSON.
	}
	return out;
}

const referenced = (value: unknown): string | undefined => {
	const match = typeof value === "string" ? REFERENCE.exec(value) : null;
	return match?.[1] ?? match?.[2];
};

/** The providers models.json or a catalog says a key about, whether or not Pi has them now (a catalog's is gone while its key is not set). */
export function declaredProviders(sources: KeyEnvSources): Map<string, { name?: string; keyEnv?: string }> {
	const out = new Map<string, { name?: string; keyEnv?: string }>();
	for (const c of sources.catalogs ?? []) out.set(c.provider, { name: c.providerName, keyEnv: c.name });
	// models.json wins over a catalog.
	for (const [id, value] of configuredKeys(sources.modelsPath)) out.set(id, { name: out.get(id)?.name, keyEnv: referenced(value) });
	return out;
}

/** The variables Pi's resolver asks for when none is set; of those, the API key before other settings. */
async function asked(provider: Provider): Promise<string | undefined> {
	const names: string[] = [];
	try {
		await provider.auth.apiKey?.resolve({
			ctx: {
				env: async (name) => void names.push(name),
				fileExists: async () => false,
			},
			signal: new AbortController().signal,
		});
	} catch {
		// What it asked before giving up still counts.
	}
	return names.find((n) => n.endsWith("_API_KEY")) ?? names[0];
}

/** A lookup over one reading of models.json. */
export function keyEnvLookup(sources: KeyEnvSources): (provider: Provider) => Promise<string | undefined> {
	const configured = configuredKeys(sources.modelsPath);
	return async (provider) => {
		if (!provider.auth.apiKey) return undefined;
		// models.json wins over a catalog and over Pi's own provider of the same name.
		if (configured.has(provider.id)) return referenced(configured.get(provider.id));
		return sources.catalogs?.find((c) => c.provider === provider.id)?.name ?? asked(provider);
	};
}
