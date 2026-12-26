// Who may use which keys, and with which sites. A key in Keys (secrets.env) is only on the machine; a web request puts it in
// as {{secret:NAME}} (src/tools/web.ts) once the owner gives it to the profile or bot that asks: a profile's list is `secrets:`
// in config.yaml, a bot's is its own (src/bots/), never its profile's. A key goes only to the sites the owner allowed it for,
// so a page that misleads a profile cannot have the key sent elsewhere. The owner gives keys from Keys, from a profile's
// settings, or by allowing a request (the guard, src/agent/extensions.ts), which also allows its site. The keys the gateway
// reads itself (its token, the notification, push and review keys, every model provider's) are never given to anyone.
// A list that already names such a key keeps working: only adding one is refused.
import type { Config } from "../config.ts";
import type { AppDb } from "../store/db.ts";
import type { Profile } from "./profiles.ts";
import type { Secrets } from "./secrets.ts";
import type { Settings } from "./settings.ts";

/** A key reference in a web request, as `http_request` fills it in. */
export const SECRET_REF = /\{\{secret:([A-Z0-9_]+)\}\}/g;

export class ProfileKeyError extends Error {
	override name = "ProfileKeyError";
}

/** The key names a web request refers to, in its address, header values and body. */
export function requestKeys(args: Record<string, unknown>): string[] {
	const headers = typeof args.headers === "object" && args.headers !== null ? Object.values(args.headers) : [];
	const parts = [args.url, args.body, ...headers].filter((v): v is string => typeof v === "string");
	return [...new Set(parts.flatMap((p) => [...p.matchAll(SECRET_REF)].map((m) => m[1]!)))];
}

/** "A", "A and B", "A, B and C". */
export const listOf = (names: readonly string[]) => (names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** The site an address is on, as keys are allowed for it: scheme, host and port. Nothing for one that is not http(s). */
export function siteOf(url: string): string | undefined {
	try {
		const u = new URL(url);
		return u.protocol === "https:" || u.protocol === "http:" ? u.origin : undefined;
	} catch {
		return undefined;
	}
}

/** A site as the owner reads it: its host, with the scheme only when it is not https. */
export const siteName = (site: string) => site.replace(/^https:\/\//, "");

/** Who a key is given to: a profile of this machine, or a bot by its id. */
export type KeyUser = { profile: string } | { bot: string };

/** The bots' own key lists (src/bots/bots.ts). */
export type BotKeys = { withKeys(): { id: string; keys: string[] }[]; setKeys(id: string, keys: string[]): void };

export type ProfileKeysDeps = { config: Config; db: AppDb; secrets: Secrets; settings: () => Settings; bots: () => BotKeys };

const SITES = "key.sites.";

export class ProfileKeys {
	private readonly d: ProfileKeysDeps;

	constructor(deps: ProfileKeysDeps) {
		this.d = deps;
	}

	/** This machine's profiles that may use the key. */
	profilesWith(name: string): string[] {
		return this.d.config.profiles.filter((b) => b.secrets?.includes(name)).map((b) => b.name);
	}

	/** The bots that may use the key, by id. */
	botsWith(name: string): string[] {
		return this.d.bots().withKeys().filter((b) => b.keys.includes(name)).map((b) => b.id);
	}

	/** The sites the owner allowed the key for. */
	sites(name: string): string[] {
		const v = this.d.db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", SITES + name)?.value;
		return v ? (JSON.parse(v) as string[]) : [];
	}

	/** Allows the key for exactly these sites. */
	setSites(name: string, sites: readonly string[]): void {
		const next = sites.map((s) => {
			const site = siteOf(s.includes("://") ? s : `https://${s}`);
			if (!site) throw new ProfileKeyError(`"${s}" is not a site. Give an address like https://api.example.com.`);
			return site;
		});
		if (next.length === 0) this.d.db.run("DELETE FROM settings WHERE key = ?", SITES + name);
		else this.d.db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", SITES + name, JSON.stringify([...new Set(next)].sort()));
	}

	/** Refuses keys a list would gain that the gateway reads itself. `current`: what the list names now. */
	async check(added: readonly string[], current: readonly string[] = []): Promise<void> {
		const refused: string[] = [];
		for (const name of added) if (!current.includes(name) && !(await this.d.secrets.forProfiles(name))) refused.push(name);
		if (refused.length > 0) throw new ProfileKeyError(`${listOf(refused)} ${refused.length === 1 ? "is one of nHermes's own keys" : "are nHermes's own keys"} (the gateway token, notification, review or model provider keys), which profiles and bots can't be given.`);
	}

	/** Checks a change to a profile's `secrets:` list (a profile edit), against the list it has. */
	async checkEdit(profileName: string | undefined, secrets: unknown): Promise<void> {
		if (secrets === undefined || secrets === null) return;
		if (!Array.isArray(secrets) || !secrets.every((s) => typeof s === "string")) throw new ProfileKeyError("secrets must be a list of key names.");
		const current = this.d.config.profiles.find((b) => b.name === profileName)?.secrets ?? [];
		await this.check(secrets, current);
	}

	/** Gives the key to exactly these profiles of this machine, these bots, or both, and takes it from the others of that kind. */
	async setUsers(name: string, to: { profiles?: readonly string[]; bots?: readonly string[] }): Promise<void> {
		const bots = to.bots ? this.d.bots().withKeys() : [];
		const unknown = (to.profiles ?? []).filter((n) => !this.d.config.profiles.some((b) => b.name === n));
		if (unknown.length > 0) throw new ProfileKeyError(`There is no profile named ${listOf(unknown)} on this machine.`);
		const noBot = (to.bots ?? []).filter((id) => !bots.some((b) => b.id === id));
		if (noBot.length > 0) throw new ProfileKeyError(`There is no bot with the id ${listOf(noBot)}.`);
		if ((to.profiles?.length ?? 0) + (to.bots?.length ?? 0) > 0) await this.check([name]);
		const changed = (list: readonly string[], want: boolean) => (list.includes(name) === want ? undefined : want ? [...list, name] : list.filter((n) => n !== name));
		if (to.profiles) {
			for (const b of [...this.d.config.profiles]) {
				const next = changed(b.secrets ?? [], to.profiles.includes(b.name));
				if (next) this.d.settings().editProfile(b.name, { secrets: next.length > 0 ? next : null });
			}
		}
		for (const b of bots) {
			const next = changed(b.keys, to.bots!.includes(b.id));
			if (next) this.d.bots().setKeys(b.id, next);
		}
	}

	/** Removes a key, with who could use it and where: another one set later under its name starts with nobody. */
	async remove(name: string): Promise<{ restartNeeded: boolean }> {
		const done = this.d.secrets.remove(name);
		await this.setUsers(name, { profiles: [], bots: [] });
		this.setSites(name, []);
		return done;
	}

	/** The site a web request goes to, once its keys are filled in (a key can be part of the address). */
	private requestSite(args: Record<string, unknown>): string | undefined {
		return typeof args.url === "string" ? siteOf(args.url.replace(SECRET_REF, (ref, name: string) => process.env[name] ?? ref)) : undefined;
	}

	/**
	 * The keys a tool call needs the owner's word for, and the site it would send them to: those its profile (or bot, as a
	 * profile) was not given and could be, and those not allowed for that site yet. Only for a web request, and only keys that
	 * are set; for a key that cannot be given, or an address that is not one, the tool says so itself.
	 */
	async wanted(profile: Profile, toolName: string, args: Record<string, unknown>): Promise<{ keys: string[]; site: string } | undefined> {
		if (toolName !== "http_request" || profile.remote) return undefined;
		const named = requestKeys(args);
		const site = named.length > 0 ? this.requestSite(args) : undefined;
		if (!site) return undefined;
		const has = profile.config.secrets ?? [];
		const inKeys = named.every((n) => has.includes(n)) ? [] : await this.d.secrets.list();
		const keys = named.filter((n) => (has.includes(n) ? Boolean(process.env[n]) && !this.sites(n).includes(site) : inKeys.some((k) => k.name === n && k.set && k.forProfiles)));
		return keys.length > 0 ? { keys, site } : undefined;
	}

	/** The owner allowed a request: whoever made it keeps the keys, and they may go to its site from now on. */
	allow(user: KeyUser, keys: readonly string[], site: string): void {
		const add = (current: readonly string[]) => [...new Set([...current, ...keys])];
		if ("bot" in user) {
			const bot = this.d.bots().withKeys().find((b) => b.id === user.bot);
			if (bot) this.d.bots().setKeys(bot.id, add(bot.keys));
		} else {
			const current = this.d.config.profiles.find((b) => b.name === user.profile)?.secrets ?? [];
			const next = add(current);
			if (next.length !== current.length) this.d.settings().editProfile(user.profile, { secrets: next });
		}
		for (const k of keys) this.setSites(k, [...this.sites(k), site]);
	}
}
