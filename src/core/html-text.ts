// The words of an HTML page or fragment, for a model to read: tags dropped, blocks on lines of their own.

export function htmlToText(html: string): string {
	return html
		.replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, " ")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|h[1-6]|li|tr|section|article|header|footer|pre|blockquote|table|ul|ol)>/gi, "\n")
		.replace(/<(p|div|h[1-6]|tr|section|article|header|footer|pre|blockquote|table|ul|ol)(\s[^>]*)?>/gi, "\n")
		.replace(/<\/(td|th)>/gi, " | ")
		.replace(/<li[^>]*>/gi, "- ")
		.replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => `${label.replace(/<[^>]+>/g, "")} (${href})`)
		.replace(/<[^>]+>/g, "")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/[ \t]+/g, " ")
		.replace(/^ +| +$/gm, "")
		.replace(/\n\s*\n\s*\n+/g, "\n\n")
		.trim();
}
