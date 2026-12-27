// What a turn's answer says, for the places that tell the owner about it in words: notifications, a scheduled task's
// result, a chat's preview. A profile shows a card and then writes on, so the answer is not only its last message: it is
// everything it said and showed after its last step (a tool call, a question), with a card read as its caption.
import { cardNote } from "./cards.ts";

/** The part of a turn item this reads (core/turns.ts TurnItem, or one from another gateway). */
type Item = { type?: string; text?: string; caption?: string; kind?: string };

/** Cards that are a step of the work rather than something the profile shows with its answer. */
const STEPS: ReadonlySet<string> = new Set(["question", "opportunity", "handoff", "space"]);

export class AnswerText {
	private parts: string[] = [];
	private start = 0;
	private showed = false;
	/** What came before the last step, when it showed a card: the answer of a turn that then ended without a word. */
	private before: string[] = [];
	private readonly note: (caption: string) => string;

	/** `note`: how a card reads among the words; empty leaves it out, for a reader who gets the cards another way. */
	constructor(note: (caption: string) => string = cardNote) {
		this.note = note;
	}

	/** Takes a turn's finished items one by one, in order. */
	add(item: Item): void {
		if (item.type === "text") {
			// Some models send a blank part beside a tool call.
			if (item.text?.trim()) this.parts.push(item.text);
		} else if (item.type === "card") {
			// A question asked along the way is not part of the reply.
			if (item.caption && item.kind !== "question") {
				const note = this.note(item.caption);
				if (note) this.parts.push(note);
				this.showed = true;
			}
			if (STEPS.has(item.kind ?? "")) this.step();
		} else if (item.type === "tool" || item.type === "error") this.step();
	}

	/** Another message opened a new turn in the same run: the answer is to that one. */
	nextTurn(): void {
		this.step();
		this.before = [];
	}

	/** Everything said and shown, in order. */
	get all(): string {
		return this.parts.join("\n\n");
	}

	get answer(): string {
		const last = this.parts.slice(this.start);
		return (last.length ? last : this.before).join("\n\n");
	}

	private step(): void {
		if (this.showed) this.before = this.parts.slice(this.start);
		this.start = this.parts.length;
		this.showed = false;
	}
}
