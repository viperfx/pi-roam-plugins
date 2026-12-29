import { arr, obj, opt, str } from "@earendil-works/pi-roam/v1";
import {
	FONT_ERRORS,
	FONT_ID,
	type FontSource,
	fontKind,
	MAX_FONT,
	MAX_FONT_BYTES,
	MAX_FONTS,
	validFontId,
} from "./codec/font-types.ts";
import { relativeNames, type SessionFiles } from "./session-files.ts";

export const FontDeclarations = opt(
	arr(obj({ id: str({ min: 1, max: 32, pattern: FONT_ID }), path: str({ min: 1, max: 4096 }) }), { max: MAX_FONTS }),
);
export type FontDeclaration = { id: string; path: string };

export function workspaceFonts(input: readonly FontDeclaration[] = []): FontDeclaration[] {
	if (!Array.isArray(input) || input.length > MAX_FONTS) throw Error(FONT_ERRORS.files);
	const ids = new Set<string>();
	return input.map(({ id, path }) => {
		if (!validFontId(id) || ids.has(id)) throw Error(FONT_ERRORS.files);
		ids.add(id);
		const logical = relativeNames(path).join("/");
		if (!/\.(?:ttf|otf)$(?![\s\S])/i.test(logical)) throw Error(FONT_ERRORS.directory);
		return { id, path: logical };
	});
}

export async function readWorkspaceFonts(files: SessionFiles, input: readonly FontDeclaration[], remaining: number) {
	const descriptions: FontSource[] = [],
		parts: Buffer[] = [];
	let available = Math.min(remaining, MAX_FONT_BYTES);
	for (const { id, path } of input) {
		if (available < 12) throw Error(FONT_ERRORS.budget);
		const bytes = await files.read(await files.path(path), Math.min(available, MAX_FONT), "font");
		const kind = fontKind(bytes);
		if (!kind || !path.toLowerCase().endsWith(`.${kind}`)) throw Error(FONT_ERRORS.likely);
		available -= bytes.length;
		descriptions.push({ id, kind, length: bytes.length });
		parts.push(bytes);
	}
	return { descriptions, parts };
}
