// Passwords, codes and other secrets a profile asks the owner to fill in (src/tools/secrets.ts, docs/API.md "Secret
// requests"): the request's shape and caps, checking what the owner filled in, and what the profile reads back. The
// request waits on the approvals broker (src/core/approvals.ts); this file holds no state. A value is never part of a
// message here: errors and notes name fields only.
import { redact } from "../log.ts";
import { siteName, siteOf } from "./profile-keys.ts";

/** One thing to fill in. `hidden`: typed out of sight and removed from what tools return; false for a username. */
export type SecretField = { name: string; label: string; hidden: boolean; placeholder?: string };
/**
 * What the values are for, which is all they can be used for: a site (filled in there for a while), or one command (run
 * once, with each value in the environment variable of its field's name). A site in the browser of one of the profile's
 * spaces is a kind of its own, so a client or gateway that does not know it declines instead of showing it as an ordinary
 * site: `notice` is what the owner has to know before filling it in, in our words.
 */
export type SecretUse =
	| { type: "site"; site: string; minutes: number }
	| { type: "space"; space: string; site: string; minutes: number; notice: string }
	| { type: "command"; command: string; machine: string; warning?: string };
export type SecretAsk = { caption: string; reason: string; fields: SecretField[]; use: SecretUse };
/** By field name. */
export type SecretValues = Record<string, string>;
export type SecretOutcome = { answered: true; values: SecretValues } | { answered: false; reason: "dismissed" | "replied" | "timeout" | "cancelled" };

export const REQUEST_SECRET = "request_secret";
export const RUN_WITH_SECRET = "run_with_secret";
export const MAX_FIELDS = 5;
export const MAX_COMMAND = 4000;
/** How long the values for a site can be used. */
export const KEEP_MINUTES = 30;
/** The profile's shell in a space runs as the same user as the browser, so what is typed there is not out of its reach. */
export const SPACE_NOTICE = "This profile controls the space and could read your password or reuse your login. Use a limited or temporary account when possible.";
const SPACE_ID = /^s-[0-9a-f]{4}$/;
const MAX_VALUE = 4096;
const MAX_CAPTION = 120;
const MAX_REASON = 500;
const MAX_LABEL = 100;
const MAX_PLACEHOLDER = 80;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
/** Characters that do not show, or change the order text shows in: the owner could not see what they approve. */
const UNSEEN = /[^\P{C}\n\t]/u;

/** A field's value in a tool call: the profile writes this, the gateway fills it in. */
export const PRIVATE_REF = /\{\{private:([A-Za-z_][A-Za-z0-9_]{0,39})\}\}/g;
export const privateRef = (name: string) => `{{private:${name}}}`;
/** The fields a text refers to. */
export const privateNames = (text: string): string[] => [...new Set([...text.matchAll(PRIVATE_REF)].map((m) => m[1]!))];

const cut = (s: string, max: number) => {
	const t = s.replace(/[\s\p{C}]+/gu, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** A request as a profile (or another machine) gave it, checked and capped; throws a plain error the model can act on. */
export function checkSecretAsk(ask: { caption: string; reason: string; fields: readonly { name: string; label: string; hidden?: boolean; placeholder?: string }[]; use: SecretUse }): SecretAsk {
	const caption = cut(ask.caption, MAX_CAPTION);
	if (!caption) throw new Error("Give a caption: one short line saying what this is for, like \"Sign in to GitHub\".");
	const reason = cut(ask.reason, MAX_REASON);
	if (!reason) throw new Error("Give a reason: what you will do with it.");
	if (ask.fields.length === 0) throw new Error("Ask for at least one field.");
	if (ask.fields.length > MAX_FIELDS) throw new Error(`Ask for at most ${MAX_FIELDS} fields at once.`);
	const names = new Set<string>();
	const fields = ask.fields.map((f): SecretField => {
		if (!FIELD_NAME.test(f.name)) throw new Error(`"${cut(f.name, 40)}" is not a field name: use letters, digits and _, starting with a letter, at most 40.`);
		if (names.has(f.name)) throw new Error(`Two fields are named "${f.name}"; give each its own name.`);
		names.add(f.name);
		const label = cut(f.label, MAX_LABEL);
		if (!label) throw new Error(`Field "${f.name}" needs a label the owner can read.`);
		const placeholder = f.placeholder ? cut(f.placeholder, MAX_PLACEHOLDER) : "";
		return { name: f.name, label, hidden: f.hidden !== false, ...(placeholder ? { placeholder } : {}) };
	});
	return { caption, reason, fields, use: checkUse(ask.use) };
}

/**
 * Whether the owner sees what the values are for exactly as it is. Clients get it with known secrets removed, and the owner
 * must not approve one command and run another.
 */
export const shownAsIs = (use: SecretUse): boolean => {
	const text = use.type === "command" ? use.command : use.site;
	return redact(text) === text;
};

function checkUse(use: SecretUse): SecretUse {
	const checked = checkedUse(use);
	if (!shownAsIs(checked)) throw new Error(`The ${checked.type === "command" ? "command" : "address"} has a password or key in it, which the owner would not see on the card. Ask for it as a field instead.`);
	return checked;
}

function checkedUse(use: SecretUse): SecretUse {
	if (use.type === "site" || use.type === "space") {
		const site = siteOf(use.site);
		if (!site) throw new Error(`"${cut(use.site, 200)}" is not a site. Give the address the values are for, like https://github.com.`);
		if (use.type === "site") return { type: "site", site, minutes: use.minutes };
		if (!SPACE_ID.test(use.space)) throw new Error(`"${cut(use.space, 40)}" is not a space's id.`);
		return { type: "space", space: use.space, site, minutes: use.minutes, notice: SPACE_NOTICE };
	}
	// Another machine's, newer than this one.
	if (use.type !== "command") throw new Error("This nHermes does not know what these values are for.");
	const command = use.command.trim();
	if (!command) throw new Error("Give the command to run.");
	if (command.length > MAX_COMMAND) throw new Error(`The command is ${command.length} characters; the owner has to read it, so keep it under ${MAX_COMMAND}. Put a long script in a file and run that.`);
	if (UNSEEN.test(command)) throw new Error("The command has characters that do not show, so the owner could not read what runs. Leave them out.");
	return { type: "command", command, machine: use.machine, ...(use.warning ? { warning: use.warning } : {}) };
}

/** What the owner filled in, checked against the fields: every one, as it was typed. The errors never quote a value. */
export function checkSecretValues(fields: readonly SecretField[], values: unknown): SecretValues {
	if (typeof values !== "object" || values === null || Array.isArray(values)) throw new Error("values must be an object of what was filled in, by field name.");
	const given = values as Record<string, unknown>;
	if (Object.keys(given).some((k) => !fields.some((f) => f.name === k))) throw new Error(`values has a field this request did not ask for (it asked for: ${fields.map((f) => f.name).join(", ")}).`);
	return Object.fromEntries(
		fields.map((f) => {
			const v = Object.hasOwn(given, f.name) ? given[f.name] : undefined;
			if (typeof v !== "string" || !v.trim()) throw new Error(`Fill in "${f.label}".`);
			if (v.length > MAX_VALUE) throw new Error(`"${f.label}" is longer than ${MAX_VALUE} characters.`);
			if (/[\r\n\0]/.test(v)) throw new Error(`"${f.label}" must be one line.`);
			return [f.name, v];
		}),
	);
}

/** What the profile reads when the owner filled in the values for a site. */
export function filledInText(ask: SecretAsk, site: string, minutes: number, space?: string): string {
	const how = `as the whole value of browser_type (value: "${privateRef(ask.fields[0]!.name)}"${space ? `, space: "${space}"` : ""})`;
	return [
		`The owner filled in ${ask.fields.map((f) => privateRef(f.name)).join(", ")}. You don't see the values; the gateway puts them in for you.`,
		space
			? `They work only in this chat, only on ${siteName(site)} in the browser of space ${space}, for ${minutes} minutes: ${how}.`
			: `They work only in this chat, only on ${siteName(site)}, for ${minutes} minutes: ${how}, or in the headers or body of an http_request.`,
	].join("\n");
}

/** What the profile reads when it got no values. */
export function notFilledInText(reason: Exclude<SecretOutcome, { answered: true }>["reason"], command: boolean): string {
	const ran = command ? " The command did not run." : "";
	if (reason === "dismissed") return `The owner declined to fill this in.${ran} Don't ask for it again or in another way; go on without it, or say what it holds up.`;
	if (reason === "replied") return `The owner wrote in the chat instead of filling this in; you get that message next.${ran} Finish this turn now, and ask again only if their message leaves it open. If they put the secret in the chat, don't repeat it.`;
	if (reason === "timeout") return `The owner didn't fill this in in time.${ran} Don't ask again now; go on without it, or say what it holds up.`;
	return `The request was withdrawn before the owner filled it in (the run was stopped).${ran}`;
}
