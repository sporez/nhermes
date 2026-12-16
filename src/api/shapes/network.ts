// Wire shape of this gateway's network of machines (docs/API.md "Network"). Built field by field so a pair
// secret can never be in it. Times leave as Unix milliseconds.
import type { Core } from "../../app.ts";
import { ms } from "../../core/job-shapes.ts";
import { redact } from "../../log.ts";

export function networkJson(core: Core) {
	const m = core.members;
	return {
		self: m.self(),
		federationPort: m.pskPort(),
		members: m.list().map((x) => ({
			id: x.node_id,
			name: x.name,
			url: x.url,
			federationPort: x.psk_port,
			joinedAt: ms(x.joined_at),
			lastSeenAt: ms(x.last_seen),
			reachable: x.reachable,
			encrypted: x.encrypted,
			lastError: x.last_error === null ? null : redact(x.last_error),
		})),
		managed: m.managed(),
		// For apps from before the single switch: each of the three it replaced.
		acceptKeys: m.managed(),
		acceptBotEdits: m.managed(),
		acceptLogins: m.managed(),
	};
}
