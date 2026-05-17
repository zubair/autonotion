import { waitFirecrawl } from "../pacers.js";

type FirecrawlPage = {
	url: string;
	markdown?: string;
	metadata?: { title?: string; description?: string };
};

export async function firecrawlScrape(url: string): Promise<FirecrawlPage> {
	const key = process.env.FIRECRAWL_API_KEY;
	if (!key) throw new Error("FIRECRAWL_API_KEY not set");
	await waitFirecrawl();
	const resp = await fetch("https://api.firecrawl.dev/v1/scrape", {
		method: "POST",
		headers: {
			authorization: `Bearer ${key}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({ url, formats: ["markdown"] }),
	});
	if (!resp.ok) {
		const body = await resp.text();
		throw new Error(`Firecrawl scrape failed (${resp.status}): ${body.slice(0, 200)}`);
	}
	const data = (await resp.json()) as { data?: FirecrawlPage };
	return data.data ?? { url };
}

export async function firecrawlCrawl(args: {
	start_url: string;
	limit: number;
}): Promise<FirecrawlPage[]> {
	const key = process.env.FIRECRAWL_API_KEY;
	if (!key) throw new Error("FIRECRAWL_API_KEY not set");
	await waitFirecrawl();
	const start = await fetch("https://api.firecrawl.dev/v1/crawl", {
		method: "POST",
		headers: {
			authorization: `Bearer ${key}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			url: args.start_url,
			limit: args.limit,
			scrapeOptions: { formats: ["markdown"] },
		}),
	});
	if (!start.ok) {
		const body = await start.text();
		throw new Error(`Firecrawl crawl start failed (${start.status}): ${body.slice(0, 200)}`);
	}
	const job = (await start.json()) as { id?: string; url?: string };
	const job_id = job.id;
	if (!job_id) throw new Error("Firecrawl returned no job id");

	for (let i = 0; i < 30; i++) {
		await sleep(2000);
		const status_resp = await fetch(`https://api.firecrawl.dev/v1/crawl/${job_id}`, {
			headers: { authorization: `Bearer ${key}` },
		});
		if (!status_resp.ok) continue;
		const status = (await status_resp.json()) as {
			status?: string;
			data?: FirecrawlPage[];
		};
		if (status.status === "completed") return status.data ?? [];
	}
	return [];
}

export function summarizeFirecrawlPages(pages: FirecrawlPage[]): string {
	return pages
		.map(
			(p, i) =>
				`--- PAGE ${i + 1}: ${p.metadata?.title ?? "(untitled)"}\nURL: ${p.url}\n\n${(p.markdown ?? "").slice(0, 4000)}`,
		)
		.join("\n\n");
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}
