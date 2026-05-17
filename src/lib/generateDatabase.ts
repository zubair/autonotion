import Anthropic from "@anthropic-ai/sdk";
import type { Client } from "@notionhq/client";
import { extractPageId } from "./introspect.js";
import { waitAnthropic } from "./pacers.js";

export type GenSchemaProperty = {
	name: string;
	type:
		| "title"
		| "select"
		| "multi_select"
		| "number"
		| "date"
		| "checkbox"
		| "rich_text"
		| "url"
		| "email"
		| "phone_number"
		| "status";
	options: string[];
	colors: string[];
	format: string;
};

export type GenSchema = {
	title: string;
	emoji: string;
	cover_query: string;
	properties: GenSchemaProperty[];
	sample_rows: Array<Record<string, string | number | boolean | string[]>>;
};

export type GenWorkspaceSchema = {
	hub_title: string;
	hub_emoji: string;
	tagline: string;
	databases: GenSchema[];
};

const MODEL = "claude-sonnet-4-6";
const ALLOWED_COLORS = new Set([
	"default",
	"gray",
	"brown",
	"orange",
	"yellow",
	"green",
	"blue",
	"purple",
	"pink",
	"red",
]);
const ALLOWED_FORMATS = new Set([
	"number",
	"number_with_commas",
	"percent",
	"dollar",
	"euro",
	"pound",
	"yen",
	"rupee",
	"won",
	"yuan",
	"real",
	"lira",
	"rupiah",
	"franc",
	"hong_kong_dollar",
	"new_zealand_dollar",
	"krona",
	"norwegian_krone",
	"mexican_peso",
	"rand",
	"new_taiwan_dollar",
	"danish_krone",
	"zloty",
	"baht",
	"forint",
	"koruna",
	"shekel",
	"chilean_peso",
	"philippine_peso",
	"dirham",
	"colombian_peso",
	"riyal",
	"ringgit",
	"leu",
	"argentine_peso",
	"uruguayan_peso",
	"peruvian_sol",
]);

export async function generateDatabaseSchema(description: string): Promise<GenSchema> {
	const apiKey = process.env.ANTHROPIC_API_KEY;
	if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");
	const client = new Anthropic({ apiKey });

	const tool = {
		name: "emit_database",
		description: "Emit a Notion database schema with sample rows.",
		input_schema: {
			type: "object" as const,
			properties: {
				title: { type: "string", description: "2-4 word database title." },
				emoji: { type: "string", description: "Single emoji that represents the database." },
				cover_query: {
					type: "string",
					description: "2-3 word Unsplash search query for the cover image.",
				},
				properties: schemaPropertiesSchema(),
				sample_rows: schemaSampleRowsSchema(),
			},
			required: ["title", "emoji", "cover_query", "properties", "sample_rows"],
		},
	};

	const user = `Design a Notion database for: "${description}"

Rules:
- title: 2-4 words max, no emoji in the string (emoji goes in emoji field).
- exactly one property with type=title (the primary entity name).
- 4-7 properties total.
- 5-8 realistic, SPECIFIC sample rows (not lorem ipsum).
- For select/multi_select/status properties: options and colors arrays MUST be the same length. Use allowed colors only: default, gray, brown, orange, yellow, green, blue, purple, pink, red.
- For number properties: use one of the allowed formats. Default to "number" if unsure.
- For properties that do not need options/colors/format, return empty array [] or empty string "".

Call emit_database.`;

	await waitAnthropic();
	const resp = await client.messages.create({
		model: MODEL,
		max_tokens: 4096,
		tools: [tool as Anthropic.Messages.Tool],
		tool_choice: { type: "tool", name: "emit_database" },
		messages: [{ role: "user", content: user }],
	});
	for (const block of resp.content) {
		if (block.type === "tool_use" && block.name === "emit_database") {
			return block.input as GenSchema;
		}
	}
	throw new Error("Claude did not return emit_database tool call");
}

export async function generateWorkspaceSchema(description: string): Promise<GenWorkspaceSchema> {
	const apiKey = process.env.ANTHROPIC_API_KEY;
	if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");
	const client = new Anthropic({ apiKey });

	const tool = {
		name: "emit_workspace",
		description: "Emit a multi-database Notion workspace plan.",
		input_schema: {
			type: "object" as const,
			properties: {
				hub_title: { type: "string", description: "2-4 word workspace name, no emoji." },
				hub_emoji: { type: "string", description: "Single emoji for the hub page." },
				tagline: { type: "string", description: "One short sentence describing the workspace." },
				databases: {
					type: "array",
					description: "3-4 linked databases under the hub page.",
					items: {
						type: "object",
						properties: {
							title: { type: "string" },
							emoji: { type: "string" },
							cover_query: { type: "string" },
							properties: schemaPropertiesSchema(),
							sample_rows: schemaSampleRowsSchema(),
						},
						required: ["title", "emoji", "cover_query", "properties", "sample_rows"],
					},
				},
			},
			required: ["hub_title", "hub_emoji", "tagline", "databases"],
		},
	};

	const user = `Design a Notion workspace for: "${description}"

Rules:
- 3-4 databases total.
- Each database: title 2-4 words, single emoji, 4-7 properties (exactly one title-type), 4-6 realistic specific sample rows.
- For select/multi_select/status: options and colors arrays SAME length. Allowed colors: default, gray, brown, orange, yellow, green, blue, purple, pink, red.
- For unused fields return [] or "".

Call emit_workspace.`;

	await waitAnthropic();
	const resp = await client.messages.create({
		model: MODEL,
		max_tokens: 8192,
		tools: [tool as Anthropic.Messages.Tool],
		tool_choice: { type: "tool", name: "emit_workspace" },
		messages: [{ role: "user", content: user }],
	});
	for (const block of resp.content) {
		if (block.type === "tool_use" && block.name === "emit_workspace") {
			return block.input as GenWorkspaceSchema;
		}
	}
	throw new Error("Claude did not return emit_workspace tool call");
}

function schemaPropertiesSchema(): Record<string, unknown> {
	return {
		type: "array",
		items: {
			type: "object",
			properties: {
				name: { type: "string" },
				type: {
					type: "string",
					enum: [
						"title",
						"select",
						"multi_select",
						"number",
						"date",
						"checkbox",
						"rich_text",
						"url",
						"email",
						"phone_number",
						"status",
					],
				},
				options: {
					type: "array",
					items: { type: "string" },
					description: "For select/multi_select/status only. Empty array otherwise.",
				},
				colors: {
					type: "array",
					items: { type: "string" },
					description:
						"Same length as options. Allowed: default,gray,brown,orange,yellow,green,blue,purple,pink,red.",
				},
				format: {
					type: "string",
					description:
						"For number type only. dollar/percent/number/etc. Empty string otherwise.",
				},
			},
			required: ["name", "type", "options", "colors", "format"],
		},
	};
}

function schemaSampleRowsSchema(): Record<string, unknown> {
	return {
		type: "array",
		items: {
			type: "object",
			additionalProperties: true,
			description:
				"Map of property name → value. For multi_select, value is an array of option names.",
		},
	};
}

export type CreatedDatabase = {
	database_id: string;
	data_source_id: string;
	title: string;
	url: string;
	rows_created: number;
};

export async function createDatabaseFromSchema(
	notion: Client,
	parent_page_url_or_id: string,
	schema: GenSchema,
): Promise<CreatedDatabase> {
	const parent_page_id = parent_page_url_or_id.includes("/")
		? extractPageId(parent_page_url_or_id)
		: parent_page_url_or_id;
	const props = buildNotionProperties(schema.properties);
	const cover_url = unsplashCoverUrl(schema.cover_query || schema.title);
	const create_resp = (await (notion.databases.create as (args: unknown) => Promise<{
		id: string;
		url: string;
		data_sources?: { id: string; name?: string }[];
	}>)({
		parent: { type: "page_id", page_id: parent_page_id },
		icon: emojiIcon(schema.emoji),
		cover: { type: "external", external: { url: cover_url } },
		title: [{ type: "text", text: { content: schema.title } }],
		initial_data_source: { properties: props.properties },
	})) as { id: string; url: string; data_sources?: { id: string; name?: string }[] };

	const data_source_id = create_resp.data_sources?.[0]?.id;
	if (!data_source_id) throw new Error("Created DB returned no data_source_id");

	let rows_created = 0;
	for (const row of schema.sample_rows ?? []) {
		try {
			const row_props = buildRowProperties(schema.properties, row, props.title_name);
			if (!row_props) continue;
			await (notion.pages.create as (args: unknown) => Promise<unknown>)({
				parent: { type: "data_source_id", data_source_id },
				properties: row_props,
			});
			rows_created += 1;
		} catch {
			// skip individual row failure
		}
	}

	return {
		database_id: create_resp.id,
		data_source_id,
		title: schema.title,
		url: create_resp.url,
		rows_created,
	};
}

export async function createHubPage(
	notion: Client,
	parent_page_url_or_id: string,
	workspace: GenWorkspaceSchema,
): Promise<{ hub_page_id: string; hub_url: string }> {
	const parent_page_id = parent_page_url_or_id.includes("/")
		? extractPageId(parent_page_url_or_id)
		: parent_page_url_or_id;
	const cover_url = unsplashCoverUrl(`${workspace.hub_title} workspace`);
	const resp = (await (notion.pages.create as (args: unknown) => Promise<{ id: string; url: string }>)({
		parent: { type: "page_id", page_id: parent_page_id },
		icon: emojiIcon(workspace.hub_emoji || "🏠"),
		cover: { type: "external", external: { url: cover_url } },
		properties: {
			title: { title: [{ type: "text", text: { content: workspace.hub_title } }] },
		},
	})) as { id: string; url: string };
	return { hub_page_id: resp.id, hub_url: resp.url };
}

export async function appendHubIntro(
	notion: Client,
	hub_page_id: string,
	workspace: GenWorkspaceSchema,
): Promise<void> {
	const children: unknown[] = [
		{
			object: "block",
			type: "callout",
			callout: {
				rich_text: [{ type: "text", text: { content: workspace.tagline || workspace.hub_title } }],
				icon: { type: "emoji", emoji: workspace.hub_emoji || "✨" },
				color: "blue_background",
			},
		},
		{ object: "block", type: "divider", divider: {} },
		{
			object: "block",
			type: "heading_2",
			heading_2: {
				rich_text: [{ type: "text", text: { content: "🚀 Getting Started" } }],
			},
		},
		{
			object: "block",
			type: "bulleted_list_item",
			bulleted_list_item: {
				rich_text: [
					{ type: "text", text: { content: "Open any database above and start using it." } },
				],
			},
		},
		{
			object: "block",
			type: "bulleted_list_item",
			bulleted_list_item: {
				rich_text: [
					{ type: "text", text: { content: "Sample rows are starter data — edit or delete freely." } },
				],
			},
		},
		{
			object: "block",
			type: "bulleted_list_item",
			bulleted_list_item: {
				rich_text: [
					{
						type: "text",
						text: {
							content:
								"Run setupSync on any database here to keep it auto-synced from a real data source.",
						},
					},
				],
			},
		},
	];
	await (notion.blocks.children.append as (args: unknown) => Promise<unknown>)({
		block_id: hub_page_id,
		children,
	});
}

function buildNotionProperties(props: GenSchemaProperty[]): {
	properties: Record<string, unknown>;
	title_name: string;
} {
	const out: Record<string, unknown> = {};
	let title_name = "Name";
	for (const p of props) {
		switch (p.type) {
			case "title":
				out[p.name] = { title: {} };
				title_name = p.name;
				break;
			case "select":
				out[p.name] = { select: { options: optionList(p) } };
				break;
			case "multi_select":
				out[p.name] = { multi_select: { options: optionList(p) } };
				break;
			case "status":
				out[p.name] = { status: { options: optionList(p) } };
				break;
			case "number":
				out[p.name] = {
					number: {
						format: ALLOWED_FORMATS.has(p.format) ? p.format : "number",
					},
				};
				break;
			case "date":
				out[p.name] = { date: {} };
				break;
			case "checkbox":
				out[p.name] = { checkbox: {} };
				break;
			case "rich_text":
				out[p.name] = { rich_text: {} };
				break;
			case "url":
				out[p.name] = { url: {} };
				break;
			case "email":
				out[p.name] = { email: {} };
				break;
			case "phone_number":
				out[p.name] = { phone_number: {} };
				break;
		}
	}
	if (!Object.values(out).some((v) => (v as { title?: unknown }).title !== undefined)) {
		out[title_name] = { title: {} };
	}
	return { properties: out, title_name };
}

function optionList(p: GenSchemaProperty): { name: string; color: string }[] {
	const colors = p.colors ?? [];
	return (p.options ?? []).map((opt, i) => ({
		name: opt,
		color: ALLOWED_COLORS.has(colors[i]) ? colors[i] : "default",
	}));
}

function buildRowProperties(
	schema_props: GenSchemaProperty[],
	row: Record<string, unknown>,
	title_name: string,
): Record<string, unknown> | null {
	const out: Record<string, unknown> = {};
	const by_name = new Map(schema_props.map((p) => [p.name, p]));
	for (const [key, value] of Object.entries(row)) {
		const spec = by_name.get(key);
		if (!spec) continue;
		const built = buildPropValue(spec, value);
		if (built !== null) out[key] = built;
	}
	if (!out[title_name]) {
		out[title_name] = { title: [{ type: "text", text: { content: "(untitled)" } }] };
	}
	return Object.keys(out).length === 0 ? null : out;
}

function buildPropValue(spec: GenSchemaProperty, value: unknown): unknown | null {
	if (value === null || value === undefined) return null;
	switch (spec.type) {
		case "title":
			return { title: [{ type: "text", text: { content: String(value) } }] };
		case "rich_text":
			return { rich_text: [{ type: "text", text: { content: String(value) } }] };
		case "url": {
			const s = String(value);
			return { url: s.length > 0 ? s : null };
		}
		case "email": {
			const s = String(value);
			return { email: s.length > 0 ? s : null };
		}
		case "phone_number": {
			const s = String(value);
			return { phone_number: s.length > 0 ? s : null };
		}
		case "number":
			return typeof value === "number" ? { number: value } : { number: Number(value) };
		case "checkbox":
			return { checkbox: Boolean(value) };
		case "date": {
			if (typeof value === "string") return { date: { start: value } };
			return null;
		}
		case "select":
			return { select: { name: String(value) } };
		case "status":
			return { status: { name: String(value) } };
		case "multi_select": {
			const arr = Array.isArray(value) ? value : [value];
			return { multi_select: arr.map((v) => ({ name: String(v) })) };
		}
		default:
			return null;
	}
}

function emojiIcon(emoji: string): { type: "emoji"; emoji: string } {
	return { type: "emoji", emoji: emoji && emoji.length <= 4 ? emoji : "📋" };
}

function unsplashCoverUrl(query: string): string {
	return `https://source.unsplash.com/1600x400/?${encodeURIComponent(query)}`;
}
