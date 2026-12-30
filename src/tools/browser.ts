// Browser tools. The model reads pages through Playwright's AI accessibility snapshot, whose element
// refs ([ref=e12]) it passes back to act on; every action returns the page's new snapshot. Screenshots
// come back as images and are kept only under data/browser/<profile>/shots.
// With `space` a tool uses the Chromium inside one of the profile's spaces instead (src/spaces/browser.ts), so the `spaces`
// group has them too; a profile without the `browser` group is refused its own browser, here. While the owner has taken
// control of a space, its browser is out of the profile's reach, to look at as well: they may be signing in.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Locator, Page } from "playwright-core";
import type { Feature, LateServices } from "../app.ts";
import type { BrowserSession, Browsers } from "../computer/browser.ts";
import { pictureLine } from "../core/cards.ts";
import { gatewayFilesPattern } from "../core/policy.ts";
import { siteOf } from "../core/profile-keys.ts";
import { ownerHasControl } from "../spaces/spaces.ts";
import { privateNames, privateRef } from "../core/secret-requests.ts";
import { FILE_REFUSED, isGatewayFileUrl, isOwnPanel, maybePanelUrl, PANEL_REFUSED } from "./own-gateway.ts";

const SNAPSHOT_LIMIT = 15_000;

type Output = { output: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[]; isError?: boolean };

export async function describePage(page: Page, limit = SNAPSHOT_LIMIT): Promise<string> {
	const title = await page.title().catch(() => "");
	let snap = await page.ariaSnapshot({ mode: "ai", timeout: 10_000 }).catch((e: Error) => `(no snapshot: ${e.message})`);
	if (snap.length > limit) snap = `${snap.slice(0, limit)}\n… [snapshot cut at ${limit} characters; scroll or use browser_snapshot with a larger max_chars]`;
	return `URL: ${page.url()}\nTitle: ${title}\n\n${snap}`;
}

function target(page: Page, args: { ref?: string; selector?: string; text?: string }): Locator {
	if (args.ref) return page.locator(`aria-ref=${args.ref.replace(/^\[?ref=|\]$/g, "")}`);
	if (args.selector) return page.locator(args.selector).first();
	if (args.text) return page.getByText(args.text, { exact: false }).first();
	throw new Error("give ref (from a snapshot), selector, or text");
}

/** Types a value the owner filled in into an element, if the frame it is in is the site it was filled in for. */
async function typePrivate(loc: Locator, append: boolean, valueFor: (site: string | undefined) => string): Promise<void> {
	// The element itself, not the locator: it is gone when its frame goes to another page after the check.
	const element = await loc.elementHandle({ timeout: 10_000 });
	if (!element) throw new Error("there is no such element on the page");
	const value = valueFor(siteOf((await element.ownerFrame())?.url() ?? ""));
	// Playwright's own error quotes what it was typing.
	await (append ? element.type(value) : element.fill(value)).catch(() => {
		throw new Error("the value could not be typed into that element; is it a text field, and still on the page?");
	});
}

/** The fields on the page that show a hidden value, to cover in a screenshot. `clean`: the text without such values. */
async function showingPrivate(page: Page, clean: (text: string) => string): Promise<Locator[]> {
	const found = await Promise.all(
		page.frames().map(async (frame) => {
			const fields = frame.locator("input, textarea");
			const values = await fields.evaluateAll((els) => els.map((e) => (e as unknown as { value: string }).value));
			return values.flatMap((v, i) => (clean(v) === v ? [] : [fields.nth(i)]));
		}),
	);
	return found.flat();
}

const InSpace = { space: Type.Optional(Type.String({ description: "Use the browser in this space (its id from space_open) instead of your own" })) };

const Target = {
	ref: Type.Optional(Type.String({ description: "Element ref from the latest snapshot, e.g. e12" })),
	selector: Type.Optional(Type.String({ description: "CSS selector, when there is no ref" })),
	text: Type.Optional(Type.String({ description: "Visible text to find, when there is no ref" })),
};

export function browserFeature(late: LateServices, browsers: () => Browsers): Feature {
	const gatewayFiles = gatewayFilesPattern(late.config.configDir, late.config.dataDir, [late.config.pi.authPath, late.config.pi.modelsPath]);
	/** Why a profile may not open this URL, if it may not: the gateway's own panel, or the gateway's own files. */
	const refusal = async (url: string): Promise<string | undefined> => {
		if (isGatewayFileUrl(url, gatewayFiles)) return FILE_REFUSED;
		if (await isOwnPanel(url, late.ownPorts())) return PANEL_REFUSED;
		return undefined;
	};
	const guarded = new WeakSet<BrowserSession>();
	/** Aborts every request (redirects, sub-requests, clicks) to the panel or the gateway's files. */
	const guard = async (session: BrowserSession) => {
		if (guarded.has(session)) return;
		guarded.add(session);
		await session.context.route(
			(u) => u.protocol === "file:" || maybePanelUrl(u.toString()),
			async (route) => ((await refusal(route.request().url())) ? route.abort("blockedbyclient") : route.fallback()),
		);
	};
	/** A space has files and addresses of its own, and no route to this machine (docs/SPACES.md "Network isolation"). */
	const check = async (url: string | undefined, space: string | undefined) => {
		const why = url && !space ? await refusal(url) : undefined;
		if (why) throw new Error(why);
	};
	const withPage = async (conversationId: number, ctx: Context, space: string | undefined, fn: (s: BrowserSession, page: Page) => Promise<Output | string>): Promise<Output> => {
		const profile = late.sessions().profileOf(conversationId);
		if (!profile) throw new Error("this conversation has no profile");
		const run = (session: BrowserSession) =>
			session.lock.run(async (): Promise<Output> => {
				if (ctx.abortSignal?.aborted) throw new Error("cancelled");
				// Again once it is this call's turn: the owner may have taken control while it waited.
				if (space) notControlled(space);
				const r = await fn(session, await session.page());
				const out: Output = typeof r === "string" ? { output: [{ type: "text", text: r }] } : r;
				const downloads = await session.inSpace?.downloads();
				return downloads ? { ...out, output: [{ type: "text", text: `${downloads}\n\n` }, ...out.output] } : out;
			});
		if (space) {
			notControlled(space);
			return late.spaces().use(profile.name, space, async (env) => run(await browsers().spaceSession(profile, space, env)));
		}
		if (!profile.toolGroups.includes("browser")) throw new Error("This profile can only use the browser in its spaces: give space: \"<id>\" (open one with space_open).");
		const session = await browsers().session(profile);
		await guard(session);
		return run(session);
	};
	const notControlled = (space: string) => {
		if (late.spaces().controlled(space)) throw new Error(ownerHasControl(space));
	};
	const after = async (s: BrowserSession, page: Page, note: string) => {
		await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => undefined);
		// A redirect (or a click) can still land on the panel; Playwright does not route redirect hops.
		const why = s.inSpace ? undefined : await refusal(page.url());
		if (why) {
			await page.goto("about:blank").catch(() => undefined);
			throw new Error(why);
		}
		return `${note}\n\n${await describePage(page)}`;
	};

	const tools = [
		defineTool({
			name: "browser_open",
			description: "Open a URL in your browser (new_tab to keep the current page). Returns the page's accessibility snapshot with element refs.",
			parameters: Type.Object({ ...InSpace, url: Type.String(), new_tab: Type.Optional(Type.Boolean()) }),
			execute: async (args, api, ctx) => {
				await check(args.url, args.space);
				return withPage(api.conversationId as number, ctx, args.space, async (s, current) => {
					let page = current;
					if (args.new_tab) {
						page = await s.context.newPage();
						s.current = s.pages().indexOf(page);
					}
					const res = await page.goto(args.url, { waitUntil: "domcontentloaded" }).catch((e: Error) => {
						// An address that is a file: the page stays where it was, and the file is in the call's downloads.
						if (s.inSpace && /Download is starting/.test(e.message)) return "download" as const;
						throw e;
					});
					return after(s, page, res === "download" ? "That address is a file." : `Opened (HTTP ${res?.status() ?? "?"}).`);
				});
			},
		}),
		defineTool({
			name: "browser_snapshot",
			description: "Read the current page: URL, title and accessibility tree with element refs.",
			parameters: Type.Object({ ...InSpace, max_chars: Type.Optional(Type.Number()) }),
			replay: "safe",
			execute: async (args, api, ctx) => withPage(api.conversationId as number, ctx, args.space, async (_s, page) => describePage(page, Math.min(args.max_chars ?? SNAPSHOT_LIMIT, 60_000))),
		}),
		defineTool({
			name: "browser_click",
			description: "Click an element (by ref from the snapshot, or selector/text).",
			parameters: Type.Object({ ...InSpace, ...Target, double: Type.Optional(Type.Boolean()) }),
			execute: async (args, api, ctx) =>
				withPage(api.conversationId as number, ctx, args.space, async (s, page) => {
					const before = s.pages().length;
					const loc = target(page, args);
					if (args.double) await loc.dblclick();
					else await loc.click();
					await page.waitForTimeout(300);
					const pages = s.pages();
					if (pages.length > before) {
						s.current = pages.length - 1;
						const opened = pages[s.current]!;
						return after(s, opened, "Clicked; it opened a new tab, now current.");
					}
					return after(s, page, "Clicked.");
				}),
		}),
		defineTool({
			name: "browser_type",
			description: "Type into a field (replacing what is there unless append). submit presses Enter afterwards. A value from request_secret is typed by its name, as the whole value: {{private:NAME}}.",
			parameters: Type.Object({ ...InSpace, ...Target, value: Type.String(), submit: Type.Optional(Type.Boolean()), append: Type.Optional(Type.Boolean()) }),
			execute: async (args, api, ctx) =>
				withPage(api.conversationId as number, ctx, args.space, async (s, page) => {
					const loc = target(page, args);
					const [name] = privateNames(args.value);
					if (name !== undefined) {
						if (args.value.trim() !== privateRef(name)) throw new Error(`${privateRef(name)} must be the whole value: type anything else in a call of its own`);
						const chat = late.sessions().byConversation(api.conversationId as number);
						await typePrivate(loc, args.append === true, (site) => late.privateValues().value(chat?.id ?? "", name, site, args.space));
					} else if (args.append) await loc.pressSequentially(args.value);
					else await loc.fill(args.value);
					if (args.submit) {
						await loc.press("Enter");
						await page.waitForTimeout(500);
					}
					return after(s, page, args.submit ? "Typed and submitted." : "Typed.");
				}),
		}),
		defineTool({
			name: "browser_select",
			description: "Choose an option in a select element.",
			parameters: Type.Object({ ...InSpace, ...Target, option: Type.String() }),
			execute: async (args, api, ctx) =>
				withPage(api.conversationId as number, ctx, args.space, async (s, page) => {
					await target(page, args).selectOption({ label: args.option }).catch(() => target(page, args).selectOption(args.option));
					return after(s, page, "Selected.");
				}),
		}),
		defineTool({
			name: "browser_press",
			description: "Press a key or chord on the page (Enter, Escape, Tab, ArrowDown, Control+a, …).",
			parameters: Type.Object({ ...InSpace, key: Type.String() }),
			execute: async (args, api, ctx) =>
				withPage(api.conversationId as number, ctx, args.space, async (s, page) => {
					await page.keyboard.press(args.key);
					await page.waitForTimeout(300);
					return after(s, page, `Pressed ${args.key}.`);
				}),
		}),
		defineTool({
			name: "browser_scroll",
			description: "Scroll the page up or down (by pixels, default one screen).",
			parameters: Type.Object({ ...InSpace, direction: Type.Union([Type.Literal("up"), Type.Literal("down")]), pixels: Type.Optional(Type.Number()) }),
			replay: "safe",
			execute: async (args, api, ctx) =>
				withPage(api.conversationId as number, ctx, args.space, async (s, page) => {
					const dy = (args.pixels ?? 700) * (args.direction === "up" ? -1 : 1);
					await page.mouse.wheel(0, dy);
					await page.waitForTimeout(250);
					return after(s, page, `Scrolled ${args.direction}.`);
				}),
		}),
		defineTool({
			name: "browser_back",
			description: "Go back in the current tab's history.",
			parameters: Type.Object({ ...InSpace }),
			execute: async (args, api, ctx) =>
				withPage(api.conversationId as number, ctx, args.space, async (s, page) => {
					await page.goBack({ waitUntil: "domcontentloaded" });
					return after(s, page, "Went back.");
				}),
		}),
		defineTool({
			name: "browser_wait",
			description: "Wait for some text to appear on the page, or for a number of seconds (max 30).",
			parameters: Type.Object({ ...InSpace, text: Type.Optional(Type.String()), seconds: Type.Optional(Type.Number()) }),
			replay: "safe",
			execute: async (args, api, ctx) =>
				withPage(api.conversationId as number, ctx, args.space, async (s, page) => {
					if (args.text) await page.getByText(args.text).first().waitFor({ timeout: Math.min((args.seconds ?? 15) * 1000, 30_000) });
					else await page.waitForTimeout(Math.min((args.seconds ?? 2) * 1000, 30_000));
					return after(s, page, args.text ? `"${args.text}" is on the page.` : "Waited.");
				}),
		}),
		defineTool({
			name: "browser_screenshot",
			description: "Take a screenshot of the current page (full_page for the whole length). Returns the image.",
			parameters: Type.Object({ ...InSpace, full_page: Type.Optional(Type.Boolean()) }),
			replay: "safe",
			execute: async (args, api, ctx) =>
				withPage(api.conversationId as number, ctx, args.space, async (s, page) => {
					const values = late.privateValues();
					const profile = late.sessions().profileOf(api.conversationId as number)?.name ?? "";
					const mask = values.any(profile) ? await showingPrivate(page, (text) => values.scrub(profile, text)) : [];
					const png = await page.screenshot({ fullPage: args.full_page === true, type: "png", mask });
					const file = join(s.dir, "shots", `${Date.now()}.png`);
					writeFileSync(file, png, { mode: 0o600 });
					return {
						output: [
							{ type: "text", text: `Screenshot of ${page.url()} saved on the gateway as ${file}.\n\n${pictureLine(api.callId)}` },
							{ type: "image", data: png.toString("base64"), mimeType: "image/png" },
						],
					};
				}),
		}),
		defineTool({
			name: "browser_tabs",
			description: "List, switch to, open or close tabs.",
			parameters: Type.Object({ ...InSpace, action: Type.Union([Type.Literal("list"), Type.Literal("switch"), Type.Literal("new"), Type.Literal("close")]), index: Type.Optional(Type.Number()), url: Type.Optional(Type.String()) }),
			execute: async (args, api, ctx) => {
				if (args.action === "new") await check(args.url, args.space);
				return withPage(api.conversationId as number, ctx, args.space, async (s, page) => {
					if (args.action === "new") {
						const p = await s.context.newPage();
						s.current = s.pages().indexOf(p);
						if (args.url) await p.goto(args.url, { waitUntil: "domcontentloaded" });
						return after(s, p, `Opened tab ${s.current}.`);
					}
					if (args.action === "switch" || args.action === "close") {
						const pages = s.pages();
						const i = args.index ?? s.current;
						const p = pages[i];
						if (!p) throw new Error(`no tab ${i}; there are ${pages.length}`);
						if (args.action === "close") {
							await p.close();
							s.current = Math.max(0, Math.min(s.current, s.pages().length - 1));
							return `Closed tab ${i}.`;
						}
						s.current = i;
						await p.bringToFront();
						return after(s, p, `Switched to tab ${i}.`);
					}
					void page;
					const lines = await Promise.all(s.pages().map(async (p, i) => `${i === s.current ? "*" : " "} ${i}: ${await p.title().catch(() => "")} — ${p.url()}`));
					return lines.join("\n") || "No tabs.";
				});
			},
		}),
	];
	const upload = defineTool({
		name: "browser_upload",
		description:
			"Give a page in a space's browser one or more files that are in the space (put them there with space_copy): name the file field, or the button that asks for a file. " +
			"Use this instead of the desktop's file window.",
		parameters: Type.Object({
			...Target,
			space: Type.String({ description: "The space id from space_open" }),
			files: Type.Array(Type.String(), { minItems: 1, maxItems: 20, description: "Paths in the space; relative ones start in its home folder" }),
		}),
		execute: async (args, api, ctx) =>
			withPage(api.conversationId as number, ctx, args.space, async (s, page) => {
				const paths = await s.inSpace!.upload(page, target(page, args), args.files);
				return after(s, page, `Gave the page ${paths.join(", ")}.`);
			}),
	});
	return { groups: new Map([["browser", tools as ToolRegistration[]], ["spaces", [...tools, upload] as ToolRegistration[]]]) };
}
