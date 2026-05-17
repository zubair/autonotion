import Anthropic from "@anthropic-ai/sdk";
import type { TemplateIntrospection, DataSourceSchema } from "./introspect.js";
import { waitAnthropic } from "./pacers.js";

export type PurposeSpec = {
	template_type: string;
	primary_entity: string;
	related_entities: string[];
	what_a_filled_row_describes: string;
	fill_strategy: string;
	recommended_sources: string[];
	per_database: {
		title: string;
		role: string;
		fill_priority: number;
	}[];
};

const MODEL = "claude-sonnet-4-6";

const SYSTEM_PROMPT = `You are a Notion template analyst. Given a template page title and a structured listing of its embedded databases, infer:

- What kind of workspace this template is for (CRM, content tracker, project board, etc.).
- What the primary entity is (Contact, Video, Task, etc.).
- Which data sources would best populate it (Gmail, GitHub, YouTube, Linear, doc-site crawl, etc.).
- For each database, what role it plays and the order it should be filled.

Be specific. Avoid generic answers like "data tracker." Lean on concrete property names.`;

export async function inferPurpose(intro: TemplateIntrospection): Promise<PurposeSpec> {
	const apiKey = process.env.ANTHROPIC_API_KEY;
	if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set in .env");
	const client = new Anthropic({ apiKey });

	const tool = {
		name: "report_purpose",
		description: "Report the inferred purpose of this Notion template.",
		input_schema: {
			type: "object" as const,
			properties: {
				template_type: { type: "string" },
				primary_entity: { type: "string" },
				related_entities: { type: "array", items: { type: "string" } },
				what_a_filled_row_describes: { type: "string" },
				fill_strategy: { type: "string" },
				recommended_sources: { type: "array", items: { type: "string" } },
				per_database: {
					type: "array",
					items: {
						type: "object",
						properties: {
							title: { type: "string" },
							role: { type: "string" },
							fill_priority: { type: "integer" },
						},
						required: ["title", "role", "fill_priority"],
					},
				},
			},
			required: [
				"template_type",
				"primary_entity",
				"related_entities",
				"what_a_filled_row_describes",
				"fill_strategy",
				"recommended_sources",
				"per_database",
			],
		},
	};

	const user_msg = JSON.stringify(
		{
			page_title: intro.page_title,
			databases: intro.databases.map((db) => ({
				title: db.title,
				data_sources: db.data_sources.map((ds) => ({
					title: ds.title,
					properties: ds.properties.map(propertyLine),
				})),
			})),
		},
		null,
		2,
	);

	await waitAnthropic();
	const resp = await client.messages.create({
		model: MODEL,
		max_tokens: 1024,
		system: SYSTEM_PROMPT,
		tools: [tool],
		tool_choice: { type: "tool", name: "report_purpose" },
		messages: [{ role: "user", content: user_msg }],
	});

	for (const block of resp.content) {
		if (block.type === "tool_use" && block.name === "report_purpose") {
			return block.input as PurposeSpec;
		}
	}
	throw new Error("Claude did not return a report_purpose tool call");
}

function propertyLine(p: { name: string; type: string; options?: string[] }): string {
	return p.options ? `${p.name}:${p.type}(${p.options.join("|")})` : `${p.name}:${p.type}`;
}

export function summarizePurpose(p: PurposeSpec): string {
	return [
		`type: ${p.template_type}`,
		`primary: ${p.primary_entity}`,
		`related: ${p.related_entities.join(", ") || "(none)"}`,
		`sources: ${p.recommended_sources.join(", ")}`,
	].join(" | ");
}

export function describePerDatabase(p: PurposeSpec): string[] {
	const arr = Array.isArray(p.per_database) ? p.per_database : [];
	return [...arr]
		.sort((a, b) => a.fill_priority - b.fill_priority)
		.map((d) => `[${d.fill_priority}] ${d.title}: ${d.role}`);
}
