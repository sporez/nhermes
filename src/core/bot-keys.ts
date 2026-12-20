// Which bots may use which keys. A key in Keys (secrets.env) is only on the machine; a bot uses it in web requests
// as {{secret:NAME}} (src/tools/web.ts) once the owner gives it to that bot, which is the bot's `secrets:` list in
// config.yaml. The owner gives keys from Keys, from a bot's settings, or by allowing a bot's request for one (the
// guard, src/agent/extensions.ts). A bot that can use a key can send it to any address, so the keys the gateway reads
// itself (its token, the notification, push and review keys, every model provider's) are never given to a bot.
// A list that already names such a key keeps working: only adding one is refused.
import type { Config } from "../config.ts";
import type { Bot } from "./bots.ts";
import type { Secrets } from "./secrets.ts";
import type { Settings } from "./settings.ts";

/** A key reference in a web request, as `http_request` fills it in. */
export const SECRET_REF = /\{\{secret:([A-Z0-9_]+)\}\}/g;

export class BotKeyError extends Error {
	override name = "BotKeyError";
}

/** The key names a web request refers to, in its address, header values and body. */
export function requestKeys(args: Record<string, unknown>): string[] {
	const headers = typeof args.headers === "object" && args.headers !== null ? Object.values(args.headers) : [];
	const parts = [args.url, args.body, ...headers].filter((v): v is string => typeof v === "string");
	return [...new Set(parts.flatMap((p) => [...p.matchAll(SECRET_REF)].map((m) => m[1]!)))];
}

/** "A", "A and B", "A, B and C". */
export const listOf = (names: readonly string[]) => (names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

export class BotKeys {
	private readonly config: Config;
	private readonly secrets: Secrets;
	private readonly settings: () => Settings;

	constructor(config: Config, secrets: Secrets, settings: () => Settings) {
		this.config = config;
		this.secrets = secrets;
		this.settings = settings;
	}

	/** This machine's bots that may use the key. */
	botsWith(name: string): string[] {
		return this.config.bots.filter((b) => b.secrets?.includes(name)).map((b) => b.name);
	}

	/** Refuses keys a bot's list would gain that the gateway reads itself. `current`: what the list names now. */
	async check(added: readonly string[], current: readonly string[] = []): Promise<void> {
		const refused: string[] = [];
		for (const name of added) if (!current.includes(name) && !(await this.secrets.forBots(name))) refused.push(name);
		if (refused.length > 0) throw new BotKeyError(`${listOf(refused)} ${refused.length === 1 ? "is one of nHermes's own keys" : "are nHermes's own keys"} (the gateway token, notification, review or model provider keys), which bots can't be given.`);
	}

	/** Checks a change to a bot's `secrets:` list (a bot edit), against the list it has. */
	async checkEdit(botName: string | undefined, secrets: unknown): Promise<void> {
		if (secrets === undefined || secrets === null) return;
		if (!Array.isArray(secrets) || !secrets.every((s) => typeof s === "string")) throw new BotKeyError("secrets must be a list of key names.");
		const current = this.config.bots.find((b) => b.name === botName)?.secrets ?? [];
		await this.check(secrets, current);
	}

	/** Gives the key to exactly these bots of this machine and takes it from the others. */
	async setBots(name: string, botNames: readonly string[]): Promise<void> {
		const unknown = botNames.filter((n) => !this.config.bots.some((b) => b.name === n));
		if (unknown.length > 0) throw new BotKeyError(`There is no bot named ${listOf(unknown)} on this machine.`);
		const want = new Set(botNames);
		if (want.size > 0) await this.check([name]);
		for (const b of [...this.config.bots]) {
			const has = b.secrets?.includes(name) === true;
			if (has === want.has(b.name)) continue;
			const next = has ? b.secrets!.filter((n) => n !== name) : [...(b.secrets ?? []), name];
			this.settings().editBot(b.name, { secrets: next.length > 0 ? next : null });
		}
	}

	/**
	 * The keys a tool call would use that its bot has not been given and the owner could give it: only for a web
	 * request, and only keys in Keys that are set and not the gateway's own. Others are left to the tool's own error.
	 */
	async wanted(bot: Bot, toolName: string, args: Record<string, unknown>): Promise<string[]> {
		if (toolName !== "http_request" || bot.remote) return [];
		const missing = requestKeys(args).filter((n) => !(bot.config.secrets ?? []).includes(n));
		if (missing.length === 0) return [];
		const listed = new Map((await this.secrets.list()).map((k) => [k.name, k]));
		return missing.filter((n) => listed.get(n)?.set === true && listed.get(n)?.forBots === true);
	}

	/** Adds keys to a bot's list (the owner allowed its request). */
	grant(botName: string, names: readonly string[]): void {
		const current = this.config.bots.find((b) => b.name === botName)?.secrets ?? [];
		const next = [...new Set([...current, ...names])];
		if (next.length !== current.length) this.settings().editBot(botName, { secrets: next });
	}
}
