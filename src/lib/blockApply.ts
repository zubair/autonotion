import type { Client } from "@notionhq/client";
import type { InferredBlockContent } from "./blockInfer.js";

export type ApplyResult = {
	updated: number;
	skipped: number;
	errors: string[];
	per_block: { block_id: string; ok: boolean; error?: string }[];
};

export async function applyBlockContent(
	notion: Client,
	content: InferredBlockContent[],
	current_types: Map<string, string>,
): Promise<ApplyResult> {
	const result: ApplyResult = { updated: 0, skipped: 0, errors: [], per_block: [] };
	const BATCH = 5;
	for (let i = 0; i < content.length; i += BATCH) {
		const batch = content.slice(i, i + BATCH);
		const settled = await Promise.allSettled(
			batch.map(async (item) => {
				const current_type = current_types.get(item.block_id);
				if (!current_type) {
					return {
						block_id: item.block_id,
						ok: false as const,
						error: "block type unknown (not in inspection)",
					};
				}
				if (!item.payload || typeof item.payload !== "object") {
					return {
						block_id: item.block_id,
						ok: false as const,
						error: "missing or non-object payload",
					};
				}
				try {
					await (notion.blocks.update as (args: unknown) => Promise<unknown>)({
						block_id: item.block_id,
						...item.payload,
					});
					return { block_id: item.block_id, ok: true as const };
				} catch (err) {
					return {
						block_id: item.block_id,
						ok: false as const,
						error: err instanceof Error ? err.message : String(err),
					};
				}
			}),
		);
		for (const s of settled) {
			if (s.status !== "fulfilled") {
				result.errors.push(String(s.reason));
				continue;
			}
			const v = s.value;
			if (v.ok) {
				result.updated += 1;
				result.per_block.push({ block_id: v.block_id, ok: true });
			} else {
				if (v.error === "block type unknown (not in inspection)") {
					result.skipped += 1;
				} else {
					result.errors.push(`${v.block_id}: ${v.error}`);
				}
				result.per_block.push({ block_id: v.block_id, ok: false, error: v.error });
			}
		}
	}
	return result;
}
