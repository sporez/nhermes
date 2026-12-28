// The network's profiles. Each member publishes its shareable profiles (local, audience "network"); every member
// fetches the others' lists on a timer and after membership changes, and keeps the last known list so an
// offline member's profiles stay listed as unreachable. Remote profiles appear locally as `<profile>-<node>`.
import { THINKING_LEVELS, type ThinkingLevel } from "../config.ts";
import { logger } from "../log.ts";
import type { AppDb } from "../store/db.ts";
import type { Profile } from "../core/profiles.ts";
import type { Members } from "./members.ts";

const log = logger("roster");

/** A profile's name as a member publishes it. */
export const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;

export type RemoteProfile = { nodeId: string; node: string; profile: string; displayName: string; description: string; model: string; thinking?: ThinkingLevel; fast: boolean; reachable: boolean };

type Published = { name: string; display_name: string; description: string; model: string; thinking: string; fast?: boolean };

/** Text from another machine that ends up in prompts: one line, printable, bounded. */
export function clean(text: unknown, max: number): string {
	return String(text ?? "")
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);
}

/** A reasoning level another machine named, if it is one. */
export function thinkingLevel(value: unknown): ThinkingLevel | undefined {
	return THINKING_LEVELS.find((l) => l === value);
}

/** The local profiles other members may use. */
export function shareable(profiles: readonly Profile[]): Profile[] {
	return profiles.filter((b) => b.audience === "network" && !b.isPeer);
}

export function publish(profiles: readonly Profile[]): { profiles: Published[] } {
	return { profiles: shareable(profiles).map((b) => ({ name: b.name, display_name: b.displayName, description: b.description, model: `${b.model.provider}/${b.model.modelId}`, thinking: b.thinking, fast: b.fast })) };
}

export class Roster {
	private readonly db: AppDb;
	private readonly members: Members;
	private syncing: Promise<void> | undefined;
	private readonly alongside: (() => Promise<void>)[] = [];

	constructor(db: AppDb, members: Members) {
		this.db = db;
		this.members = members;
	}

	/** Something else fetched from every member in the same rounds (the MCP servers they share, src/federation/mcp-roster.ts). */
	also(fetch: () => Promise<void>): void {
		this.alongside.push(fetch);
	}

	list(): RemoteProfile[] {
		const members = new Map(this.members.list().map((m) => [m.node_id, m]));
		return this.db
			.all<{ node_id: string; profile: string; display_name: string; description: string; model: string; thinking: string; fast: number }>("SELECT * FROM remote_profiles ORDER BY node_id, profile")
			.flatMap((r) => {
				const m = members.get(r.node_id);
				if (!m) return [];
				return [{ nodeId: r.node_id, node: m.name, profile: r.profile, displayName: r.display_name, description: r.description, model: r.model, thinking: thinkingLevel(r.thinking), fast: r.fast === 1, reachable: m.reachable }];
			});
	}

	/** Fetches every member's list (one round at a time). A member that does not answer keeps its last list. */
	sync(): Promise<void> {
		const round = (this.syncing ?? Promise.resolve()).then(() => this.fetchAll());
		this.syncing = round;
		return round;
	}

	private async fetchAll(): Promise<void> {
		this.db.run("DELETE FROM remote_profiles WHERE node_id NOT IN (SELECT node_id FROM members)");
		await Promise.allSettled([...this.members.list().map((view) => this.fetchOne(view.node_id)), ...this.alongside.map((f) => f())]);
	}

	private async fetchOne(nodeId: string): Promise<void> {
		const m = this.members.get(nodeId);
		if (!m) return;
		try {
			const r = await this.members.call<{ profiles?: Published[] }>(m, "/federation/roster", undefined, "GET");
			const rows = (r.profiles ?? []).filter((b) => typeof b.name === "string" && PROFILE_NAME.test(b.name)).slice(0, 100);
			this.db.tx(() => {
				this.db.run("DELETE FROM remote_profiles WHERE node_id = ?", m.node_id);
				for (const b of rows) {
					this.db.run(
						"INSERT INTO remote_profiles (node_id, profile, display_name, description, model, thinking, fast, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
						m.node_id,
						b.name,
						clean(b.display_name, 60) || b.name,
						clean(b.description, 300),
						clean(b.model, 120),
						thinkingLevel(b.thinking) ?? "",
						b.fast === true ? 1 : 0,
						Date.now() / 1000,
					);
				}
			});
		} catch (error) {
			log.debug("roster not fetched", { member: m.name, error: error instanceof Error ? error.message : String(error) });
		}
	}
}
