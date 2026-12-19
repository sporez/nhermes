// Fitting an MCP result's model-facing text within its server's byte limit (`maxResultKB`), without model calls.
// A result that fits is returned as it is. A longer one is cut by its structure rather than in the middle:
// JSON keeps whole entries of its largest lists (and every other key, such as totals and cursors), shortening
// long strings only when one entry alone is too big, and never a URL; text keeps whole sections, items,
// paragraphs or lines, marking each gap. Both keep the start (servers put their best results first), a short
// ending, and parts that mention the words of the call's own arguments. A cut result opens with a note that
// says so and ends with the links that were in the parts left out. Every cut falls on a character boundary,
// and the whole text, notes included, stays within the limit.

export const DEFAULT_RESULT_KB = 64;
export const MIN_RESULT_KB = 4;
export const MAX_RESULT_KB = 256;

/** Room kept for the opening note; what is not used goes unused (the limit is a ceiling). */
const NOTE_RESERVE = 600;
const URL_RE = /https?:\/\/[^\s"'<>`\\)\]}|]+/g;
/** A string value that is one URL, kept whole when long strings are shortened. */
const WHOLE_URL = /^https?:\/\/\S{1,2000}$/;
/** Long string values are shortened to the first of these that fits. */
const STRING_CAPS = [4000, 2000, 1000, 500, 250, 120];
const MAX_TERMS = 16;

const bytes = (s: string) => Buffer.byteLength(s);

function kb(n: number): string {
	return n < 10 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${Math.round(n / 1024)} KB`;
}

/** The longest start of `s` within `max` UTF-8 bytes, ending on a character boundary. */
export function utf8Head(s: string, max: number): string {
	if (max <= 0) return "";
	const buf = Buffer.from(s);
	if (buf.length <= max) return s;
	let end = max;
	// Continuation bytes (10xxxxxx) are not character starts.
	while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
	return buf.subarray(0, end).toString("utf8");
}

/** Words of the call's string arguments that a relevant part would mention (lower case, 3+ letters, no URLs). */
export function argumentTerms(args: unknown): string[] {
	const out = new Set<string>();
	const walk = (v: unknown, depth: number): void => {
		if (out.size >= MAX_TERMS || depth > 3) return;
		if (typeof v === "string") {
			for (const w of v.replace(URL_RE, " ").toLowerCase().split(/[^\p{L}\p{N}]+/u)) if (w.length >= 3 && /\p{L}/u.test(w) && out.size < MAX_TERMS) out.add(w);
		} else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
		else if (v && typeof v === "object") for (const x of Object.values(v)) walk(x, depth + 1);
	};
	walk(args, 0);
	return [...out];
}

const mentions = (text: string, terms: readonly string[]) => {
	if (terms.length === 0) return false;
	const lower = text.toLowerCase();
	return terms.some((t) => lower.includes(t));
};

/**
 * Which items to keep within `budget` bytes, in document order: the start (up to half), then a short last item when
 * `ending` (a text's ending carries totals and cursors; a JSON list's are in its other keys), then items that
 * mention the terms, then whatever else still fits. Each item that starts a new run also pays `gapCost`, the
 * marker that will stand before it.
 */
function choose(sizes: readonly number[], matches: readonly boolean[], budget: number, ending: boolean, gapCost = 0): Set<number> {
	const keep = new Set<number>();
	let used = 0;
	const take = (i: number, limit = budget) => {
		const cost = sizes[i]! + (i > 0 && !keep.has(i - 1) ? gapCost : 0);
		if (keep.has(i) || used + cost > limit) return false;
		keep.add(i);
		used += cost;
		return true;
	};
	for (let i = 0; i < sizes.length && take(i, budget / 2); i++);
	const last = sizes.length - 1;
	if (ending && last > 0 && sizes[last]! <= budget / 16) take(last);
	for (let i = 0; i < sizes.length; i++) if (matches[i]) take(i);
	for (let i = 0; i < sizes.length; i++) take(i);
	return keep;
}

/** "1–10, 14, 20–22" for 0-based indices, shown 1-based; long lists end with "…". */
function ranges(indices: readonly number[]): string {
	const out: string[] = [];
	for (let i = 0; i < indices.length; ) {
		let j = i;
		while (j + 1 < indices.length && indices[j + 1] === indices[j]! + 1) j++;
		out.push(i === j ? `${indices[i]! + 1}` : `${indices[i]! + 1}–${indices[j]! + 1}`);
		i = j + 1;
	}
	return out.length > 8 ? `${out.slice(0, 8).join(", ")}, …` : out.join(", ");
}

type Fit = { body: string; notes: string[] };

// ---- JSON

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Tracked = { path: string; total: number; kept: number[] };

function fitJson(text: string, budget: number, terms: readonly string[]): Fit | undefined {
	const trimmed = text.trim();
	if (!/^[[{]/.test(trimmed)) return undefined;
	let root: Json;
	try {
		root = JSON.parse(trimmed) as Json;
	} catch {
		return undefined;
	}
	if (root === null || typeof root !== "object") return undefined;
	const indent = /^[[{][ \t]*\r?\n([ \t]+)/.exec(trimmed)?.[1]?.replace(/\t/g, "  ").length ?? 0;
	const ser = (v: Json) => JSON.stringify(v, null, indent);
	const tracked = new Map<Json[], Tracked>();

	// Each round trims the largest list that still has more than one entry.
	for (let round = 0; round < 64; round++) {
		const size = bytes(ser(root));
		if (size <= budget) break;
		const lists: { list: Json[]; path: string; size: number }[] = [];
		const walk = (v: Json, path: string, depth: number) => {
			if (depth > 4 || v === null || typeof v !== "object") return;
			if (Array.isArray(v)) {
				if (v.length > 1) lists.push({ list: v, path, size: bytes(ser(v)) });
				v.forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1));
			} else for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k, depth + 1);
		};
		walk(root, "", 0);
		const target = lists.sort((a, b) => b.size - a.size)[0];
		if (!target) break;
		const { list } = target;
		const t = tracked.get(list) ?? { path: target.path, total: list.length, kept: list.map((_, i) => i) };
		const parts = list.map((x) => ser(x));
		const keep = choose(
			parts.map((p) => bytes(p) + indent + 2),
			parts.map((p) => mentions(p, terms)),
			Math.max(0, target.size - (size - budget)),
			false,
		);
		keep.add(0);
		if (keep.size === list.length) keep.delete(list.length - 1);
		const kept = list.filter((_, i) => keep.has(i));
		const next = { path: t.path, total: t.total, kept: t.kept.filter((_, i) => keep.has(i)) };
		list.splice(0, list.length, ...kept);
		tracked.set(list, next);
	}

	const notes: string[] = [];
	const cut = [...tracked.values()].filter((t) => t.kept.length < t.total);
	for (const t of cut.slice(0, 4)) {
		const where = t.path ? `"${t.path}"` : "the top-level list";
		const prefix = t.kept.every((k, i) => k === i);
		notes.push(`Kept ${t.kept.length} of ${t.total} entries of ${where}${prefix ? "" : ` (${ranges(t.kept)})`}, each complete.`);
	}
	if (cut.length > 4) notes.push(`${cut.length - 4} more lists were cut the same way.`);

	let body = ser(root);
	if (bytes(body) > budget) {
		const shortened = STRING_CAPS.map((cap) => [cap, ser(shorten(root, cap))] as const).find(([, s]) => bytes(s) <= budget);
		if (!shortened) return undefined;
		body = shortened[1];
		notes.push(`Text values over ${shortened[0]} characters were shortened; URLs were kept whole.`);
	}
	return { body, notes };
}

function shorten(v: Json, cap: number): Json {
	if (typeof v === "string") {
		if (v.length <= cap || WHOLE_URL.test(v)) return v;
		// Do not split a surrogate pair.
		const end = /[\uD800-\uDBFF]/.test(v[cap - 1]!) ? cap - 1 : cap;
		return `${v.slice(0, end)}… [${v.length - end} more characters]`;
	}
	if (Array.isArray(v)) return v.map((x) => shorten(x, cap));
	if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shorten(x, cap)]));
	return v;
}

// ---- Text

/** Splitters from coarse to fine; each piece keeps its own separators, so pieces joined give the text back. */
const LEVELS: { noun: string; split: (s: string) => string[] }[] = [
	{ noun: "sections", split: (s) => s.split(/(?=^(?:#{1,6} |-{3,}[ \t]*$|={3,}[ \t]*$))/m) },
	{ noun: "items", split: (s) => s.split(/(?=^[ \t]{0,3}(?:\d{1,4}[.)]|[-*•])[ \t])/m) },
	{ noun: "paragraphs", split: (s) => s.split(/(?<=\n[ \t]*\n)(?=[ \t]*\S)/) },
	{ noun: "lines", split: (s) => s.split(/(?<=\n)/) },
];

/** Bytes a gap marker takes, at most. */
const GAP_COST = 64;

function gap(count: number, size: number, noun: string): string {
	return `[… ${count} ${count === 1 ? noun.replace(/s$/, "") : noun} left out (${kb(size)}) …]\n`;
}

/**
 * Text within `budget` bytes from `pieces` (already split; `noun` names them). When much room is left, the first
 * piece left out is cut by its own structure (from level `next` on) instead of dropped whole.
 */
function fitPieces(pieces: string[], noun: string, budget: number, terms: readonly string[], next: number): string {
	// A short closing paragraph (totals, the next page's cursor) is its own piece, so it can be kept.
	const tail = next <= 2 ? LEVELS[2]!.split(pieces.at(-1)!) : [];
	if (tail.length > 1 && bytes(tail.at(-1)!) <= budget / 16) pieces = [...pieces.slice(0, -1), tail.slice(0, -1).join(""), tail.at(-1)!];
	const sizes = pieces.map(bytes);
	// Room for the last gap marker; the others are paid for as runs are chosen.
	const keep = choose(sizes, pieces.map((p) => mentions(p, terms)), Math.max(0, budget - 200), true, GAP_COST);
	let leftover = budget - 200 - [...keep].reduce((n, i) => n + sizes[i]! + (i > 0 && !keep.has(i - 1) ? GAP_COST : 0), 0);
	let out = "";
	let omitted: number[] = [];
	const flush = () => {
		if (omitted.length === 0) return;
		const total = omitted.reduce((n, i) => n + sizes[i]!, 0);
		const first = omitted[0]!;
		if (leftover > Math.max(budget / 4, 600)) {
			const part = fitText(pieces[first]!, leftover - 200, terms, next);
			leftover = 0;
			out += `${part}${part.endsWith("\n") ? "" : "\n"}`;
			if (omitted.length > 1) out += gap(omitted.length - 1, total - sizes[first]!, noun);
		} else out += gap(omitted.length, total, noun);
		omitted = [];
	};
	for (let i = 0; i < pieces.length; i++) {
		if (keep.has(i)) {
			flush();
			out += pieces[i];
		} else omitted.push(i);
	}
	flush();
	return out;
}

function fitText(text: string, budget: number, terms: readonly string[], level = 0): string {
	if (bytes(text) <= budget) return text;
	for (let l = level; l < LEVELS.length; l++) {
		const pieces = LEVELS[l]!.split(text);
		if (pieces.length > 1) return fitPieces(pieces, LEVELS[l]!.noun, budget, terms, l + 1);
	}
	// One line longer than the room: its start.
	const marker = `[… ${kb(bytes(text))} line cut here …]`;
	return `${utf8Head(text, budget - bytes(marker) - 1)}…${marker}`;
}

// ---- The whole result

function leftOutLinks(original: string, kept: string, room: number): string {
	const urls = (s: string) => new Set([...s.matchAll(URL_RE)].map((m) => m[0].replace(/[.,;:!?'"]+$/, "")));
	const present = urls(kept);
	const missing = [...urls(original)].filter((u) => !present.has(u));
	if (missing.length === 0) return "";
	const head = "\n\n[Links in the parts left out:\n";
	let out = head;
	let shown = 0;
	for (const u of missing) {
		const more = `…and ${missing.length - shown - 1} more]`;
		if (bytes(out) + bytes(u) + 1 + bytes(more) > room) break;
		out += `${u}\n`;
		shown++;
	}
	if (shown === 0) return "";
	return shown < missing.length ? `${out}…and ${missing.length - shown} more]` : `${out.slice(0, -1)}]`;
}

/**
 * The model-facing text of a result within `maxBytes`. `blocks` are its text blocks (each kept whole or cut as
 * one piece when there are several, joined by newlines); `args` are the call's arguments, whose words mark
 * relevant parts.
 */
export function fitResult(blocks: readonly string[], maxBytes: number, args?: unknown): string {
	const text = blocks.join("\n");
	const size = bytes(text);
	if (size <= maxBytes) return text;
	const terms = argumentTerms(args);
	const linkRoom = Math.min(4096, Math.floor(maxBytes / 8));
	const budget = Math.max(256, maxBytes - NOTE_RESERVE - linkRoom);
	const fit: Fit = fitJson(text, budget, terms) ?? {
		body:
			blocks.length > 1
				? fitPieces(blocks.map((b, i) => (i < blocks.length - 1 ? `${b}\n` : b)), "blocks", budget, terms, 0)
				: fitText(text, budget, terms),
		notes: ["Gaps are marked where parts were left out."],
	};
	const note = `[This result was cut to fit: it is ${kb(size)}, over the ${kb(maxBytes)} limit for this server's results. ${fit.notes.join(" ")} To see more, ask for less at a time (a narrower query, a filter, or the next page).]\n\n`;
	const body = fit.body.replace(/\s+$/, "");
	const out = `${note}${body}${leftOutLinks(text, body, maxBytes - bytes(note) - bytes(body))}`;
	// The reserves make this rare; the limit holds regardless.
	return bytes(out) <= maxBytes ? out : utf8Head(out, maxBytes);
}
