import type { ImageProcessParams } from "../contract.ts";
import type { CheckedStep } from "../magick/registry.ts";
import type { Value } from "../magick/spec.ts";
import type { FontSource } from "./font-types.ts";
import type { RasterFormat } from "./limits.ts";
export type Operation = Omit<ImageProcessParams, "input" | "output" | "overlay" | "overwrite" | "fonts">;
export type InputFormat = RasterFormat | "svg";
export type RasterCodecRequest = {
	action: "edit";
	input: RasterFormat;
	format: RasterFormat;
	bytes: Uint8Array;
	maxPixels: number;
	operation: Operation;
	autoOrient?: boolean;
	layer?: { bytes: Uint8Array; input: RasterFormat };
};
export type RasterCodecResult = {
	width: number;
	height: number;
	frames: number;
	bytes?: Uint8Array;
	images?: Uint8Array[];
	measurements?: { step: number; op: string; value: Value }[];
	info?: Record<string, number | boolean | string | null | number[] | undefined>;
};
export type Job = {
	action: "process";
	input: InputFormat;
	format: RasterFormat;
	operation: Operation;
	overlay?: InputFormat;
	fonts?: FontSource[];
};

export type ByteSource = { type: InputFormat; length: number };
export type MagickJob = {
	action: "magick";
	inputs: ByteSource[];
	canvas?: { width: number; height: number; color: string };
	sources: ({ id: string } & ByteSource)[];
	fonts?: FontSource[];
	steps: CheckedStep[];
	frame?: number;
	format?: RasterFormat;
	quality?: number;
};
