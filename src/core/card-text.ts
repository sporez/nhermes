// What a card says, as text for another profile to read. The owner sees the card itself, and a short stand-in
// (cards.ts cardNote) is enough where the owner is only told about it. A profile that handed over a task, or shares
// a group chat, has nothing but the text: without the contents it would have to ask for the same work again.
// A card can come from another machine (src/remote/peer.ts), so its data is read defensively.
import { stringify } from "yaml";
import { cardNote } from "./cards.ts";
import { htmlToText } from "./html-text.ts";

/** Most text one card adds to an answer. */
export const MAX_CARD_TEXT = 20_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "");
const objs = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const lines = (...parts: string[]): string => parts.filter(Boolean).join("\n");
const people = (v: unknown): string => (Array.isArray(v) ? v.map(str).filter(Boolean).join(", ") : "");

const listLine = (i: Obj): string => {
	const done = typeof i.done === "boolean" ? (i.done ? "[x] " : "[ ] ") : "";
	const more = [str(i.detail) || str(i.note), str(i.url)].filter(Boolean).join(" ");
	return `- ${done}${str(i.title)}${more ? `: ${more}` : ""}`;
};

function chartLines(d: Obj): string {
	const x = isObj(d.x) ? str(d.x.label) : "";
	const y = isObj(d.y) ? [str(d.y.label), str(d.y.unit)].filter(Boolean).join(", ") : "";
	const axes = [x && `x: ${x}`, y && `y: ${y}`].filter(Boolean).join("; ");
	return lines(axes, ...objs(d.series).map((s) => `- ${str(s.name)}: ${objs(s.points).map((p) => `${str(p.x)} = ${str(p.y)}`).join("; ")}`), str(d.notes));
}

function contents(kind: string, data: unknown): string {
	const d = isObj(data) ? data : {};
	const head = lines(str(d.title), str(d.subtitle));
	switch (kind) {
		case "list":
		case "links":
			return lines(head, ...objs(d.items).map(listLine));
		case "facts":
			return lines(head, ...objs(d.rows).map((r) => `- ${str(r.label)}: ${str(r.value)}`));
		case "chart":
			return lines(head, chartLines(d));
		case "email": {
			const [to, cc, subject] = [people(d.to), people(d.cc), str(d.subject)];
			return [lines(to && `To: ${to}`, cc && `Cc: ${cc}`, subject && `Subject: ${subject}`), str(d.body)].filter(Boolean).join("\n\n");
		}
		case "html":
			// A drawing's labels are its words; htmlToText leaves drawings out, as it should for a web page.
			return lines(head, htmlToText(str(d.html).replace(/<\/?svg\b[^>]*>/gi, "").replace(/<\/(text|title|desc)>/gi, "\n")));
		case "result":
		case "weather":
			return data === undefined || data === null ? "" : `\`\`\`yaml\n${clip(stringify(data, { lineWidth: 0 }).trim())}\n\`\`\``;
		case "image":
			return "(A picture. It was shown in that profile's own chat and is not included here.)";
		default:
			return "";
	}
}

function clip(text: string): string {
	return text.length <= MAX_CARD_TEXT ? text : `${text.slice(0, MAX_CARD_TEXT)}\n[… ${text.length - MAX_CARD_TEXT} more characters left out]`;
}

/** A card's caption, and under it what the card shows. */
export function cardText(card: { kind: string; caption: string; data?: unknown }): string {
	const body = contents(card.kind, card.data);
	// A result is cut inside its block, so the block still closes.
	return lines(cardNote(card.caption), card.kind === "result" || card.kind === "weather" ? body : clip(body));
}
