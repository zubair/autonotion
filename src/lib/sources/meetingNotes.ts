import { extractPageId } from "../introspect.js";

type Block = {
	id: string;
	type: string;
	has_children?: boolean;
	[k: string]: unknown;
};

type MeetingNotesBlock = Block & {
	type: "meeting_notes";
	meeting_notes: {
		title?: { plain_text?: string }[];
		status?: string;
		children?: {
			summary_block_id?: string;
			notes_block_id?: string;
			transcript_block_id?: string;
		};
		calendar_event?: { start_time?: string; end_time?: string };
		recording?: { start_time?: string; end_time?: string };
	};
};

export type MeetingRecord = {
	id: string;
	title: string;
	status: string;
	date_iso: string;
	summary_text: string;
	notes_text: string;
};

export async function fetchMeetingNotesFromPage(args: {
	notion: unknown;
	page_url: string;
}): Promise<MeetingRecord[]> {
	const notion = args.notion as {
		blocks: {
			children: {
				list: (a: { block_id: string; start_cursor?: string }) => Promise<{
					results: Block[];
					next_cursor: string | null;
					has_more: boolean;
				}>;
			};
		};
	};
	const page_id = extractPageId(args.page_url);
	const meeting_blocks = await collectMeetingNotesBlocks(notion, page_id);
	const records: MeetingRecord[] = [];
	for (const mb of meeting_blocks) {
		if (mb.meeting_notes.status && mb.meeting_notes.status !== "notes_ready") {
			records.push({
				id: mb.id,
				title: plainText(mb.meeting_notes.title),
				status: mb.meeting_notes.status,
				date_iso: mb.meeting_notes.calendar_event?.start_time ?? "",
				summary_text: "(not yet generated — status: " + mb.meeting_notes.status + ")",
				notes_text: "",
			});
			continue;
		}
		const children = mb.meeting_notes.children ?? {};
		const summary_text = children.summary_block_id
			? await collectRichText(notion, children.summary_block_id)
			: "";
		const notes_text = children.notes_block_id
			? await collectRichText(notion, children.notes_block_id)
			: "";
		records.push({
			id: mb.id,
			title: plainText(mb.meeting_notes.title) || "(untitled meeting)",
			status: mb.meeting_notes.status ?? "",
			date_iso: mb.meeting_notes.calendar_event?.start_time ?? "",
			summary_text,
			notes_text,
		});
	}
	return records;
}

async function collectMeetingNotesBlocks(
	notion: {
		blocks: {
			children: {
				list: (a: { block_id: string; start_cursor?: string }) => Promise<{
					results: Block[];
					next_cursor: string | null;
					has_more: boolean;
				}>;
			};
		};
	},
	root_id: string,
): Promise<MeetingNotesBlock[]> {
	const out: MeetingNotesBlock[] = [];
	const queue: string[] = [root_id];
	const seen = new Set<string>();
	let visited = 0;
	const MAX_VISITED = 200;
	while (queue.length > 0 && visited < MAX_VISITED) {
		const id = queue.shift()!;
		if (seen.has(id)) continue;
		seen.add(id);
		visited += 1;
		let cursor: string | undefined;
		do {
			const resp = await notion.blocks.children.list({ block_id: id, start_cursor: cursor });
			for (const b of resp.results) {
				if (b.type === "meeting_notes") {
					out.push(b as MeetingNotesBlock);
				} else if (b.has_children) {
					queue.push(b.id);
				}
			}
			cursor = resp.next_cursor ?? undefined;
		} while (cursor);
	}
	return out;
}

async function collectRichText(
	notion: {
		blocks: {
			children: {
				list: (a: { block_id: string; start_cursor?: string }) => Promise<{
					results: Block[];
					next_cursor: string | null;
					has_more: boolean;
				}>;
			};
		};
	},
	block_id: string,
): Promise<string> {
	const parts: string[] = [];
	let cursor: string | undefined;
	do {
		const resp = await notion.blocks.children.list({ block_id, start_cursor: cursor });
		for (const b of resp.results) {
			parts.push(blockToText(b));
		}
		cursor = resp.next_cursor ?? undefined;
	} while (cursor);
	return parts.join("\n").trim().slice(0, 4000);
}

function blockToText(block: Block): string {
	const type = block.type;
	const data = block[type] as { rich_text?: { plain_text?: string }[] } | undefined;
	if (data?.rich_text) {
		return data.rich_text.map((r) => r.plain_text ?? "").join("");
	}
	return "";
}

function plainText(rich: { plain_text?: string }[] | undefined): string {
	if (!rich) return "";
	return rich.map((r) => r.plain_text ?? "").join("").trim();
}

export function summarizeMeetings(records: MeetingRecord[]): string {
	return records
		.map(
			(r) =>
				`ID: ${r.id}\nTITLE: ${r.title}\nDATE: ${r.date_iso}\nSTATUS: ${r.status}\nSUMMARY: ${r.summary_text}\n${r.notes_text ? `NOTES: ${r.notes_text}` : ""}`,
		)
		.join("\n\n---\n\n");
}

export function meetingBlockUrl(page_url: string, block_id: string): string {
	const compact = block_id.replace(/-/g, "");
	return `${page_url}#${compact}`;
}
