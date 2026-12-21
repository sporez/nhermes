// Wire shape of one thing a profile remembers (docs/API.md "Memory"). Times leave as Unix milliseconds, and a
// known key a profile wrote down is redacted like it is in a transcript.
import { ms } from "../../core/job-shapes.ts";
import { redact } from "../../log.ts";
import type { MemoryItem } from "../../memory/memory.ts";

export function memoryJson(m: MemoryItem) {
	return {
		id: m.id,
		owner: m.owner,
		kind: m.kind,
		title: redact(m.title),
		body: redact(m.body),
		tags: m.tags.split(" ").filter(Boolean),
		source: m.source,
		pinned: m.pinned === 1,
		createdAt: ms(m.created_at),
		updatedAt: ms(m.updated_at),
	};
}
