import { waitExa } from "../pacers.js";

type ExaResult = {
	id: string;
	url: string;
	title: string;
	publishedDate?: string;
	author?: string;
	text?: string;
};

export async function exaSearch(
	query: string,
	num_results: number,
): Promise<{ results: ExaResult[]; raw_query: string }> {
	const key = process.env.EXA_API_KEY;
	if (!key) throw new Error("EXA_API_KEY not set");
	await waitExa();
	const resp = await fetch("https://api.exa.ai/search", {
		method: "POST",
		headers: {
			"x-api-key": key,
			"content-type": "application/json",
		},
		body: JSON.stringify({
			query,
			numResults: num_results,
			contents: { text: { maxCharacters: 1500 } },
			useAutoprompt: true,
		}),
	});
	if (!resp.ok) {
		const body = await resp.text();
		throw new Error(`Exa search failed (${resp.status}): ${body.slice(0, 200)}`);
	}
	const data = (await resp.json()) as { results: ExaResult[] };
	return { results: data.results ?? [], raw_query: query };
}

export function summarizeExaResults(results: ExaResult[]): string {
	return results
		.map(
			(r) =>
				`ID: ${r.id}\nTITLE: ${r.title}\nURL: ${r.url}\nPUBLISHED: ${r.publishedDate ?? ""}\nAUTHOR: ${r.author ?? ""}\nTEXT: ${(r.text ?? "").slice(0, 800)}`,
		)
		.join("\n\n---\n\n");
}
