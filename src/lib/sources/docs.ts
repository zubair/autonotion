type DocPage = {
	url: string;
	title: string;
	text: string;
};

const HTML_TAG_RE = /<[^>]+>/g;
const SCRIPT_STYLE_RE = /<(script|style)[^>]*>[\s\S]*?<\/\1>/gi;
const WHITESPACE_RE = /\s+/g;
const TITLE_RE = /<title[^>]*>([^<]+)<\/title>/i;
const H1_RE = /<h1[^>]*>([^<]+)<\/h1>/i;
const LINK_RE = /<a[^>]+href=["']([^"']+)["']/gi;

export async function crawlDocs(args: {
	start_url: string;
	max_pages: number;
}): Promise<{ pages: DocPage[]; summary_payload: string; source_label: string }> {
	const visited = new Set<string>();
	const queue: string[] = [args.start_url];
	const pages: DocPage[] = [];
	const origin = new URL(args.start_url).origin;

	while (queue.length > 0 && pages.length < args.max_pages) {
		const url = queue.shift();
		if (!url || visited.has(url)) continue;
		visited.add(url);

		try {
			const resp = await fetch(url, { headers: { "User-Agent": "TemplateHydrator/0.1" } });
			if (!resp.ok) continue;
			const ct = resp.headers.get("content-type") ?? "";
			if (!ct.includes("text/html") && !ct.includes("text/plain")) continue;

			const html = await resp.text();
			const title = extractTitle(html) ?? url;
			const text = extractText(html);
			if (text.length > 100) {
				pages.push({ url, title, text: text.slice(0, 6000) });
			}

			for (const href of extractLinks(html, origin)) {
				if (!visited.has(href) && queue.length + pages.length < args.max_pages * 2) {
					queue.push(href);
				}
			}
		} catch {
			// Skip dead pages silently.
		}
	}

	const summary_payload = pages
		.map((p, i) => `--- PAGE ${i + 1}: ${p.title}\nURL: ${p.url}\n\n${p.text}`)
		.join("\n\n");

	return {
		pages,
		summary_payload,
		source_label: `Docs crawl of ${args.start_url} (${pages.length} pages).`,
	};
}

function extractTitle(html: string): string | null {
	const h1 = html.match(H1_RE);
	if (h1) return h1[1].trim();
	const t = html.match(TITLE_RE);
	return t ? t[1].trim() : null;
}

function extractText(html: string): string {
	const stripped = html.replace(SCRIPT_STYLE_RE, " ").replace(HTML_TAG_RE, " ");
	return decodeEntities(stripped).replace(WHITESPACE_RE, " ").trim();
}

function decodeEntities(s: string): string {
	return s
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&nbsp;/g, " ");
}

function extractLinks(html: string, origin: string): string[] {
	const out = new Set<string>();
	let m: RegExpMatchArray | null;
	LINK_RE.lastIndex = 0;
	while ((m = LINK_RE.exec(html)) !== null) {
		const raw = m[1];
		if (!raw || raw.startsWith("#") || raw.startsWith("mailto:")) continue;
		try {
			const url = new URL(raw, origin);
			if (url.origin === origin) {
				url.hash = "";
				out.add(url.toString());
			}
		} catch {
			// skip invalid
		}
	}
	return Array.from(out);
}
