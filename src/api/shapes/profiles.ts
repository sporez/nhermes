// Wire shapes of the profile settings resources (docs/API.md "Profile settings"): a profile's editor data, tool groups and
// MCP servers, from this gateway or from a member's /federation/manage answers (the same data, in the same
// shape). Times leave as Unix milliseconds. No key value is in any of them: MCP headers show their
// `{{secret:NAME}}` references, never the keys.
import type { Core } from "../../app.ts";
import { GROUP_LABELS } from "../../tools/index.ts";
import type { mcpDetail, mcpServerView, sharedServerView } from "../../mcp/manage.ts";
import type { editorView } from "../../panel/views.ts";

type Editor = Awaited<ReturnType<typeof editorView>>;
export type EditorEntry = Editor["profiles"][number];

const ms = (seconds: number | null | undefined): number | null => (seconds ? Math.round(seconds * 1000) : null);

/** What an editor needs for one profile: its settings, what they come to, and the choices it picks from. */
export function settingsJson(profileId: string, entry: EditorEntry, choices: Pick<Editor, "models" | "fastModels" | "toolGroups" | "spaces"> & Partial<Pick<Editor, "keys">>, editableKeys: string[]) {
	const { instructionsFrom, ...effective } = entry.effective;
	const { peer: _peer, ...rest } = effective;
	return {
		profileId,
		config: entry.config,
		effective: { ...rest, instructionsFrom },
		editableKeys,
		// A member's choices have no keys: its profiles get keys in its own settings.
		choices: { models: choices.models, fastModels: choices.fastModels, toolGroups: choices.toolGroups, spaces: choices.spaces, ...(choices.keys ? { keys: choices.keys } : {}) },
	};
}

/** What a new profile's editor picks from on one machine, and what the profile gets for what it leaves out. */
export function choicesJson(node: string, machines: { name: string; self: boolean; online: boolean }[], view: Pick<Editor, "models" | "fastModels" | "toolGroups" | "spaces" | "defaults">, editableKeys: string[]) {
	return { node, machines, models: view.models, fastModels: view.fastModels, toolGroups: view.toolGroups, spaces: view.spaces, defaults: view.defaults, editableKeys };
}

export function toolGroupsJson(core: Core) {
	return [...core.toolGroups.entries()].map(([name, tools]) => ({
		name,
		label: GROUP_LABELS[name]?.label ?? (name.startsWith("mcp:") ? `MCP: ${name.slice(4)}` : name),
		description: GROUP_LABELS[name]?.description ?? (name.startsWith("mcp:") ? (core.config.mcp.servers.find((s) => `mcp:${s.name}` === name)?.description ?? core.mcpRoster.list().find((e) => `mcp:${e.localName}` === name)?.view.description ?? "Tools of an MCP server") : ""),
		tools: tools.map((t) => t.name),
	}));
}

type ServerView = ReturnType<typeof mcpServerView>;
type ServerDetail = ReturnType<typeof mcpDetail>;
type SharedView = ReturnType<typeof sharedServerView>;

/** An MCP server as the client API shows it. `profiles` is the names of the machine's profiles that have it. */
export function mcpJson(v: ServerView | ServerDetail | SharedView, profileName?: string) {
	const { profiles, status, ...rest } = v;
	const base = {
		...rest,
		...("auth" in rest && rest.auth ? { auth: { ...rest.auth, ...(rest.auth.expiresAt !== undefined ? { expiresAt: ms(rest.auth.expiresAt) } : {}) } } : {}),
		profileIds: profiles,
		status: { ...status, since: ms(status.since), lastConnectedAt: ms(status.lastConnectedAt), offlineSince: ms(status.offlineSince), nextAttemptAt: ms(status.nextAttemptAt), discoveredAt: ms(status.discoveredAt) },
		...(profileName === undefined ? {} : { enabledForProfile: profiles.includes(profileName) }),
	};
	if (!("changes" in base)) return base;
	return { ...base, changes: (base.changes as { at: number }[]).map((c) => ({ ...c, at: Math.round(c.at * 1000) })) };
}
