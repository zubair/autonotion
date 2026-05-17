import Anthropic from "@anthropic-ai/sdk";
import type { PlaceholderBlock } from "./blockIdentify.js";
import { waitAnthropic } from "./pacers.js";

export type BlockContract = {
	block_id: string;
	kind: "text" | "code" | "table_row";
	semantic_role: string;
	expected_format: string;
	length_hint_chars: number;
	code_language: string;
	table_cell_schema: Array<{ header: string; expected_format: string }>;
};

const MODEL = "claude-sonnet-4-6";

const SYSTEM_PROMPT = `You analyze Notion template placeholder blocks and produce a per-block "contract" describing exactly what content belongs in each block.

For every placeholder, decide:
- kind: "text" for paragraph/heading/list/toggle/callout/quote; "code" for code blocks; "table_row" for inline-table rows
- semantic_role: 1-line description of the role this block plays in the parent template ("project overview narrative", "single OKR row", "API endpoint definition", "test case", etc.)
- expected_format: tight description of the expected content shape ("2-3 sentences plain prose", "bulleted list 3-5 items", "pseudocode in Swift", "5 cells: path/method/req/res/desc")
- length_hint_chars: soft character target (e.g. 400 for a paragraph, 200 for a single bullet)
- code_language: for code blocks only; language slug (swift, typescript, python, etc.); empty string otherwise
- table_cell_schema: for table_row only; one entry per header column with expected_format for each cell; empty array otherwise

Stay specific to the surrounding section path and parent heading. Use the existing italic placeholder text as the strongest hint for what content the template author intended.`;

export async function extractTemplateSchema(args: {
	page_title: string;
	placeholders: PlaceholderBlock[];
}): Promise<BlockContract[]> {
	if (args.placeholders.length === 0) return [];
	const apiKey = process.env.ANTHROPIC_API_KEY;
	if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");
	const client = new Anthropic({ apiKey });

	const tool = {
		name: "report_contracts",
		description: "Per-block content contract for every placeholder block in the template.",
		input_schema: {
			type: "object" as const,
			properties: {
				contracts: {
					type: "array",
					items: {
						type: "object",
						properties: {
							block_id: { type: "string" },
							kind: { type: "string", enum: ["text", "code", "table_row"] },
							semantic_role: { type: "string" },
							expected_format: { type: "string" },
							length_hint_chars: { type: "integer" },
							code_language: { type: "string" },
							table_cell_schema: {
								type: "array",
								items: {
									type: "object",
									properties: {
										header: { type: "string" },
										expected_format: { type: "string" },
									},
									required: ["header", "expected_format"],
								},
							},
						},
						required: [
							"block_id",
							"kind",
							"semantic_role",
							"expected_format",
							"length_hint_chars",
							"code_language",
							"table_cell_schema",
						],
					},
				},
			},
			required: ["contracts"],
		},
	};

	const brief = args.placeholders
		.map((p, i) => {
			const path = p.section_path.join(" / ");
			if (p.is_table_row) {
				const headers =
					p.table_headers && p.table_headers.length > 0
						? `headers: [${p.table_headers.join(", ")}]`
						: `cells: ${p.cell_count ?? "?"}`;
				return `${i + 1}. block_id=${p.block_id} block_kind=table_row section="${path}" ${headers}`;
			}
			const hint = p.is_italic_only
				? `italic placeholder text: "${p.current_text}"`
				: p.is_empty
					? "empty body"
					: `current text: "${p.current_text.slice(0, 120)}"`;
			const lang = p.language ? ` code_language_hint=${p.language}` : "";
			return `${i + 1}. block_id=${p.block_id} block_kind=${p.type}${lang} section="${path}" — ${hint}`;
		})
		.join("\n");

	const user = `Page title: ${args.page_title}

Placeholder blocks (document order):
${brief}

Call report_contracts with one contract object per placeholder. Always fill every required field. Use empty string "" or empty array [] when a field does not apply (e.g. code_language="" for text blocks, table_cell_schema=[] for non-table blocks).`;

	await waitAnthropic();
	const resp = await client.messages.create({
		model: MODEL,
		max_tokens: 4096,
		system: SYSTEM_PROMPT,
		tools: [tool as Anthropic.Messages.Tool],
		tool_choice: { type: "tool", name: "report_contracts" },
		messages: [{ role: "user", content: user }],
	});

	for (const block of resp.content) {
		if (block.type === "tool_use" && block.name === "report_contracts") {
			const input = block.input as { contracts?: BlockContract[] };
			return input.contracts ?? [];
		}
	}
	throw new Error("Claude did not return a report_contracts tool call");
}
