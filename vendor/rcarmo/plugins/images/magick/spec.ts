import type { RasterFormat } from "../codec/limits.ts";

// Data-only descriptors, shared by discovery, the host and the isolated child.
export type Value = string | number | boolean | null | Value[] | { [key: string]: Value };
export type Args = Record<string, Value>;

export type Rule =
	| { type: "integer" | "number"; minimum: number; maximum: number }
	| { type: "string"; maxLength: number; minLength?: number; enum?: readonly string[]; pattern?: string }
	| { type: "boolean" }
	| { type: "null" }
	| { oneOf: readonly Rule[] }
	| { type: "array"; items: Rule; minItems: number; maxItems: number }
	| {
			type: "object";
			properties: Readonly<Record<string, Rule>>;
			required: readonly string[];
			additionalProperties: false;
	  };

export const integer = (minimum: number, maximum: number): Rule => ({ type: "integer", minimum, maximum });
export const number = (minimum: number, maximum: number): Rule => ({ type: "number", minimum, maximum });
export const boolean = { type: "boolean" } as const;
export const nil = { type: "null" } as const;
export const union = (...oneOf: Rule[]): Rule => ({ oneOf });
export const choice = (...values: string[]): Rule => ({
	type: "string",
	enum: values,
	maxLength: Math.max(...values.map((entry) => entry.length)),
});
export const string = (maxLength: number, minLength = 1, pattern?: string): Rule => ({
	type: "string",
	minLength,
	maxLength,
	...(pattern ? { pattern: `(?:${pattern})(?![\\s\\S])` } : {}),
});
export const array = (items: Rule, minItems: number, maxItems: number): Rule => ({
	type: "array",
	items,
	minItems,
	maxItems,
});
export const object = (
	properties: Readonly<Record<string, Rule>> = {},
	required: readonly string[] = Object.keys(properties),
): Extract<Rule, { type: "object" }> => ({
	type: "object",
	properties,
	required,
	additionalProperties: false,
});
export const color = string(9, 7, "^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$");
export const sourceId = string(32, 1, "^[A-Za-z][A-Za-z0-9_]*$");
export const edge = integer(1, 16_384);
export const noArgs = object();

export type PrimitiveId = `${"image" | "collection" | "pixels" | "drawing" | "drawables" | "paths"}.${string}`;
export type PrimitiveSpec = {
	id: PrimitiveId;
	effect: "inspect" | "mutate" | "replaceImage" | "replaceCollection";
	status: "direct" | "adapted";
	args: ReturnType<typeof object>;
	result: Rule;
	description: string;
	example: Args;
	/** Names of arguments holding pre-authorised auxiliary source identifiers. */
	sourceFields?: readonly string[];
	/** Explicit output formats for an encoder-specific operation. */
	outputFormats?: readonly RasterFormat[];
	/** Useful for reported variants that the binding supports but the plugin does not offer. */
	restrictions?: string;
};

export function validate(rule: Rule, value: unknown, field = "args"): void {
	const bad = () => {
		throw Error(`Invalid image primitive field ${field}`);
	};
	if ("oneOf" in rule) {
		let matches = 0;
		for (const variant of rule.oneOf) {
			try {
				validate(variant, value, field);
				matches++;
			} catch {
				/* Try the next reviewed variant. */
			}
		}
		if (matches !== 1) bad();
		return;
	}
	switch (rule.type) {
		case "integer":
		case "number":
			if (
				typeof value !== "number" ||
				!Number.isFinite(value) ||
				(rule.type === "integer" && !Number.isSafeInteger(value)) ||
				value < rule.minimum ||
				value > rule.maximum
			)
				bad();
			return;
		case "string":
			if (
				typeof value !== "string" ||
				value.length < (rule.minLength ?? 0) ||
				value.length > rule.maxLength ||
				(rule.enum && !rule.enum.includes(value)) ||
				(rule.pattern && !new RegExp(rule.pattern).test(value))
			)
				bad();
			return;
		case "boolean":
			if (typeof value !== "boolean") bad();
			return;
		case "null":
			if (value !== null) bad();
			return;
		case "array":
			if (!Array.isArray(value) || value.length < rule.minItems || value.length > rule.maxItems)
				throw Error(`Invalid image primitive array ${field}`);
			for (const [i, item] of value.entries()) validate(rule.items, item, `${field}[${i}]`);
			return;
		case "object":
			if (typeof value !== "object" || !value || Array.isArray(value))
				throw Error(`Invalid image primitive object ${field}`);
			for (const key of rule.required)
				if (!Object.hasOwn(value, key)) throw Error(`Missing image primitive field ${field}.${key}`);
			for (const [key, item] of Object.entries(value)) {
				if (!Object.hasOwn(rule.properties, key)) throw Error(`Unexpected field in image primitive ${field}`);
				validate(rule.properties[key]!, item, `${field}.${key}`);
			}
	}
}
