import type { Client } from "@notionhq/client";
import type { DataSourceSchema } from "./introspect.js";
import type { GeneratedRow } from "./generateRows.js";

export type WriteResult = {
	data_source_id: string;
	data_source_title: string;
	created: number;
	updated: number;
	skipped: number;
	errors: string[];
	created_pages: { page_id: string; title: string; source_record_id?: string }[];
	properties_used: string[];
	properties_unused: string[];
	mappings: Record<string, string>;
};

export type RelationResolver = {
	resolve: (target_data_source_id: string, name: string) => string | null;
	register: (
		data_source_id: string,
		data_source_title: string,
		name: string,
		page_id: string,
	) => void;
};

export function createRelationResolver(): RelationResolver {
	const by_ds_name = new Map<string, Map<string, string>>();
	return {
		register(ds_id, _ds_title, name, page_id) {
			const key = name.toLowerCase().trim();
			if (!by_ds_name.has(ds_id)) by_ds_name.set(ds_id, new Map());
			by_ds_name.get(ds_id)!.set(key, page_id);
		},
		resolve(target_ds_id, name) {
			const key = name.toLowerCase().trim();
			return by_ds_name.get(target_ds_id)?.get(key) ?? null;
		},
	};
}

export type SourceAttributionFn = (source_record_id: string) => {
	label: string;
	url: string;
} | null;

const READ_ONLY_TYPES = new Set([
	"formula",
	"rollup",
	"created_time",
	"created_by",
	"last_edited_time",
	"last_edited_by",
	"unique_id",
	"button",
	"verification",
	"last_visited_time",
	"place",
	"location",
]);

export async function writeRows(args: {
	notion: Client;
	ds: DataSourceSchema;
	rows: GeneratedRow[];
	all_data_sources: DataSourceSchema[];
	resolver: RelationResolver;
	attribute: SourceAttributionFn;
	mappings_in: Record<string, string>;
}): Promise<WriteResult> {
	const { notion, ds, rows, all_data_sources, resolver, attribute, mappings_in } = args;
	const mappings: Record<string, string> = { ...mappings_in };
	const result: WriteResult = {
		data_source_id: ds.data_source_id,
		data_source_title: ds.title,
		created: 0,
		updated: 0,
		skipped: 0,
		errors: [],
		created_pages: [],
		properties_used: [],
		properties_unused: [],
		mappings,
	};

	const relation_targets = buildRelationTargetMap(ds, all_data_sources);
	const used = new Set<string>();
	const WRITE_BATCH = 5;
	const url_prop_name = detectUrlProp(ds);
	const title_prop_name = ds.properties.find((p) => p.type === "title")?.name;

	for (let i = 0; i < rows.length; i += WRITE_BATCH) {
		const batch = rows.slice(i, i + WRITE_BATCH);
		const settled = await Promise.allSettled(
			batch.map(async (row) => {
				const source_record_id =
					typeof row.__source_record_id === "string" ? row.__source_record_id : undefined;
				const props = normalizeProperties(row.properties, ds, relation_targets, resolver);
				if (!props || Object.keys(props).length === 0) {
					return { kind: "skipped" as const };
				}
				const title = extractTitleText(props);
				const mapping_key = source_record_id
					? `${ds.data_source_id}::${source_record_id}`
					: null;
				let existing_page_id: string | undefined = mapping_key
					? mappings[mapping_key]
					: undefined;
				if (!existing_page_id && url_prop_name) {
					const url_value = extractUrlPropValue(props, url_prop_name);
					if (url_value) {
						const found = await queryByUrlProp(
							notion,
							ds.data_source_id,
							url_prop_name,
							url_value,
						);
						if (found) existing_page_id = found;
					}
				}
				if (!existing_page_id && title_prop_name && title.length > 0) {
					const found = await queryByTitleProp(
						notion,
						ds.data_source_id,
						title_prop_name,
						title,
					);
					if (found) existing_page_id = found;
				}

				const children = sanitizeChildren(row.children);

				let page_id: string;
				let was_update = false;
				let stale_error: string | null = null;
				if (existing_page_id) {
					try {
						await (notion.pages.update as (args: unknown) => Promise<{ id: string }>)({
							page_id: existing_page_id,
							properties: props,
						});
						page_id = existing_page_id;
						was_update = true;
					} catch (err) {
						if (mapping_key) delete mappings[mapping_key];
						const created = await (notion.pages.create as (args: unknown) => Promise<{ id: string }>)({
							parent: { type: "data_source_id", data_source_id: ds.data_source_id },
							properties: props,
							...(children.length > 0 ? { children } : {}),
						});
						page_id = created.id;
						stale_error = `Stale mapping for ${mapping_key} → ${existing_page_id}; recreated. (${err instanceof Error ? err.message : String(err)})`;
					}
				} else {
					const created = await (notion.pages.create as (args: unknown) => Promise<{ id: string }>)({
						parent: { type: "data_source_id", data_source_id: ds.data_source_id },
						properties: props,
						...(children.length > 0 ? { children } : {}),
					});
					page_id = created.id;
				}

				if (!was_update && source_record_id) {
					const attribution = attribute(source_record_id);
					if (attribution) {
						await appendSourceCallout(notion, page_id, attribution);
					}
				}

				return {
					kind: "written" as const,
					page_id,
					title,
					source_record_id,
					mapping_key,
					was_update,
					stale_error,
					prop_keys: Object.keys(props),
				};
			}),
		);

		for (const s of settled) {
			if (s.status !== "fulfilled") {
				result.errors.push(String(s.reason));
				continue;
			}
			if (s.value.kind === "skipped") {
				result.skipped += 1;
				continue;
			}
			const v = s.value;
			if (v.mapping_key) mappings[v.mapping_key] = v.page_id;
			for (const k of v.prop_keys) used.add(k);
			if (v.was_update) result.updated += 1;
			else result.created += 1;
			result.created_pages.push({
				page_id: v.page_id,
				title: v.title,
				source_record_id: v.source_record_id,
			});
			if (v.title) resolver.register(ds.data_source_id, ds.title, v.title, v.page_id);
			if (v.stale_error) result.errors.push(v.stale_error);
		}
	}

	for (const p of ds.properties) {
		if (READ_ONLY_TYPES.has(p.type)) continue;
		if (used.has(p.name)) result.properties_used.push(p.name);
		else result.properties_unused.push(`${p.name} (${p.type})`);
	}
	return result;
}

function normalizeProperties(
	raw: Record<string, unknown>,
	ds: DataSourceSchema,
	relation_targets: Map<string, string>,
	resolver: RelationResolver,
): Record<string, unknown> | null {
	if (!raw || typeof raw !== "object") return null;
	const out: Record<string, unknown> = {};
	const spec_by_name = new Map(ds.properties.map((p) => [p.name, p]));
	for (const [name, value] of Object.entries(raw)) {
		if (value === null || value === undefined) continue;
		const spec = spec_by_name.get(name);
		if (!spec) continue;
		if (READ_ONLY_TYPES.has(spec.type)) continue;
		if (spec.type === "relation") {
			const resolved = resolveRelationValue(
				value,
				relation_targets.get(name),
				resolver,
			);
			if (resolved) out[name] = resolved;
			continue;
		}
		if (spec.type === "date") {
			const sanitized = sanitizeDateValue(value);
			if (sanitized) out[name] = sanitized;
			continue;
		}
		out[name] = value;
	}
	return Object.keys(out).length === 0 ? null : out;
}

function sanitizeDateValue(value: unknown): unknown | null {
	const v = value as { date?: { start?: string; end?: string | null; time_zone?: string | null } };
	if (!v || !v.date || typeof v.date.start !== "string") return null;
	const start = v.date.start;
	const end = v.date.end ?? null;
	const has_time = (s: string) => /T\d{2}:\d{2}/.test(s);
	const start_has_time = has_time(start);
	const end_has_time = end ? has_time(end) : true;
	const include_tz =
		typeof v.date.time_zone === "string" &&
		v.date.time_zone.length > 0 &&
		start_has_time &&
		end_has_time;
	const date: Record<string, unknown> = { start };
	if (end) date.end = end;
	if (include_tz) date.time_zone = v.date.time_zone;
	return { date };
}

function resolveRelationValue(
	value: unknown,
	target_data_source_id: string | undefined,
	resolver: RelationResolver,
): unknown | null {
	const v = value as { relation?: unknown[] };
	if (!v || !Array.isArray(v.relation)) return null;
	const out: { id: string }[] = [];
	for (const entry of v.relation) {
		if (!entry || typeof entry !== "object") continue;
		const e = entry as { id?: string; name?: string };
		if (e.id && typeof e.id === "string") {
			out.push({ id: e.id });
			continue;
		}
		if (e.name && target_data_source_id) {
			const id = resolver.resolve(target_data_source_id, e.name);
			if (id) out.push({ id });
		}
	}
	if (out.length === 0) return null;
	return { relation: out };
}

function detectUrlProp(ds: DataSourceSchema): string | null {
	const url_props = ds.properties.filter((p) => p.type === "url");
	if (url_props.length === 0) return null;
	const preferred = url_props.find((p) =>
		/source|origin|external|link/i.test(p.name),
	);
	return (preferred ?? url_props[0]).name;
}

function extractUrlPropValue(props: Record<string, unknown>, name: string): string | null {
	const v = props[name] as { url?: string } | undefined;
	if (!v || typeof v.url !== "string" || !v.url) return null;
	return v.url;
}

async function queryByUrlProp(
	notion: Client,
	data_source_id: string,
	prop_name: string,
	url_value: string,
): Promise<string | null> {
	try {
		const res = (await (notion.dataSources.query as (args: unknown) => Promise<{
			results: { id: string }[];
		}>)({
			data_source_id,
			filter: { property: prop_name, url: { equals: url_value } },
			page_size: 1,
		})) as { results: { id: string }[] };
		return res.results[0]?.id ?? null;
	} catch {
		return null;
	}
}

async function queryByTitleProp(
	notion: Client,
	data_source_id: string,
	prop_name: string,
	title_value: string,
): Promise<string | null> {
	try {
		const res = (await (notion.dataSources.query as (args: unknown) => Promise<{
			results: { id: string }[];
		}>)({
			data_source_id,
			filter: { property: prop_name, title: { equals: title_value } },
			page_size: 1,
		})) as { results: { id: string }[] };
		return res.results[0]?.id ?? null;
	} catch {
		return null;
	}
}

function buildRelationTargetMap(
	ds: DataSourceSchema,
	all: DataSourceSchema[],
): Map<string, string> {
	const out = new Map<string, string>();
	for (const p of ds.properties) {
		if (p.type !== "relation") continue;
		const match = all.find((o) => o.title.toLowerCase() === p.name.toLowerCase());
		if (match) out.set(p.name, match.data_source_id);
	}
	return out;
}

function extractTitleText(props: Record<string, unknown>): string {
	for (const value of Object.values(props)) {
		const v = value as { title?: { plain_text?: string; text?: { content?: string } }[] };
		if (Array.isArray(v?.title)) {
			return v.title
				.map((t) => t.plain_text ?? t.text?.content ?? "")
				.join("")
				.trim();
		}
	}
	return "";
}

function sanitizeChildren(children: unknown[] | null | undefined): unknown[] {
	if (!Array.isArray(children)) return [];
	return children.filter(
		(c) => c && typeof c === "object" && typeof (c as { type?: string }).type === "string",
	);
}

async function appendSourceCallout(
	notion: Client,
	page_id: string,
	attribution: { label: string; url: string },
): Promise<void> {
	try {
		await (notion.blocks.children.append as (args: unknown) => Promise<unknown>)({
			block_id: page_id,
			children: [
				{
					object: "block",
					type: "callout",
					callout: {
						icon: { type: "emoji", emoji: "🔗" },
						rich_text: [
							{ type: "text", text: { content: "Source: " } },
							{
								type: "text",
								text: { content: attribution.label, link: { url: attribution.url } },
							},
						],
					},
				},
			],
		});
	} catch {
		// Non-fatal.
	}
}
