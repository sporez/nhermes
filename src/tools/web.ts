// Web and HTTP tools. Credentials never pass through the model: a request names `{{secret:NAME}}` and
// the gateway substitutes the value of environment variable NAME if the profile or bot was given it and the request goes to
// a site the owner allowed it for (src/core/profile-keys.ts; the guard asks the owner first about a key or site that is new).
// A value the owner filled in for one site (`{{private:NAME}}`, src/tools/secrets.ts) is put in the same way, for that site only.
// Known secret values are scrubbed from what the tool returns.
import { Type } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Feature, LateServices } from "../app.ts";
import { requestKeys, SECRET_REF, siteName, siteOf } from "../core/profile-keys.ts";
import { cardableResult } from "../core/cards.ts";
import { PRIVATE_REF, privateNames } from "../core/secret-requests.ts";
import { htmlToText } from "../core/html-text.ts";
import { pageMeta } from "../core/page-meta.ts";
import { redact, registerSecret } from "../log.ts";
import { isOwnPanel, PANEL_REFUSED } from "./own-gateway.ts";

const MAX_BODY_BYTES = 5 * 1024 * 1024;

async function readLimited(res: Response, signal: AbortSignal): Promise<{ text: string; truncated: boolean }> {
	const reader = res.body?.getReader();
	if (!reader) return { text: "", truncated: false };
	const chunks: Uint8Array[] = [];
	let size = 0;
	let truncated = false;
	while (!signal.aborted) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > MAX_BODY_BYTES) {
			truncated = true;
			await reader.cancel();
			break;
		}
		chunks.push(value);
	}
	return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

type Outgoing = {
	url: string;
	method: string;
	headers: Record<string, string>;
	body?: string;
	/** Lower-case names of headers whose value carried a substituted secret. */
	secretHeaders: Set<string>;
	secretInUrl: boolean;
	secretInBody: boolean;
	signal: AbortSignal;
	ownPorts: () => number[];
};

const MAX_REDIRECTS = 20;
const BODY_HEADERS = ["content-type", "content-length", "content-encoding", "content-language", "content-location"];
const originOf = (url: string) => new URL(url).origin;

/**
 * fetch with redirects followed here, so each hop is checked against the gateway's own panel and a
 * redirect to another origin never takes a key along: headers that carried a secret (and Authorization,
 * Cookie, Proxy-Authorization, as fetch does) are dropped, and a 307/308 that would resend a key in the
 * body or URL is not followed.
 */
export async function fetchChecked(req: Outgoing): Promise<{ res: Response; note?: string }> {
	let { url, method, body } = req;
	let headers = { ...req.headers };
	let secretInUrl = req.secretInUrl;
	for (let hop = 0; ; hop++) {
		if (await isOwnPanel(url, req.ownPorts())) throw new Error(PANEL_REFUSED);
		const res = await fetch(url, { method, headers, body, signal: req.signal, redirect: "manual" });
		const location = res.headers.get("location");
		if (![301, 302, 303, 307, 308].includes(res.status) || !location) return { res };
		if (hop >= MAX_REDIRECTS) throw new Error("too many redirects");
		const next = new URL(location, url).toString();
		const keep = res.status === 307 || res.status === 308;
		const crossOrigin = originOf(next) !== originOf(url);
		if (crossOrigin && keep && (secretInUrl || (body !== undefined && req.secretInBody))) {
			return { res, note: `not following a redirect to ${originOf(next)} with a key in the request` };
		}
		await res.body?.cancel().catch(() => undefined);
		const toGet = res.status === 303 ? method !== "HEAD" : (res.status === 301 || res.status === 302) && method === "POST";
		if (toGet) {
			method = "GET";
			body = undefined;
			headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !BODY_HEADERS.includes(k.toLowerCase())));
		}
		if (crossOrigin) {
			headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !req.secretHeaders.has(k.toLowerCase()) && !["authorization", "cookie", "proxy-authorization"].includes(k.toLowerCase())));
		}
		secretInUrl = false;
		url = next;
	}
}

export function webFeature(late: LateServices): Feature {
	const allowedSecrets = (conversationId: number): Set<string> => {
		const profile = late.sessions().profileOf(conversationId);
		const names = profile?.config.secrets ?? [];
		for (const n of names) registerSecret(process.env[n]);
		return new Set(names);
	};
	const hasSecret = (value: string): boolean => new RegExp(SECRET_REF.source).test(value) || privateNames(value).length > 0;
	const substitute = (value: string, allowed: Set<string>): string =>
		value.replace(SECRET_REF, (_m, name: string) => {
			if (!allowed.has(name)) throw new Error(`secret ${name} is not available to you: the owner can give it to you in Keys`);
			const v = process.env[name];
			if (!v) throw new Error(`secret ${name} is not set on the gateway: the owner can add it in Keys`);
			return v;
		});

	const webFetch = defineTool({
		name: "web_fetch",
		description: "Fetch a web page or text resource over HTTP(S) and return it as readable text (HTML is converted). Use max_chars to limit length.",
		parameters: Type.Object({
			url: Type.String(),
			raw: Type.Optional(Type.Boolean({ description: "Return the body as-is instead of converting HTML to text" })),
			max_chars: Type.Optional(Type.Number()),
		}),
		replay: "safe",
		execute: async (args, api, ctx) => {
			const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(ctx.abortSignal ? [ctx.abortSignal] : [])]);
			const { res } = await fetchChecked({
				url: args.url,
				method: "GET",
				headers: { "user-agent": "nHermes/0.1 (+personal assistant)", accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" },
				secretHeaders: new Set(),
				secretInUrl: false,
				secretInBody: false,
				signal,
				ownPorts: late.ownPorts,
			});
			const { text, truncated } = await readLimited(res, signal);
			const type = res.headers.get("content-type") ?? "";
			const body = !args.raw && type.includes("html") ? htmlToText(text) : text;
			const limit = Math.min(args.max_chars ?? 20_000, 100_000);
			const out = body.length > limit ? `${body.slice(0, limit)}\n… [${body.length - limit} more characters]` : body;
			const url = res.url || args.url;
			const details = { url, status: res.status, ...(type.includes("html") ? pageMeta(text, url) : {}) };
			const kept = cardableResult(api.callId, "web_fetch", details, !res.ok);
			const note = `${res.status} ${res.statusText} ${res.url}\n\n${out}${truncated ? "\n[body over 5 MB, cut]" : ""}`;
			return {
				output: [{ type: "text", text: kept.line ? `${note}\n\n${kept.line}` : note }],
				isError: !res.ok,
				details: (kept.structured === undefined ? {} : { structured: kept.structured }) as never,
			};
		},
	});

	const httpRequest = defineTool({
		name: "http_request",
		description:
			"Make an HTTP request to an API (any method). Put credentials as {{secret:NAME}} in headers or body; the gateway fills " +
			"them in from its own configuration and never shows them. {{private:NAME}} is a value from request_secret, encoded for a JSON or form body as its content-type says. " +
			"Returns status, content type and body.",
		parameters: Type.Object({
			method: Type.String({ description: "GET, POST, PUT, PATCH, DELETE, …" }),
			url: Type.String(),
			headers: Type.Optional(Type.Record(Type.String(), Type.String())),
			body: Type.Optional(Type.String()),
			timeout_s: Type.Optional(Type.Number()),
		}),
		execute: async (args, api, ctx) => {
			const allowed = allowedSecrets(api.conversationId as number);
			if (privateNames(args.url).length > 0) throw new Error("a value from request_secret cannot go in the address, which sites and proxies log: put it in a header or the body");
			const chat = late.sessions().byConversation(api.conversationId as number);
			const site = siteOf(substitute(args.url, allowed));
			// Keys first: a value the owner filled in is put in as it is, never read for references.
			const fill = (value: string, encode: (v: string) => string = (v) => v): string =>
				substitute(value, allowed).replace(PRIVATE_REF, (_m, name: string) => encode(late.privateValues().value(chat?.id ?? "", name, site)));
			const headers: Record<string, string> = {};
			const secretHeaders = new Set<string>();
			for (const [k, v] of Object.entries(args.headers ?? {})) {
				headers[k] = fill(v);
				if (hasSecret(v)) secretHeaders.add(k.toLowerCase());
			}
			const url = substitute(args.url, allowed);
			// Checked on the address as it is sent, whatever was asked before: a key never goes to a site it is not allowed for.
			const astray = site ? requestKeys(args).filter((k) => !late.profileKeys().sites(k).includes(site)) : [];
			if (site && astray.length > 0) throw new Error(`the owner has not allowed ${astray.join(", ")} to be sent to ${siteName(site)}`);
			const type = Object.entries(headers).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "";
			const encode = /json/i.test(type) ? (v: string) => JSON.stringify(v).slice(1, -1) : /x-www-form-urlencoded/i.test(type) ? encodeURIComponent : undefined;
			const timeout = Math.min(Math.max(args.timeout_s ?? 30, 1), 300) * 1000;
			const signal = AbortSignal.any([AbortSignal.timeout(timeout), ...(ctx.abortSignal ? [ctx.abortSignal] : [])]);
			const { res, note } = await fetchChecked({
				url,
				method: args.method.toUpperCase(),
				headers,
				body: args.body === undefined ? undefined : fill(args.body, encode),
				secretHeaders,
				secretInUrl: hasSecret(args.url),
				secretInBody: args.body !== undefined && hasSecret(args.body),
				signal,
				ownPorts: late.ownPorts,
			});
			const { text, truncated } = await readLimited(res, signal);
			const out = text.length > 50_000 ? `${text.slice(0, 50_000)}\n… [${text.length - 50_000} more characters]` : text;
			return {
				output: [{ type: "text", text: redact(`${res.status} ${res.statusText}\ncontent-type: ${res.headers.get("content-type") ?? ""}\n\n${out}${truncated ? "\n[body over 5 MB, cut]" : ""}${note ? `\n[${note}]` : ""}`) }],
				isError: res.status >= 400,
			};
		},
	});

	return { groups: new Map([["web", [webFetch, httpRequest] as ToolRegistration[]]]) };
}
