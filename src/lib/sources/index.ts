import { registerSource } from "./registry.js";
import { crawlDocs } from "./docs.js";
import { exaSearch, summarizeExaResults } from "./exa.js";
import { firecrawlScrape, firecrawlCrawl, summarizeFirecrawlPages } from "./firecrawl.js";
import { fetchBuildGraph, flattenGraph, summarizeGraph, nodeUrl } from "./manticsCore.js";
import {
	fetchMeetingNotesFromPage,
	summarizeMeetings,
	meetingBlockUrl,
} from "./meetingNotes.js";

registerSource({
	id: "exa",
	display_name: "Exa web search",
	description:
		"Semantic web search via Exa. Returns top results with titles, URLs, publish dates, authors, and ~1500 chars of body text each. Use 'exa:<query>'.",
	best_for: [
		"Research",
		"Reading list",
		"Industry tracker",
		"Knowledge base",
		"Competitor watch",
		"News digest",
		"Article archive",
	],
	requires_env: ["EXA_API_KEY"],
	matches: (raw) => raw.startsWith("exa:"),
	fetch: async (raw) => {
		const query = raw.slice("exa:".length).trim();
		if (!query) throw new Error("exa source requires a non-empty query: 'exa:<query>'");
		const { results } = await exaSearch(query, 12);
		const by_id = new Map(results.map((r) => [r.id, r]));
		return {
			source_label: `Exa web search (${results.length} results for "${query}").`,
			source_payload: summarizeExaResults(results),
			attribute: (id) => {
				const r = by_id.get(id);
				return r ? { label: r.title, url: r.url } : null;
			},
		};
	},
});

registerSource({
	id: "firecrawl",
	display_name: "Firecrawl (rich web crawl)",
	description:
		"High-fidelity site crawl via Firecrawl, returns clean markdown per page. Use 'firecrawl:<url>' to scrape a single page or 'firecrawl-crawl:<url>' to crawl recursively (up to 10 pages).",
	best_for: [
		"Tech specs",
		"PRD",
		"Knowledge base",
		"Research notes",
		"Documentation mirror",
		"Article archive",
	],
	requires_env: ["FIRECRAWL_API_KEY"],
	matches: (raw) => raw.startsWith("firecrawl:") || raw.startsWith("firecrawl-crawl:"),
	fetch: async (raw) => {
		if (raw.startsWith("firecrawl-crawl:")) {
			const url = raw.slice("firecrawl-crawl:".length).trim();
			if (!url) throw new Error("firecrawl-crawl requires a URL: 'firecrawl-crawl:<url>'");
			const pages = await firecrawlCrawl({ start_url: url, limit: 10 });
			const by_url = new Map(pages.map((p) => [p.url, p]));
			return {
				source_label: `Firecrawl crawl of ${url} (${pages.length} pages).`,
				source_payload: summarizeFirecrawlPages(pages),
				attribute: (id) => {
					const p = by_url.get(id);
					return p ? { label: p.metadata?.title ?? p.url, url: p.url } : null;
				},
			};
		}
		const url = raw.slice("firecrawl:".length).trim();
		if (!url) throw new Error("firecrawl requires a URL: 'firecrawl:<url>'");
		const page = await firecrawlScrape(url);
		return {
			source_label: `Firecrawl scrape of ${url}.`,
			source_payload: summarizeFirecrawlPages([page]),
			attribute: (id) => (id === page.url ? { label: page.metadata?.title ?? url, url } : null),
		};
	},
});

registerSource({
	id: "mantics-build-graph",
	display_name: "Mantics Core build graph",
	description:
		"Fetches a build graph from Mantics Core by id. Flattens the tree into nodes with title, description, acceptance criteria, risk, and dependencies — ideal source for tech-design / project-plan templates. Use 'mantics-build-graph:<id>'.",
	best_for: [
		"Tech specs",
		"Project plan",
		"Build plan",
		"PRD",
		"Engineering roadmap",
		"Component breakdown",
	],
	requires_env: ["MANTICS_API_TOKEN"],
	matches: (raw) => raw.startsWith("mantics-build-graph:"),
	fetch: async (raw) => {
		const id = raw.slice("mantics-build-graph:".length).trim();
		if (!id) throw new Error("mantics-build-graph requires an id: 'mantics-build-graph:<id>'");
		const graph = await fetchBuildGraph(id);
		const nodes = flattenGraph(graph);
		const by_id = new Map(nodes.map((n) => [n.id, n]));
		return {
			source_label: `Mantics Core build graph "${graph.title ?? id}" (${nodes.length} nodes).`,
			source_payload: summarizeGraph(graph),
			attribute: (node_id) => {
				const n = by_id.get(node_id);
				return n ? { label: n.title ?? node_id, url: nodeUrl(graph.id ?? id, node_id) } : null;
			},
		};
	},
});

registerSource({
	id: "meeting-notes",
	display_name: "Notion AI Meeting Notes",
	description:
		"Walks a Notion page and extracts every AI Meeting Notes block (summary + notes content). Each meeting becomes a labeled record for downstream Claude hydration. Use 'meeting-notes:<page_url>'. Only meetings with status='notes_ready' include real content; in-progress ones are emitted as placeholders.",
	best_for: [
		"CRM activity log",
		"Sales call tracker",
		"1:1 notes",
		"Action items",
		"Customer interviews",
		"Team standup digest",
	],
	matches: (raw) => raw.startsWith("meeting-notes:"),
	fetch: async (raw, ctx) => {
		const page_url = raw.slice("meeting-notes:".length).trim();
		if (!page_url) throw new Error("meeting-notes source requires a page URL: 'meeting-notes:<url>'");
		if (!ctx?.notion) throw new Error("meeting-notes source requires notion client context (not available in this call path)");
		const records = await fetchMeetingNotesFromPage({ notion: ctx.notion, page_url });
		const by_id = new Map(records.map((r) => [r.id, r]));
		return {
			source_label: `Notion AI Meeting Notes on ${page_url} (${records.length} meetings).`,
			source_payload: summarizeMeetings(records),
			attribute: (id) => {
				const r = by_id.get(id);
				return r ? { label: r.title || "Meeting", url: meetingBlockUrl(page_url, id) } : null;
			},
		};
	},
});

registerSource({
	id: "inline",
	display_name: "Inline payload (from agent / MCP)",
	description:
		"Pass-through source for content fetched by the Notion Custom Agent itself (e.g. via Notion MCP's Gmail/Drive/Asana/Stripe connections, or any other MCP). Format: 'inline:<labeled records>' where records are separated by lines like 'ID: <stable_id>\\nFIELD: ...'. The worker treats the payload verbatim — no fetching, no transformation. Stable IDs from the payload become __source_record_id for upsert.",
	best_for: [
		"Agent-mediated MCP data piping",
		"Gmail via Notion MCP",
		"Asana / Linear via Notion MCP",
		"Any external source the agent can reach but the worker cannot",
	],
	matches: (raw) => raw.startsWith("inline:"),
	fetch: async (raw) => {
		const payload = raw.slice("inline:".length);
		if (!payload.trim()) {
			throw new Error("inline source requires content after the prefix: 'inline:<labeled records>'");
		}
		return {
			source_label: `Inline payload (${payload.length} chars) supplied by the agent.`,
			source_payload: payload,
			attribute: () => null,
		};
	},
});

registerSource({
	id: "docs",
	display_name: "Docs site crawler",
	description:
		"Naive HTML crawler. Walks a docs site root, strips HTML, returns plain text per page with titles and URLs (up to 12 pages). Use 'docs:<root_url>'. For higher fidelity prefer 'firecrawl-crawl:<root_url>'.",
	best_for: ["Tech specs", "PRDs", "Research notes", "Knowledge bases"],
	matches: (raw) => raw.startsWith("docs:"),
	fetch: async (raw) => {
		const start_url = raw.slice("docs:".length).trim();
		if (!start_url) throw new Error("docs source requires a URL: 'docs:<root_url>'");
		const { source_label, summary_payload, pages } = await crawlDocs({ start_url, max_pages: 12 });
		const by_url = new Map(pages.map((p) => [p.url, p]));
		return {
			source_label,
			source_payload: summary_payload,
			attribute: (id) => {
				const page = by_url.get(id);
				if (!page) return null;
				return { label: page.title, url: page.url };
			},
		};
	},
});
