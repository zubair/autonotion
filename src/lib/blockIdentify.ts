import type { Client } from "@notionhq/client";
import { extractPageId } from "./introspect.js";

export type BlockKind =
	| "paragraph"
	| "heading_1"
	| "heading_2"
	| "heading_3"
	| "bulleted_list_item"
	| "numbered_list_item"
	| "to_do"
	| "toggle"
	| "callout"
	| "quote"
	| "code"
	| "table"
	| "table_row";

export type PlaceholderBlock = {
	block_id: string;
	type: BlockKind | string;
	depth: number;
	parent_heading: string;
	section_path: string[];
	current_text: string;
	is_italic_only: boolean;
	is_empty: boolean;
	is_table_row: boolean;
	cell_count?: number;
	table_headers?: string[];
	language?: string;
};

export type ContentBlock = {
	block_id: string;
	type: string;
	parent_heading: string;
	current_text: string;
};

export type BlockInspection = {
	page_id: string;
	page_title: string;
	placeholders: PlaceholderBlock[];
	all_content_summary: ContentBlock[];
};

const FILLABLE_TYPES = new Set([
	"paragraph",
	"heading_1",
	"heading_2",
	"heading_3",
	"bulleted_list_item",
	"numbered_list_item",
	"to_do",
	"toggle",
	"callout",
	"quote",
	"code",
	"table_row",
]);

export async function inspectPageBlocks(
	notion: Client,
	template_url: string,
): Promise<BlockInspection> {
	const page_id = extractPageId(template_url);
	const page = (await notion.pages.retrieve({ page_id })) as unknown as {
		properties?: Record<string, { type: string; title?: { plain_text: string }[] }>;
	};
	const page_title = readPageTitle(page);

	const placeholders: PlaceholderBlock[] = [];
	const all_blocks: ContentBlock[] = [];

	await walk(notion, page_id, 0, [], placeholders, all_blocks);

	return { page_id, page_title, placeholders, all_content_summary: all_blocks };
}

async function walk(
	notion: Client,
	block_id: string,
	depth: number,
	section_path: string[],
	placeholders: PlaceholderBlock[],
	all_blocks: ContentBlock[],
): Promise<void> {
	let cursor: string | undefined;
	let current_heading = section_path[section_path.length - 1] ?? "";
	let path = [...section_path];

	while (true) {
		const res = (await notion.blocks.children.list({
			block_id,
			start_cursor: cursor,
			page_size: 100,
		})) as unknown as {
			results: BlockObj[];
			has_more: boolean;
			next_cursor: string | null;
		};

		for (const block of res.results) {
			const type = block.type;
			const text = extractBlockText(block);

			if (type === "heading_1" || type === "heading_2" || type === "heading_3") {
				const level = Number(type.slice(-1));
				path = section_path.slice(0, Math.max(0, level - 1));
				path.push(text);
				current_heading = text;
			}

			all_blocks.push({
				block_id: block.id,
				type,
				parent_heading: current_heading,
				current_text: text.slice(0, 200),
			});

			if (type === "table") {
				const headers = await readTableHeaders(notion, block);
				let row_cursor: string | undefined;
				while (true) {
					const rows = (await notion.blocks.children.list({
						block_id: block.id,
						start_cursor: row_cursor,
						page_size: 100,
					})) as unknown as {
						results: BlockObj[];
						has_more: boolean;
						next_cursor: string | null;
					};
					for (const row of rows.results) {
						if (row.type !== "table_row") continue;
						const cells = ((row as unknown as { table_row?: { cells: { plain_text: string }[][] } })
							.table_row?.cells ?? []) as { plain_text: string }[][];
						const cell_text = cells.map((c) => c.map((t) => t.plain_text).join("")).join(" | ");
						const is_empty = cells.every((c) => c.every((t) => !t.plain_text?.trim()));
						all_blocks.push({
							block_id: row.id,
							type: "table_row",
							parent_heading: current_heading,
							current_text: cell_text.slice(0, 200),
						});
						if (is_empty) {
							placeholders.push({
								block_id: row.id,
								type: "table_row",
								depth: depth + 1,
								parent_heading: current_heading,
								section_path: path.slice(),
								current_text: "",
								is_italic_only: false,
								is_empty: true,
								is_table_row: true,
								cell_count: cells.length,
								table_headers: headers,
							});
						}
					}
					if (!rows.has_more || !rows.next_cursor) break;
					row_cursor = rows.next_cursor;
				}
				continue;
			}

			if (type === "child_database" || type === "child_page") continue;

			if (FILLABLE_TYPES.has(type) && type !== "table_row") {
				const flags = classify(block, text);
				if (flags.is_italic_only || flags.is_empty || flags.is_generic_code) {
					placeholders.push({
						block_id: block.id,
						type,
						depth,
						parent_heading: current_heading,
						section_path: path.slice(),
						current_text: text,
						is_italic_only: flags.is_italic_only,
						is_empty: flags.is_empty,
						is_table_row: false,
						language: flags.language,
					});
				}
			}

			if (block.has_children && type !== "child_database" && type !== "table") {
				await walk(notion, block.id, depth + 1, path, placeholders, all_blocks);
			}
		}

		if (!res.has_more || !res.next_cursor) return;
		cursor = res.next_cursor;
	}
}

type RichText = {
	plain_text: string;
	annotations?: { italic?: boolean; bold?: boolean };
};

type BlockObj = {
	id: string;
	type: string;
	has_children?: boolean;
} & Record<string, unknown>;

function extractBlockText(block: BlockObj): string {
	const payload = (block as Record<string, unknown>)[block.type] as
		| { rich_text?: RichText[]; cells?: RichText[][] }
		| undefined;
	if (!payload) return "";
	if (Array.isArray(payload.rich_text)) {
		return payload.rich_text.map((r) => r.plain_text).join("");
	}
	if (Array.isArray(payload.cells)) {
		return payload.cells.map((c) => c.map((t) => t.plain_text).join("")).join(" | ");
	}
	return "";
}

function classify(
	block: BlockObj,
	text: string,
): { is_italic_only: boolean; is_empty: boolean; is_generic_code: boolean; language?: string } {
	const payload = (block as Record<string, unknown>)[block.type] as
		| { rich_text?: RichText[]; language?: string }
		| undefined;
	const trimmed = text.trim();
	const is_empty = trimmed.length === 0;
	let is_italic_only = false;
	if (payload && Array.isArray(payload.rich_text) && payload.rich_text.length > 0) {
		is_italic_only = payload.rich_text.every((r) =>
			Boolean(r.annotations?.italic) && !r.annotations?.bold,
		);
	}
	const is_generic_code =
		block.type === "code" &&
		(trimmed.length === 0 ||
			/^(\/\/|#).*\b(placeholder|tbd|todo)\b/i.test(trimmed) ||
			trimmed.length < 30);
	return {
		is_italic_only: is_italic_only && !is_empty,
		is_empty,
		is_generic_code,
		language: payload?.language,
	};
}

async function readTableHeaders(notion: Client, table_block: BlockObj): Promise<string[]> {
	const has_column_header = Boolean(
		(table_block as unknown as { table?: { has_column_header?: boolean } }).table?.has_column_header,
	);
	if (!has_column_header) return [];
	try {
		const rows = (await notion.blocks.children.list({
			block_id: table_block.id,
			page_size: 1,
		})) as unknown as { results: BlockObj[] };
		const first = rows.results[0];
		if (!first || first.type !== "table_row") return [];
		const cells = ((first as unknown as { table_row?: { cells: RichText[][] } }).table_row?.cells ??
			[]) as RichText[][];
		return cells.map((c) => c.map((t) => t.plain_text).join(""));
	} catch {
		return [];
	}
}

function readPageTitle(page: {
	properties?: Record<string, { type: string; title?: { plain_text: string }[] }>;
}): string {
	if (!page.properties) return "(untitled)";
	for (const prop of Object.values(page.properties)) {
		if (prop.type === "title" && prop.title) {
			return prop.title.map((t) => t.plain_text).join("") || "(untitled)";
		}
	}
	return "(untitled)";
}
