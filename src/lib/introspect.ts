import type { Client } from "@notionhq/client";

export type PropertySpec = {
	name: string;
	type: string;
	options?: string[];
};

export type DataSourceSchema = {
	data_source_id: string;
	title: string;
	properties: PropertySpec[];
};

export type DatabaseSchema = {
	database_id: string;
	title: string;
	data_sources: DataSourceSchema[];
};

export type TemplateIntrospection = {
	page_id: string;
	page_title: string;
	databases: DatabaseSchema[];
	child_pages: { page_id: string; title: string }[];
	notes: string[];
};

const HEX_32_RE = /([0-9a-fA-F]{32})/;
const UUID_RE = /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/;

export function extractPageId(url: string): string {
	const uuidMatch = url.match(UUID_RE);
	if (uuidMatch) return normalizeId(uuidMatch[1]);
	const hexMatch = url.match(HEX_32_RE);
	if (hexMatch) return normalizeId(hexMatch[1]);
	throw new Error(`Could not extract Notion page ID from URL: ${url}`);
}

function normalizeId(raw: string): string {
	const compact = raw.replace(/-/g, "").toLowerCase();
	if (compact.length !== 32) throw new Error(`Invalid Notion ID length: ${compact}`);
	return `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
}

export async function introspectTemplate(
	notion: Client,
	page_url: string,
): Promise<TemplateIntrospection> {
	const page_id = extractPageId(page_url);
	const notes: string[] = [];

	let page: unknown;
	try {
		page = await notion.pages.retrieve({ page_id });
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (/is a database/i.test(msg)) {
			return await introspectAsDatabase(notion, page_id, notes);
		}
		throw err;
	}
	const page_title = extractPageTitle(page);

	const databases: DatabaseSchema[] = [];
	const child_pages: { page_id: string; title: string }[] = [];
	const seen_db_ids = new Set<string>();

	await walkForDatabases(notion, page_id, databases, child_pages, notes, seen_db_ids, 0);

	return { page_id, page_title, databases, child_pages, notes };
}

const MAX_INTROSPECT_DEPTH = 6;

async function walkForDatabases(
	notion: Client,
	block_id: string,
	databases: DatabaseSchema[],
	child_pages: { page_id: string; title: string }[],
	notes: string[],
	seen: Set<string>,
	depth: number,
): Promise<void> {
	if (depth > MAX_INTROSPECT_DEPTH) return;
	for await (const block of iterateChildren(notion, block_id)) {
		const blockTitle =
			((block as unknown as Record<string, { title?: string }>)[block.type]?.title) ?? "";
		if (block.type === "child_database") {
			const db_id = block.id;
			if (seen.has(db_id)) continue;
			seen.add(db_id);
			try {
				const db = await notion.databases.retrieve({ database_id: db_id });
				const db_title =
					("title" in db && Array.isArray((db as { title: { plain_text: string }[] }).title)
						? plainText((db as { title: { plain_text: string }[] }).title)
						: undefined) ||
					blockTitle ||
					"(untitled)";
				const data_sources = await collectDataSources(notion, db_id);
				databases.push({ database_id: db_id, title: db_title, data_sources });
			} catch (err) {
				notes.push(`Failed to retrieve database ${db_id}: ${errMsg(err)}`);
			}
			continue;
		}
		if (block.type === "child_page") {
			child_pages.push({ page_id: block.id, title: blockTitle || "(untitled)" });
			continue;
		}
		const has_children = (block as unknown as { has_children?: boolean }).has_children;
		const is_layout =
			block.type === "column_list" ||
			block.type === "column" ||
			block.type === "toggle" ||
			block.type === "synced_block" ||
			block.type === "callout" ||
			block.type === "quote";
		if (has_children && (is_layout || depth < MAX_INTROSPECT_DEPTH - 1)) {
			await walkForDatabases(notion, block.id, databases, child_pages, notes, seen, depth + 1);
		}
	}
}

async function introspectAsDatabase(
	notion: Client,
	database_id: string,
	notes: string[],
): Promise<TemplateIntrospection> {
	try {
		const db = (await notion.databases.retrieve({ database_id })) as unknown as {
			id: string;
			title?: { plain_text: string }[];
			parent?: { type: string; page_id?: string };
		};
		const db_title = plainText(db.title) || "(untitled database)";
		const data_sources = await collectDataSources(notion, database_id);
		return {
			page_id: db.parent?.page_id ?? database_id,
			page_title: db_title,
			databases: [{ database_id, title: db_title, data_sources }],
			child_pages: [],
			notes: [
				`URL pointed to a database (not a page). Treated as a single-database template.`,
				...notes,
			],
		};
	} catch (err) {
		throw new Error(`Failed to introspect as database: ${errMsg(err)}`);
	}
}

async function collectDataSources(notion: Client, database_id: string): Promise<DataSourceSchema[]> {
	const db = (await notion.databases.retrieve({ database_id })) as unknown as {
		data_sources?: { id: string; name?: string }[];
		properties?: Record<string, NotionProperty>;
		title?: { plain_text: string }[];
	};
	if (db.data_sources && db.data_sources.length > 0) {
		const out: DataSourceSchema[] = [];
		for (const ref of db.data_sources) {
			try {
				const ds = (await notion.dataSources.retrieve({ data_source_id: ref.id })) as unknown as {
					id: string;
					name?: string;
					title?: { plain_text: string }[];
					properties: Record<string, NotionProperty>;
				};
				out.push({
					data_source_id: ds.id,
					title: ds.name ?? plainText(ds.title) ?? ref.name ?? "(untitled)",
					properties: summarizeProperties(ds.properties),
				});
			} catch (err) {
				out.push({
					data_source_id: ref.id,
					title: ref.name ?? "(retrieve-failed)",
					properties: [],
				});
			}
		}
		return out;
	}
	if (db.properties) {
		return [
			{
				data_source_id: database_id,
				title: plainText(db.title) ?? "(legacy single-source database)",
				properties: summarizeProperties(db.properties),
			},
		];
	}
	return [];
}

type NotionProperty = {
	type: string;
	select?: { options: { name: string }[] };
	multi_select?: { options: { name: string }[] };
	status?: { options: { name: string }[] };
	[k: string]: unknown;
};

function summarizeProperties(props: Record<string, NotionProperty>): PropertySpec[] {
	return Object.entries(props).map(([name, p]) => {
		const spec: PropertySpec = { name, type: p.type };
		if (p.type === "select" && p.select?.options) {
			spec.options = p.select.options.map((o) => o.name);
		} else if (p.type === "multi_select" && p.multi_select?.options) {
			spec.options = p.multi_select.options.map((o) => o.name);
		} else if (p.type === "status" && p.status?.options) {
			spec.options = p.status.options.map((o) => o.name);
		}
		return spec;
	});
}

async function* iterateChildren(notion: Client, block_id: string) {
	let cursor: string | undefined;
	while (true) {
		const res = await notion.blocks.children.list({ block_id, start_cursor: cursor, page_size: 100 });
		for (const b of res.results) {
			yield b as { id: string; type: string } & Record<string, unknown>;
		}
		if (!res.has_more || !res.next_cursor) return;
		cursor = res.next_cursor;
	}
}

function extractPageTitle(page: unknown): string {
	const p = page as {
		properties?: Record<string, { type: string; title?: { plain_text: string }[] }>;
	};
	if (!p.properties) return "(untitled)";
	for (const prop of Object.values(p.properties)) {
		if (prop.type === "title" && prop.title) {
			return plainText(prop.title) ?? "(untitled)";
		}
	}
	return "(untitled)";
}

function plainText(rt: { plain_text: string }[] | undefined): string | undefined {
	if (!rt || rt.length === 0) return undefined;
	const joined = rt.map((r) => r.plain_text).join("");
	return joined.length > 0 ? joined : undefined;
}

function errMsg(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
