// Markdown as the words alone, for a notification: a banner shows its text as it is, so `**bold**` would show its
// asterisks. Take it out before shortening the text (a cut can split a pair) and after `redact` (a secret with `_` or
// `*` in it must still be recognized).

/** A line's inline Markdown (bold, italic, strikethrough, links, code) as its words. Code keeps its own characters. */
function inline(line: string): string {
	return line
		.split(/(`+[^`]+`+)/)
		.map((part, i) =>
			i % 2
				? part.replace(/^`+ ?| ?`+$/g, "")
				: part
						.replace(/!?\[([^\]]*)\]\([^()\s]*(?:\([^()\s]*\)[^()\s]*)*(?:\s+"[^"]*")?\)/g, "$1")
						.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "$1"),
		)
		.join("")
		.replace(/(?<![\w*])(\*{1,3})(?=[^\s*])(.+?)(?<=[^\s*])\1(?![\w*])/g, "$2")
		.replace(/(?<![\w*])\*(?=[^\s*])([^*]+?)(?<=[^\s*])\*(?![\w*])/g, "$1")
		.replace(/(?<!\w)(_{1,2})(?=[^\s_])([^_]+ [^_]+)(?<=[^\s_])\1(?!\w)/g, "$2");
}

/** A notification shows at most 1,200 characters; reading no further keeps a huge reply from holding up the gateway. */
const READ = 8_000;

export function plainText(markdown: string): string {
	const out: string[] = [];
	let fence = "";
	for (const line of markdown.slice(0, READ).replace(/\r\n/g, "\n").split("\n")) {
		const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
		if (fence) {
			if (mark?.startsWith(fence)) fence = "";
			else out.push(line);
			continue;
		}
		if (mark) {
			fence = mark;
			continue;
		}
		if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line) || /^\s*\|[\s|:-]*-[\s|:-]*$/.test(line)) continue;
		const row = /^\s*\|(.+?)\|?\s*$/.exec(line)?.[1];
		const text = row
			? row.split("|").map((c) => c.trim()).join(" · ")
			: line.replace(/^\s*(?:>\s?)+/, "").replace(/^\s{0,3}#{1,6}\s+/, "").replace(/^(\s*)[-*+]\s+(?:\[[ xX]\]\s+)?/, "$1• ");
		out.push(inline(text));
	}
	return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
