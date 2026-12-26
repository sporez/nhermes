// `npm run update-pi` (scripts/update-pi.ts): the files that name the pinned Pi agree, and it can move them all.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { pinnedPi } from "../../src/core/pi-boot.ts";
import { movePins, PIN_FILES, readPins } from "../../scripts/update-pi.ts";

const TO = { version: "99.1.0", commit: "a".repeat(40), commitDate: "2030-01-02", typebox: "88.0.0", recorded: "2030-01-03" };

test("every place that names the pinned Pi moves to the new release, and nothing else does", () => {
	const pins = readPins();
	const from = pinnedPi(join(import.meta.dirname, "..", ".."))!;
	const moved = movePins(pins, from, TO);
	const changed = (f: (typeof PIN_FILES)[number]) => {
		const before = pins[f].split("\n");
		const after = moved[f].split("\n");
		assert.equal(after.length, before.length);
		return after.filter((l, i) => l !== before[i]);
	};
	assert.equal(changed("package.json").filter((l) => /"@earendil-works\/[\w-]+": "99\.1\.0"/.test(l)).length, 6);
	assert.deepEqual(changed("package.json").filter((l) => !l.includes("@earendil-works/")), ['    "typebox": "88.0.0",']);
	const upstream = changed("UPSTREAM.md");
	assert.equal(upstream.length, 7);
	assert.match(upstream[0]!, /`a{40}` \(tag `v99\.1\.0`\) \| 2030-01-02 \| 2030-01-03 \|/);
	assert.deepEqual(changed("scripts/fetch-upstream.sh"), [`pin pi https://github.com/earendil-works/pi ${TO.commit}`]);
	assert.throws(() => movePins(pins, "0.0.1", TO), /package\.json does not name the pinned Pi/);
});
