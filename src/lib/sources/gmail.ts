type GmailMessageMeta = {
	id: string;
	threadId?: string;
};

type GmailHeader = { name: string; value: string };

type GmailMessageFull = {
	id: string;
	threadId?: string;
	snippet?: string;
	internalDate?: string;
	payload?: {
		headers?: GmailHeader[];
		mimeType?: string;
		body?: { data?: string };
		parts?: { mimeType?: string; body?: { data?: string } }[];
	};
};

export type GmailRecord = {
	id: string;
	thread_id: string;
	from_name: string;
	from_email: string;
	subject: string;
	date_iso: string;
	snippet: string;
	body_excerpt: string;
};

import { waitGmail } from "../pacers.js";

export async function fetchGmailMessages(args: {
	access_token: string;
	query: string;
	limit: number;
}): Promise<GmailRecord[]> {
	const list_url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
	list_url.searchParams.set("maxResults", String(Math.min(args.limit, 50)));
	if (args.query) list_url.searchParams.set("q", args.query);

	await waitGmail();
	const list_resp = await fetch(list_url.toString(), {
		headers: { authorization: `Bearer ${args.access_token}` },
	});
	if (!list_resp.ok) {
		const body = await list_resp.text();
		throw new Error(`Gmail messages.list failed (${list_resp.status}): ${body.slice(0, 200)}`);
	}
	const list_data = (await list_resp.json()) as { messages?: GmailMessageMeta[] };
	const ids = (list_data.messages ?? []).map((m) => m.id);

	const records: GmailRecord[] = [];
	for (const id of ids) {
		try {
			const m_url = `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=full`;
			await waitGmail();
			const m_resp = await fetch(m_url, {
				headers: { authorization: `Bearer ${args.access_token}` },
			});
			if (!m_resp.ok) continue;
			const msg = (await m_resp.json()) as GmailMessageFull;
			records.push(toRecord(msg));
		} catch {
			// skip individual failures
		}
	}
	return records;
}

function toRecord(msg: GmailMessageFull): GmailRecord {
	const headers = msg.payload?.headers ?? [];
	const get = (name: string): string =>
		headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
	const from_raw = get("From");
	const { name, email } = parseAddress(from_raw);
	const subject = get("Subject");
	const date_iso = msg.internalDate
		? new Date(Number(msg.internalDate)).toISOString().slice(0, 10)
		: "";
	const body_excerpt = extractBody(msg.payload).slice(0, 800);
	return {
		id: msg.id,
		thread_id: msg.threadId ?? msg.id,
		from_name: name,
		from_email: email,
		subject,
		date_iso,
		snippet: msg.snippet ?? "",
		body_excerpt,
	};
}

function parseAddress(raw: string): { name: string; email: string } {
	const m = raw.match(/^\s*"?([^"<]*)"?\s*<([^>]+)>\s*$/);
	if (m) return { name: m[1].trim(), email: m[2].trim() };
	if (raw.includes("@")) return { name: raw.split("@")[0], email: raw.trim() };
	return { name: raw.trim(), email: "" };
}

function extractBody(
	payload: GmailMessageFull["payload"],
): string {
	if (!payload) return "";
	if (payload.body?.data) return decodeBase64Url(payload.body.data);
	for (const part of payload.parts ?? []) {
		if (part.mimeType === "text/plain" && part.body?.data) {
			return decodeBase64Url(part.body.data);
		}
	}
	for (const part of payload.parts ?? []) {
		if (part.body?.data) return decodeBase64Url(part.body.data);
	}
	return "";
}

function decodeBase64Url(s: string): string {
	const norm = s.replace(/-/g, "+").replace(/_/g, "/");
	try {
		return Buffer.from(norm, "base64").toString("utf-8");
	} catch {
		return "";
	}
}

export function summarizeGmail(records: GmailRecord[]): string {
	return records
		.map(
			(r) =>
				`ID: ${r.id}\nTHREAD: ${r.thread_id}\nFROM: ${r.from_name} <${r.from_email}>\nDATE: ${r.date_iso}\nSUBJECT: ${r.subject}\nSNIPPET: ${r.snippet}\n${r.body_excerpt ? `BODY: ${r.body_excerpt}` : ""}`,
		)
		.join("\n\n---\n\n");
}

export function gmailMessageUrl(message_id: string): string {
	return `https://mail.google.com/mail/u/0/#inbox/${encodeURIComponent(message_id)}`;
}
