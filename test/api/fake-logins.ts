// Fake sign-in providers over a test's models, for the client API's sign-in tests and contract fixtures: a
// device code that is approved when the caller says so, a flow that asks a choice and then for text, one that
// takes a pasted address, and a provider that takes only a key. No network, no timers.
import { type AuthInteraction, envApiKeyAuth, type Models } from "@earendil-works/pi-ai";

export type FakeLogins = {
	models: Models;
	/** Providers holding an OAuth sign-in; add one to show it signed in. */
	signedIn: Set<string>;
	/** What the owner answered to prompts, in order. */
	answers: string[];
	/** Approves every device code shown: those sign-ins finish. */
	approve(): void;
};

type Flow = (i: AuthInteraction) => Promise<void>;

const oauth = (label: string) => ({ name: label, loginLabel: label, isSubscription: true, login: async () => ({}), refresh: async () => ({}), toAuth: async () => ({}) });

/** `faux` stays configured by its key. `spare` names further providers (device codes) beside the standard ones. */
export function fakeLogins(base: Models, spare: string[] = []): FakeLogins {
	const signedIn = new Set<string>();
	const answers: string[] = [];
	let waiting: (() => void)[] = [];

	const device: Flow = async (i) => {
		i.notify({ type: "info", message: "Approve on any device.", links: [{ url: "https://example.com/help", label: "Help" }] });
		i.notify({ type: "device_code", userCode: "ABCD-1234", verificationUri: "https://example.com/device", expiresInSeconds: 900 });
		i.notify({ type: "progress", message: "Waiting for approval" });
		await new Promise<void>((resolve, reject) => {
			waiting.push(resolve);
			i.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
		});
	};
	const flows: Record<string, Flow> = {
		dev: device,
		ask: async (i) => {
			const options = [{ id: "personal", label: "Personal" }, { id: "work", label: "Work", description: "An organization's account" }];
			answers.push(await i.prompt({ type: "select", message: "Which account?", options }));
			answers.push(await i.prompt({ type: "text", message: "Server address (blank for the usual one)", placeholder: "example.com" }));
		},
		paste: async (i) => {
			i.notify({ type: "auth_url", url: "https://example.com/authorize", instructions: "Open the page, approve, then paste the address you land on." });
			const pasted = await i.prompt({ type: "manual_code", message: "Paste the address", placeholder: "http://127.0.0.1:1455/callback?code=…" });
			answers.push(pasted);
			if (!pasted.includes("code=")) throw new Error("That address has no code in it");
		},
		...Object.fromEntries(spare.map((id) => [id, device])),
	};

	const names: Record<string, string> = { dev: "Device Co", ask: "Ask Co", paste: "Paste Co" };
	const fakes = [
		...Object.keys(flows).map((id) => ({ id, name: names[id] ?? id, getModels: () => [], auth: { oauth: oauth(`Sign in to ${names[id] ?? id}`) } })),
		{ id: "keyonly", name: "Key Co", getModels: () => [], auth: { apiKey: envApiKeyAuth("Key Co API key", ["KEYONLY_API_KEY"]) } },
	];
	const all = () => [...base.getProviders(), ...fakes];
	const over: Record<string, unknown> = {
		getProviders: all,
		getProvider: (id: string) => all().find((p) => p.id === id),
		isUsingOAuth: (id: string) => signedIn.has(id),
		getProviderAuthStatus: (id: string) => (id === "faux" ? { configured: true, source: "environment" } : { configured: false }),
		login: async (provider: string, _type: string, i: AuthInteraction) => {
			await flows[provider]!(i);
			signedIn.add(provider);
			return { type: "oauth" };
		},
		logout: async (provider: string) => void signedIn.delete(provider),
	};
	return {
		models: new Proxy(base, { get: (t, k, r) => (typeof k === "string" && k in over ? over[k] : Reflect.get(t, k, r)) }),
		signedIn,
		answers,
		approve() {
			const done = waiting;
			waiting = [];
			for (const resolve of done) resolve();
		},
	};
}
