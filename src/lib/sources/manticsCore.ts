type ManticsNode = {
	id: string;
	title?: string;
	description?: string;
	acceptance_criteria?: string[] | string;
	risk?: string;
	dependencies?: string[];
	children?: ManticsNode[];
};

type BuildGraphResponse = {
	id?: string;
	title?: string;
	description?: string;
	root?: ManticsNode;
	nodes?: ManticsNode[];
};

export async function fetchBuildGraph(id: string): Promise<BuildGraphResponse> {
	const token = process.env.MANTICS_API_TOKEN;
	const base = process.env.MANTICS_API_BASE_URL ?? "https://api.manticscore.com";
	if (!token) throw new Error("MANTICS_API_TOKEN not set");
	const resp = await fetch(`${base}/build_graphs/${encodeURIComponent(id)}`, {
		headers: { authorization: `Bearer ${token}` },
	});
	if (!resp.ok) {
		const body = await resp.text();
		throw new Error(
			`Mantics Core build_graph fetch failed (${resp.status}): ${body.slice(0, 200)}`,
		);
	}
	return (await resp.json()) as BuildGraphResponse;
}

export function flattenGraph(graph: BuildGraphResponse): ManticsNode[] {
	if (graph.nodes && graph.nodes.length > 0) return graph.nodes;
	const out: ManticsNode[] = [];
	const walk = (n: ManticsNode) => {
		out.push(n);
		for (const c of n.children ?? []) walk(c);
	};
	if (graph.root) walk(graph.root);
	return out;
}

export function summarizeGraph(graph: BuildGraphResponse): string {
	const header = `Build graph: ${graph.title ?? graph.id ?? "(unnamed)"}\n${graph.description ?? ""}`;
	const nodes = flattenGraph(graph);
	const body = nodes
		.map((n) => {
			const ac = Array.isArray(n.acceptance_criteria)
				? n.acceptance_criteria.join(" • ")
				: (n.acceptance_criteria ?? "");
			return `[${n.id}] ${n.title ?? ""}\n  desc: ${n.description ?? ""}\n  risk: ${n.risk ?? ""}\n  acceptance: ${ac}\n  deps: ${(n.dependencies ?? []).join(", ")}`;
		})
		.join("\n\n");
	return `${header}\n\n${body}`;
}

export function nodeUrl(graph_id: string, node_id: string): string {
	const base = process.env.MANTICS_WEB_BASE_URL ?? "https://app.manticscore.com";
	return `${base}/graphs/${encodeURIComponent(graph_id)}#${encodeURIComponent(node_id)}`;
}
