// What a card says as text, for a profile that reads another profile's answer (src/core/card-text.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { cardText, MAX_CARD_TEXT } from "../../src/core/card-text.ts";

test("each kind of card reads as its caption and what it shows", () => {
	assert.equal(
		cardText({ kind: "list", caption: "To do", data: { title: "Before the trip", subtitle: "By Friday", items: [{ title: "Pack", done: true }, { title: "Book", detail: "Window seat", url: "https://example.com/book", done: false }, { title: "Rest" }] } }),
		"[Card: To do]\nBefore the trip\nBy Friday\n- [x] Pack\n- [ ] Book: Window seat https://example.com/book\n- Rest",
	);
	assert.equal(cardText({ kind: "facts", caption: "Disk", data: { title: "nas", rows: [{ label: "Free", value: "2 TB" }] } }), "[Card: Disk]\nnas\n- Free: 2 TB");
	assert.equal(cardText({ kind: "links", caption: "Sources", data: { title: "Pages", items: [{ url: "https://example.com", title: "Example", note: "The spec" }] } }), "[Card: Sources]\nPages\n- Example: The spec https://example.com");
	assert.equal(
		cardText({ kind: "chart", caption: "Power", data: { title: "Use", type: "bar", x: { kind: "category", label: "Day" }, y: { unit: "kWh" }, series: [{ name: "House", points: [{ x: "Mon", y: 0 }, { x: "Tue", y: 9.5 }] }], notes: "From the meter" } }),
		"[Card: Power]\nUse\nx: Day; y: kWh\n- House: Mon = 0; Tue = 9.5\nFrom the meter",
	);
	assert.equal(cardText({ kind: "html", caption: "Plan", data: { title: "Rack", html: "<style>p{color:red}</style><p>Top</p><svg viewBox='0 0 1 1'><text>Switch</text><text>Router</text></svg>" } }), "[Card: Plan]\nRack\nTop\nSwitch\nRouter");
	assert.equal(cardText({ kind: "weather", caption: "Oslo", data: { place: "Oslo", current: { condition: "Snow", temperature: -3 } } }), "[Card: Oslo]\n```yaml\nplace: Oslo\ncurrent:\n  condition: Snow\n  temperature: -3\n```");
	assert.equal(
		cardText({ kind: "email", caption: "Reply to Dana", data: { to: ["Dana <dana@example.com>", "lee@example.com"], subject: "Re: Thursday", body: "Hi Dana,\n\nThursday works.\n\nSam", reply: true } }),
		"[Card: Reply to Dana]\nTo: Dana <dana@example.com>, lee@example.com\nSubject: Re: Thursday\n\nHi Dana,\n\nThursday works.\n\nSam",
	);
	assert.match(cardText({ kind: "image", caption: "The chart", data: { attachment: { id: "a1", name: "x.png" } } }), /^\[Card: The chart\]\n\(A picture\. .* not included here\.\)$/);
});

test("a card from another machine that this one does not know, or that holds nothing readable, reads as its caption", () => {
	for (const card of [{ kind: "hologram", caption: "New", data: { a: 1 } }, { kind: "list", caption: "New" }, { kind: "list", caption: "New", data: { items: [null, 3] } }, { kind: "chart", caption: "New", data: "x" }, { kind: "email", caption: "New", data: { to: "x", body: null } }, { kind: "result", caption: "New" }]) assert.equal(cardText(card), "[Card: New]");
});

test("a very large result is cut, and says so", () => {
	const text = cardText({ kind: "result", caption: "All", data: { body: "x".repeat(MAX_CARD_TEXT + 500) } });
	assert.ok(text.length < MAX_CARD_TEXT + 200);
	assert.match(text, /\n\[… \d+ more characters left out\]\n```$/);
});
