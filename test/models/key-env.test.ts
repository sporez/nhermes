// Which key each provider names: Pi's own providers (read from their definitions, whatever this machine's
// environment holds), models.json's references, a catalog's declared key, and no name where none would work.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Models } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Logins } from "../../src/core/logins.ts";
import { AppDb } from "../../src/store/db.ts";
import { tempDir } from "../helpers.ts";

const custom = (apiKey: unknown) => ({ baseUrl: "https://example.com/v1", api: "openai-completions", apiKey, models: [{ id: "m-1" }] });

test("each provider in sign-ins names the key it reads, where one can be told", async () => {
	const { dir, cleanup } = await tempDir();
	const ran = join(dir, "ran");
	const modelsPath = join(dir, "models.json");
	writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				mine: custom("$MINE_TOKEN"),
				braced: custom("${BRACED_API_KEY}"),
				literal: custom("sk-written-here"),
				command: custom(`!touch ${ran}`),
				// Pi's own providers, changed here: a key of their own, and only an address.
				groq: { apiKey: "$WORK_GROQ_KEY" },
				mistral: { baseUrl: "https://example.com/mistral" },
			},
		}),
	);
	try {
		const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath, refreshOnCreate: false });
		runtime.registerProvider("listed", { name: "Listed", baseUrl: "https://example.com/v1", api: "openai-completions", apiKey: "$LISTED_API_KEY", models: [{ id: "l-1", name: "L", reasoning: false, input: ["text"], contextWindow: 1000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
		const logins = new Logins({ models: runtime as unknown as Models, db: new AppDb(":memory:"), keySources: { modelsPath, catalogs: [{ name: "LISTED_API_KEY", provider: "listed" }] } });
		const keys = new Map((await logins.list()).map((p) => [p.id, p.keyEnv]));
		const expected: Record<string, string | undefined> = {
			cerebras: "CEREBRAS_API_KEY",
			openrouter: "OPENROUTER_API_KEY",
			google: "GEMINI_API_KEY",
			huggingface: "HF_TOKEN",
			// Several are read: the API key is the one named.
			anthropic: "ANTHROPIC_API_KEY",
			"cloudflare-ai-gateway": "CLOUDFLARE_API_KEY",
			"github-copilot": "COPILOT_GITHUB_TOKEN",
			"amazon-bedrock": "AWS_BEARER_TOKEN_BEDROCK",
			mine: "MINE_TOKEN",
			braced: "BRACED_API_KEY",
			literal: undefined,
			command: undefined,
			groq: "WORK_GROQ_KEY",
			mistral: "MISTRAL_API_KEY",
			listed: "LISTED_API_KEY",
		};
		for (const [id, name] of Object.entries(expected)) {
			assert.ok(keys.has(id), `${id} is listed`);
			assert.equal(keys.get(id), name, id);
		}
		assert.equal(existsSync(ran), false, "a key command is not run to name it");
	} finally {
		await cleanup();
	}
});
