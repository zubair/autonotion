import Anthropic from "@anthropic-ai/sdk";
import type { DataSourceSchema } from "./introspect.js";
import type { PurposeSpec } from "./purpose.js";
import { buildRowsToolSchema } from "./schemaToJsonSchema.js";
import { waitAnthropic } from "./pacers.js";

export type GeneratedRow = {
	properties: Record<string, unknown>;
	children: unknown[] | null;
	__source_record_id: string | null;
};

const MODEL = "claude-sonnet-4-6";

export async function generateRows(args: {
	purpose: PurposeSpec;
	data_source: DataSourceSchema;
	source_label: string;
	source_payload: string;
	max_rows: number;
}): Promise<{ rows: GeneratedRow[] }> {
	const apiKey = process.env.ANTHROPIC_API_KEY;
	if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");
	const client = new Anthropic({ apiKey });

	const input_schema = buildRowsToolSchema(args.data_source);

	const tool = {
		name: "write_rows",
		description: `Generate rows for the "${args.data_source.title}" data source. Emit native Notion API page-properties objects — values must use the exact Notion API request shape per property type (e.g. {"Status": {"status": {"name": "Done"}}}, {"Name": {"title": [{"type": "text", "text": {"content": "..."}}]}}).`,
		input_schema: input_schema as Anthropic.Messages.Tool.InputSchema,
	};

	const system = `You are a Notion template hydration assistant.

You generate rows for a Notion data source from external source data using the native Notion API request shape.

Rules:
1. Output must conform to the tool's input_schema exactly.
2. Every property in "properties" is required. If the source has no value for a property, set it to null.
3. For select / status / multi_select: use only the enum option names provided in the schema. If the source doesn't fit any option, leave the property null.
4. For relation: emit {"name": "<title>"} entries; the worker resolves names to page IDs in the related data source.
5. Emit at most ${args.max_rows} rows. Prefer the most informative ones if there are more.
6. Use "children" for long-form body content when the row represents a content item that should have a page body (reading list, journal, recipe, PRD). Otherwise pass null.
7. Don't invent data. Use null when uncertain. The user sees a gap callout for properties left empty.
8. __source_record_id MUST be copied VERBATIM from the source record's ID field (the value after "ID:" on the first line of each record block). DO NOT slugify, lowercase, or derive it from titles. This is the upsert key — wrong IDs cause duplicate rows on re-sync.
9. If a source record has no ID field, set __source_record_id to null.
10. The title property MUST be the source record's primary entity name VERBATIM (e.g. company name, person name, project name, message subject) — no embellishment, no appended tag-lines, no descriptors, no product categories, no formatting variations. Examples: use "Zenskar" (not "Zenskar – AI Billing Platform"), "Turnstile" (not "Turnstile – Quote-to-Cash"). Stable titles let the worker upsert across runs without creating duplicates.`;

	const user = `Template purpose:
${JSON.stringify(args.purpose, null, 2)}

Target data source: "${args.data_source.title}"
Properties to fill:
${args.data_source.properties.map((p) => (p.options ? `${p.name}: ${p.type} (options: ${p.options.join(" | ")})` : `${p.name}: ${p.type}`)).join("\n")}

Source: ${args.source_label}
Source payload:
${args.source_payload.slice(0, 12000)}

Call write_rows.`;

	await waitAnthropic();
	const resp = await client.messages.create({
		model: MODEL,
		max_tokens: 6144,
		system,
		tools: [tool],
		tool_choice: { type: "tool", name: "write_rows" },
		messages: [{ role: "user", content: user }],
	});

	for (const block of resp.content) {
		if (block.type === "tool_use" && block.name === "write_rows") {
			const input = block.input as { rows?: GeneratedRow[] };
			return { rows: input.rows ?? [] };
		}
	}
	throw new Error("Claude did not return a write_rows tool call");
}
