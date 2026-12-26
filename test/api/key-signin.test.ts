// Provider keys with Pi's real model runtime: a provider counts as set up as soon as its key is set (sign-ins and
// profiles say so when keys.set or keys.delete answers, clients are told, also for a key a member sends), Keys names the
// provider a key belongs to, and a profile on a provider that is not here (a catalog's without its key) says why.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import type { Models } from "@earendil-works/pi-ai";
import { ModelRuntime, type ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { ProfileConfig } from "../../src/config.ts";
import type { ProviderCatalog } from "../../src/models/catalogs.ts";
import { startServer } from "../../src/server.ts";
import { tempDir, testConfig, testCore, TOKEN } from "../helpers.ts";
import { ApiSocketClient, http } from "./client.ts";

type Obj = Record<string, any>;

// Pi reads these from the environment: none may come from the machine running the test.
const KEYS = ["GROQ_API_KEY", "CEREBRAS_API_KEY", "MOONSHOT_API_KEY", "OPENROUTER_API_KEY", "MINE_KEY_T", "LISTED_KEY_T"];
const clearKeys = () => {
	for (const k of KEYS) delete process.env[k];
};

const listed: ProviderCatalog = {
	id: "listed",
	name: "Listed",
	keyEnv: "LISTED_KEY_T",
	provider: { baseUrl: "https://example.com/v1", api: "openai-completions" },
	fetchModels: async () => LISTED_MODELS,
};
const LISTED_MODELS: ProviderModelConfig[] = [{ id: "l-1", name: "L", reasoning: false, input: ["text"], contextWindow: 1000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }];

async function realGateway(dir: string, name = "alpha", { profiles = [] as ProfileConfig[], catalog = listed } = {}) {
	mkdirSync(dir, { recursive: true });
	const modelsPath = join(dir, "models.json");
	writeFileSync(modelsPath, JSON.stringify({ providers: { mine: { baseUrl: "https://example.com/v1", api: "openai-completions", apiKey: "$MINE_KEY_T", models: [{ id: "m-1" }] } } }));
	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath, allowModelNetwork: false });
	const config = testConfig(dir, [{ name: `${name}main`, default: true, model: "groq/some-model" }, { name: `${name}own`, model: "mine/m-1" }, ...profiles], { node: { name } });
	const core = await testCore(dir, { models: runtime as unknown as Models, config, catalogs: [catalog] });
	const server = await startServer(core, { host: "127.0.0.1", port: 0 });
	return { core, runtime, server, port: server.port, api: http(server.port), close: async () => (await server.close(), await core.close()) };
}

const provider = async (api: ReturnType<typeof http>, id: string) => ((await api<Obj>("GET /logins")).providers as Obj[]).find((p) => p.id === id);
const signIn = async (api: ReturnType<typeof http>, id: string) => ((await api<Obj>(`GET /profiles/${id}`)).profile as Obj).signIn as Obj | undefined;
const told = (app: ApiSocketClient, id: string, from: number) => app.waitEvent((e) => app.events.indexOf(e) >= from && e.event === "logins.changed" && e.data.provider === id);
const profilesTold = (app: ApiSocketClient, from: number) => app.waitEvent((e) => app.events.indexOf(e) >= from && e.event === "profiles.changed");

test("setting and removing a key changes the provider's status and the profiles' signIn at once", async () => {
	clearKeys();
	process.env.NHERMES_TOKEN = TOKEN;
	const t = await tempDir();
	const g = await realGateway(t.dir);
	const app = await ApiSocketClient.connect(g.port);
	try {
		for (const [id, key, profile] of [["groq", "GROQ_API_KEY", "alphamain"], ["mine", "MINE_KEY_T", "alphaown"]] as const) {
			assert.deepEqual((await provider(g.api, id))!.status, { kind: "none" }, id);
			assert.deepEqual([(await signIn(g.api, profile))?.provider, (await signIn(g.api, profile))?.kind], [id, "key"]);

			let from = app.events.length;
			await g.api(`PUT /keys/${key}`, { value: "sk-test-value-0000000000" });
			assert.equal(await signIn(g.api, profile), undefined, id);
			assert.equal((await provider(g.api, id))!.status.kind, "key", id);
			await told(app, id, from);
			await profilesTold(app, from);

			// Another value changes no status; clients still hear that this provider's key changed.
			from = app.events.length;
			await app.call("keys.set", { name: key, value: "sk-other-value-0000000000" });
			await told(app, id, from);

			from = app.events.length;
			await app.call("keys.delete", { name: key });
			assert.equal((await signIn(g.api, profile))?.reason, "not signed in", id);
			assert.deepEqual((await provider(g.api, id))!.status, { kind: "none" }, id);
			await told(app, id, from);
			await profilesTold(app, from);
		}

		// A key no provider reads announces none.
		const from = app.events.length;
		await g.api("PUT /keys/UNRELATED_KEY_T", { value: "v-unrelated-0000000000" });
		await g.api("PUT /keys/GROQ_API_KEY", { value: "sk-test-value-0000000000" });
		await told(app, "groq", from);
		assert.deepEqual(app.events.slice(from).filter((e) => e.event === "logins.changed").map((e) => e.data.provider), ["groq"]);
	} finally {
		delete process.env.UNRELATED_KEY_T;
		clearKeys();
		await app.close();
		await g.close();
		await t.cleanup();
	}
});

test("Keys names the provider a built-in key belongs to: once set, or while a profile waits for it", async () => {
	clearKeys();
	process.env.NHERMES_TOKEN = TOKEN;
	const t = await tempDir();
	const g = await realGateway(t.dir);
	const keys = async () => new Map(((await g.api<Obj>("GET /keys")).items as Obj[]).map((k) => [k.name, k]));
	const shown = (k: Obj | undefined) => k && { set: k.set, source: k.source, description: k.description, usedBy: k.usedBy };
	const waiting = { set: false, source: "unset", description: "API key for the Groq models", usedBy: ["models: groq"] };
	try {
		let list = await keys();
		// A profile's provider without a key is listed; the many providers nothing uses are not.
		assert.deepEqual(shown(list.get("GROQ_API_KEY")), waiting);
		for (const name of ["CEREBRAS_API_KEY", "ANTHROPIC_API_KEY", "XAI_API_KEY"]) if (!process.env[name]) assert.equal(list.get(name), undefined, name);
		// models.json's own reference is named once.
		assert.deepEqual(list.get("MINE_KEY_T")?.usedBy, ["models: mine"]);

		// No profile uses Cerebras: its key says whose it is once set, and leaves the list with it.
		const set = await g.api<Obj>("PUT /keys/CEREBRAS_API_KEY", { value: "sk-test-value-0000000000" });
		const cerebras = { set: true, source: "file", description: "API key for the Cerebras models", usedBy: ["models: cerebras"] };
		assert.deepEqual(shown(set.key), cerebras);
		assert.deepEqual(shown((await keys()).get("CEREBRAS_API_KEY")), cerebras);
		const removed = await g.api<Obj>("DELETE /keys/CEREBRAS_API_KEY");
		assert.deepEqual([removed.key.set, removed.key.usedBy], [false, []]);
		assert.equal((await keys()).get("CEREBRAS_API_KEY"), undefined);

		// A key several providers read names each, also one the pickers hide or the service's environment sets.
		await g.api("PUT /keys/MOONSHOT_API_KEY", { value: "sk-test-value-0000000000" });
		process.env.OPENROUTER_API_KEY = "sk-or-from-the-service-000000";
		list = await keys();
		assert.deepEqual(list.get("MOONSHOT_API_KEY")?.usedBy, ["models: moonshotai", "models: moonshotai-cn"]);
		assert.deepEqual([list.get("OPENROUTER_API_KEY")?.source, list.get("OPENROUTER_API_KEY")?.usedBy], ["environment", ["models: openrouter"]]);
		await assert.rejects(g.api("DELETE /keys/OPENROUTER_API_KEY"), (e: { code: string }) => e.code === "conflict");

		// Removing the key a profile waits for keeps it listed.
		await g.api("PUT /keys/GROQ_API_KEY", { value: "sk-test-value-0000000000" });
		assert.deepEqual((await g.api<Obj>("DELETE /keys/GROQ_API_KEY")).key, { name: "GROQ_API_KEY", ...waiting, hint: null, profileIds: [], botIds: [], sites: [], forProfiles: false });
	} finally {
		clearKeys();
		await g.close();
		await t.cleanup();
	}
});

test("a status is current even when another availability pass overtakes the one after a key change", async () => {
	clearKeys();
	const t = await tempDir();
	const g = await realGateway(t.dir);
	try {
		// As a slow model list asked for just then would: a second pass starts during the first and ends after it.
		const inner = (g.runtime as unknown as { models: { getAvailable(...args: unknown[]): Promise<unknown> } }).models;
		const pass = inner.getAvailable.bind(inner);
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		let calls = 0;
		let later: Promise<unknown> | undefined;
		inner.getAvailable = async (...args) => {
			const n = ++calls;
			if (n === 1) later = g.runtime.getAvailable();
			if (n === 2) await held;
			return pass(...args);
		};
		g.core.secrets.set("GROQ_API_KEY", "sk-test-value-0000000000");
		await g.core.logins.settled();
		assert.equal(g.core.logins.signInNeeded("groq"), undefined);
		release();
		await later;
		assert.equal(g.core.logins.signInNeeded("groq"), undefined);
	} finally {
		clearKeys();
		await g.close();
		await t.cleanup();
	}
});

test("a catalog provider is announced once its list has arrived, and again when its key is removed", async () => {
	clearKeys();
	process.env.NHERMES_TOKEN = TOKEN;
	const t = await tempDir();
	const g = await realGateway(t.dir);
	const app = await ApiSocketClient.connect(g.port);
	try {
		assert.equal(await provider(g.api, "listed"), undefined);
		await g.api("PUT /keys/LISTED_KEY_T", { value: "sk-test-value-0000000000" });
		await told(app, "listed", 0);
		assert.equal((await provider(g.api, "listed"))!.status.kind, "key");
		const from = app.events.length;
		await g.api("DELETE /keys/LISTED_KEY_T");
		await told(app, "listed", from);
		assert.equal(await provider(g.api, "listed"), undefined);
	} finally {
		clearKeys();
		await app.close();
		await g.close();
		await t.cleanup();
	}
});

test("a profile on a catalog provider says it needs the key, before one is set and again once it is removed", async () => {
	clearKeys();
	process.env.NHERMES_TOKEN = TOKEN;
	const t = await tempDir();
	const g = await realGateway(t.dir, "alpha", { profiles: [{ name: "alphalisted", model: "listed/l-1" }, { name: "alphalost", model: "nowhere/n-1" }] });
	const app = await ApiSocketClient.connect(g.port);
	const need = { provider: "listed", name: "Listed", reason: "not signed in", kind: "key" };
	const missing = { id: "listed", name: "Listed", oauth: null, apiKey: true, keyEnv: "LISTED_KEY_T", status: { kind: "none" } };
	const key = async () => ((await g.api<Obj>("GET /keys")).items as Obj[]).find((k) => k.name === "LISTED_KEY_T")!;
	try {
		assert.deepEqual(await signIn(g.api, "alphalisted"), need);
		assert.deepEqual([(await key()).set, (await key()).usedBy], [false, ["models: listed"]]);
		// Sign-ins has it too, so its missing key can be pointed out, though the provider is not here.
		assert.deepEqual(await provider(g.api, "listed"), missing);
		assert.deepEqual(((await app.call<Obj>("logins.list")).providers as Obj[]).filter((p) => p.id === "listed"), [missing]);
		await assert.rejects(g.api("POST /logins", { provider: "listed" }), (e: { code: string }) => e.code === "invalid_params");
		// Nothing declares a provider by that name, so no key is said to be missing.
		assert.deepEqual(await signIn(g.api, "alphalost"), { provider: "nowhere", name: "nowhere", reason: "provider not available", kind: "key" });
		assert.equal(await provider(g.api, "nowhere"), undefined);

		// Twice: from a start without the key, and again after the provider was withdrawn.
		for (const round of [1, 2]) {
			let from = app.events.length;
			await g.api("PUT /keys/LISTED_KEY_T", { value: "sk-test-value-0000000000" });
			assert.equal(await signIn(g.api, "alphalisted"), undefined, `round ${round}`);
			await told(app, "listed", from);
			await profilesTold(app, from);

			from = app.events.length;
			await app.call("keys.delete", { name: "LISTED_KEY_T" });
			assert.deepEqual(await signIn(g.api, "alphalisted"), need, `round ${round}`);
			const profile = ((await app.call<Obj>("profiles.list")).items as Obj[]).find((b) => b.id === "alphalisted")!;
			assert.deepEqual(profile.signIn, need);
			assert.deepEqual(await provider(g.api, "listed"), missing, `round ${round}`);
			assert.deepEqual([(await key()).set, (await key()).usedBy], [false, ["models: listed"]]);
			await told(app, "listed", from);
			await profilesTold(app, from);
		}
	} finally {
		clearKeys();
		await app.close();
		await g.close();
		await t.cleanup();
	}
});

test("a model list on its way marks no profile, and one that does not come says the provider is not available", async () => {
	clearKeys();
	process.env.NHERMES_TOKEN = TOKEN;
	const t = await tempDir();
	const fetches: PromiseWithResolvers<ProviderModelConfig[]>[] = [];
	const slow: ProviderCatalog = { ...listed, fetchModels: () => (fetches.push(Promise.withResolvers()), fetches.at(-1)!.promise) };
	const g = await realGateway(t.dir, "alpha", { profiles: [{ name: "alphalisted", model: "listed/l-1" }], catalog: slow });
	const app = await ApiSocketClient.connect(g.port);
	try {
		let from = app.events.length;
		await g.api("PUT /keys/LISTED_KEY_T", { value: "sk-test-value-0000000000" });
		assert.equal(await signIn(g.api, "alphalisted"), undefined);
		assert.equal(await provider(g.api, "listed"), undefined);
		await profilesTold(app, from);

		from = app.events.length;
		fetches[0]!.reject(new Error("401 unauthorized"));
		await told(app, "listed", from);
		await profilesTold(app, from);
		assert.deepEqual(await signIn(g.api, "alphalisted"), { provider: "listed", name: "Listed", reason: "provider not available", kind: "key" });
		// Its key is set, so sign-ins asks for none.
		assert.equal(await provider(g.api, "listed"), undefined);

		// Another key is tried: nothing to say while its list is fetched, nor once it arrives.
		from = app.events.length;
		await g.api("PUT /keys/LISTED_KEY_T", { value: "sk-other-value-0000000000" });
		assert.equal(await signIn(g.api, "alphalisted"), undefined);
		await profilesTold(app, from);
		from = app.events.length;
		fetches[1]!.resolve(LISTED_MODELS);
		await told(app, "listed", from);
		await profilesTold(app, from);
		assert.equal(await signIn(g.api, "alphalisted"), undefined);
		assert.equal((await provider(g.api, "listed"))!.status.kind, "key");
	} finally {
		clearKeys();
		await app.close();
		await g.close();
		await t.cleanup();
	}
});

test("a key replaced or removed while its list is fetched is acted on at once, and what the old key brings is dropped", async () => {
	clearKeys();
	process.env.NHERMES_TOKEN = TOKEN;
	const t = await tempDir();
	const fetches: { key: string; answer: PromiseWithResolvers<ProviderModelConfig[]> }[] = [];
	const slow: ProviderCatalog = {
		...listed,
		fetchModels: (key) => {
			const answer = Promise.withResolvers<ProviderModelConfig[]>();
			fetches.push({ key, answer });
			return answer.promise;
		},
	};
	const g = await realGateway(t.dir, "alpha", { profiles: [{ name: "alphalisted", model: "listed/l-1" }], catalog: slow });
	const app = await ApiSocketClient.connect(g.port);
	const set = (value: string) => g.api("PUT /keys/LISTED_KEY_T", { value });
	const list = (id: string): ProviderModelConfig[] => [{ ...LISTED_MODELS[0]!, id }];
	const ids = () => g.runtime.getModels("listed").map((m) => m.id);
	const asked = () => fetches.map((f) => f.key.slice(0, 4));
	try {
		// The first key fails after a second replaced it: that is no news, and the second is tried.
		await set("sk-a-test-value-0000000000");
		await set("sk-b-test-value-0000000000");
		assert.deepEqual(asked(), ["sk-a"]);
		fetches[0]!.answer.reject(new Error("401 unauthorized"));
		await settle();
		assert.deepEqual(asked(), ["sk-a", "sk-b"]);
		assert.equal(g.core.catalogs.status()[0]!.error, null);
		assert.equal(await signIn(g.api, "alphalisted"), undefined);
		let from = app.events.length;
		fetches[1]!.answer.resolve(LISTED_MODELS);
		await told(app, "listed", from);
		assert.deepEqual(ids(), ["l-1"]);

		// A replaced key's list arrives late: it replaces nothing, and is not kept for the next start.
		await set("sk-c-test-value-0000000000");
		await set("sk-d-test-value-0000000000");
		fetches[2]!.answer.resolve(list("l-old"));
		await settle();
		assert.deepEqual(asked(), ["sk-a", "sk-b", "sk-c", "sk-d"]);
		assert.deepEqual(ids(), ["l-1"]);
		assert.equal(g.core.db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'catalog.listed'")!.value.includes("l-old"), false);
		fetches[3]!.answer.resolve(list("l-new"));
		await settle();
		assert.deepEqual(ids(), ["l-new"]);

		// Removed while its list is on the way, then set again before that answers.
		await set("sk-e-test-value-0000000000");
		await app.call("keys.delete", { name: "LISTED_KEY_T" });
		await set("sk-f-test-value-0000000000");
		fetches[4]!.answer.resolve(list("l-old"));
		await settle();
		assert.deepEqual(asked().slice(4), ["sk-e", "sk-f"]);
		assert.deepEqual(ids(), []);
		assert.equal(await signIn(g.api, "alphalisted"), undefined);

		// Removed for good: nothing more is fetched, and a late list does not bring the provider back.
		await app.call("keys.delete", { name: "LISTED_KEY_T" });
		from = app.events.length;
		fetches[5]!.answer.resolve(list("l-old"));
		await told(app, "listed", from);
		assert.equal(fetches.length, 6);
		assert.deepEqual(ids(), []);
		assert.equal((await signIn(g.api, "alphalisted"))?.reason, "not signed in");
	} finally {
		clearKeys();
		await app.close();
		await g.close();
		await t.cleanup();
	}
});

test("a key another machine sets here counts at once", async () => {
	clearKeys();
	process.env.NHERMES_TOKEN = TOKEN;
	const t = await tempDir();
	const a = await realGateway(join(t.dir, "alpha"), "alpha");
	const b = await realGateway(join(t.dir, "beta"), "beta");
	let app: ApiSocketClient | undefined;
	try {
		await b.core.members.join(a.core.members.invite().code);
		b.core.members.setManaged(true);
		app = await ApiSocketClient.connect(b.port);
		assert.equal((await signIn(b.api, "betamain"))?.provider, "groq");
		const from = app.events.length;
		await a.api("PUT /keys/GROQ_API_KEY", { node: "beta", value: "sk-test-value-0000000000" });
		assert.equal(b.core.logins.signInNeeded("groq"), undefined);
		await told(app, "groq", from);
		await profilesTold(app, from);
	} finally {
		clearKeys();
		await app?.close();
		await b.close();
		await a.close();
		await t.cleanup();
	}
});
