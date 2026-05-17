import type { Client } from "@notionhq/client";
import { extractPageId } from "./introspect.js";

export type TemplateInfo = {
	id: string;
	name: string;
	is_default: boolean;
};

export type ListTemplatesResult = {
	database_id: string;
	data_source_id: string;
	data_source_title: string;
	templates: TemplateInfo[];
};

export async function listDatabaseTemplates(
	notion: Client,
	database_url_or_id: string,
	data_source_id_override?: string,
): Promise<ListTemplatesResult> {
	const { database_id, data_source_id, data_source_title } = await resolveDataSource(
		notion,
		database_url_or_id,
		data_source_id_override,
	);
	const resp = (await (notion.dataSources.listTemplates as (args: unknown) => Promise<{
		templates: TemplateInfo[];
	}>)({ data_source_id })) as { templates?: TemplateInfo[] };
	return {
		database_id,
		data_source_id,
		data_source_title,
		templates: resp.templates ?? [],
	};
}

export type CreateRowsFromTemplateResult = {
	database_id: string;
	data_source_id: string;
	template_used: { id: string; name: string } | null;
	created: { page_id: string; url?: string }[];
	errors: string[];
};

export async function createRowsFromTemplate(args: {
	notion: Client;
	database_url_or_id: string;
	count: number;
	template_name?: string;
	timezone?: string;
	data_source_id?: string;
	wait_for_content?: boolean;
	wait_timeout_ms?: number;
}): Promise<CreateRowsFromTemplateResult> {
	const { notion, database_url_or_id, count, template_name, timezone } = args;
	const { database_id, data_source_id } = await resolveDataSource(
		notion,
		database_url_or_id,
		args.data_source_id,
	);

	const templates_resp = (await (notion.dataSources.listTemplates as (a: unknown) => Promise<{
		templates: TemplateInfo[];
	}>)({ data_source_id })) as { templates?: TemplateInfo[] };
	const templates = templates_resp.templates ?? [];

	let chosen: TemplateInfo | null = null;
	if (template_name) {
		const needle = template_name.toLowerCase().trim();
		chosen =
			templates.find((t) => t.name.toLowerCase() === needle) ??
			templates.find((t) => t.name.toLowerCase().includes(needle)) ??
			null;
		if (!chosen) {
			throw new Error(
				`No template matching "${template_name}". Available: ${templates.map((t) => t.name).join(", ") || "(none)"}`,
			);
		}
	} else {
		chosen = templates.find((t) => t.is_default) ?? null;
	}

	const template_param: Record<string, unknown> = chosen
		? { type: "template_id", template_id: chosen.id }
		: { type: "default" };
	if (timezone) template_param.timezone = timezone;

	const safe_count = Math.max(1, Math.min(count, 25));
	const errors: string[] = [];
	const created: { page_id: string; url?: string }[] = [];

	for (let i = 0; i < safe_count; i += 1) {
		try {
			const page = (await (notion.pages.create as (a: unknown) => Promise<{
				id: string;
				url?: string;
			}>)({
				parent: { type: "data_source_id", data_source_id },
				template: template_param,
			})) as { id: string; url?: string };
			created.push({ page_id: page.id, url: page.url });
		} catch (err) {
			errors.push(err instanceof Error ? err.message : String(err));
		}
	}

	if (args.wait_for_content && created.length > 0) {
		const timeout_ms = args.wait_timeout_ms ?? 15000;
		const deadline = Date.now() + timeout_ms;
		for (const c of created) {
			while (Date.now() < deadline) {
				try {
					const resp = (await (notion.blocks.children.list as (a: unknown) => Promise<{
						results: unknown[];
					}>)({ block_id: c.page_id, page_size: 1 })) as { results: unknown[] };
					if (resp.results.length > 0) break;
				} catch {
					break;
				}
				await new Promise((r) => setTimeout(r, 1500));
			}
		}
	}

	return {
		database_id,
		data_source_id,
		template_used: chosen ? { id: chosen.id, name: chosen.name } : null,
		created,
		errors,
	};
}

async function resolveDataSource(
	notion: Client,
	database_url_or_id: string,
	explicit_data_source_id?: string,
): Promise<{
	database_id: string;
	data_source_id: string;
	data_source_title: string;
	all_data_sources: { id: string; name?: string }[];
}> {
	const database_id = database_url_or_id.includes("/")
		? extractPageId(database_url_or_id)
		: database_url_or_id;
	const db = (await (notion.databases.retrieve as (a: unknown) => Promise<{
		data_sources?: { id: string; name?: string }[];
	}>)({ database_id })) as { data_sources?: { id: string; name?: string }[] };
	const all = db.data_sources ?? [];
	if (all.length === 0) {
		throw new Error(`Database ${database_id} has no data sources.`);
	}
	let chosen = all[0];
	if (explicit_data_source_id) {
		const match = all.find((d) => d.id === explicit_data_source_id);
		if (!match) {
			throw new Error(
				`data_source_id "${explicit_data_source_id}" not in database ${database_id}. Available: ${all.map((d) => `${d.id} (${d.name})`).join(", ")}`,
			);
		}
		chosen = match;
	} else if (all.length > 1) {
		throw new Error(
			`Database ${database_id} has ${all.length} data sources; pass data_source_id explicitly. Available: ${all.map((d) => `${d.id} (${d.name})`).join(", ")}`,
		);
	}
	return {
		database_id,
		data_source_id: chosen.id,
		data_source_title: chosen.name ?? "",
		all_data_sources: all,
	};
}
