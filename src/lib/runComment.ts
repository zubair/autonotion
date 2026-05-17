import type { Client } from "@notionhq/client";

export type RunCommentSummary = {
	template_url: string;
	per_database: {
		data_source: string;
		created: number;
		updated: number;
		skipped: number;
		errors_count: number;
	}[];
	gaps: string[];
};

export async function postRunSummaryComment(
	notion: Client,
	page_id: string,
	summary: RunCommentSummary,
): Promise<{ posted: boolean; comment_id?: string; error?: string }> {
	const markdown = buildSummaryMarkdown(summary);
	try {
		const resp = (await (notion.comments.create as (a: unknown) => Promise<{ id: string }>)({
			parent: { page_id },
			markdown,
		} as unknown)) as { id: string };
		return { posted: true, comment_id: resp.id };
	} catch (err) {
		return {
			posted: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

function buildSummaryMarkdown(s: RunCommentSummary): string {
	const lines: string[] = [];
	const owner_id = process.env.OWNER_USER_ID;
	const mention = owner_id ? `<mention-user url="${owner_id}"/> ` : "";
	lines.push(`${mention}**AutoNotion sync complete.**`);
	lines.push("");
	let total_created = 0;
	let total_updated = 0;
	let total_errors = 0;
	for (const r of s.per_database) {
		total_created += r.created;
		total_updated += r.updated;
		total_errors += r.errors_count;
		const parts: string[] = [];
		if (r.created > 0) parts.push(`${r.created} created`);
		if (r.updated > 0) parts.push(`${r.updated} updated`);
		if (r.skipped > 0) parts.push(`${r.skipped} skipped`);
		if (r.errors_count > 0) parts.push(`${r.errors_count} errors`);
		const detail = parts.length > 0 ? parts.join(", ") : "no changes";
		lines.push(`- **${r.data_source}** — ${detail}`);
	}
	lines.push("");
	lines.push(
		`Totals: ${total_created} created, ${total_updated} updated, ${total_errors} errors.`,
	);
	if (s.gaps.length > 0) {
		lines.push("");
		lines.push("Gaps (properties left empty):");
		for (const g of s.gaps.slice(0, 8)) lines.push(`- ${g}`);
	}
	return lines.join("\n");
}
