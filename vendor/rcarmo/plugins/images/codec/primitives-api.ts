// Implement each adapter in an explicitly owned family file. No dispatch by binding property name.
import type { IMagickImage, IMagickImageCollection } from "@imagemagick/magick-wasm";
import type { Args, PrimitiveId, Value } from "../magick/spec.ts";

import type { FontSelection } from "./font-types.ts";

export type PrimitiveContext = {
	image: () => IMagickImage;
	collection: () => IMagickImageCollection;
	source: (id: string) => IMagickImage;
	/** Register only a vetted bundled or job-local face inside the WASM filesystem. */
	font: (selection: FontSelection, text?: string) => string;
	/** Copy callback-owned results now, before returning to the binding. */
	replaceImage: (image: IMagickImage) => void;
	replaceCollection: (images: Iterable<IMagickImage>) => void;
	checkExtent: (width: number, height: number, frames?: number) => void;
};
export type PrimitiveHandler = (ctx: PrimitiveContext, args: Args) => Value;
export type PrimitiveHandlers = Readonly<Partial<Record<PrimitiveId, PrimitiveHandler>>>;

// Schema validation runs before these helpers. Explicit field lookup is not dynamic native dispatch.
export const n = (args: Args, key: string, fallback = 0): number =>
	typeof args[key] === "number" ? (args[key] as number) : fallback;
export const s = (args: Args, key: string, fallback = ""): string =>
	typeof args[key] === "string" ? (args[key] as string) : fallback;
export const b = (args: Args, key: string, fallback = false): boolean =>
	typeof args[key] === "boolean" ? (args[key] as boolean) : fallback;
export const o = (args: Args, key: string): Args => args[key] as Args;
