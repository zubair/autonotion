import type { Client } from "@notionhq/client";
import type { GenSchemaProperty } from "./generateDatabase.js";

export type CreatedView = {
	view_id: string;
	name: string;
	type: string;
	url?: string;
};

export type DefaultViewsResult = {
	created: CreatedView[];
	errors: string[];
};

export async function createDefaultViews(
	notion: Client,
	database_id: string,
	data_source_id: string,
	schema_properties: GenSchemaProperty[],
): Promise<DefaultViewsResult> {
	const result: DefaultViewsResult = { created: [], errors: [] };

	const property_ids = await resolvePropertyIds(notion, data_source_id);
	if (!property_ids) {
		result.errors.push("Could not resolve property IDs from data source");
		return result;
	}

	const status_prop = schema_properties.find((p) => p.type === "status");
	const select_prop = schema_properties.find((p) => p.type === "select");
	const date_props = schema_properties.filter((p) => p.type === "date");
	const date_prop = date_props[0];
	const second_date_prop = date_props[1];

	const view_specs: ViewSpec[] = [];

	const group_prop = status_prop ?? select_prop;
	if (group_prop) {
		const property_id = property_ids.get(group_prop.name);
		if (property_id) {
			view_specs.push({
				name: `By ${group_prop.name}`,
				type: "board",
				configuration: {
					type: "board",
					group_by: {
						type: group_prop.type,
						property_id,
						...(group_prop.type === "status" ? { group_by: "group" } : {}),
						sort: { type: "manual" },
					},
				},
			});
		}
	}

	if (date_prop) {
		const property_id = property_ids.get(date_prop.name);
		if (property_id) {
			view_specs.push({
				name: `${date_prop.name} calendar`,
				type: "calendar",
				configuration: {
					type: "calendar",
					date_property_id: property_id,
				},
			});
		}
	}

	if (date_prop && second_date_prop) {
		const start_id = property_ids.get(date_prop.name);
		const end_id = property_ids.get(second_date_prop.name);
		if (start_id && end_id) {
			view_specs.push({
				name: "Timeline",
				type: "timeline",
				configuration: {
					type: "timeline",
					date_property_id: start_id,
					end_date_property_id: end_id,
				},
			});
		}
	}

	for (const spec of view_specs) {
		try {
			const created = (await (notion.views.create as (args: unknown) => Promise<{
				id: string;
				url?: string;
			}>)({
				database_id,
				data_source_id,
				name: spec.name,
				type: spec.type,
				configuration: spec.configuration,
			})) as { id: string; url?: string };
			result.created.push({
				view_id: created.id,
				name: spec.name,
				type: spec.type,
				url: created.url,
			});
		} catch (err) {
			result.errors.push(
				`${spec.name} (${spec.type}): ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	return result;
}

type ViewSpec = {
	name: string;
	type: string;
	configuration: unknown;
};

async function resolvePropertyIds(
	notion: Client,
	data_source_id: string,
): Promise<Map<string, string> | null> {
	try {
		const ds = (await (notion.dataSources.retrieve as (args: unknown) => Promise<{
			properties?: Record<string, { id?: string }>;
		}>)({ data_source_id })) as {
			properties?: Record<string, { id?: string }>;
		};
		if (!ds.properties) return null;
		const out = new Map<string, string>();
		for (const [name, value] of Object.entries(ds.properties)) {
			if (value?.id) out.set(name, value.id);
		}
		return out;
	} catch {
		return null;
	}
}
