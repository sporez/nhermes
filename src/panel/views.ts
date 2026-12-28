// What the profile editor shows about this gateway's own profiles, for its own panel and for a member's panel
// (through /federation/manage): the editor data, the models it may pick from, a profile's skills and its
// system prompt in parts.
import { configView } from "../admin.ts";
import { builtInGroundRules, personaParts, personaText } from "../agent/extensions.ts";
import type { Core } from "../app.ts";
import { hasFast } from "../models/fast.ts";
import { type Profile, DEFAULT_TOOL_GROUPS } from "../core/profiles.ts";

/** Profiles this gateway owns and edits: not members' profiles, not `peer:` entries. */
export function ownProfiles(c: Core): Profile[] {
	return c.profiles.list().filter((b) => !b.remote && !b.isPeer);
}

/** Hidden providers stay out except for models in use by a profile, chat titles, suggested replies or the gateway default. */
export async function modelChoices(c: Core): Promise<{ models: string[]; fastModels: string[]; providers: { name: string; models: number; shown: boolean }[] }> {
	const all = await c.models.getAvailable();
	const hidden = new Set(c.config.modelLists.hide);
	const inUse = new Set([c.config.defaults.model, ...c.profiles.list().filter((b) => !b.remote).map((b) => `${b.model.provider}/${b.model.modelId}`)]);
	for (const job of [c.config.chatTitles, c.config.replySuggestions]) if (job.model) inUse.add(job.model);
	const models = all.map((m) => `${m.provider}/${m.id}`).filter((m) => !hidden.has(m.slice(0, m.indexOf("/"))) || inUse.has(m));
	const fastModels = all.filter(hasFast).map((m) => `${m.provider}/${m.id}`).filter((m) => models.includes(m));
	const providers = [...new Set(all.map((m) => m.provider))].sort().map((name) => ({ name, models: all.filter((m) => m.provider === name).length, shown: !hidden.has(name) }));
	return { models, fastModels, providers };
}

/** Everything the profile editor needs for this gateway's profiles. */
export async function editorView(c: Core) {
	const view = configView(c);
	const own = new Set(ownProfiles(c).map((b) => b.name));
	const { models, fastModels } = await modelChoices(c);
	return {
		toolGroups: view.toolGroups,
		models,
		/** Those of `models` that have fast mode. */
		fastModels,
		profiles: view.profiles.filter((b) => own.has(b.name)),
		spaces: [...new Set(c.config.profiles.flatMap((b) => b.sharedMemory ?? []))].sort(),
		/** The keys in Keys a profile can be given for its web requests (its `secrets:` list); never a value. */
		keys: (await c.secrets.list()).filter((k) => k.forProfiles).map((k) => ({ name: k.name, set: k.set, description: k.description })),
		/** What a new profile gets for the settings it leaves out. */
		defaults: { model: c.config.defaults.model, thinking: c.config.defaults.thinking, approvals: c.config.defaults.approvals, tools: DEFAULT_TOOL_GROUPS, recentChats: 5 },
	};
}

/** Skills a profile could use (its own and the global ones), each switched on or off for it. */
export function skillsView(c: Core, profile: Profile) {
	const usage = c.skills.usage(profile.name);
	return {
		toolGroupOn: profile.toolGroups.includes("skills"),
		allGlobal: profile.globalSkills.includes("*"),
		skills: c.skills.catalog(profile).map((s) => ({ name: s.name, description: s.description, source: s.source, active: s.active, usage: usage.get(s.name) ?? 0 })),
	};
}

/**
 * The profile's system prompt as a new chat gets it: the editable parts (its instructions; the ground rules,
 * shared by all profiles) and the generated ones. Tool descriptions are added by the engine.
 */
export async function promptView(c: Core, profile: Profile) {
	const p = await personaParts(c.deps, profile, "");
	return {
		...p,
		addedRules: c.config.addedRules ?? null,
		builtInGroundRules: builtInGroundRules(c.config),
		tools: profile.toolGroups,
		full: await personaText(c.deps, profile, ""),
	};
}
