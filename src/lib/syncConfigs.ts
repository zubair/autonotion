import type { Client } from "@notionhq/client";
import { extractPageId } from "./introspect.js";

export const STATUS_OPTIONS = ["Active", "Paused", "Failed"] as const;
export type SyncStatus = (typeof STATUS_OPTIONS)[number];

export type SyncConfigRow = {
	row_id: string;
	template_page_id: string;
	template_url: string;
	source: string;
	source_config: string;
	status: SyncStatus;
	last_synced: string | null;
	last_sync_result: string;
	rows_created_total: number;
	error_count: number;
	page_mappings: Record<string, string>;
};

type DbResponse = {
	id: string;
	data_sources?: { id: string; name: string }[];
};

export async function createSyncConfigsDb(
	notion: Client,
	parent_page_url: string,
): Promise<{ database_id: string; data_source_id: string }> {
	const parent_page_id = extractPageId(parent_page_url);
	const resp = (await (notion.databases.create as (args: unknown) => Promise<DbResponse>)({
		parent: { type: "page_id", page_id: parent_page_id },
		title: [{ type: "text", text: { content: "AutoNotion Sync Configs" } }],
		initial_data_source: {
			properties: {
				"Template Page": { title: {} },
				"Template URL": { url: {} },
				"Template Page ID": { rich_text: {} },
				Source: { rich_text: {} },
				"Source Config": { rich_text: {} },
				Status: {
					select: {
						options: STATUS_OPTIONS.map((name, i) => ({
							name,
							color: (["green", "yellow", "red"] as const)[i],
						})),
					},
				},
				"Last Synced": { date: {} },
				"Last Sync Result": { rich_text: {} },
				"Rows Created Total": { number: {} },
				"Error Count": { number: {} },
				"Page Mappings": { rich_text: {} },
			},
		},
	})) as DbResponse;
	const ds = resp.data_sources?.[0]?.id;
	if (!ds) throw new Error("Sync Configs db created but no data_source_id returned.");
	setCachedConfigsDataSourceId(ds);
	return { database_id: resp.id, data_source_id: ds };
}

const CONFIGS_DB_TITLE = "AutoNotion Sync Configs";
let CACHED_CONFIGS_DS_ID: string | null = null;

export function setCachedConfigsDataSourceId(id: string): void {
	CACHED_CONFIGS_DS_ID = id;
}

export async function getConfigsDataSourceId(notion: Client): Promise<string> {
	if (process.env.CONFIGS_DATA_SOURCE_ID) return process.env.CONFIGS_DATA_SOURCE_ID;
	if (CACHED_CONFIGS_DS_ID) return CACHED_CONFIGS_DS_ID;
	const search = (await (notion.search as (args: unknown) => Promise<{
		results: unknown[];
	}>)({
		query: CONFIGS_DB_TITLE,
		filter: { value: "data_source", property: "object" },
		page_size: 25,
	})) as { results: unknown[] };
	type DsHit = {
		id: string;
		object?: string;
		name?: string;
		title?: { plain_text: string }[];
		created_time?: string;
		parent?: { type?: string; database_id?: string };
	};
	const hits = (search.results as DsHit[]).filter((h) => h.object === "data_source" || !h.object);
	const matches = hits.filter((h) => {
		const name = h.name ?? (h.title ?? []).map((t) => t.plain_text).join("");
		return name === CONFIGS_DB_TITLE;
	});
	if (matches.length === 0) {
		throw new Error(
			`Sync Configs database not found. Run setupConfigsDb to create one (titled "${CONFIGS_DB_TITLE}").`,
		);
	}
	matches.sort((a, b) => (b.created_time ?? "").localeCompare(a.created_time ?? ""));
	const ds_id = matches[0].id;
	if (!ds_id) {
		throw new Error(`Found "${CONFIGS_DB_TITLE}" but no data_source_id.`);
	}
	CACHED_CONFIGS_DS_ID = ds_id;
	return ds_id;
}

export async function findConfigByPage(
	notion: Client,
	template_page_id: string,
): Promise<SyncConfigRow | null> {
	const data_source_id = await getConfigsDataSourceId(notion);
	const res = (await (notion.dataSources.query as (args: unknown) => Promise<{
		results: NotionPage[];
	}>)({
		data_source_id,
		filter: {
			property: "Template Page ID",
			rich_text: { equals: template_page_id },
		},
		page_size: 5,
	})) as { results: NotionPage[] };
	const first = res.results[0];
	return first ? notionPageToConfigRow(first) : null;
}

export async function listActiveConfigs(notion: Client): Promise<SyncConfigRow[]> {
	const data_source_id = await getConfigsDataSourceId(notion);
	const out: SyncConfigRow[] = [];
	let cursor: string | undefined;
	while (true) {
		const res = (await (notion.dataSources.query as (args: unknown) => Promise<{
			results: NotionPage[];
			has_more: boolean;
			next_cursor: string | null;
		}>)({
			data_source_id,
			filter: { property: "Status", select: { equals: "Active" } },
			page_size: 50,
			start_cursor: cursor,
		})) as { results: NotionPage[]; has_more: boolean; next_cursor: string | null };
		for (const r of res.results) out.push(notionPageToConfigRow(r));
		if (!res.has_more || !res.next_cursor) break;
		cursor = res.next_cursor;
	}
	return out;
}

export async function createConfig(
	notion: Client,
	row: Omit<
		SyncConfigRow,
		"row_id" | "last_synced" | "last_sync_result" | "rows_created_total" | "error_count" | "page_mappings"
	>,
): Promise<string> {
	const data_source_id = await getConfigsDataSourceId(notion);
	const created = (await (notion.pages.create as (args: unknown) => Promise<{ id: string }>)({
		parent: { type: "data_source_id", data_source_id },
		properties: {
			"Template Page": { title: [{ type: "text", text: { content: row.template_url } }] },
			"Template URL": { url: row.template_url },
			"Template Page ID": {
				rich_text: [{ type: "text", text: { content: row.template_page_id } }],
			},
			Source: { rich_text: [{ type: "text", text: { content: row.source } }] },
			"Source Config": {
				rich_text: [{ type: "text", text: { content: row.source_config } }],
			},
			Status: { select: { name: row.status } },
			"Rows Created Total": { number: 0 },
			"Error Count": { number: 0 },
		},
	})) as { id: string };
	return created.id;
}

export async function setConfigStatus(
	notion: Client,
	row_id: string,
	status: SyncStatus,
): Promise<void> {
	await (notion.pages.update as (args: unknown) => Promise<unknown>)({
		page_id: row_id,
		properties: { Status: { select: { name: status } } },
	});
}

export async function archiveConfig(notion: Client, row_id: string): Promise<void> {
	await (notion.pages.update as (args: unknown) => Promise<unknown>)({
		page_id: row_id,
		in_trash: true,
	});
}

export async function updateConfigPostSync(
	notion: Client,
	row_id: string,
	patch: {
		last_synced: string;
		last_sync_result: string;
		rows_created_delta: number;
		ok: boolean;
		current_total: number;
		current_errors: number;
	},
): Promise<void> {
	const props: Record<string, unknown> = {
		"Last Synced": { date: { start: patch.last_synced } },
		"Last Sync Result": {
			rich_text: [{ type: "text", text: { content: patch.last_sync_result.slice(0, 1990) } }],
		},
		"Rows Created Total": { number: patch.current_total + patch.rows_created_delta },
	};
	if (!patch.ok) {
		const next_errors = patch.current_errors + 1;
		props["Error Count"] = { number: next_errors };
		if (next_errors >= 3) props.Status = { select: { name: "Failed" } };
	} else {
		props["Error Count"] = { number: 0 };
	}
	await (notion.pages.update as (args: unknown) => Promise<unknown>)({
		page_id: row_id,
		properties: props,
	});
}

type NotionPage = {
	id: string;
	properties: Record<string, unknown>;
};

function notionPageToConfigRow(page: NotionPage): SyncConfigRow {
	const p = page.properties as Record<string, unknown>;
	return {
		row_id: page.id,
		template_url: readUrl(p["Template URL"]),
		template_page_id: readRichText(p["Template Page ID"]),
		source: readRichText(p.Source),
		source_config: readRichText(p["Source Config"]),
		status: (readSelect(p.Status) as SyncStatus) ?? "Active",
		last_synced: readDate(p["Last Synced"]),
		last_sync_result: readRichText(p["Last Sync Result"]),
		rows_created_total: readNumber(p["Rows Created Total"]),
		error_count: readNumber(p["Error Count"]),
		page_mappings: parseMappings(readRichText(p["Page Mappings"])),
	};
}

function parseMappings(raw: string): Record<string, string> {
	if (!raw || !raw.trim()) return {};
	try {
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const out: Record<string, string> = {};
			for (const [k, v] of Object.entries(parsed)) {
				if (typeof v === "string") out[k] = v;
			}
			return out;
		}
	} catch {
		// fall through
	}
	return {};
}

export async function writePageMappings(
	notion: Client,
	row_id: string,
	mappings: Record<string, string>,
): Promise<void> {
	const json = JSON.stringify(mappings);
	const chunks = chunkRichText(json, 1900);
	await (notion.pages.update as (args: unknown) => Promise<unknown>)({
		page_id: row_id,
		properties: {
			"Page Mappings": {
				rich_text: chunks.map((content) => ({ type: "text", text: { content } })),
			},
		},
	});
}

function chunkRichText(s: string, max: number): string[] {
	if (s.length <= max) return [s];
	const out: string[] = [];
	for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max));
	return out;
}

function readRichText(v: unknown): string {
	const r = v as { rich_text?: { plain_text: string }[] };
	if (!r?.rich_text) return "";
	return r.rich_text.map((t) => t.plain_text).join("");
}
function readUrl(v: unknown): string {
	const r = v as { url?: string };
	return r?.url ?? "";
}
function readSelect(v: unknown): string {
	const r = v as { select?: { name: string } | null };
	return r?.select?.name ?? "";
}
function readDate(v: unknown): string | null {
	const r = v as { date?: { start: string } | null };
	return r?.date?.start ?? null;
}
function readNumber(v: unknown): number {
	const r = v as { number?: number | null };
	return r?.number ?? 0;
}
