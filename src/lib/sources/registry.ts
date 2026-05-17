export type SourceAttribution = { label: string; url: string } | null;

export type SourceBundle = {
	source_label: string;
	source_payload: string;
	attribute: (source_record_id: string) => SourceAttribution;
};

export type SourceContext = { notion?: unknown };

export type SourceDescriptor = {
	id: string;
	matches: (raw: string) => boolean;
	display_name: string;
	description: string;
	best_for: string[];
	requires_env?: string[];
	fetch: (raw: string, ctx?: SourceContext) => Promise<SourceBundle>;
};

const REGISTRY: SourceDescriptor[] = [];

export function registerSource(d: SourceDescriptor): void {
	REGISTRY.push(d);
}

export function listSources(): SourceDescriptor[] {
	return REGISTRY.slice();
}

export function findSource(raw: string): SourceDescriptor | null {
	for (const d of REGISTRY) {
		if (d.matches(raw)) return d;
	}
	return null;
}

export async function loadSource(raw: string, ctx?: SourceContext): Promise<SourceBundle> {
	const d = findSource(raw);
	if (!d) {
		return {
			source_label: `Unknown source '${raw}'. Available: ${REGISTRY.map((s) => s.id).join(", ")}.`,
			source_payload: "(no data available)",
			attribute: () => null,
		};
	}
	if (d.requires_env) {
		const missing = d.requires_env.filter((k) => !process.env[k]);
		if (missing.length > 0) {
			return {
				source_label: `Source '${d.id}' missing env: ${missing.join(", ")}.`,
				source_payload: "(source unavailable)",
				attribute: () => null,
			};
		}
	}
	return await d.fetch(raw, ctx);
}

export function describeRegistry(): {
	id: string;
	display_name: string;
	description: string;
	best_for: string[];
	available: boolean;
	missing_env: string[];
}[] {
	return REGISTRY.map((d) => {
		const missing_env = (d.requires_env ?? []).filter((k) => !process.env[k]);
		return {
			id: d.id,
			display_name: d.display_name,
			description: d.description,
			best_for: d.best_for,
			available: missing_env.length === 0,
			missing_env,
		};
	});
}
