// Wire shape of one thing a profile or a bot remembers (docs/API.md "Memory"). Times leave as Unix milliseconds, and a
// known key a profile wrote down is redacted like it is in a transcript.
import { ms } from "../../core/job-shapes.ts";
import { redact } from "../../log.ts";
import type { MemoryItem } from "../../memory/memory.ts";

/** `botName`: the name of the bot with an id, while there is one. */
export function memoryJson(m: MemoryItem, botName: (id: string) => string | undefined) {
	return {
		id: m.id,
		owner: m.owner,
		kind: m.kind,
		title: redact(m.title),
		body: redact(m.body),
		tags: m.tags.split(" ").filter(Boolean),
		source: m.source,
		pinned: m.pinned === 1,
		bot: m.bot_id ? { id: m.bot_id, name: botName(m.bot_id) ?? null } : null,
		createdAt: ms(m.created_at),
		updatedAt: ms(m.updated_at),
	};
}
