import Anthropic from "@anthropic-ai/sdk";
import type { PlaceholderBlock } from "./blockIdentify.js";
import type { BlockContract } from "./blockExtractSchema.js";
import { waitAnthropic } from "./pacers.js";

export type InferredBlockContent = {
	block_id: string;
	payload: Record<string, unknown>;
};

const MODEL = "claude-sonnet-4-6";

const RICH_TEXT_ARRAY = {
	type: "array",
	items: {
		type: "object",
		properties: {
			type: { type: "string", enum: ["text"] },
			text: {
				type: "object",
				properties: {
					content: { type: "string", maxLength: 2000 },
					link: {
						anyOf: [
							{
								type: "object",
								properties: { url: { type: "string" } },
								required: ["url"],
							},
							{ type: "null" },
						],
					},
				},
				required: ["content"],
			},
			annotations: {
				type: "object",
				properties: {
					bold: { type: "boolean" },
					italic: { type: "boolean" },
					strikethrough: { type: "boolean" },
					underline: { type: "boolean" },
					code: { type: "boolean" },
					color: { type: "string" },
				},
			},
		},
		required: ["type", "text"],
	},
};

const BLOCK_COLORS = [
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
	"gray_background",
	"brown_background",
	"orange_background",
	"yellow_background",
	"green_background",
	"blue_background",
	"purple_background",
	"pink_background",
	"red_background",
];

const CODE_LANGUAGES = [
	"abap","arduino","bash","basic","c","clojure","coffeescript","c++","c#","css","dart","diff",
	"docker","elixir","elm","erlang","flow","fortran","f#","gherkin","glsl","go","graphql","groovy",
	"haskell","html","java","javascript","json","julia","kotlin","latex","less","lisp","livescript",
	"lua","makefile","markdown","markup","matlab","mermaid","nix","objective-c","ocaml","pascal",
	"perl","php","plain text","powershell","prolog","protobuf","python","r","reason","ruby","rust",
	"sass","scala","scheme","scss","shell","sql","swift","typescript","vb.net","verilog","vhdl",
	"visual basic","webassembly","xml","yaml",
];

export async function inferBlockContent(args: {
	placeholders: PlaceholderBlock[];
	contracts?: BlockContract[];
	project_context: string;
	source_label: string;
	source_payload: string;
}): Promise<{ content: InferredBlockContent[] }> {
	if (args.placeholders.length === 0) return { content: [] };
	const apiKey = process.env.ANTHROPIC_API_KEY;
	if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");
	const client = new Anthropic({ apiKey });

	const contracts_by_id = new Map<string, BlockContract>();
	for (const c of args.contracts ?? []) contracts_by_id.set(c.block_id, c);

	const items_schema = args.placeholders.map((p) =>
		buildVariant(p, contracts_by_id.get(p.block_id)),
	);

	const tool = {
		name: "fill_blocks",
		description:
			"For every placeholder block, emit a Notion block update payload. Each entry is {block_id, payload} where payload is the type-specific Notion block object (e.g. {paragraph: {rich_text: [...]}}).",
		input_schema: {
			type: "object",
			properties: {
				content: {
					type: "array",
					description: "Exactly one entry per placeholder, in document order.",
					items: { anyOf: items_schema },
				},
			},
			required: ["content"],
		} as Anthropic.Messages.Tool.InputSchema,
	};

	const brief = args.placeholders
		.map((p, i) => {
			const c = contracts_by_id.get(p.block_id);
			const path = p.section_path.join(" / ");
			const hint = c
				? `role: ${c.semantic_role} | format: ${c.expected_format} | target ~${c.length_hint_chars}ch${c.code_language ? ` | lang: ${c.code_language}` : ""}`
				: p.is_table_row
					? `kind: table_row${p.table_headers?.length ? ` headers: [${p.table_headers.join(", ")}]` : ""}`
					: p.is_italic_only
						? `kind: ${p.type} placeholder: "${p.current_text}"`
						: `kind: ${p.type}`;
			return `${i + 1}. block_id=${p.block_id} section="${path}" — ${hint}`;
		})
		.join("\n");

	const user = `Fill these placeholder blocks in a Notion template using native Notion block payloads.

Project context:
${args.project_context}

Source: ${args.source_label}
Source payload:
${args.source_payload.slice(0, 12000)}

Placeholders (in document order):
${brief}

Call fill_blocks. For each placeholder, emit {block_id, payload} where payload uses the exact Notion block shape for that block kind. Use the rich_text array form for all text (annotations + links supported). Where the source has nothing useful, return short conservative content prefixed with "TBD:".`;

	await waitAnthropic();
	const resp = await client.messages.create({
		model: MODEL,
		max_tokens: 8192,
		tools: [tool],
		tool_choice: { type: "tool", name: "fill_blocks" },
		messages: [{ role: "user", content: user }],
	});

	for (const block of resp.content) {
		if (block.type === "tool_use" && block.name === "fill_blocks") {
			const input = block.input as { content?: InferredBlockContent[] };
			return { content: input.content ?? [] };
		}
	}
	throw new Error("Claude did not return a fill_blocks tool call");
}

function buildVariant(
	p: PlaceholderBlock,
	c: BlockContract | undefined,
): Record<string, unknown> {
	const block_kind = inferBlockKind(p, c);
	const block_id_const = { type: "string", enum: [p.block_id] };
	switch (block_kind) {
		case "code":
			return wrap(block_id_const, {
				code: {
					type: "object",
					properties: {
						rich_text: RICH_TEXT_ARRAY,
						language: c?.code_language && CODE_LANGUAGES.includes(c.code_language)
							? { type: "string", enum: [c.code_language] }
							: { type: "string", enum: CODE_LANGUAGES },
						caption: { type: "array", items: { type: "object" } },
					},
					required: ["rich_text", "language"],
				},
			});
		case "table_row": {
			const cell_count =
				c?.table_cell_schema && c.table_cell_schema.length > 0
					? c.table_cell_schema.length
					: (p.cell_count ?? p.table_headers?.length ?? 1);
			return wrap(block_id_const, {
				table_row: {
					type: "object",
					properties: {
						cells: {
							type: "array",
							minItems: cell_count,
							maxItems: cell_count,
							items: RICH_TEXT_ARRAY,
							description:
								c?.table_cell_schema?.length
									? c.table_cell_schema
											.map((s, i) => `cell ${i + 1} (${s.header}): ${s.expected_format}`)
											.join("; ")
									: `Exactly ${cell_count} cells in header order.`,
						},
					},
					required: ["cells"],
				},
			});
		}
		case "to_do":
			return wrap(block_id_const, {
				to_do: textBlockShape({ extra: { checked: { type: "boolean" } } }),
			});
		case "heading_1":
		case "heading_2":
		case "heading_3":
			return wrap(block_id_const, {
				[block_kind]: textBlockShape({ extra: { is_toggleable: { type: "boolean" } } }),
			});
		case "callout":
			return wrap(block_id_const, {
				callout: textBlockShape({
					extra: {
						icon: {
							type: "object",
							properties: {
								type: { type: "string", enum: ["emoji"] },
								emoji: { type: "string" },
							},
						},
					},
				}),
			});
		default:
			return wrap(block_id_const, { [block_kind]: textBlockShape() });
	}
}

function inferBlockKind(p: PlaceholderBlock, c: BlockContract | undefined): string {
	if (c?.kind === "code") return "code";
	if (c?.kind === "table_row" || p.is_table_row) return "table_row";
	return p.type;
}

function textBlockShape(opts?: { extra?: Record<string, unknown> }): Record<string, unknown> {
	const properties: Record<string, unknown> = {
		rich_text: RICH_TEXT_ARRAY,
		color: { type: "string", enum: BLOCK_COLORS },
	};
	if (opts?.extra) {
		for (const [k, v] of Object.entries(opts.extra)) properties[k] = v;
	}
	return {
		type: "object",
		properties,
		required: ["rich_text"],
	};
}

function wrap(
	block_id_const: Record<string, unknown>,
	payload_props: Record<string, unknown>,
): Record<string, unknown> {
	return {
		type: "object",
		properties: {
			block_id: block_id_const,
			payload: {
				type: "object",
				properties: payload_props,
				required: Object.keys(payload_props),
			},
		},
		required: ["block_id", "payload"],
	};
}
