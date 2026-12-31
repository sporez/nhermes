// A bot's settings: their limits, and the checks every change goes through (docs/PERSISTENT-BOTS.md). What a setting may
// be is decided here; what follows from a change is src/bots/bots.ts.
import type { Profile, Profiles } from "../core/profiles.ts";
import { type Appearance, type BuiltinGrant, EYES, type ServerGrant, type SourceConfig } from "./store.ts";

export const LIMITS = {
	minIntervalS: 5 * 60,
	maxIntervalS: 7 * 86400,
	defaultIntervalS: 3600,
	/** A guard against a bot that runs away, not a ration: a heavy look takes about 100,000 tokens, and there are 24 a day.
	 * On a subscription that costs nothing more, so the default leaves room for all of them; a key is billed by the token. */
	defaultDailyTokens: { subscription: 5_000_000, key: 1_000_000 },
	minDailyTokens: 10_000,
	maxDailyTokens: 20_000_000,
	/** A due look waits this long at most for running chats to finish. */
	foregroundWaitS: 15 * 60,
	/** Only for a look that hangs: it must not hold up the other bots for good. */
	lookMs: 60 * 60_000,
	/** Tool calls in one look before it is told to finish. */
	steps: 80,
	/** Looks running at once on this gateway. */
	concurrent: 1,
	/** Times a day a bot may write to the owner first, and how soon it may raise the same thing again. */
	tellsPerDay: 12,
	retellS: 20 * 3600,
	/** Looks a bot can have set itself, and how soon and how far off. */
	ahead: 10,
	aheadMinS: 15 * 60,
	aheadMaxS: 60 * 86400,
	/** Times in a row a bot may be woken in its chat (wake_me) before the owner writes: what a new one gets, and the most. */
	wakes: 5,
	maxWakes: 20,
	/** Messages from the end of its chat a look is shown. */
	thread: 12,
	/** After this many failures in a row the bot shows its error. */
	errorAfter: 3,
	/** When there was more news than one look lists, the next one comes this soon. */
	moreS: 120,
	name: 40,
	role: 80,
	focus: 2000,
};

export class BotError extends Error {
	override name = "BotError";
	readonly kind: "invalid" | "not_found" | "conflict";
	constructor(kind: BotError["kind"], message: string) {
		super(message);
		this.kind = kind;
	}
}

export type BotInput = {
	profile?: string;
	name?: string;
	role?: string;
	focus?: string;
	model?: string | null;
	intervalMinutes?: number;
	sources?: SourceConfig[];
	dailyTokens?: number;
	appearance?: Partial<Appearance>;
	enabled?: boolean;
	/** It may write to the owner first, in its chat. */
	reachOut?: boolean;
	/** The MCP servers it has, already checked (BotServers.check). */
	servers?: ServerGrant[];
	/** The gateway's own tool groups it has, already checked (BotAccess.checkBuiltin). */
	builtin?: BuiltinGrant[];
	/** It may make changes at all; and in its background looks too. */
	canWrite?: boolean;
	backgroundWrite?: boolean;
	wakeLimit?: number;
};

/** Of 24 hues 15° apart, one farthest (around the colour wheel) from every hue already taken; `seed` picks among equals. */
export function distinctHue(taken: readonly number[], seed: number): number {
	const candidates = Array.from({ length: 24 }, (_, i) => (i * 15 + (seed % 15)) % 360);
	const gap = (h: number) => Math.min(360, ...taken.map((t) => Math.min(Math.abs(h - t), 360 - Math.abs(h - t))));
	const best = Math.max(...candidates.map(gap));
	const ties = candidates.filter((h) => gap(h) === best);
	return ties[seed % ties.length]!;
}

/** Checks settings against the profiles and models there are now. */
export class BotSettings {
	private readonly profiles: Profiles;
	private readonly modelExists: (ref: string) => boolean;

	constructor(profiles: Profiles, modelExists: (ref: string) => boolean) {
		this.profiles = profiles;
		this.modelExists = modelExists;
	}

	localProfile(name: string): Profile {
		const p = this.profiles.get(name);
		if (!p) throw new BotError("invalid", `There is no profile named "${name}".`);
		if (p.remote || p.isPeer) throw new BotError("invalid", `${p.displayName} is on another machine. A bot can only be made from this machine's profiles.`);
		return p;
	}

	checkSources(sources: SourceConfig[]): SourceConfig[] {
		if (!Array.isArray(sources) || sources.length > 4) throw new BotError("invalid", "sources must be a list of at most 4 sources.");
		return sources.map((s) => {
			if (!s || s.kind !== "chats" || !Array.isArray(s.profiles)) throw new BotError("invalid", 'A source is {"kind": "chats", "profiles": [...]}.');
			const names = [...new Set(s.profiles.map(String))];
			for (const n of names) this.localProfile(n);
			return { kind: "chats", profiles: names };
		});
	}

	checkModel(model: string | null | undefined): string | null | undefined {
		if (model === undefined || model === null || model === "") return model === "" ? null : model;
		if (!this.modelExists(model)) throw new BotError("invalid", `The model ${model} is not available on this machine.`);
		return model;
	}

	text(v: string | undefined, field: string, max: number, required = false): string | undefined {
		if (v === undefined) {
			if (required) throw new BotError("invalid", `${field} is required.`);
			return undefined;
		}
		if (typeof v !== "string") throw new BotError("invalid", `${field} must be text.`);
		const t = v.trim();
		if (required && !t) throw new BotError("invalid", `${field} cannot be empty.`);
		if (t.length > max) throw new BotError("invalid", `${field} can be at most ${max} characters.`);
		return t;
	}

	interval(minutes: number | undefined): number | undefined {
		if (minutes === undefined) return undefined;
		const s = Math.round(Number(minutes) * 60);
		if (!Number.isFinite(s) || s < LIMITS.minIntervalS || s > LIMITS.maxIntervalS) throw new BotError("invalid", "intervalMinutes must be between 5 and 10080 (a week).");
		return s;
	}

	budget(tokens: number | undefined): number | undefined {
		if (tokens === undefined) return undefined;
		const n = Math.round(Number(tokens));
		if (!Number.isFinite(n) || n < LIMITS.minDailyTokens || n > LIMITS.maxDailyTokens) throw new BotError("invalid", `dailyTokens must be between ${LIMITS.minDailyTokens} and ${LIMITS.maxDailyTokens}.`);
		return n;
	}

	wakes(n: number | undefined): number | undefined {
		if (n === undefined) return undefined;
		if (!Number.isInteger(n) || n < 0 || n > LIMITS.maxWakes) throw new BotError("invalid", `wakeLimit must be a whole number from 0 to ${LIMITS.maxWakes}.`);
		return n;
	}

	appearance(a: Partial<Appearance> | undefined, base: Appearance): Appearance {
		if (!a) return base;
		const hue = a.hue === undefined ? base.hue : Number(a.hue);
		const shape = a.shape === undefined ? base.shape : Number(a.shape);
		const eyes = a.eyes ?? base.eyes;
		if (!Number.isFinite(hue) || hue < 0 || hue >= 360) throw new BotError("invalid", "appearance.hue must be from 0 to 359.");
		if (!Number.isInteger(shape) || shape < 0 || shape > 3) throw new BotError("invalid", "appearance.shape must be 0, 1, 2 or 3.");
		if (!EYES.includes(eyes)) throw new BotError("invalid", "appearance.eyes must be round, sleepy or bright.");
		return { hue, shape, eyes };
	}
}
