import { Worker, WebhookVerificationError } from "@notionhq/workers";
import * as crypto from "node:crypto";
import { j } from "@notionhq/workers/schema-builder";
import * as Schema from "@notionhq/workers/schema";
import { introspectTemplate } from "./lib/introspect.js";
import type { DataSourceSchema } from "./lib/introspect.js";
import { inferPurpose, summarizePurpose, describePerDatabase } from "./lib/purpose.js";
import { generateRows } from "./lib/generateRows.js";
import { writeRows, createRelationResolver } from "./lib/writeRows.js";
import "./lib/sources/index.js";
import { loadSource, describeRegistry, registerSource } from "./lib/sources/registry.js";
import { fetchGmailMessages, summarizeGmail, gmailMessageUrl } from "./lib/sources/gmail.js";
import { inspectPageBlocks } from "./lib/blockIdentify.js";
import type { PlaceholderBlock, ContentBlock } from "./lib/blockIdentify.js";
import { inferBlockContent } from "./lib/blockInfer.js";
import type { InferredBlockContent } from "./lib/blockInfer.js";
import { applyBlockContent } from "./lib/blockApply.js";
import { extractTemplateSchema } from "./lib/blockExtractSchema.js";
import type { BlockContract } from "./lib/blockExtractSchema.js";
import {
	generateDatabaseSchema,
	generateWorkspaceSchema,
	createDatabaseFromSchema,
	createHubPage,
	appendHubIntro,
} from "./lib/generateDatabase.js";
import { createDefaultViews } from "./lib/createDefaultViews.js";
import { listDatabaseTemplates, createRowsFromTemplate } from "./lib/templateApply.js";
import { postRunSummaryComment } from "./lib/runComment.js";
import {
	setExaPacer,
	setFirecrawlPacer,
	setAnthropicPacer,
	setGmailPacer,
} from "./lib/pacers.js";
import {
	createSyncConfigsDb,
	createConfig,
	findConfigByPage,
	listActiveConfigs,
	updateConfigPostSync,
	setConfigStatus,
	archiveConfig,
	writePageMappings,
} from "./lib/syncConfigs.js";
import { extractPageId } from "./lib/introspect.js";

type JSONValue = string | number | boolean | null | JSONValue[] | { [k: string]: JSONValue };

const worker = new Worker();
export default worker;

const googleAuth = worker.oauth("googleAuth", {
	name: "google-oauth",
	authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
	tokenEndpoint: "https://oauth2.googleapis.com/token",
	scope: "https://www.googleapis.com/auth/gmail.readonly",
	clientId: process.env.GOOGLE_CLIENT_ID ?? "",
	clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
	authorizationParams: {
		access_type: "offline",
		prompt: "consent",
	},
});

registerSource({
	id: "gmail",
	display_name: "Gmail",
	description:
		"Fetches recent Gmail messages via OAuth. Each record carries from/subject/date/snippet/body. Use 'gmail' for last 20 inbox messages, or 'gmail:<query>' for a Gmail search-syntax query (e.g. 'gmail:from:customer subject:demo', 'gmail:label:starred newer_than:14d').",
	best_for: ["CRM", "Contacts", "Sales pipeline", "Customer log", "Outreach tracker"],
	requires_env: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
	matches: (raw) => raw === "gmail" || raw.startsWith("gmail:"),
	fetch: async (raw) => {
		const query = raw === "gmail" ? "in:inbox" : raw.slice("gmail:".length).trim() || "in:inbox";
		const access_token = await googleAuth.accessToken();
		const records = await fetchGmailMessages({ access_token, query, limit: 20 });
		const by_id = new Map(records.map((r) => [r.id, r]));
		return {
			source_label: `Gmail (${records.length} messages for "${query}").`,
			source_payload: summarizeGmail(records),
			attribute: (id) => {
				const r = by_id.get(id);
				return r ? { label: r.subject || r.from_email, url: gmailMessageUrl(id) } : null;
			},
		};
	},
});

worker.tool("hydrateTemplate", {
	title: "Hydrate Template",
	description:
		"Hydrate a duplicated Notion template page from a real data source. Reads the page's database schemas, infers their purpose via Claude, generates schema-conformant rows, and writes them back into the template.",
	schema: j.object({
		template_url: j
			.string()
			.describe("Notion URL of the duplicated template page in the user's workspace."),
		source: j
			.string()
			.describe(
				"Data source identifier. Examples: 'gmail:<gmail query>', 'exa:<query>', 'docs:<url>', 'firecrawl-crawl:<url>', 'mantics-build-graph:<id>'.",
			),
		dry_run: j
			.boolean()
			.describe(
				"When true, skip the Notion writes and return the rows Claude generated for inspection.",
			),
	}),
	execute: async ({ template_url, source, dry_run }, { notion }): Promise<JSONValue> => {
		try {
			return await runHydrate({ notion, template_url, source, dry_run });
		} catch (err) {
			return {
				status: "error",
				template_url,
				source,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

async function runHydrate(args: {
	notion: unknown;
	template_url: string;
	source: string;
	dry_run: boolean;
}): Promise<JSONValue> {
	const { notion, template_url, source, dry_run } = args;
	const notionClient = notion as Parameters<typeof introspectTemplate>[0];
	const intro = await introspectTemplate(notionClient, template_url);
	if (intro.databases.length === 0) {
		return {
			status: "no_databases",
			page_id: intro.page_id,
			page_title: intro.page_title,
			note: "No embedded databases found on this page. Hydration only supports row-based databases right now.",
		};
	}

	const purpose = await inferPurpose(intro);
	const { source_label, source_payload, attribute } = await loadSource(source, { notion });

	const all_data_sources: DataSourceSchema[] = intro.databases.flatMap((db) => db.data_sources);
	const ordered = orderByPriority(all_data_sources, purpose);
	const resolver = createRelationResolver();

	let config = null as Awaited<ReturnType<typeof findConfigByPage>>;
	if (!dry_run) {
		try {
			config = await findConfigByPage(notionClient, intro.page_id);
		} catch {
			config = null;
		}
	}
	const mappings: Record<string, string> = config?.page_mappings ?? {};

	const per_database: JSONValue[] = [];
	let mappings_changed = false;

	const gen_results = await Promise.allSettled(
		ordered.map(async ({ db_title, ds }) => {
			const { rows } = await generateRows({
				purpose,
				data_source: ds,
				source_label,
				source_payload,
				max_rows: 12,
			});
			return { db_title, ds, rows };
		}),
	);

	for (const r of gen_results) {
		if (r.status !== "fulfilled") {
			per_database.push({
				database: "(generate failed)",
				data_source: "?",
				error: String(r.reason),
			});
			continue;
		}
		const { db_title, ds, rows } = r.value;

		if (dry_run) {
			per_database.push({
				database: db_title,
				data_source: ds.title,
				generated_rows: rows.length,
				preview: rows.slice(0, 3) as JSONValue,
			});
			continue;
		}

		const write = await writeRows({
			notion: notionClient,
			ds,
			rows,
			all_data_sources,
			resolver,
			attribute,
			mappings_in: mappings,
		});
		for (const [k, v] of Object.entries(write.mappings)) {
			if (mappings[k] !== v) {
				mappings[k] = v;
				mappings_changed = true;
			}
		}
		per_database.push({
			database: db_title,
			data_source: ds.title,
			generated_rows: rows.length,
			created: write.created,
			updated: write.updated,
			skipped: write.skipped,
			errors: write.errors,
			properties_used: write.properties_used,
			properties_unused: write.properties_unused,
			sample_pages: write.created_pages.slice(0, 3).map((p) => ({
				page_id: p.page_id,
				title: p.title,
				source_record_id: p.source_record_id ?? "",
			})),
		});
	}

	if (!dry_run && config && mappings_changed) {
		try {
			await writePageMappings(notionClient, config.row_id, mappings);
		} catch (err) {
			console.error("writePageMappings failed", err instanceof Error ? err.message : err);
		}
	}

	const gaps: { data_source: string; unused: string[] }[] = [];
	for (const entry of per_database) {
		const e = entry as { data_source?: string; properties_unused?: string[] } & Record<string, unknown>;
		if (e.data_source && Array.isArray(e.properties_unused) && e.properties_unused.length > 0) {
			gaps.push({ data_source: e.data_source, unused: e.properties_unused as string[] });
		}
	}

	if (!dry_run && gaps.length > 0) {
		await appendGapsCallout(notionClient, intro.page_id, gaps);
	}

	let comment_posted: { posted: boolean; comment_id?: string; error?: string } | undefined;
	if (!dry_run) {
		const summary_rows = per_database
			.map((entry) => {
				const e = entry as Record<string, unknown>;
				return {
					data_source: String(e.data_source ?? ""),
					created: typeof e.created === "number" ? e.created : 0,
					updated: typeof e.updated === "number" ? e.updated : 0,
					skipped: typeof e.skipped === "number" ? e.skipped : 0,
					errors_count: Array.isArray(e.errors) ? e.errors.length : 0,
				};
			})
			.filter((r) => r.data_source.length > 0);
		if (summary_rows.length > 0) {
			comment_posted = await postRunSummaryComment(notionClient, intro.page_id, {
				template_url,
				per_database: summary_rows,
				gaps: gaps.map((g) => `${g.data_source}: ${g.unused.join(", ")}`),
			});
		}
	}

	return {
		status: dry_run ? "previewed" : "hydrated",
		comment_posted: comment_posted ? Boolean(comment_posted.posted) : false,
		comment_error: comment_posted?.error ?? null,
		template_url,
		page_id: intro.page_id,
		page_title: intro.page_title,
		source,
		source_label,
		purpose_summary: summarizePurpose(purpose),
		purpose_per_database: describePerDatabase(purpose),
		results: per_database,
		gaps: gaps.map((g) => `${g.data_source}: ${g.unused.join(", ")}`),
		notes: intro.notes,
	};
}

worker.webhook("onNotionEvent", {
	title: "Notion event subscription",
	description:
		"Receives Notion-side webhook events (page updated, comment added, child created, etc.). When the event affects a registered Sync Configs row or template page, triggers a hydrate. Configure by creating a Notion webhook subscription pointing at this endpoint's URL.",
	execute: async (events, { notion }) => {
		for (const event of events) {
			try {
				if (await handleNotionVerification(event)) continue;
				verifyNotionSignature(event);
				const body = (event.body ?? {}) as NotionEventBody;
				console.log(
					"onNotionEvent",
					JSON.stringify({
						deliveryId: event.deliveryId,
						type: body.type,
						entity: body.entity,
					}),
				);
				const result = await routeNotionEvent(notion, body);
				if (result) console.log("onNotionEvent result", JSON.stringify(result));
			} catch (err) {
				console.error(
					"onNotionEvent error",
					err instanceof Error ? err.message : String(err),
				);
			}
		}
	},
});

type NotionEventBody = {
	type?: string;
	entity?: { id?: string; type?: string };
	data?: Record<string, unknown>;
	verification_token?: string;
	challenge?: string;
};

function verifyNotionSignature(event: { rawBody?: string; headers?: Record<string, string> }): void {
	const secret = process.env.NOTION_WEBHOOK_SECRET;
	if (!secret) return;
	const headers = event.headers ?? {};
	const signature =
		headers["x-notion-signature"] ?? headers["X-Notion-Signature"] ?? "";
	const raw = event.rawBody ?? "";
	if (!signature) {
		throw new WebhookVerificationError("Missing X-Notion-Signature header");
	}
	const provided = signature.startsWith("sha256=") ? signature.slice(7) : signature;
	const expected = crypto.createHmac("sha256", secret).update(raw).digest("hex");
	const a = Buffer.from(provided, "hex");
	const b = Buffer.from(expected, "hex");
	if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
		throw new WebhookVerificationError("Invalid Notion webhook signature");
	}
}

async function handleNotionVerification(event: { body: unknown }): Promise<boolean> {
	const body = event.body as NotionEventBody;
	if (!body) return false;
	if (typeof body.verification_token === "string") {
		console.log("notion-verification-token", body.verification_token);
		return true;
	}
	if (typeof body.challenge === "string") {
		console.log("notion-challenge", body.challenge);
		return true;
	}
	return false;
}

async function routeNotionEvent(
	notion: unknown,
	body: NotionEventBody,
): Promise<JSONValue | null> {
	const page_id = body.entity?.id;
	if (!page_id) return null;
	try {
		const cfg = await findConfigByPage(notion as Parameters<typeof findConfigByPage>[0], page_id);
		if (cfg && cfg.status === "Active") {
			console.log(`onNotionEvent → re-hydrating config ${cfg.row_id} (${cfg.template_url})`);
			const result = await runHydrate({
				notion,
				template_url: cfg.template_url,
				source: cfg.source,
				dry_run: false,
			});
			return {
				triggered: "runHydrate",
				template_url: cfg.template_url,
				result,
			};
		}
	} catch (err) {
		console.error(
			"routeNotionEvent lookup failed",
			err instanceof Error ? err.message : String(err),
		);
	}
	return null;
}

worker.webhook("hydrateWebhook", {
	title: "Hydrate via webhook",
	description:
		"Curl-callable mirror of hydrateTemplate. Body: { template_url, source, dry_run? }. Requires NOTION_API_TOKEN env to be set on the deployed worker.",
	execute: async (events, { notion }) => {
		for (const event of events) {
			const body = (event.body ?? {}) as {
				template_url?: string;
				source?: string;
				dry_run?: boolean;
			};
			if (!body.template_url || !body.source) {
				console.log("webhook missing template_url or source", body);
				continue;
			}
			try {
				const result = await runHydrate({
					notion,
					template_url: body.template_url,
					source: body.source,
					dry_run: Boolean(body.dry_run),
				});
				console.log(JSON.stringify({ deliveryId: event.deliveryId, result }));
			} catch (err) {
				console.error(
					"webhook hydrate failed",
					err instanceof Error ? err.message : String(err),
				);
			}
		}
	},
});

worker.tool("inspectPageBlocks", {
	title: "Inspect Page Blocks",
	description:
		"Walk the block tree of a Notion page and return all placeholder blocks — italic-only paragraphs, empty toggles, empty inline-table rows, generic code blocks — with their parent heading and section path. Read-only. Use this when the user wants to fill prose/inline-table sections of a template page (not its embedded databases).",
	hints: { readOnlyHint: true },
	schema: j.object({
		template_url: j.string().describe("Notion URL of the template page to inspect."),
	}),
	outputSchema: j.anyOf(
		j.object({
			status: j.enum("ok"),
			page_id: j.string(),
			page_title: j.string(),
			placeholder_count: j.number(),
			placeholders: j.array(
				j.object({
					block_id: j.string(),
					type: j.string(),
					section_path: j.array(j.string()),
					current_text: j.string(),
					is_italic_only: j.boolean(),
					is_empty: j.boolean(),
					is_table_row: j.boolean(),
					cell_count: j.number(),
					table_headers: j.array(j.string()),
					language: j.string(),
				}),
			),
		}),
		j.object({
			status: j.enum("error"),
			template_url: j.string(),
			error: j.string(),
		}),
	),
	execute: async ({ template_url }, { notion }): Promise<JSONValue> => {
		try {
			const out = await inspectPageBlocks(notion, template_url);
			return {
				status: "ok",
				page_id: out.page_id,
				page_title: out.page_title,
				placeholder_count: out.placeholders.length,
				placeholders: out.placeholders.map(placeholderSummary),
			};
		} catch (err) {
			return {
				status: "error",
				template_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("extractTemplateSchema", {
	title: "Extract Template Block Schema",
	description:
		"For a Notion page, walk its block tree and use Claude to derive a per-block content contract: kind (text/code/table_row), semantic role, expected format, length hint, code language, and table cell schema. Output feeds into inferBlockContent for strictly-constrained content generation. Read-only — no Notion writes.",
	hints: { readOnlyHint: true },
	schema: j.object({
		template_url: j.string().describe("Notion URL of the template page."),
	}),
	outputSchema: j.anyOf(
		j.object({
			status: j.enum("ok"),
			page_id: j.string(),
			page_title: j.string(),
			placeholder_count: j.number(),
			contract_count: j.number(),
			contracts: j.array(
				j.object({
					block_id: j.string(),
					kind: j.string(),
					semantic_role: j.string(),
					expected_format: j.string(),
					length_hint_chars: j.number(),
					code_language: j.string(),
					table_cell_schema: j.array(
						j.object({ header: j.string(), expected_format: j.string() }),
					),
				}),
			),
		}),
		j.object({
			status: j.enum("no_placeholders"),
			page_id: j.string(),
			page_title: j.string(),
		}),
		j.object({
			status: j.enum("error"),
			template_url: j.string(),
			error: j.string(),
		}),
	),
	execute: async ({ template_url }, { notion }): Promise<JSONValue> => {
		try {
			const inspection = await inspectPageBlocks(notion, template_url);
			if (inspection.placeholders.length === 0) {
				return {
					status: "no_placeholders",
					page_id: inspection.page_id,
					page_title: inspection.page_title,
				};
			}
			const contracts = await extractTemplateSchema({
				page_title: inspection.page_title,
				placeholders: inspection.placeholders,
			});
			return {
				status: "ok",
				page_id: inspection.page_id,
				page_title: inspection.page_title,
				placeholder_count: inspection.placeholders.length,
				contract_count: contracts.length,
				contracts: contracts as unknown as JSONValue,
			};
		} catch (err) {
			return {
				status: "error",
				template_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("inferBlockContent", {
	title: "Infer Block Content",
	description:
		"For every placeholder block on a Notion page, generate replacement content via Claude — constrained by extracted per-block contracts when available. Returns a content_map array of {block_id, type, ...content}. Does NOT write to Notion — use applyBlockContent after this. Use when you want to preview what would be filled before applying.",
	hints: { readOnlyHint: true },
	schema: j.object({
		template_url: j.string().describe("Notion URL of the template page."),
		project_context: j
			.string()
			.describe(
				"Short plain-language description of the project this template describes. Determines specificity of generated content.",
			),
		source: j
			.string()
			.describe(
				"Data source identifier. Examples: 'mock-crm', 'gmail', 'gmail:<query>', 'exa:<query>', 'docs', 'docs:<root_url>', 'firecrawl:<url>', 'firecrawl-crawl:<url>', 'mantics-build-graph:<id>'. Use 'none' if project_context is sufficient.",
			),
	}),
	execute: async ({ template_url, project_context, source }, { notion }): Promise<JSONValue> => {
		try {
			const inspection = await inspectPageBlocks(notion, template_url);
			if (inspection.placeholders.length === 0) {
				return {
					status: "no_placeholders",
					page_id: inspection.page_id,
					page_title: inspection.page_title,
					note: "No placeholder blocks detected.",
				};
			}
			const contracts = await extractTemplateSchema({
				page_title: inspection.page_title,
				placeholders: inspection.placeholders,
			});
			const { source_label, source_payload } =
				source === "none"
					? { source_label: "(none)", source_payload: "(no source)" }
					: await loadSource(source, { notion });
			const { content } = await inferBlockContent({
				placeholders: inspection.placeholders,
				contracts,
				project_context,
				source_label,
				source_payload,
			});
			return {
				status: "ok",
				page_id: inspection.page_id,
				page_title: inspection.page_title,
				source,
				source_label,
				placeholder_count: inspection.placeholders.length,
				contract_count: contracts.length,
				content_count: content.length,
				contracts: contracts as unknown as JSONValue,
				content_map: content as unknown as JSONValue,
			};
		} catch (err) {
			return {
				status: "error",
				template_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("applyBlockContent", {
	title: "Apply Block Content",
	description:
		"Write an already-generated content_map back to a Notion page. Updates each block in place (paragraph/heading/list/toggle/callout text, code blocks, inline table rows). Pair with inferBlockContent.",
	schema: j.object({
		template_url: j.string().describe("Notion URL of the template page."),
		content_map_json: j
			.string()
			.describe(
				'JSON-encoded array of {block_id, type, text_markdown?|code?|language?|cells?} produced by inferBlockContent. Pass the content_map field verbatim.',
			),
	}),
	execute: async ({ template_url, content_map_json }, { notion }): Promise<JSONValue> => {
		try {
			const content = parseContentMap(content_map_json);
			const inspection = await inspectPageBlocks(notion, template_url);
			const types = new Map<string, string>();
			for (const b of inspection.all_content_summary) types.set(b.block_id, b.type);
			const out = await applyBlockContent(notion, content, types);
			return {
				status: "ok",
				page_id: inspection.page_id,
				page_title: inspection.page_title,
				updated: out.updated,
				skipped: out.skipped,
				errors: out.errors,
				per_block: out.per_block as unknown as JSONValue,
			};
		} catch (err) {
			return {
				status: "error",
				template_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("hydratePageBody", {
	title: "Hydrate Page Body",
	description:
		"Orchestrator: identifies placeholder blocks, extracts per-block content contracts via Claude, infers content under those contracts, then writes back to Notion. Fills every prose section, inline-table row, and code block on a template page from a project description and optional source. Use for prose-heavy templates (tech spec, PRD, project plan) where database-row hydrate doesn't apply.",
	schema: j.object({
		template_url: j.string().describe("Notion URL of the template page."),
		project_context: j
			.string()
			.describe(
				"Plain-language description of the project. Drives specificity of generated content.",
			),
		source: j
			.string()
			.describe(
				"Source identifier. Examples: 'none', 'mock-crm', 'gmail', 'gmail:<query>', 'docs', 'docs:<url>', 'exa:<query>', 'firecrawl-crawl:<url>', 'mantics-build-graph:<id>'.",
			),
	}),
	execute: async ({ template_url, project_context, source }, { notion }): Promise<JSONValue> => {
		try {
			const inspection = await inspectPageBlocks(notion, template_url);
			if (inspection.placeholders.length === 0) {
				return {
					status: "no_placeholders",
					page_id: inspection.page_id,
					page_title: inspection.page_title,
				};
			}
			const contracts = await extractTemplateSchema({
				page_title: inspection.page_title,
				placeholders: inspection.placeholders,
			});
			const { source_label, source_payload } =
				source === "none"
					? { source_label: "(none)", source_payload: "(no source)" }
					: await loadSource(source, { notion });
			const { content } = await inferBlockContent({
				placeholders: inspection.placeholders,
				contracts,
				project_context,
				source_label,
				source_payload,
			});
			const types = new Map<string, string>();
			for (const b of inspection.all_content_summary) types.set(b.block_id, b.type);
			const apply = await applyBlockContent(notion, content, types);
			return {
				status: "hydrated",
				page_id: inspection.page_id,
				page_title: inspection.page_title,
				source_label,
				placeholder_count: inspection.placeholders.length,
				contract_count: contracts.length,
				content_count: content.length,
				updated: apply.updated,
				skipped: apply.skipped,
				errors: apply.errors,
			};
		} catch (err) {
			return {
				status: "error",
				template_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("inspectPage", {
	title: "Inspect Page",
	description:
		"Read schema of a Notion template page and infer its purpose. Returns databases + properties + Claude-inferred template type, primary entity, related entities, recommended sources, and per-database fill order. Read-only; no Notion writes.",
	hints: { readOnlyHint: true },
	schema: j.object({
		template_url: j
			.string()
			.describe("Notion URL of the template page the agent should hydrate."),
	}),
	outputSchema: j.anyOf(
		j.object({
			status: j.enum("ok"),
			page_id: j.string(),
			page_title: j.string(),
			database_count: j.number(),
			child_page_count: j.number(),
			notes: j.array(j.string()),
			installed_sources: j.array(
				j.object({
					id: j.string(),
					display_name: j.string(),
					description: j.string(),
					best_for: j.array(j.string()),
					available: j.boolean(),
					missing_env: j.array(j.string()),
					match_score: j.number(),
				}),
			),
			databases: j.array(
				j.object({
					database_id: j.string(),
					title: j.string(),
					data_sources: j.array(
						j.object({
							data_source_id: j.string(),
							title: j.string(),
							properties: j.array(j.string()),
						}),
					),
				}),
			),
			purpose: j
				.object({
					template_type: j.string(),
					primary_entity: j.string(),
					related_entities: j.array(j.string()),
					what_a_filled_row_describes: j.string(),
					recommended_sources: j.array(j.string()),
					fill_strategy: j.string(),
					per_database: j.array(j.string()),
					summary: j.string(),
				})
				.nullable(),
			purpose_error: j.string(),
		}),
		j.object({
			status: j.enum("error"),
			template_url: j.string(),
			error: j.string(),
		}),
	),
	execute: async ({ template_url }, { notion }): Promise<JSONValue> => {
		try {
			const intro = await introspectTemplate(notion, template_url);
			let purpose: Awaited<ReturnType<typeof inferPurpose>> | null = null;
			let purpose_error: string | null = null;
			if (intro.databases.length > 0) {
				try {
					purpose = await inferPurpose(intro);
				} catch (err) {
					purpose_error = err instanceof Error ? err.message : String(err);
				}
			}
			const sources = describeRegistry();
			const recommended = purpose?.recommended_sources ?? [];
			const ranked_sources = sources.map((s) => ({
				...s,
				match_score: scoreSourceForPurpose(s, recommended),
			})).sort((a, b) => b.match_score - a.match_score);
			return {
				status: "ok",
				page_id: intro.page_id,
				page_title: intro.page_title,
				database_count: intro.databases.length,
				child_page_count: intro.child_pages.length,
				notes: intro.notes,
				installed_sources: ranked_sources.map((s) => ({
					id: s.id,
					display_name: s.display_name,
					description: s.description,
					best_for: s.best_for,
					available: s.available,
					missing_env: s.missing_env,
					match_score: s.match_score,
				})),
				databases: intro.databases.map((db) => ({
					database_id: db.database_id,
					title: db.title,
					data_sources: db.data_sources.map((ds) => ({
						data_source_id: ds.data_source_id,
						title: ds.title,
						properties: ds.properties.map((p) =>
							p.options ? `${p.name}:${p.type}(${p.options.join("|")})` : `${p.name}:${p.type}`,
						),
					})),
				})),
				purpose: purpose
					? {
							template_type: purpose.template_type,
							primary_entity: purpose.primary_entity,
							related_entities: purpose.related_entities,
							what_a_filled_row_describes: purpose.what_a_filled_row_describes,
							recommended_sources: purpose.recommended_sources,
							fill_strategy: purpose.fill_strategy,
							per_database: describePerDatabase(purpose),
							summary: summarizePurpose(purpose),
						}
					: null,
				purpose_error: purpose_error ?? "",
			};
		} catch (err) {
			return {
				status: "error",
				template_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("setupConfigsDb", {
	title: "Setup Sync Configs Database",
	description:
		"One-time bootstrap. Creates the 'AutoNotion Sync Configs' database under the provided parent page and returns its data_source_id. After this completes, run `ntn workers env set CONFIGS_DATA_SOURCE_ID=<id>` so future tools and the hydrateAll sync can read configs.",
	schema: j.object({
		parent_page_url: j
			.string()
			.describe(
				"Notion URL of the page where the Sync Configs database should live. The agent must have access to this page.",
			),
	}),
	execute: async ({ parent_page_url }, { notion }): Promise<JSONValue> => {
		try {
			const out = await createSyncConfigsDb(notion, parent_page_url);
			return {
				status: "ready",
				database_id: out.database_id,
				data_source_id: out.data_source_id,
				next_step:
					"Sync Configs DB created and cached for this worker instance. Run setupSync next.",
			};
		} catch (err) {
			return {
				status: "error",
				parent_page_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("setupSync", {
	title: "Setup Recurring Sync",
	description:
		"Register a Notion template page for autonomous recurring hydration. Writes a row to the Sync Configs database (status=Active), then runs the first hydrate immediately. After this, the hydrateAll scheduled sync keeps the template fresh every 30 minutes. Source-specific config is encoded inside the source string (e.g. 'docs:https://docs.foo.com', 'exa:climate tech', 'gmail:from:customer subject:demo').",
	schema: j.object({
		template_url: j.string().describe("Notion URL of the template page to keep hydrated."),
		source: j
			.string()
			.describe(
				"Data source identifier. Examples: 'gmail:<query>', 'exa:<query>', 'docs:<url>', 'firecrawl:<url>', 'firecrawl-crawl:<url>', 'mantics-build-graph:<id>'.",
			),
	}),
	execute: async ({ template_url, source }, { notion }): Promise<JSONValue> => {
		const source_config = "";
		try {
			const page_id = extractPageId(template_url);
			const existing = await findConfigByPage(notion, page_id);
			if (existing) {
				return {
					status: "already_configured",
					row_id: existing.row_id,
					template_page_id: page_id,
					existing_source: existing.source,
					existing_status: existing.status,
					last_synced: existing.last_synced ?? "",
					hint: "Use runSyncNow to force a refresh, or update the row in Sync Configs to change source.",
				};
			}
			const row_id = await createConfig(notion, {
				template_page_id: page_id,
				template_url,
				source,
				source_config: source_config ?? "",
				status: "Active",
			});
			const initial = await runHydrate({ notion, template_url, source, dry_run: false });
			const rows_created = countRowsCreated(initial);
			await updateConfigPostSync(notion, row_id, {
				last_synced: new Date().toISOString(),
				last_sync_result: JSON.stringify(initial).slice(0, 1980),
				rows_created_delta: rows_created,
				ok: extractStatus(initial) !== "error",
				current_total: 0,
				current_errors: 0,
			});
			return {
				status: "configured",
				row_id,
				template_page_id: page_id,
				template_url,
				source,
				initial_hydrate: initial,
				rows_created,
			};
		} catch (err) {
			return {
				status: "error",
				template_url,
				source,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("runSyncNow", {
	title: "Run Sync Now",
	description:
		"Force an immediate re-hydrate for a template that already has a Sync Configs row. Use this when the user says 'run now' or 'refresh'.",
	schema: j.object({
		template_url: j.string().describe("Notion URL of an already-configured template."),
	}),
	execute: async ({ template_url }, { notion }): Promise<JSONValue> => {
		try {
			const page_id = extractPageId(template_url);
			const cfg = await findConfigByPage(notion, page_id);
			if (!cfg) {
				return {
					status: "not_configured",
					template_url,
					hint: "Call setupSync first to register this template.",
				};
			}
			const result = await runHydrate({
				notion,
				template_url,
				source: cfg.source,
				dry_run: false,
			});
			const rows_created = countRowsCreated(result);
			await updateConfigPostSync(notion, cfg.row_id, {
				last_synced: new Date().toISOString(),
				last_sync_result: JSON.stringify(result).slice(0, 1980),
				rows_created_delta: rows_created,
				ok: extractStatus(result) !== "error",
				current_total: cfg.rows_created_total,
				current_errors: cfg.error_count,
			});
			return {
				status: "synced",
				row_id: cfg.row_id,
				source: cfg.source,
				rows_created,
				result,
			};
		} catch (err) {
			return {
				status: "error",
				template_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("pauseSync", {
	title: "Pause Sync",
	description:
		"Pause the recurring sync for a template. The config row stays in Sync Configs but Status flips to Paused; hydrateAll will skip it until resumed.",
	schema: j.object({
		template_url: j.string().describe("Template page URL whose sync should be paused."),
	}),
	execute: async ({ template_url }, { notion }): Promise<JSONValue> => {
		try {
			const cfg = await findConfigByPage(notion, extractPageId(template_url));
			if (!cfg) return { status: "not_configured", template_url };
			await setConfigStatus(notion, cfg.row_id, "Paused");
			return { status: "paused", row_id: cfg.row_id, template_url };
		} catch (err) {
			return { status: "error", template_url, error: err instanceof Error ? err.message : String(err) };
		}
	},
});

worker.tool("resumeSync", {
	title: "Resume Sync",
	description:
		"Resume a previously paused or failed sync. Flips Status back to Active so hydrateAll picks it up on the next scheduled tick. Does NOT run an immediate sync — use runSyncNow if the user wants an immediate refresh.",
	schema: j.object({
		template_url: j.string().describe("Template page URL whose sync should be resumed."),
	}),
	execute: async ({ template_url }, { notion }): Promise<JSONValue> => {
		try {
			const cfg = await findConfigByPage(notion, extractPageId(template_url));
			if (!cfg) return { status: "not_configured", template_url };
			await setConfigStatus(notion, cfg.row_id, "Active");
			return { status: "resumed", row_id: cfg.row_id, template_url };
		} catch (err) {
			return { status: "error", template_url, error: err instanceof Error ? err.message : String(err) };
		}
	},
});

worker.tool("deleteSync", {
	title: "Delete Sync",
	description:
		"Remove a template's sync config entirely. The Sync Configs row is moved to trash; the target template's existing rows are NOT deleted. Use when the user wants to fully decouple a template from autonomous syncing.",
	schema: j.object({
		template_url: j.string().describe("Template page URL whose sync should be removed."),
	}),
	execute: async ({ template_url }, { notion }): Promise<JSONValue> => {
		try {
			const cfg = await findConfigByPage(notion, extractPageId(template_url));
			if (!cfg) return { status: "not_configured", template_url };
			await archiveConfig(notion, cfg.row_id);
			return { status: "deleted", row_id: cfg.row_id, template_url };
		} catch (err) {
			return { status: "error", template_url, error: err instanceof Error ? err.message : String(err) };
		}
	},
});

worker.sync("hydrateAll", {
	database: configsSyncTarget(),
	schedule: "30m",
	execute: async (_state, { notion }) => {
		const configs = await listActiveConfigs(notion);
		console.log(`hydrateAll: ${configs.length} active configs`);
		for (const cfg of configs) {
			try {
				const result = await runHydrate({
					notion,
					template_url: cfg.template_url,
					source: cfg.source,
					dry_run: false,
				});
				const rows_created = countRowsCreated(result);
				await updateConfigPostSync(notion, cfg.row_id, {
					last_synced: new Date().toISOString(),
					last_sync_result: JSON.stringify(result).slice(0, 1980),
					rows_created_delta: rows_created,
					ok: extractStatus(result) !== "error",
					current_total: cfg.rows_created_total,
					current_errors: cfg.error_count,
				});
				console.log(`hydrateAll: ${cfg.template_url} → ${rows_created} rows`);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				console.error(`hydrateAll error on ${cfg.template_url}: ${msg}`);
				try {
					await updateConfigPostSync(notion, cfg.row_id, {
						last_synced: new Date().toISOString(),
						last_sync_result: `ERROR: ${msg}`,
						rows_created_delta: 0,
						ok: false,
						current_total: cfg.rows_created_total,
						current_errors: cfg.error_count,
					});
				} catch {
					// non-fatal
				}
			}
		}
		return { changes: [], hasMore: false };
	},
});

function configsSyncTarget() {
	return worker.database("syncRunLog", {
		type: "managed",
		initialTitle: "AutoNotion Run Log",
		primaryKeyProperty: "Run ID",
		schema: {
			properties: {
				"Run ID": Schema.title(),
				When: Schema.richText(),
			},
		},
	});
}

function placeholderSummary(p: PlaceholderBlock): JSONValue {
	return {
		block_id: p.block_id,
		type: p.type,
		section_path: p.section_path,
		current_text: p.current_text.slice(0, 160),
		is_italic_only: p.is_italic_only,
		is_empty: p.is_empty,
		is_table_row: p.is_table_row,
		cell_count: p.cell_count ?? 0,
		table_headers: p.table_headers ?? [],
		language: p.language ?? "",
	};
}

function parseContentMap(raw: string): InferredBlockContent[] {
	const parsed = JSON.parse(raw);
	if (!Array.isArray(parsed)) throw new Error("content_map_json must be a JSON array");
	const out: InferredBlockContent[] = [];
	for (const item of parsed) {
		if (!item || typeof item !== "object") continue;
		const i = item as { block_id?: unknown; payload?: unknown };
		if (typeof i.block_id !== "string") continue;
		if (!i.payload || typeof i.payload !== "object") continue;
		out.push({ block_id: i.block_id, payload: i.payload as Record<string, unknown> });
	}
	return out;
}

function scoreSourceForPurpose(
	source: { id: string; display_name: string; best_for: string[] },
	recommended: string[],
): number {
	let score = 0;
	const recs = recommended.map((r) => r.toLowerCase());
	const tokens = [source.id, source.display_name, ...source.best_for].map((t) => t.toLowerCase());
	for (const r of recs) {
		for (const t of tokens) {
			if (t.includes(r) || r.includes(t)) score += 1;
		}
	}
	return score;
}

function countRowsCreated(result: JSONValue): number {
	if (!result || typeof result !== "object" || Array.isArray(result)) return 0;
	const r = result as { results?: unknown };
	if (!Array.isArray(r.results)) return 0;
	let total = 0;
	for (const entry of r.results) {
		const e = entry as { created?: number };
		if (typeof e?.created === "number") total += e.created;
	}
	return total;
}

function extractStatus(result: JSONValue): string {
	if (!result || typeof result !== "object" || Array.isArray(result)) return "";
	const r = result as { status?: string };
	return r.status ?? "";
}

worker.tool("generateDatabase", {
	title: "Generate Notion Database",
	description:
		"Design and create a brand-new Notion database from a plain-language description. Claude designs the schema (title, emoji, cover image query, 4-7 properties, 5-8 realistic sample rows); the worker creates the database under the provided parent page with a cover image, emoji icon, and the sample rows seeded.",
	schema: j.object({
		parent_page_url: j
			.string()
			.describe("Notion URL of the parent page where the database should live."),
		description: j
			.string()
			.describe("Plain-language description of the database the user wants (e.g. 'budget tracker for a freelance designer')."),
	}),
	execute: async ({ parent_page_url, description }, { notion }): Promise<JSONValue> => {
		try {
			const schema = await generateDatabaseSchema(description);
			const created = await createDatabaseFromSchema(notion, parent_page_url, schema);
			const views = await createDefaultViews(
				notion,
				created.database_id,
				created.data_source_id,
				schema.properties,
			);
			return {
				status: "created",
				database_id: created.database_id,
				data_source_id: created.data_source_id,
				title: created.title,
				url: created.url,
				rows_created: created.rows_created,
				views_created: views.created.map((v) => ({
					name: v.name,
					type: v.type,
					view_id: v.view_id,
				})),
				view_errors: views.errors,
				schema_summary: {
					emoji: schema.emoji,
					property_count: schema.properties.length,
					sample_row_count: (schema.sample_rows ?? []).length,
				},
			};
		} catch (err) {
			return {
				status: "error",
				parent_page_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("generateWorkspace", {
	title: "Generate Notion Workspace",
	description:
		"Design and create a full multi-database Notion workspace from a description. Creates a hub page with cover + emoji + intro callout + 'Getting Started' bullets, then 3-4 linked databases (each with their own schema, cover, emoji, sample rows). Use for complex use cases like freelance business, wedding planning, job search.",
	schema: j.object({
		parent_page_url: j
			.string()
			.describe("Notion URL of the parent page where the workspace hub should live."),
		description: j
			.string()
			.describe("Plain-language description of the workspace (e.g. 'job search tracker for a software engineer in late-stage interviews')."),
	}),
	execute: async ({ parent_page_url, description }, { notion }): Promise<JSONValue> => {
		try {
			const plan = await generateWorkspaceSchema(description);
			const hub = await createHubPage(notion, parent_page_url, plan);
			const databases: JSONValue[] = [];
			for (const db_schema of plan.databases) {
				try {
					const created = await createDatabaseFromSchema(notion, hub.hub_page_id, db_schema);
					const views = await createDefaultViews(
						notion,
						created.database_id,
						created.data_source_id,
						db_schema.properties,
					);
					databases.push({
						title: created.title,
						url: created.url,
						database_id: created.database_id,
						data_source_id: created.data_source_id,
						rows_created: created.rows_created,
						views_created: views.created.map((v) => ({
							name: v.name,
							type: v.type,
							view_id: v.view_id,
						})),
						view_errors: views.errors,
					});
				} catch (err) {
					databases.push({
						title: db_schema.title,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			}
			try {
				await appendHubIntro(notion, hub.hub_page_id, plan);
			} catch {
				// non-fatal
			}
			return {
				status: "created",
				hub_title: plan.hub_title,
				hub_emoji: plan.hub_emoji,
				hub_url: hub.hub_url,
				hub_page_id: hub.hub_page_id,
				tagline: plan.tagline,
				databases,
			};
		} catch (err) {
			return {
				status: "error",
				parent_page_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("addDatabaseToPage", {
	title: "Add Database to Existing Page",
	description:
		"Add a new generated database to an existing Notion page (a hub workspace or any page). Claude designs the schema from a description and the worker creates the database with sample rows seeded.",
	schema: j.object({
		page_url: j
			.string()
			.describe("Notion URL of the page where the new database should live."),
		description: j
			.string()
			.describe("Plain-language description of the database to add."),
	}),
	execute: async ({ page_url, description }, { notion }): Promise<JSONValue> => {
		try {
			const schema = await generateDatabaseSchema(description);
			const created = await createDatabaseFromSchema(notion, page_url, schema);
			const views = await createDefaultViews(
				notion,
				created.database_id,
				created.data_source_id,
				schema.properties,
			);
			return {
				status: "added",
				database_id: created.database_id,
				data_source_id: created.data_source_id,
				title: created.title,
				url: created.url,
				rows_created: created.rows_created,
				views_created: views.created.map((v) => ({
					name: v.name,
					type: v.type,
					view_id: v.view_id,
				})),
				view_errors: views.errors,
			};
		} catch (err) {
			return {
				status: "error",
				page_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("applyTemplateToPage", {
	title: "Apply Database Template To Existing Page",
	description:
		"Apply a database row template to an EXISTING page (vs applyDatabaseTemplate which creates new rows). Useful for resetting a page to its template scaffold or appending template content. By default appends — set erase_content=true to fully replace existing body content (destructive, unrecoverable). The page must live under a database (not a freestanding page).",
	schema: j.object({
		page_url: j.string().describe("Notion URL or ID of the existing page to apply the template to."),
		template_name: j
			.string()
			.nullable()
			.describe("Name of the template (case-insensitive, substring match). Omit/null to use the database's default template."),
		erase_content: j
			.boolean()
			.nullable()
			.describe("If true, replaces existing page body with the template. Default false (appends). Use cautiously — destructive."),
		timezone: j
			.string()
			.nullable()
			.describe("Optional IANA timezone for @now/@today template variables."),
	}),
	execute: async ({ page_url, template_name, erase_content, timezone }, { notion }): Promise<JSONValue> => {
		try {
			const page_id = extractPageId(page_url);
			const page = (await (notion.pages.retrieve as (a: unknown) => Promise<{
				parent?: { type?: string; data_source_id?: string; database_id?: string };
			}>)({ page_id })) as {
				parent?: { type?: string; data_source_id?: string; database_id?: string };
			};
			const data_source_id =
				page.parent?.data_source_id ??
				(page.parent?.database_id
					? (
							(await (notion.databases.retrieve as (a: unknown) => Promise<{
								data_sources?: { id: string; name?: string }[];
							}>)({ database_id: page.parent.database_id })) as {
								data_sources?: { id: string; name?: string }[];
							}
					  ).data_sources?.[0]?.id
					: undefined);
			let template_param: Record<string, unknown> = { type: "default" };
			if (template_name && data_source_id) {
				const list = (await (notion.dataSources.listTemplates as (a: unknown) => Promise<{
					templates: { id: string; name: string; is_default: boolean }[];
				}>)({ data_source_id })) as {
					templates?: { id: string; name: string; is_default: boolean }[];
				};
				const needle = template_name.toLowerCase().trim();
				const match =
					list.templates?.find((t) => t.name.toLowerCase() === needle) ??
					list.templates?.find((t) => t.name.toLowerCase().includes(needle));
				if (!match) {
					throw new Error(
						`No template matching "${template_name}". Available: ${(list.templates ?? []).map((t) => t.name).join(", ") || "(none)"}`,
					);
				}
				template_param = { type: "template_id", template_id: match.id };
			}
			if (timezone) template_param.timezone = timezone;
			const body: Record<string, unknown> = {
				page_id,
				template: template_param,
			};
			if (erase_content) body.erase_content = true;
			await (notion.pages.update as (a: unknown) => Promise<unknown>)(body);
			return {
				status: "ok",
				page_id,
				template_used: JSON.parse(JSON.stringify(template_param)) as JSONValue,
				erase_content: Boolean(erase_content),
			};
		} catch (err) {
			return {
				status: "error",
				page_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("getWorkerInfo", {
	title: "Get Worker Bot Info",
	description:
		"Diagnostic: returns the bot user identity (AutoNotion), the connected Notion workspace name, the per-file upload size limit (in bytes), and whether comments capability is detectable. Use this to verify the connection is healthy before debugging issues.",
	hints: { readOnlyHint: true },
	schema: j.object({}),
	execute: async (_args, { notion }): Promise<JSONValue> => {
		try {
			const me = (await (notion.users.me as (a: unknown) => Promise<{
				id: string;
				name?: string;
				type?: string;
				bot?: {
					workspace_name?: string;
					workspace_limits?: { max_file_upload_size_in_bytes?: number };
					owner?: { type?: string };
				};
			}>)({})) as {
				id: string;
				name?: string;
				type?: string;
				bot?: {
					workspace_name?: string;
					workspace_limits?: { max_file_upload_size_in_bytes?: number };
					owner?: { type?: string };
				};
			};
			return {
				status: "ok",
				bot_id: me.id,
				bot_name: me.name ?? null,
				user_type: me.type ?? null,
				workspace_name: me.bot?.workspace_name ?? null,
				owner_type: me.bot?.owner?.type ?? null,
				max_file_upload_size_in_bytes:
					me.bot?.workspace_limits?.max_file_upload_size_in_bytes ?? null,
				owner_user_id_env_set: Boolean(process.env.OWNER_USER_ID),
			};
		} catch (err) {
			return {
				status: "error",
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("listDatabaseViews", {
	title: "List Database Views",
	description:
		"List the saved views (table, board, calendar, timeline, gallery, etc.) on a Notion database. Returns each view's id and type. Use this before queryView to discover what views exist on a database the user is referencing.",
	hints: { readOnlyHint: true },
	schema: j.object({
		database_url: j.string().describe("Notion URL or ID of the database whose views you want to list."),
	}),
	execute: async ({ database_url }, { notion }): Promise<JSONValue> => {
		try {
			const database_id = database_url.includes("/")
				? extractPageId(database_url)
				: database_url;
			const resp = (await (notion.views.list as (a: unknown) => Promise<{
				results: { id: string; object?: string }[];
			}>)({ database_id })) as { results?: { id: string; object?: string }[] };
			const detailed: { view_id: string; name?: string; type?: string; url?: string }[] = [];
			for (const v of resp.results ?? []) {
				try {
					const full = (await (notion.views.retrieve as (a: unknown) => Promise<{
						id: string;
						name?: string;
						type?: string;
						url?: string;
					}>)({ view_id: v.id })) as { id: string; name?: string; type?: string; url?: string };
					detailed.push({ view_id: full.id, name: full.name, type: full.type, url: full.url });
				} catch {
					detailed.push({ view_id: v.id });
				}
			}
			return {
				status: "ok",
				database_id,
				view_count: detailed.length,
				views: detailed,
			};
		} catch (err) {
			return {
				status: "error",
				database_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("queryView", {
	title: "Query Database View",
	description:
		"Fetch pages through a saved Notion view, using its built-in filter and sort configuration. Returns up to page_size rows in the exact order the user sees them in Notion. Read-only. Use this instead of dataSources.query when the user references a specific view ('show me what's in the In Progress board', 'list the Q1 Goals view').",
	hints: { readOnlyHint: true },
	schema: j.object({
		view_id: j.string().describe("ID of the view to query. Get this from listDatabaseViews."),
		page_size: j.number().describe("Number of rows to return (1-100)."),
	}),
	execute: async ({ view_id, page_size }, { notion }): Promise<JSONValue> => {
		try {
			const limit = Math.max(1, Math.min(page_size, 100));
			const resp = (await (notion.views.queries.create as (a: unknown) => Promise<{
				id: string;
				total_count?: number;
				results: { id: string }[];
				has_more?: boolean;
			}>)({ view_id, page_size: limit })) as {
				id: string;
				total_count?: number;
				results: { id: string }[];
				has_more?: boolean;
			};
			const query_id = resp.id;
			const result_summaries = resp.results.map((r) => ({ page_id: r.id }));
			try {
				await (notion.views.queries.delete as (a: unknown) => Promise<unknown>)({
					view_id,
					query_id,
				});
			} catch {
				// non-fatal; queries expire on their own
			}
			return {
				status: "ok",
				view_id,
				total_count: typeof resp.total_count === "number" ? resp.total_count : null,
				returned_count: result_summaries.length,
				has_more: Boolean(resp.has_more),
				results: result_summaries,
			};
		} catch (err) {
			return {
				status: "error",
				view_id,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("readPageMarkdown", {
	title: "Read Page As Markdown",
	description:
		"Fetch a Notion page's full content as Notion-flavored markdown in a single call. Returns the entire page body — headings, paragraphs, callouts, tables, toggles, columns, etc. — so an agent can reason about a whole document without orchestrating block-level walks. Truncated pages return `truncated: true` and any inaccessible/oversize subtrees as `<unknown>` tags with their IDs in `unknown_block_ids`.",
	hints: { readOnlyHint: true },
	schema: j.object({
		page_url: j
			.string()
			.describe("Notion URL or ID of the page to read."),
		include_transcript: j
			.boolean()
			.nullable()
			.describe("Include AI meeting note transcripts in the output. Defaults to false."),
	}),
	execute: async ({ page_url, include_transcript }, { notion }): Promise<JSONValue> => {
		try {
			const page_id = extractPageId(page_url);
			const resp = (await (notion.pages.retrieveMarkdown as (a: unknown) => Promise<{
				markdown: string;
				truncated?: boolean;
				unknown_block_ids?: string[];
			}>)({
				page_id,
				include_transcript: Boolean(include_transcript),
			})) as { markdown: string; truncated?: boolean; unknown_block_ids?: string[] };
			return {
				status: "ok",
				page_id,
				markdown: resp.markdown,
				truncated: Boolean(resp.truncated),
				unknown_block_ids: resp.unknown_block_ids ?? [],
			};
		} catch (err) {
			return {
				status: "error",
				page_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("editPageMarkdown", {
	title: "Edit Page Via Markdown Search-and-Replace",
	description:
		"Apply targeted search-and-replace edits to a Notion page using the markdown API. Each edit has an `old_str` (must match the page's current markdown exactly) and a `new_str`. Set `replace_all_matches` to true if the old_str appears in multiple places. Refuses any edit that would delete child pages or databases. Returns the full markdown after the edit. Use this for precise prose updates; use applyBlockContent for typed block rewrites.",
	schema: j.object({
		page_url: j.string().describe("Notion URL or ID of the page to edit."),
		edits: j
			.array(
				j.object({
					old_str: j
						.string()
						.describe("Exact string to find in the current page markdown."),
					new_str: j
						.string()
						.describe("Replacement string. Use empty string to delete."),
					replace_all_matches: j
						.boolean()
						.nullable()
						.describe("If old_str appears multiple times, set true to replace all. Otherwise the edit fails with a multi-match error."),
				}),
			)
			.describe("Array of search-and-replace operations applied as a single update_content call."),
	}),
	execute: async ({ page_url, edits }, { notion }): Promise<JSONValue> => {
		try {
			const page_id = extractPageId(page_url);
			const content_updates = edits.map((e) => ({
				old_str: e.old_str,
				new_str: e.new_str,
				...(e.replace_all_matches ? { replace_all_matches: true } : {}),
			}));
			const resp = (await (notion.pages.updateMarkdown as (a: unknown) => Promise<{
				markdown: string;
				truncated?: boolean;
				unknown_block_ids?: string[];
			}>)({
				page_id,
				type: "update_content",
				update_content: { content_updates },
			} as unknown)) as { markdown: string; truncated?: boolean; unknown_block_ids?: string[] };
			return {
				status: "ok",
				page_id,
				edits_applied: edits.length,
				markdown: resp.markdown,
				truncated: Boolean(resp.truncated),
				unknown_block_ids: resp.unknown_block_ids ?? [],
			};
		} catch (err) {
			return {
				status: "error",
				page_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("listDatabaseTemplates", {
	title: "List Database Templates",
	description:
		"List the page templates defined on a Notion database (row templates). Returns each template's id, name, and whether it is the database's default. Pass data_source_id explicitly only when the database has multiple data sources (rare). Use this before applyDatabaseTemplate to discover which templates exist on a duplicated workspace.",
	schema: j.object({
		database_url: j
			.string()
			.describe("Notion URL or ID of the database whose templates you want to list."),
		data_source_id: j
			.string()
			.nullable()
			.describe("Optional. Required only when the database has multiple data sources."),
	}),
	execute: async ({ database_url, data_source_id }, { notion }): Promise<JSONValue> => {
		try {
			const result = await listDatabaseTemplates(notion, database_url, data_source_id ?? undefined);
			return {
				status: "ok",
				database_id: result.database_id,
				data_source_id: result.data_source_id,
				data_source_title: result.data_source_title,
				templates: result.templates.map((t) => ({
					id: t.id,
					name: t.name,
					is_default: t.is_default,
				})),
			};
		} catch (err) {
			return {
				status: "error",
				database_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

worker.tool("applyDatabaseTemplate", {
	title: "Create Rows From Database Template",
	description:
		"Create one or more new rows in a Notion database by applying a row template. Templates pre-populate the new page with the schema, body content, and default property values defined on the template itself — no Claude row generation. If template_name is omitted, the database's default template is used. Use this when a duplicated template comes with row templates already designed (e.g. 'New Sprint Task', 'New Bug Report').",
	schema: j.object({
		database_url: j
			.string()
			.describe("Notion URL or ID of the database to create rows in."),
		template_name: j
			.string()
			.nullable()
			.describe("Optional name (case-insensitive, substring match) of the template to apply. Omit for the database's default template."),
		count: j
			.number()
			.describe("How many rows to create from the template (1-25)."),
		timezone: j
			.string()
			.nullable()
			.describe("Optional IANA timezone (e.g. 'America/New_York') used to resolve @now/@today template variables. Defaults to UTC for internal connections."),
		data_source_id: j
			.string()
			.nullable()
			.describe("Optional. Required only when the database has multiple data sources."),
		wait_for_content: j
			.boolean()
			.nullable()
			.describe("If true, polls each created page until template content has been populated (or 15s timeout). Use this if you need to act on the page right after creation. Default false — returns immediately after pages.create."),
	}),
	execute: async ({ database_url, template_name, count, timezone, data_source_id, wait_for_content }, { notion }): Promise<JSONValue> => {
		try {
			const result = await createRowsFromTemplate({
				notion,
				database_url_or_id: database_url,
				count,
				template_name: template_name ?? undefined,
				timezone: timezone ?? undefined,
				data_source_id: data_source_id ?? undefined,
				wait_for_content: Boolean(wait_for_content),
			});
			return {
				status: "ok",
				database_id: result.database_id,
				data_source_id: result.data_source_id,
				template_used: result.template_used,
				created_count: result.created.length,
				created_pages: result.created,
				errors: result.errors,
			};
		} catch (err) {
			return {
				status: "error",
				database_url,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},
});

async function appendGapsCallout(
	notion: unknown,
	page_id: string,
	gaps: { data_source: string; unused: string[] }[],
): Promise<void> {
	const lines: { text: string; bold?: boolean }[] = [
		{ text: "AutoNotion filled what your source supported. ", bold: true },
		{ text: "These fields still need your input:" },
	];
	try {
		await ((notion as { blocks: { children: { append: (a: unknown) => Promise<unknown> } } }).blocks.children.append)({
			block_id: page_id,
			children: [
				{
					object: "block",
					type: "callout",
					callout: {
						icon: { type: "emoji", emoji: "📝" },
						rich_text: lines.map((l) => ({
							type: "text",
							text: { content: l.text },
							annotations: l.bold ? { bold: true } : undefined,
						})),
					},
				},
				...gaps.map((g) => ({
					object: "block" as const,
					type: "bulleted_list_item" as const,
					bulleted_list_item: {
						rich_text: [
							{ type: "text" as const, text: { content: `${g.data_source}: ` }, annotations: { bold: true } },
							{ type: "text" as const, text: { content: g.unused.join(", ") } },
						],
					},
				})),
			],
		});
	} catch {
		// non-fatal
	}
}

function orderByPriority(
	all: DataSourceSchema[],
	purpose: { per_database: { title: string; fill_priority: number }[] },
): { db_title: string; ds: DataSourceSchema }[] {
	const priority = new Map<string, number>();
	const per_db = Array.isArray(purpose.per_database) ? purpose.per_database : [];
	for (const p of per_db) {
		priority.set(p.title.toLowerCase(), p.fill_priority);
	}
	return all
		.map((ds) => ({ db_title: ds.title, ds, pri: priority.get(ds.title.toLowerCase()) ?? 999 }))
		.sort((a, b) => a.pri - b.pri)
		.map(({ db_title, ds }) => ({ db_title, ds }));
}
