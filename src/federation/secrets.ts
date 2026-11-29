// Setting a key on other members over the member link (their /federation/secrets, src/federation/routes.ts),
// for the panel and the client API. Each member answers for itself: it may not accept keys, or be off. A
// value goes out; it is never answered back.
import type { Core } from "../app.ts";
import { SecretError } from "../core/secrets.ts";
import { logger, redact, registerSecret } from "../log.ts";
import { manageCall } from "./manage-client.ts";

const log = logger("secrets");

export type KeySent = { name: string; ok: boolean; error?: string };

const ownToken = "each machine keeps its own gateway token";

/** Sets `name` to `value` on each of the members `to` names. */
export function sendKey(core: Core, name: string, value: string, to: readonly string[]): Promise<KeySent[]> {
	if (to.length > 0 && name === core.config.tokenEnv) throw new SecretError(400, ownToken);
	return Promise.all(
		[...new Set(to)].map(async (member) => {
			const m = core.members.byName(member);
			if (!m) return { name: member, ok: false, error: "not a member" };
			try {
				await core.members.call(m, "/federation/secrets", { name, value });
				return { name: member, ok: true };
			} catch (error) {
				return { name: member, ok: false, error: redact(error instanceof Error ? error.message : String(error)) };
			}
		}),
	);
}

/** Sets `name` to `value` on the member `node` and nowhere else. Its refusal, or a lost link, is thrown. */
export async function setKeyOn(core: Core, node: string, name: string, value: string): Promise<{ restartNeeded: boolean }> {
	registerSecret(value);
	const { restartNeeded } = await manageCall<{ restartNeeded: boolean }>(core, node, "POST", "/federation/secrets", { name, value });
	log.info("key set on a member", { name, node });
	return { restartNeeded };
}

/** Sends a key this gateway already has; the value is read here and goes nowhere else. */
export async function sendSavedKey(core: Core, name: string, to: readonly string[]): Promise<KeySent[]> {
	if (to.length === 0) throw new SecretError(400, "pick at least one machine");
	if (name === core.config.tokenEnv) throw new SecretError(400, ownToken);
	const value = (await core.secrets.list()).some((s) => s.name === name && s.set) ? process.env[name] : undefined;
	if (!value) throw new SecretError(404, `${name} is not set`);
	const sent = await sendKey(core, name, value, to);
	log.info("key sent to members", { name, to: sent.filter((m) => m.ok).map((m) => m.name) });
	return sent;
}
