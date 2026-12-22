// A notification shows its text as it is: Markdown leaves it as words, and ordinary asterisks stay.
import assert from "node:assert/strict";
import { test } from "node:test";
import { plainText } from "../../src/notify/plain.ts";

test("Markdown becomes its words", () => {
	assert.equal(plainText("## Result\n\n**Done.** The *second* `a_b*c*` holds, see [docs](https://example.com/a_(b))."), "Result\n\nDone. The second a_b*c* holds, see docs.");
	assert.equal(plainText("* **Oak**: slow\n- [x] Pine\n1. ~~Elm~~"), "• Oak: slow\n• Pine\n1. Elm");
	assert.equal(plainText("> quoted\n\n---\n\n| a | b |\n|---|---|\n| **1** | 2 |"), "quoted\n\na · b\n1 · 2");
	assert.equal(plainText("```sh\nls *.txt\n```"), "ls *.txt");
	assert.equal(plainText("***Both*** and **bold with *italic* in it**"), "Both and bold with italic in it");
});

test("ordinary characters stay", () => {
	for (const s of ["2 * 3 = 6 * 1", "a ** b ** c", "*.txt and *.md", "snake_case_name", "__init__.py", "#hashtag", "f(*args, **kwargs)"]) assert.equal(plainText(s), s);
});

test("only the start of a huge text is read", () => {
	assert.ok(plainText("**x ".repeat(500_000)).length <= 8_000);
});
