// A picture file's thumbnail: its bytes fetched once it comes into sight and drawn small on a canvas, so a list of big
// pictures keeps none of them. The file's icon until then, and for good when it can't be drawn.

import type { Context } from "@earendil-works/pi-roam/v1";
import { ImageIcon, useAction } from "@earendil-works/pi-roam/v1/web";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import styles from "../shared/projects.module.css";

const PICTURES = /\.(png|jpe?g|gif|webp|avif|bmp)$/i;

/** The biggest picture fetched for a thumbnail. */
export const MAX_BYTES = 12 * 1024 * 1024;

/** The thumbnail's pixels: twice its size on the page, for sharp screens; a large one's, and its shape. */
const SMALL = { width: 72, height: 72 };
const LARGE = { width: 240, height: 150 };

/** Whether `name` is a picture's. */
export function isPicture(name: string): boolean {
	return PICTURES.test(name);
}

/** Whether `name`, of `size` bytes, gets a thumbnail. */
export function hasThumbnail(name: string, size: number): boolean {
	return PICTURES.test(name) && size > 0 && size <= MAX_BYTES;
}

/** The thumbnail; `version` changes with the file, `url` answers where its bytes are. */
export function Thumbnail({
	url,
	version,
	large = false,
	onFailed,
}: {
	readonly url: (ctx: Context) => Promise<string>;
	readonly version: string;
	readonly large?: boolean;
	/** Told why `url` answered nothing, unless a newer version is asked for by then. */
	readonly onFailed?: (why: unknown) => void;
}) {
	const { width, height } = large ? LARGE : SMALL;
	const box = useRef<HTMLSpanElement>(null);
	const canvas = useRef<HTMLCanvasElement>(null);
	const [seen, setSeen] = useState(false);
	const [drawn, setDrawn] = useState(false);
	const { overlap } = useAction();
	const failed = useEffectEvent((why: unknown) => onFailed?.(why));
	useEffect(() => {
		if (box.current === null) return;
		const observer = new IntersectionObserver((entries) => {
			if (entries.some(({ isIntersecting }) => isIntersecting)) setSeen(true);
		});
		observer.observe(box.current);
		return () => observer.disconnect();
	}, []);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new version of the file is what asks for a new picture.
	useEffect(() => {
		if (!seen) return;
		const ended = new AbortController();
		void overlap(async (ctx) => {
			const from = await url(ctx).catch((why: unknown) => {
				if (!ended.signal.aborted) failed(why);
				throw why;
			});
			const answer = await fetch(from, { signal: ended.signal });
			if (!answer.ok) return;
			const picture = await createImageBitmap(await answer.blob());
			const target = canvas.current?.getContext("2d");
			if (!ended.signal.aborted && target !== null && target !== undefined) {
				// Fills its shape: a wide picture is cut at both ends, a tall one below, as a page starts at its top.
				const scale = Math.min(picture.width / width, picture.height / height);
				const [across, down] = [width * scale, height * scale];
				const left = (picture.width - across) / 2;
				target.clearRect(0, 0, width, height);
				target.drawImage(picture, left, 0, across, down, 0, 0, width, height);
				setDrawn(true);
			}
			picture.close();
		});
		return () => ended.abort();
	}, [seen, version, width, height, overlap]);
	return (
		<span
			className={large ? styles.thumbnailLarge : styles.thumbnail}
			data-projects-thumbnail={drawn ? "drawn" : "waiting"}
			ref={box}
		>
			{drawn ? null : <ImageIcon />}
			<canvas aria-hidden className={styles.picture} height={height} hidden={!drawn} ref={canvas} width={width} />
		</span>
	);
}
