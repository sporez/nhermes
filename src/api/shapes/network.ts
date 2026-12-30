// Wire shape of this gateway's network of machines (docs/API.md "Network"). Built field by field so a pair
// secret can never be in it. Times leave as Unix milliseconds.
import type { Core } from "../../app.ts";
import { ms } from "../../core/job-shapes.ts";
import type { UpdateRun } from "../../federation/update-all.ts";
import { redact } from "../../log.ts";

/** An update of every machine, as a client shows it: what each is doing, in the order they are updated. */
export function updateAllJson(run: UpdateRun | null) {
	return {
		update: run && {
			id: run.id,
			state: run.state,
			startedAt: ms(run.startedAt),
			finishedAt: ms(run.finishedAt),
			machines: run.machines.map((m) => ({ id: m.id, name: m.name, self: m.self, state: m.state, detail: m.detail, from: m.from, to: m.to })),
		},
	};
}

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
	};
}
