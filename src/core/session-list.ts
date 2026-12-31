// Filter shared by the exact catalogue count and the page of matching sessions.
import type { AppDb } from "../store/db.ts";
import type { ListOptions } from "./sessions.ts";

export function catalogFilter(db: AppDb, profileName: string | undefined, o: ListOptions) {
	const where = ["deleted = 0", "ephemeral = 0"];
	const params: (string | number)[] = [];
	let scan = false;
	if (o.source !== undefined) {
		where.push("source = ?");
		params.push(o.source);
	}
	if (profileName !== undefined) {
		where.push("profile = ?");
		params.push(profileName);
	}
	if (o.projectId !== undefined) {
		where.push("project_id = ?");
		params.push(o.projectId);
	}
	if (o.archived === "exclude") where.push("archived = 0");
	if (o.archived === "only") where.push("archived = 1");
	if (o.kinds && o.kinds.length > 0) {
		where.push(`kind IN (${o.kinds.map(() => "?").join(",")})`);
		params.push(...o.kinds);
	}
	// exceptUnless: sessions listed even though their kind is left out (one waiting for an approval).
	if (o.exceptKinds && o.exceptKinds.length > 0) {
		const ids = o.exceptUnless ?? [];
		if (!ids.length && o.exceptKinds.length === 4 && ["room", "delegate", "bot", "bot-work"].every((k) => o.exceptKinds?.some((x) => x === k))) {
			where.push("kind NOT IN ('room','delegate','bot','bot-work')");
		} else {
			where.push(`(kind NOT IN (${o.exceptKinds.map(() => "?").join(",")})${ids.length ? ` OR id IN (${ids.map(() => "?").join(",")})` : ""})`);
			params.push(...o.exceptKinds, ...ids);
		}
	}
	if (o.search) {
		// LIKE is authoritative, including % and _. A literal trigram can only rule rows out.
		// Broad and short queries scan once for the count instead of doing thousands of random seeks.
		scan = profileName === undefined && o.projectId === undefined && o.source === undefined;
		const literal = /[a-z0-9]{3,}/i.exec(o.search.split("\0")[0]!)?.[0];
		if (literal) {
			const grams = new Set<string>();
			for (let i = 0; i < Math.min(12, literal.length - 2); i++) grams.add('"' + literal.slice(i, i + 3) + '"');
			const matches = db.all<{ rowid: number }>("SELECT rowid FROM session_terms WHERE session_terms MATCH ? LIMIT 1001", [...grams].join(" AND "));
			if (matches.length <= 1000) {
				scan = false;
				where.push("conversation_id IN (SELECT value FROM json_each(?))");
				params.push(JSON.stringify(matches.map((r) => r.rowid)));
			}
		}
		where.push("(title LIKE ? OR preview LIKE ?)");
		params.push(`%${o.search}%`, `%${o.search}%`);
	}
	return { clause: where.join(" AND "), params, scan };
}
