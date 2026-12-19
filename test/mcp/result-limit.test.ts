// Fitting MCP results within a server's limit (src/mcp/result-limit.ts): results that fit are untouched; longer
// JSON keeps whole entries and every other key; longer text keeps whole sections and marks its gaps; both say
// they were cut, keep the links of what was left out, prefer parts that match the call's words, never break a
// UTF-8 character and never pass the limit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { argumentTerms, fitResult, utf8Head } from "../../src/mcp/result-limit.ts";

const KB = 1024;
const bytes = (s: string) => Buffer.byteLength(s);
const NOTE = /^\[This result was cut to fit: it is [\d.]+ KB, over the 8\.0 KB limit for this server's results\./;

function results(n: number, special?: { at: number; title: string }) {
	return Array.from({ length: n }, (_, i) => ({
		id: `r${i}`,
		title: i === special?.at ? special.title : `Result ${i}`,
		url: `https://example.com/page/${i}`,
		snippet: "a sentence of evidence. ".repeat(20),
	}));
}

/** The JSON body of a cut result: everything after the note, up to the links block. */
function jsonBody(out: string): unknown {
	const body = out.slice(out.indexOf("]\n\n") + 3).split("\n\n[Links in the parts left out:")[0]!;
	return JSON.parse(body);
}

test("a result within the limit is returned exactly as it came, however close to the limit", () => {
	const text = "é".repeat(4 * KB); // 8 KB in UTF-8
	assert.equal(fitResult([text], 8 * KB), text);
	assert.equal(fitResult(["one", "two"], 8 * KB), "one\ntwo");
	assert.notEqual(fitResult([`${text}x`], 8 * KB), `${text}x`);
});

test("JSON: whole entries of the largest list are kept, the other keys stay, and the note says how many", () => {
	const doc = { query: "news", total: 300, results: results(300), nextCursor: "page-2" };
	const out = fitResult([JSON.stringify(doc, null, 2)], 8 * KB);
	assert.ok(bytes(out) <= 8 * KB);
	assert.match(out, NOTE);
	const kept = jsonBody(out) as typeof doc;
	assert.equal(kept.total, 300);
	assert.equal(kept.nextCursor, "page-2", "cursors and totals outside the list survive");
	assert.ok(kept.results.length >= 2 && kept.results.length < 300);
	assert.deepEqual(kept.results, doc.results.slice(0, kept.results.length), "entries are complete, in order, from the start");
	assert.match(out, new RegExp(`Kept ${kept.results.length} of 300 entries of "results", each complete\\.`));
	assert.match(out, /\n {2}"results": \[/, "the server's indentation is kept");
});

test("JSON: an entry that mentions the call's words is kept even far down the list, and the note names it", () => {
	const doc = { results: results(200, { at: 170, title: "Zebra migration routes" }) };
	const out = fitResult([JSON.stringify(doc)], 8 * KB, { query: "zebra migration" });
	const kept = jsonBody(out) as typeof doc;
	assert.ok(kept.results.some((r) => r.id === "r170"));
	assert.match(out, /entries of "results" \(1–\d+, 171\)/);
});

test("JSON: one entry too big for the limit has its long text shortened, but its URL kept whole", () => {
	const url = `https://example.com/${"long-path/".repeat(40)}`;
	const doc = { title: "A page", url, content: "words ".repeat(30_000) };
	const out = fitResult([JSON.stringify(doc)], 8 * KB);
	assert.ok(bytes(out) <= 8 * KB);
	const kept = jsonBody(out) as typeof doc;
	assert.equal(kept.url, url);
	assert.equal(kept.title, "A page");
	assert.match(kept.content, /^words words .*… \[\d+ more characters\]$/);
	assert.match(out, /Text values over \d+ characters were shortened; URLs were kept whole\./);
});

test("text: whole sections are kept, gaps are marked, the closing line and a matching section survive", () => {
	const md = `${results(150, { at: 120, title: "Zebra crossings" }).map((r) => `## ${r.title}\n${r.url}\n\n${r.snippet}\n`).join("\n")}\nShowing 150 results. Next page: cursor=abc123\n`;
	const out = fitResult([md], 8 * KB, { query: "zebra crossings" });
	assert.ok(bytes(out) <= 8 * KB);
	assert.match(out, NOTE);
	assert.match(out, /Gaps are marked where parts were left out\./);
	assert.match(out, /^## Result 0\nhttps:\/\/example\.com\/page\/0\n\n(a sentence of evidence\. ){20}\n/m, "the first section is whole");
	assert.match(out, /\[… \d+ sections left out \([\d.]+ KB\) …\]\n## Zebra crossings\nhttps:\/\/example\.com\/page\/120\n/);
	assert.match(out, /Showing 150 results\. Next page: cursor=abc123/);
	for (const section of out.split(/^(?=## )/m).slice(1)) {
		const body = section.split(/\n\[…|\nShowing/)[0]!;
		assert.match(body, /^## .+\nhttps:\S+\n\n(a sentence of evidence\. ){20}\n/, "no section is cut part-way");
	}
});

test("text: links in the parts left out are listed at the end, each only once, without ones still shown", () => {
	const text = results(300).map((r) => `${r.title}: ${r.url}\n${r.snippet}\n`).join("\n");
	const out = fitResult([text], 8 * KB);
	const block = out.split("\n\n[Links in the parts left out:\n")[1];
	assert.ok(block, "the links block is there");
	const links = block.split("\n").filter((l) => l.startsWith("https://"));
	assert.ok(links.length > 10);
	assert.equal(new Set(links).size, links.length);
	const shown = out.split("\n\n[Links in the parts left out:")[0]!;
	for (const l of links) assert.ok(!shown.includes(`${l}\n`), `${l} is listed but also shown`);
	assert.match(block, /…and \d+ more\]$/);

	// Links are compared whole: page/15 is listed as left out while page/150, which matched the call, is shown.
	const matched = fitResult([results(200, { at: 150, title: "Zebra" }).map((r) => `${r.title}: ${r.url}\n${r.snippet}\n`).join("\n")], 8 * KB, { q: "zebra" });
	assert.match(matched, /^Zebra: https:\/\/example\.com\/page\/150$/m);
	assert.match(matched.split("[Links in the parts left out:")[1]!, /^https:\/\/example\.com\/page\/15$/m);
});

test("several text blocks are kept or left out whole", () => {
	const blocks = Array.from({ length: 40 }, (_, i) => `Block ${i}\n${"detail ".repeat(100)}`);
	const out = fitResult(blocks, 8 * KB);
	assert.ok(bytes(out) <= 8 * KB);
	assert.match(out, /^Block 0\n(detail ){100}\nBlock 1\n/m);
	assert.match(out, /\[… \d+ blocks left out/);
});

test("UTF-8: cuts fall between characters, never inside one, for long lines of multi-byte text", () => {
	for (const unit of ["日本語のテキスト", "🙂👍🏽", "é", "a€"]) {
		for (const limit of [4 * KB, 4 * KB + 1, 4 * KB + 2, 4 * KB + 3]) {
			const out = fitResult([unit.repeat(10_000)], limit);
			assert.ok(bytes(out) <= limit, `${unit} at ${limit}`);
			assert.ok(!out.includes("\uFFFD"), `no broken character for ${unit} at ${limit}`);
			assert.equal(Buffer.from(out).toString("utf8"), out);
			assert.match(out, /line cut here/);
		}
	}
	assert.equal(utf8Head("a€b", 3), "a");
	assert.equal(utf8Head("a€b", 4), "a€");
	assert.equal(utf8Head("🙂", 3), "");
	// A long string value cut inside a JSON entry never splits a surrogate pair.
	const out = fitResult([JSON.stringify({ text: "🙂".repeat(20_000) })], 8 * KB);
	assert.ok(!out.includes("\uFFFD"));
	assert.ok(JSON.parse(out.slice(out.indexOf("]\n\n") + 3)));
});

test("the limit holds for every shape, the server's limit is the one named, and the result says it was cut", () => {
	const shapes = [
		JSON.stringify(results(500)),
		JSON.stringify({ a: results(200), b: results(200) }),
		"x".repeat(300 * KB),
		`${"line\n".repeat(80_000)}`,
		`# One heading\n${"para\n\n".repeat(40_000)}`,
		"{ not json ".repeat(30_000),
	];
	for (const limit of [4 * KB, 64 * KB, 256 * KB]) {
		for (const s of shapes) {
			const out = fitResult([s], limit);
			if (bytes(s) <= limit) continue;
			assert.ok(bytes(out) <= limit, `within ${limit} for ${s.slice(0, 20)}`);
			assert.match(out, new RegExp(`^\\[This result was cut to fit: .* over the ${limit / KB}(\\.0)? KB limit`));
		}
	}
});

test("many scattered matches pay for their gap markers, so the result still ends where it should, not at a hard cut", () => {
	const lines = Array.from({ length: 4000 }, (_, i) => (i % 2 ? `zebra ${i}` : "x".repeat(3000)));
	const out = fitResult([lines.join("\n")], 64 * KB, { q: "zebra" });
	assert.ok(bytes(out) <= 64 * KB);
	assert.ok((out.match(/lines? left out/g) ?? []).length > 100);
	assert.match(out, /\nzebra 3999$/, "the closing line is kept and nothing after it was chopped");
});

test("argument words: lower case, three letters or more, no URLs or bare numbers", () => {
	assert.deepEqual(argumentTerms({ query: "Zebra crossings in https://example.com/x", page: 2, id: "42", tags: ["Road safety"] }), ["zebra", "crossings", "road", "safety"]);
	assert.deepEqual(argumentTerms(undefined), []);
});
