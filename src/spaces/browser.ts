// Playwright on the Chromium inside a space (src/tools/browser.ts, `space`). Chromium runs on the space's desktop, where
// the owner sees it, and speaks the DevTools protocol over its own pipes (--remote-debugging-pipe) through the space's
// pi-env daemon: no port, in the space or on the gateway. Its files are the space's: a download goes to ~/Downloads
// there, and a page is given a file by its path there. Never give Playwright a path to upload: it would read the gateway's.
import { posix } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openProcess, type RemoteExecutionEnv, type RemoteProcess } from "@earendil-works/pi-env";
import { type Browser, type BrowserContext, chromium, type ConnectOverCDPTransport, type Download, type Locator, type Page } from "playwright-core";
import { logger } from "../log.ts";

const log = logger("browser");

/** The display of a space's desktop (Cua's Linux image). */
export const SPACE_DISPLAY = ":1";
const CONNECT_TIMEOUT_MS = 30_000;
/** How long a call waits for a download it started before it says the file is on its way. */
const DOWNLOAD_WAIT_MS = 5000;
const FILE_CHOOSER_MS = 10_000;
/** Chromium reads the protocol from file descriptor 3 and writes it to 4; its own output goes to stderr. */
const PIPES = 'exec "$0" "$@" 3<&0 4>&1 1>&2';

/** Splits the messages Chromium ends with a zero byte out of a stream of chunks. */
export function messages(onMessage: (message: object) => void): (bytes: Uint8Array) => void {
	let parts: Uint8Array[] = [];
	return (bytes) => {
		let from = 0;
		for (let end = bytes.indexOf(0); end >= 0; end = bytes.indexOf(0, from)) {
			parts.push(bytes.subarray(from, end));
			const text = Buffer.concat(parts).toString("utf8");
			parts = [];
			from = end + 1;
			onMessage(JSON.parse(text) as object);
		}
		// A copy: the chunk's memory may be used again.
		if (from < bytes.length) parts.push(Uint8Array.from(bytes.subarray(from)));
	};
}

export class SpaceBrowser {
	readonly context: BrowserContext;
	private readonly browser: Browser;
	private readonly process: RemoteProcess;
	private readonly env: RemoteExecutionEnv;
	private readonly home: string;
	/** Downloads on their way, and what became of the finished ones since the last call was told. */
	private readonly running = new Map<Promise<void>, string>();
	private finished: string[] = [];

	private constructor(browser: Browser, process: RemoteProcess, env: RemoteExecutionEnv, home: string) {
		this.browser = browser;
		this.process = process;
		this.env = env;
		this.home = home;
		this.context = browser.contexts()[0]!;
		const follow = (page: Page) => page.on("download", (d) => this.download(d));
		for (const page of this.context.pages()) follow(page);
		this.context.on("page", follow);
	}

	static async start(env: RemoteExecutionEnv): Promise<SpaceBrowser> {
		const { home } = await env.connection.info();
		const said: string[] = [];
		const transport: ConnectOverCDPTransport = { send: (m) => process.write(`${JSON.stringify(m)}\0`), close: () => process.close() };
		const process = await openProcess(env.connection, {
			cwd: home,
			env: { DISPLAY: SPACE_DISPLAY },
			// A profile folder of its own: Chromium takes no debugging pipe on its usual one.
			argv: ["sh", "-c", PIPES, "chromium", "--remote-debugging-pipe", `--user-data-dir=${posix.join(home, ".config/chromium-nhermes")}`, "about:blank"],
			onStdout: messages((m) => transport.onmessage?.(m)),
			onStderr: (b) => void (said.length < 50 && said.push(Buffer.from(b).toString("utf8"))),
		});
		// It ends when its last window is closed, by the owner or the profile, and when the space goes.
		const ended = process.exited.then((code) => `exit code ${code}`, () => "it was stopped").then((why) => (transport.onclose?.(why), why));
		try {
			const browser = await Promise.race([chromium.connectOverCDP(transport, { timeout: CONNECT_TIMEOUT_MS }), ended.then((why) => Promise.reject(new Error(why)))]);
			return new SpaceBrowser(browser, process, env, home);
		} catch (e) {
			process.close();
			log.warn("Chromium did not start in a space", { error: String(e), output: said.join("").slice(-1000) });
			throw new Error(`Chromium did not start in the space (${String(e instanceof Error ? e.message : e).split("\n")[0]!.slice(0, 200)}). Try again, or open a new space.`);
		}
	}

	/** Calls back when Chromium is gone. */
	onGone(gone: () => void): void {
		this.browser.on("disconnected", gone);
	}

	async close(): Promise<void> {
		await this.browser.close().catch(() => undefined);
		this.process.close();
	}

	/** What became of the downloads since the last call, waiting a little for those on their way. */
	async downloads(): Promise<string> {
		if (this.running.size > 0) {
			let timer: NodeJS.Timeout | undefined;
			await Promise.race([Promise.all(this.running.keys()), new Promise((r) => (timer = setTimeout(r, DOWNLOAD_WAIT_MS)))]);
			clearTimeout(timer);
		}
		const lines = [...this.finished, ...[...this.running.values()].map((name) => `${name} is still downloading; it will be in ${posix.join(this.home, "Downloads")}.`)];
		this.finished = [];
		return lines.join("\n");
	}

	private download(d: Download): void {
		const name = fileName(d.suggestedFilename());
		const done = this.keep(d, name)
			.then((path) => void this.finished.push(`Downloaded ${path}.`), (e) => void this.finished.push(`${name} did not download: ${String(e instanceof Error ? e.message : e).split("\n")[0]!.slice(0, 200)}`))
			.finally(() => this.running.delete(done));
		this.running.set(done, name);
	}

	/** Moves a finished download out of Playwright's temporary folder, which is in the space like the file. */
	private async keep(d: Download, name: string): Promise<string> {
		const failed = await d.failure();
		if (failed) throw new Error(failed);
		const from = await d.path();
		const folder = posix.join(this.home, "Downloads");
		const made = await this.env.createDir(folder, { recursive: true }, BACKGROUND_CONTEXT);
		if (!made.ok) throw new Error(made.error.message);
		const { name: stem, ext } = posix.parse(name);
		for (let n = 1; ; n++) {
			const to = posix.join(folder, n === 1 ? name : `${stem} (${n})${ext}`);
			const there = await this.env.exists(to, BACKGROUND_CONTEXT);
			if (there.ok && there.value) continue;
			const moved = await this.env.renameFile(from, to, BACKGROUND_CONTEXT);
			if (!moved.ok) throw new Error(moved.error.message);
			return to;
		}
	}

	/**
	 * Gives files in the space to a page: to the file field `loc` names, or to whatever asks for a file when it is clicked
	 * (sites hide the field behind a button of their own). Returns their paths.
	 */
	async upload(page: Page, loc: Locator, files: readonly string[]): Promise<string[]> {
		const paths = files.map((f) => posix.resolve(this.home, f.replace(/^~(?=\/|$)/, this.home)));
		for (const [i, p] of paths.entries()) {
			const info = await this.env.fileInfo(p, BACKGROUND_CONTEXT);
			if (!info.ok || info.value.kind !== "file") throw new Error(`there is no file ${files[i]} in the space; put it there with space_copy first`);
		}
		const named = await loc.elementHandle({ timeout: 10_000 });
		if (!named) throw new Error("there is no such element on the page");
		const isField = await named.evaluate((e) => (e as unknown as { matches(s: string): boolean }).matches("input[type=file]"));
		const field = isField ? named : await this.chooser(page, loc);
		// The protocol finds a field by its place in the page, so it is marked for as long as that takes.
		const mark = `nh${Math.random().toString(36).slice(2)}`;
		const set = (value: string | null) => field.evaluate((e, v) => ((el) => (v === null ? el.removeAttribute("data-nh-upload") : el.setAttribute("data-nh-upload", v)))(e as unknown as { setAttribute(n: string, v: string): void; removeAttribute(n: string): void }), value);
		if (paths.length > 1 && !(await field.evaluate((e) => (e as unknown as { multiple: boolean }).multiple))) throw new Error("this field takes one file at a time");
		const frame = await field.ownerFrame();
		// A frame of another site is a session of its own; one of the same site is part of its page's.
		const cdp = await this.context.newCDPSession(frame ?? page).catch(() => this.context.newCDPSession(page));
		try {
			await set(mark);
			const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
			const node = marked(root, mark);
			if (node === undefined) throw new Error("the page changed before the file could be given to it; try again");
			await cdp.send("DOM.setFileInputFiles", { backendNodeId: node, files: paths });
		} finally {
			await set(null).catch(() => undefined);
			await cdp.detach().catch(() => undefined);
		}
		return paths;
	}

	private async chooser(page: Page, loc: Locator) {
		const asked = page.waitForEvent("filechooser", { timeout: FILE_CHOOSER_MS }).then((c) => c.element(), () => undefined);
		await loc.click();
		const field = await asked;
		if (!field) throw new Error("clicking that did not ask for a file; give the button or field that does");
		return field;
	}
}

type DomNode = { backendNodeId: number; attributes?: string[]; children?: DomNode[]; contentDocument?: DomNode; shadowRoots?: DomNode[] };

function marked(node: DomNode, mark: string): number | undefined {
	const at = node.attributes?.indexOf("data-nh-upload") ?? -1;
	if (at >= 0 && node.attributes![at + 1] === mark) return node.backendNodeId;
	for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? []), ...(node.contentDocument ? [node.contentDocument] : [])]) {
		const found = marked(child, mark);
		if (found !== undefined) return found;
	}
	return undefined;
}

/** A download's name as a site gave it, as one plain file name. */
export function fileName(suggested: string): string {
	const name = posix.basename(suggested.replace(/[\p{C}\\]/gu, "_")).slice(0, 150).replace(/^\.+/, "");
	return name || "download";
}
