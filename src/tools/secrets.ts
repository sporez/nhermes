// Tools with which a profile gets a password, code or key from the owner without seeing it (docs/API.md "Secret requests").
// The owner fills it in on a card in the app; the value goes to the gateway and never into the chat, a tool's arguments or
// its result. What it is for is part of the request, shown on the card and enforced here:
// - request_secret: a site. The values are kept in memory (src/core/private-values.ts), and browser_type and http_request put
//   them in, only on that site. For the browser in one of the profile's spaces, the card names the space and says that the
//   profile controls it: there the values are kept from the model, but not out of the profile's reach.
// - run_with_secret: one command, shown whole on the card. It runs once, as soon as the owner filled the card in, with the
//   values in its environment; they are kept nowhere, and are removed from its output. The card is also the command's
//   approval (src/agent/extensions.ts). A command can still do anything with what it is given: the owner reads it first.
// Both ask again after a restart, except for a command that had started: whether it finished is unknown.
import { sanitizeOutput } from "@earendil-works/chord/output";
import { Type } from "typebox";
import { defineTool, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { Feature, LateServices } from "../app.ts";
import { classifyCall } from "../core/classify.ts";
import { withoutValues } from "../core/private-values.ts";
import { checkSecretAsk, filledInText, MAX_FIELDS, notFilledInText, REQUEST_SECRET, RUN_WITH_SECRET, type SecretAsk, type SecretOutcome, SPACE_NOTICE } from "../core/secret-requests.ts";
import { HostEnvs } from "../remote/hosts.ts";
import { type AskDeps, askingFrom } from "./ask.ts";

export type SecretsDeps = AskDeps & { /** This machine's name in the network. */ machine: () => string };

const DEFAULT_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 600;
/** The end of a command's output that is kept while it runs, and what the profile gets of it. */
const KEEP_OUTPUT = 1024 * 1024;
const MAX_OUTPUT = 30_000;

/** What became of the request, for clients (docs/API.md "Secret requests"); the profile reads the text. */
type Result = { answered: true } | { answered: false; reason: string; ran?: false } | { answered: true; ran: true; exitCode: number | null };
const result = (structured: Result) => ({ structured }) as never;

export function secretsFeature(late: LateServices, deps: SecretsDeps): Feature {
	const field = (name: string, hidden: string) =>
		Type.Object({
			name: Type.String({ description: name }),
			label: Type.String({ description: "What the owner reads above the field, for example \"Password\"" }),
			hidden: Type.Optional(Type.Boolean({ description: hidden })),
			placeholder: Type.Optional(Type.String({ description: "What the value looks like, for example \"6 digits\"" })),
		});
	const caption = Type.String({ description: "One short line, for example \"Sign in to GitHub\"" });
	const reason = Type.String({ description: "What you will do with it, one or two sentences" });
	const HIDDEN = "Leave out for a secret. false for something that is not one, like a username: it shows while the owner types it, and pages may show it to you";

	const request = async (ask: SecretAsk, api: ToolExecutionApi, ctx: Context, tool: string): Promise<{ sessionId: string; outcome: SecretOutcome }> => {
		const from = askingFrom(late, deps, api);
		const outcome = await deps.approvals().secret({ ...ask, ...from.request, toolName: tool, description: from.describe(ask.caption) }, ctx.abortSignal ?? new AbortController().signal);
		return { sessionId: from.row.id, outcome };
	};

	const requestSecret = defineTool({
		name: REQUEST_SECRET,
		description:
			"Ask the owner for a password, one-time code or other secret you need on a website, on a private card in the app. You never see the values: " +
			"you get {{private:NAME}} for each field, which browser_type and http_request fill in, only on the site you name (for the browser in a space, give space). " +
			"Use this whenever a site needs a login only the owner has; never ask for a secret in the chat or with `ask`. " +
			"Open the page that needs it first, then ask for everything it needs at once (a username is a field with hidden: false). " +
			"For a one-time code, get to the page that asks for it first: codes expire. " +
			"An API key you will need again belongs in Keys instead: ask the owner to add it there. If the owner declines, don't ask again.",
		parameters: Type.Object({
			caption,
			reason,
			space: Type.Optional(Type.String({ description: "The space id from space_open, when the page is in that space's browser. The values then work only there" })),
			site: Type.String({ description: "Address of the page the field is on, for example https://github.com/login. Its scheme, host and port are what counts; for a sign-in form in a frame, the frame's own address" }),
			fields: Type.Array(field("Short name, like password; you use the value as {{private:password}}", HIDDEN), { description: `1 to ${MAX_FIELDS} fields` }),
		}),
		replay: "safe",
		execute: async (args, api, ctx) => {
			const values = late.privateValues();
			const space = args.space || undefined;
			const profile = late.sessions().profileOf(api.conversationId as number);
			if (!profile) throw new Error("this conversation has no profile");
			const open = () => space === undefined || late.spaces().list(profile.name).some((s) => s.id === space);
			if (!open()) throw new Error(`You have no open space ${space}. Open one with space_open first.`);
			if (space === undefined && !profile.toolGroups.some((g) => g === "browser" || g === "web")) throw new Error("This profile can only use a password in the browser of a space: give space: \"<id>\".");
			const ask = checkSecretAsk({ caption: args.caption, reason: args.reason, fields: args.fields, use: { site: args.site, minutes: values.minutes, ...(space ? { type: "space", space, notice: SPACE_NOTICE } : { type: "site" }) } });
			const waiting = () => request(ask, api, ctx, REQUEST_SECRET);
			// In use while the card waits, or it could be deleted as idle before the owner gets to it.
			const { sessionId, outcome } = await (space ? late.spaces().use(profile.name, space, waiting) : waiting());
			if (!outcome.answered) return { output: [{ type: "text", text: notFilledInText(outcome.reason, false) }], details: result({ answered: false, reason: outcome.reason }) };
			if (!open()) throw new Error(`The owner filled it in, but space ${space} has been closed since, so it was forgotten. Open a new space and ask again only if you still need it.`);
			const site = ask.use.type === "command" ? "" : ask.use.site;
			values.keep(sessionId, profile.name, { site, space }, ask.fields, outcome.values);
			return { output: [{ type: "text", text: filledInText(ask, site, values.minutes, space) }], details: result({ answered: true }) };
		},
	});

	const runWithSecret = defineTool({
		name: RUN_WITH_SECRET,
		description:
			"Run one shell command that needs a password, token or code only the owner has (sudo, a CLI login, a deploy key). The owner sees the exact command " +
			"on a private card and fills in the values; it then runs once, like bash, with each value in the environment variable named by its field, and you get its output with the values removed. " +
			"You never see them. Never ask for a secret in the chat or with `ask`, and never print, save or encode one. " +
			"Keep the command short and readable, with nothing in it that does not need the secret: " +
			"`printf '%s\\n' \"$SUDO_PASSWORD\" | sudo -S systemctl restart nginx`, `TOKEN=\"$TOKEN\" ./deploy.sh`. " +
			"The card is also the command's approval. Each call asks again. If the owner declines, don't ask again.",
		parameters: Type.Object({
			caption,
			reason,
			command: Type.String({ description: "The command, reading each value as \"$NAME\"" }),
			fields: Type.Array(field("Name of the environment variable, like SUDO_PASSWORD", HIDDEN), { description: `1 to ${MAX_FIELDS} fields` }),
			timeout_s: Type.Optional(Type.Number({ description: `How long the command may run, default ${DEFAULT_TIMEOUT_S}, at most ${MAX_TIMEOUT_S}` })),
		}),
		replay: "safe",
		execute: async (args, api, ctx) => {
			if (await api.memo<boolean>("started", ctx)) throw new Error("nHermes restarted while this command was running, so it may or may not have finished. Check before you run it again.");
			const env = api.env;
			if (!env) throw new Error("this profile has nowhere to run commands");
			const profile = late.sessions().profileOf(api.conversationId as number);
			const machine = profile && HostEnvs.isRemote(profile) ? (profile.config.host?.ssh.host ?? "its host") : deps.machine();
			const judged = classifyCall(RUN_WITH_SECRET, args);
			const ask = checkSecretAsk({
				caption: args.caption,
				reason: args.reason,
				fields: args.fields,
				use: { type: "command", command: args.command, machine, ...(judged.kind === "owner" ? { warning: judged.reasons.join("; ") } : {}) },
			});
			const { outcome } = await request(ask, api, ctx, RUN_WITH_SECRET);
			if (!outcome.answered) return { output: [{ type: "text", text: notFilledInText(outcome.reason, true) }], details: result({ answered: false, reason: outcome.reason, ran: false }) };
			await api.memo("started", true, ctx);
			const hidden = ask.fields.filter((f) => f.hidden).map((f) => ({ name: f.name, value: outcome.values[f.name]! }));
			const timeout = Math.min(Math.max(args.timeout_s ?? DEFAULT_TIMEOUT_S, 1), MAX_TIMEOUT_S);
			let out = "";
			// No spill file and no live output: both would hold the values before they are removed.
			const r = await env.exec(
				ask.use.type === "command" ? ask.use.command : "",
				{
					cwd: env.cwd,
					env: outcome.values,
					inheritEnv: true,
					timeout,
					onOutput: (text) => {
						out += text;
						if (out.length > 2 * KEEP_OUTPUT) out = out.slice(-KEEP_OUTPUT);
					},
				},
				ctx,
			);
			// Removed before the output is shortened, so a value cut in two is not missed.
			const clean = withoutValues(sanitizeOutput(out), hidden);
			const shown = clean.length > MAX_OUTPUT ? `[earlier output left out]\n${clean.slice(-MAX_OUTPUT)}` : clean;
			const text = (note: string) => [{ type: "text" as const, text: [shown.trimEnd(), note].filter(Boolean).join("\n\n") }];
			if (!r.ok) {
				ctx.abortSignal?.throwIfAborted();
				const why = r.error.code === "timeout" ? `The command was stopped after ${timeout} seconds.` : withoutValues(`The command failed: ${r.error.message}`, hidden);
				return { output: text(why), isError: true, details: result({ answered: true, ran: true, exitCode: null }) };
			}
			return { output: text(r.value.exitCode === 0 ? (shown.trim() ? "" : "(no output)") : `Command exited with code ${r.value.exitCode}`), isError: r.value.exitCode !== 0, details: result({ answered: true, ran: true, exitCode: r.value.exitCode }) };
		},
	});

	const site = [requestSecret as ToolRegistration];
	return { groups: new Map([["web", site], ["browser", site], ["spaces", site], ["shell", [runWithSecret as ToolRegistration]]]) };
}
