// What a background look is told of the ones before it. Each starts from a blank context, so without this it checks again
// what the last ones checked: their closing sentences say what they found and let go, and a count of what they looked up
// shows what keeps being checked. Kept with the look (`bot_cycles.lookups`); nothing here is shown to the owner.
import { redact } from "../log.ts";
import { type CycleRow, parseList } from "./store.ts";

export const LOOKS = { inLook: 12, inChat: 5, countedS: 2 * 86400, often: 3, shown: 12, perLook: 40, text: 80 };

/** The bot's own tools whose calls say what it was after; its others open what it was pointed to, or keep its list. */
const SEARCHES = new Set(["find_messages", "find_memories"]);

/** A call as one short line, the same for the same question: what was searched for, or the site asked. */
export function lookupOf(tool: string, args: Record<string, unknown>, own: boolean): string | undefined {
	if (own && !SEARCHES.has(tool)) return undefined;
	const about = typeof args.query === "string" ? JSON.stringify(args.query.replace(/\s+/g, " ").trim().toLowerCase()) : typeof args.url === "string" && URL.canParse(args.url) ? new URL(args.url).host.replace(/^www\./, "") : "";
	const line = redact(about ? `${tool} ${about}` : tool);
	return line.length > LOOKS.text ? `${line.slice(0, LOOKS.text - 1)}…` : line;
}

export type Lookup = { what: string; looks: number; last: number };

/** What several looks looked up, the most repeated first. */
export function repeated(cycles: readonly Pick<CycleRow, "started_at" | "lookups">[]): Lookup[] {
	const all = new Map<string, Lookup>();
	for (const c of cycles) {
		for (const what of new Set(parseList(c.lookups))) {
			const had = all.get(what);
			all.set(what, { what, looks: (had?.looks ?? 0) + 1, last: Math.max(had?.last ?? 0, c.started_at) });
		}
	}
	return [...all.values()].filter((l) => l.looks >= LOOKS.often).sort((a, b) => b.looks - a.looks || b.last - a.last).slice(0, LOOKS.shown);
}
