import type { PropertySpec, DataSourceSchema } from "./introspect.js";

const WRITABLE_TYPES = new Set([
	"title",
	"rich_text",
	"url",
	"email",
	"phone_number",
	"number",
	"checkbox",
	"date",
	"select",
	"status",
	"multi_select",
	"relation",
]);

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

const SELECT_COLORS = [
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
];

export function buildRowsToolSchema(ds: DataSourceSchema): Record<string, unknown> {
	const property_shape = buildPropertiesShape(ds);
	return {
		type: "object",
		properties: {
			rows: {
				type: "array",
				description: `Rows to upsert into the "${ds.title}" data source. Each row's properties field is a Notion API page-properties object — keys are property names, values use the type-specific Notion API request shape (e.g. {"Status": {"status": {"name": "Done"}}}).`,
				items: {
					type: "object",
					properties: {
						properties: property_shape,
						children: {
							anyOf: [
								{
									type: "array",
									description:
										"Optional page-body blocks for content/long-form templates. Each entry is a Notion block object like {type: 'paragraph', paragraph: {rich_text: [...]}}. Leave null if the row is purely structured.",
								},
								{ type: "null" },
							],
						},
						__source_record_id: {
							anyOf: [
								{
									type: "string",
									description:
										"Stable identifier from the source payload that this row was derived from. Used for source attribution and idempotent upsert. Pass null if no source identifier applies.",
								},
								{ type: "null" },
							],
						},
					},
					required: ["properties", "children", "__source_record_id"],
				},
			},
		},
		required: ["rows"],
	};
}

function buildPropertiesShape(ds: DataSourceSchema): Record<string, unknown> {
	const properties: Record<string, unknown> = {};
	const required: string[] = [];
	for (const p of ds.properties) {
		if (!WRITABLE_TYPES.has(p.type)) continue;
		const shape = buildPropertyVariant(p);
		if (!shape) continue;
		properties[p.name] = { anyOf: [shape, { type: "null" }] };
		required.push(p.name);
	}
	return {
		type: "object",
		description:
			"Notion API page-properties object. Emit every property the source supports; pass null for properties you cannot fill.",
		properties,
		required,
	};
}

function buildPropertyVariant(p: PropertySpec): Record<string, unknown> | null {
	switch (p.type) {
		case "title":
			return {
				type: "object",
				properties: { title: RICH_TEXT_ARRAY },
				required: ["title"],
			};
		case "rich_text":
			return {
				type: "object",
				properties: { rich_text: RICH_TEXT_ARRAY },
				required: ["rich_text"],
			};
		case "url":
			return {
				type: "object",
				properties: { url: { type: "string" } },
				required: ["url"],
			};
		case "email":
			return {
				type: "object",
				properties: { email: { type: "string" } },
				required: ["email"],
			};
		case "phone_number":
			return {
				type: "object",
				properties: { phone_number: { type: "string" } },
				required: ["phone_number"],
			};
		case "number":
			return {
				type: "object",
				properties: { number: { type: "number" } },
				required: ["number"],
			};
		case "checkbox":
			return {
				type: "object",
				properties: { checkbox: { type: "boolean" } },
				required: ["checkbox"],
			};
		case "date":
			return {
				type: "object",
				properties: {
					date: {
						type: "object",
						properties: {
							start: { type: "string", description: "ISO 8601 date or datetime." },
							end: { anyOf: [{ type: "string" }, { type: "null" }] },
							time_zone: { anyOf: [{ type: "string" }, { type: "null" }] },
						},
						required: ["start"],
					},
				},
				required: ["date"],
			};
		case "select": {
			const name_schema =
				p.options && p.options.length > 0
					? { type: "string", enum: p.options }
					: { type: "string" };
			return {
				type: "object",
				properties: {
					select: {
						type: "object",
						properties: { name: name_schema, color: { type: "string", enum: SELECT_COLORS } },
						required: ["name"],
					},
				},
				required: ["select"],
			};
		}
		case "status": {
			const name_schema =
				p.options && p.options.length > 0
					? { type: "string", enum: p.options }
					: { type: "string" };
			return {
				type: "object",
				properties: {
					status: {
						type: "object",
						properties: { name: name_schema },
						required: ["name"],
					},
				},
				required: ["status"],
			};
		}
		case "multi_select": {
			const name_schema =
				p.options && p.options.length > 0
					? { type: "string", enum: p.options }
					: { type: "string" };
			return {
				type: "object",
				properties: {
					multi_select: {
						type: "array",
						items: {
							type: "object",
							properties: { name: name_schema },
							required: ["name"],
						},
					},
				},
				required: ["multi_select"],
			};
		}
		case "relation":
			return {
				type: "object",
				properties: {
					relation: {
						type: "array",
						description:
							"Array of related page references. Each entry is {id: '<notion-page-id>'} when you know it, or {name: '<lookup-by-title>'} — the worker resolves names against the related data source.",
						items: {
							type: "object",
							properties: {
								id: { type: "string" },
								name: { type: "string" },
							},
						},
					},
				},
				required: ["relation"],
			};
		case "files":
			return {
				type: "object",
				properties: {
					files: {
						type: "array",
						items: {
							type: "object",
							properties: {
								name: { type: "string" },
								external: {
									type: "object",
									properties: { url: { type: "string" } },
									required: ["url"],
								},
							},
							required: ["name", "external"],
						},
					},
				},
				required: ["files"],
			};
		case "people":
			return {
				type: "object",
				properties: {
					people: {
						type: "array",
						items: {
							type: "object",
							properties: { id: { type: "string" } },
							required: ["id"],
						},
					},
				},
				required: ["people"],
			};
		default:
			return null;
	}
}

export function listWritableProperties(ds: DataSourceSchema): string[] {
	return ds.properties.filter((p) => WRITABLE_TYPES.has(p.type)).map((p) => p.name);
}
