// What the owner filled in for a site (src/tools/secrets.ts), while a profile may use it: in memory only, for the chat that
// asked, that one site (in the profile's own browser and web requests, or in the browser of the one space it was asked for)
// and a limited time. A profile names a value as {{private:NAME}}; the browser and http_request put it
// in, after checking the site they really send it to. A restart forgets everything, and the profile asks again.
import { siteName } from "./profile-keys.ts";
import { KEEP_MINUTES, type SecretField, type SecretValues } from "./secret-requests.ts";

type Held = { profile: string; site: string; space?: string; value: string; hidden: boolean; until: number };

/** Longer values are also removed everywhere by the log's redaction (src/log.ts), which leaves these alone. */
const SHORT = 8;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The value as it is, and as JSON, web addresses and base64 write it. */
function forms(value: string): string[] {
	const encoded = encodeURIComponent(value);
	const all = [value, JSON.stringify(value).slice(1, -1), encoded, encoded.replaceAll("%20", "+")];
	if (value.length >= SHORT) all.push(Buffer.from(value).toString("base64").replace(/=+$/, ""));
	return [...new Set(all)].sort((a, b) => b.length - a.length);
}

/** `text` with each hidden value replaced by its name. `whole`: a short value only where it stands by itself. */
export function withoutValues(text: string, values: readonly { name: string; value: string }[], whole = false): string {
	let out = text;
	for (const v of [...values].sort((a, b) => b.value.length - a.value.length)) {
		for (const form of forms(v.value)) {
			if (whole && v.value.length < SHORT) out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escape(form)}(?![A-Za-z0-9])`, "g"), () => `[${v.name}]`);
			else out = out.replaceAll(form, () => `[${v.name}]`);
		}
	}
	return out;
}

export class PrivateValues {
	private readonly held = new Map<string, Map<string, Held>>();
	private readonly keepMs: number;

	constructor(keepMs = KEEP_MINUTES * 60_000) {
		this.keepMs = keepMs;
	}

	get minutes(): number {
		return Math.round(this.keepMs / 60_000);
	}

	/** Keeps what the owner filled in for a site. The same name asked for again replaces the older value. */
	keep(sessionId: string, profile: string, use: { site: string; space?: string }, fields: readonly SecretField[], values: SecretValues): void {
		const chat = this.held.get(sessionId) ?? new Map<string, Held>();
		this.held.set(sessionId, chat);
		const until = Date.now() + this.keepMs;
		for (const f of fields) chat.set(f.name, { profile, site: use.site, ...(use.space ? { space: use.space } : {}), value: values[f.name]!, hidden: f.hidden, until });
		setTimeout(() => this.sweep(), this.keepMs + 1).unref();
	}

	/** The value, for the site it is about to be sent to, from the space it is typed in if any; throws a plain error for any other. */
	value(sessionId: string, name: string, site: string | undefined, space?: string): string {
		this.sweep();
		const v = this.held.get(sessionId)?.get(name);
		if (!v) throw new Error(`You have nothing named "${name}" from the owner in this chat (it is kept for ${this.minutes} minutes, and not over a restart). Ask with request_secret.`);
		if (v.site !== site) throw new Error(`The owner filled in "${name}" for ${siteName(v.site)}, and this would send it to ${site ? siteName(site) : "somewhere else"}. Nothing was sent.`);
		// The owner agreed to a space, or to no space: they are told what a space means for it.
		if (v.space !== space) throw new Error(`The owner filled in "${name}" for ${v.space ? `the browser in space ${v.space}` : "your own browser and web requests"}, and this is ${space ? `space ${space}` : "not in that space"}. Nothing was sent. Ask with request_secret${space ? `, with space: "${space}"` : ""}, if you need it here.`);
		return v.value;
	}

	/** Forgets what was filled in for a space that is gone. */
	forgetSpace(space: string): void {
		for (const chat of this.held.values()) for (const [name, v] of chat) if (v.space === space) chat.delete(name);
	}

	/** Whether a profile has values now, in any of its chats: they share its browser. */
	any(profile: string): boolean {
		return this.hidden(profile).length > 0;
	}

	/** What a page or a site returned to a profile, without the hidden values it can use now. */
	scrub(profile: string, text: string): string {
		return withoutValues(text, this.hidden(profile), true);
	}

	private hidden(profile: string): { name: string; value: string }[] {
		this.sweep();
		return [...this.held.values()].flatMap((chat) => [...chat].filter(([, v]) => v.hidden && v.profile === profile).map(([name, v]) => ({ name, value: v.value })));
	}

	private sweep(): void {
		const now = Date.now();
		for (const [id, chat] of this.held) {
			for (const [name, v] of chat) if (v.until <= now) chat.delete(name);
			if (chat.size === 0) this.held.delete(id);
		}
	}
}
