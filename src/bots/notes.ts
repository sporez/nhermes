// A bot's notes: how long they may be, when it may write them all again, and changing a few lines of them. A model takes
// most of a minute to write out thousands of characters, which the owner waits for in the chat and which was most of what
// bots spent, so all of them are written only in a background look, and only when there are none or they grew too long.
// The notes are plain text under four headings (src/bots/prompts.ts), a line per subject. An edit is applied whole or not at all.

/** Characters: the most they may be, from when a look is asked to clean them up, and what it is asked to bring them to. */
export const NOTES = { max: 8000, tooLong: 5000, aim: 3000 };
/** Whether a look may write all of its notes: none yet, or a clean-up is due. */
export const mayRewrite = (notes: string): boolean => !notes.trim() || notes.length > NOTES.tooLong;

export const NOTE_HEADINGS = ["WHAT THEY WANT", "WATCHING", "GOOD TO KNOW", "LEAVE ALONE"] as const;
export type NoteHeading = (typeof NOTE_HEADINGS)[number];
export type NotesEdit = {
	replace?: readonly { old: string; new: string }[];
	/** Text of a line each: the whole line goes. */
	remove?: readonly string[];
	add?: readonly { under: NoteHeading; line: string }[];
};

/** A heading at the start of a line, however it was marked up, alone or with text behind its colon. */
const HEADING = new RegExp(`^[#*\\s]*(${NOTE_HEADINGS.join("|")})(?:\\**:\\**|\\**\\s*$)`);

/** The same text at the same length with plain quotes, dashes and spaces: models quote “it’s” back as "it's". */
const plain = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[‐‑–—]/g, "-").replace(/[\u00a0\u202f]/g, " ");

/** Where the text stands in the notes: exactly once, or an error that says what to do. */
function locate(notes: string, text: string): { from: number; to: number } {
	const [all, wanted] = [plain(notes), plain(text.trim())];
	const shown = JSON.stringify(text.length > 80 ? `${text.slice(0, 79)}…` : text);
	if (!wanted) throw new Error("say which text of your notes you mean");
	const from = all.indexOf(wanted);
	if (from < 0) throw new Error(`${shown} is not in your notes; nothing was changed. Quote it as it stands there`);
	if (all.indexOf(wanted, from + 1) >= 0) throw new Error(`${shown} is in your notes more than once; nothing was changed. Quote more of it`);
	return { from, to: from + wanted.length };
}

/** Takes out the lines that hold the text; a heading that shares the line stays. */
function removeLine(notes: string, text: string): string {
	const { from, to } = locate(notes, text);
	const start = notes.lastIndexOf("\n", from - 1) + 1;
	const next = notes.indexOf("\n", to);
	const heading = HEADING.exec(notes.slice(start, next < 0 ? undefined : next))?.[0];
	return notes.slice(0, start) + (heading ? `${heading}${next < 0 ? "" : "\n"}` : "") + (next < 0 ? "" : notes.slice(next + 1));
}

/** Adds a line at the end of a heading's part, and the heading when it is not there yet. */
function addLine(notes: string, under: NoteHeading, line: string): string {
	const text = line.trim();
	if (!text) throw new Error("say what to add");
	const lines = notes.split("\n");
	const at = lines.findIndex((l) => HEADING.exec(l)?.[1] === under);
	if (at < 0) return `${notes.trimEnd()}\n\n${under}\n${text}`;
	let end = lines.findIndex((l, i) => i > at && HEADING.test(l));
	if (end < 0) end = lines.length;
	while (end > at + 1 && !lines[end - 1]!.trim()) end--;
	return lines.toSpliced(end, 0, text).join("\n");
}

export function editNotes(notes: string, edit: NotesEdit): string {
	if (!edit.replace?.length && !edit.remove?.length && !edit.add?.length) throw new Error("say what to replace, remove or add");
	let out = notes;
	for (const r of edit.replace ?? []) {
		const { from, to } = locate(out, r.old);
		out = out.slice(0, from) + r.new.trim() + out.slice(to);
	}
	for (const text of edit.remove ?? []) out = removeLine(out, text);
	for (const a of edit.add ?? []) out = addLine(out, a.under, a.line);
	return out.replace(/\n{3,}/g, "\n\n").trim();
}
