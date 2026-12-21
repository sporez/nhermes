// What a new profile's config entry is made of: the name rule, and a copy of another profile's settings. Used by the
// client API's profiles.create.
import type { ProfileConfig } from "../config.ts";
import type { Profile } from "./profiles.ts";

export const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const PROFILE_NAME_RULE = "use lowercase letters, digits and dashes, starting with a letter or digit (max 41 characters)";

/** A copy of `from`'s settings and instructions under a new name: not its name, default flag, display name, workspace or SOUL file. */
export function cloneEntry(from: Profile, name: string): ProfileConfig {
	const { name: _n, default: _d, displayName: _dn, workspace: _w, soulFile: _s, ...rest } = from.config;
	return { ...rest, name, instructions: from.instructions };
}
