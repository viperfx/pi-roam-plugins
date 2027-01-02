// Web sunburst chart: an SVG partition diagram with hover, click-to-zoom and a
// breadcrumb. Tree data in, callbacks out; the caller supplies every label and owns
// data access, permissions and actions. The component makes no requests.
//
// Provenance: interaction model adapted from rcarmo/daisy (MIT, © Rui Carmo) at
// 011ae038cccc00defc0875079e435082452267f1 (`public/sunburst.js`).

import { type CSSProperties, type KeyboardEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import styles from "./sunburst.module.css";
import {
	arcPath,
	layoutSunburst,
	resolveZoomPath,
	type SunburstNode,
	sunburstColor,
	sunburstDepth,
} from "./sunburst.ts";

export type { SunburstNode, SunburstSegment } from "./sunburst.ts";
export { resolveZoomPath } from "./sunburst.ts";

/** Caller-supplied words. Nothing user-visible is hard-coded in the component. */
export interface SunburstLabels {
	/** Accessible name for the whole chart. */
	readonly chart: string;
	/** Accessible summary, e.g. total and largest entries, for screen readers. */
	readonly summary: string;
	/** Short visible instructions, if different from the accessible summary. */
	readonly hint?: string;
	/** Breadcrumb root label (the whole tree). */
	readonly root: string;
	/** Label for one segment, used as its accessible name and tooltip. */
	readonly segment: (node: SunburstNode, fraction: number) => string;
	/** Label for going one level up from the centre. */
	readonly zoomOut: (parent: string) => string;
	/** Formats a size for the centre label. */
	readonly formatSize: (size: number) => string;
}

export interface SunburstProps {
	readonly root: SunburstNode;
	readonly labels: SunburstLabels;
	/** Rings below the zoom root. Default 6. */
	readonly maxDepth?: number | undefined;
	/** Rendered edge length in CSS pixels; the SVG scales to its container. Default 420. */
	readonly size?: number | undefined;
	/** A segment was chosen (click, Enter or Space). Zoom follows the choice. */
	readonly onSelect?: ((node: SunburstNode, path: readonly SunburstNode[]) => void) | undefined;
	/** The hovered or focused segment changed; `null` when none. */
	readonly onHover?: ((node: SunburstNode | null) => void) | undefined;
	/**
	 * Controlled zoom: node ids from below the root to the zoom focus. When given,
	 * the caller owns zoom (e.g. shared/multiplayer state); selection still reports
	 * through `onSelect` and the caller feeds the new path back.
	 */
	readonly zoomPath?: readonly string[] | undefined;
	/** Segment id to draw as selected (thicker outline). */
	readonly selectedId?: string | undefined;
	/** Segment ids to mark as changed (dashed outline). */
	readonly highlightedIds?: readonly string[] | undefined;
	/** Other viewers' segments: id plus the colour to outline them with. */
	readonly peerSegments?: readonly { readonly id: string; readonly color: string }[] | undefined;
}

type ZoomTrigger = HTMLButtonElement | SVGCircleElement | SVGPathElement;
type ZoomFocus = {
	readonly trigger: ZoomTrigger;
	readonly destination: string;
	readonly returnPath: readonly SunburstNode[];
};

const segmentIdOf = (node: SunburstNode) => node.id ?? node.name;
const pathKey = (path: readonly SunburstNode[]) => JSON.stringify(path.map(segmentIdOf));

export function Sunburst({
	root,
	labels,
	maxDepth = 6,
	size = 420,
	onSelect,
	onHover,
	zoomPath,
	selectedId,
	highlightedIds,
	peerSegments,
}: SunburstProps) {
	// Zoom path as node identities from the root; reset when the tree itself changes.
	// A controlled `zoomPath` (ids) wins and survives tree replacement by identity.
	const [localZoom, setLocalZoom] = useState<readonly SunburstNode[]>([]);
	const [pointedKey, setPointedKey] = useState<string>();
	const [focusedId, setFocusedId] = useState<string | undefined>(undefined);
	const [zoomFocus, setZoomFocus] = useState<ZoomFocus>();
	const [zoomRoot, setZoomRoot] = useState(root);
	const chartRef = useRef<SVGSVGElement>(null);
	const currentCrumbRef = useRef<HTMLButtonElement>(null);
	if (zoomRoot !== root) {
		setZoomRoot(root);
		setLocalZoom([]);
	}
	const zoom = useMemo(() => (zoomPath ? resolveZoomPath(root, zoomPath) : localZoom), [root, zoomPath, localZoom]);
	const zoomKey = pathKey(zoom);
	const highlighted = new Set(highlightedIds ?? []);
	const peerColor = new Map((peerSegments ?? []).map((peer) => [peer.id, peer.color]));
	const focus = zoom.at(-1) ?? root;
	const upLabel = zoom.length > 0 ? labels.zoomOut(zoom.at(-2)?.name ?? labels.root) : undefined;
	const segments = useMemo(() => layoutSunburst(focus, { maxDepth }), [focus, maxDepth]);
	const focusableId = segments.some((segment) => segmentIdOf(segment.node) === focusedId)
		? focusedId
		: segments[0]
			? segmentIdOf(segments[0].node)
			: undefined;
	const rings = Math.max(1, sunburstDepth(segments));
	const centre = size / 2;
	const inner = size * 0.16;
	const ringWidth = (centre - inner - 2) / rings;
	const segmentLabel = labels.segment;
	// Hover, presence and async status update often. Geometry and names only
	// change with the rendered tree, zoom or labels.
	const arcs = useMemo(
		() =>
			segments.map((segment) => {
				const r0 = inner + (segment.depth - 1) * ringWidth;
				const branch = zoom[0] ?? segment.path[0] ?? segment.node;
				return {
					segment,
					key: segment.node.id ?? `${pathKey(segment.path)}:${segment.startAngle}`,
					d: arcPath(centre, centre, r0, r0 + ringWidth, segment.startAngle, segment.endAngle),
					fill: sunburstColor(branch.id ?? pathKey([root, branch]), zoom.length + segment.depth),
					label: segmentLabel(segment.node, segment.fraction),
				};
			}),
		[segments, zoom, root, centre, inner, ringWidth, segmentLabel],
	);

	const pointed = pointedKey === undefined ? undefined : arcs.find((arc) => arc.key === pointedKey);

	useLayoutEffect(() => {
		if (!zoomFocus) return;
		// Only an accepted keyboard choice in this commit can move focus. A later
		// controlled update might have come from another viewer instead.
		setZoomFocus(undefined);
		if (zoomFocus.destination !== zoomKey) return;
		const { trigger, returnPath } = zoomFocus;
		const { activeElement, body } = trigger.ownerDocument;
		if (activeElement !== trigger && (activeElement !== body || trigger.isConnected)) return;
		const paths = chartRef.current?.querySelectorAll<SVGPathElement>("[data-sunburst-segment]");
		let index = -1;
		for (let depth = returnPath.length; depth > 0 && index < 0; depth--) {
			const key = pathKey(returnPath.slice(0, depth));
			index = segments.findIndex((segment) => pathKey(segment.path) === key);
		}
		(paths?.[index] ?? paths?.[0] ?? currentCrumbRef.current)?.focus({ preventScroll: true });
	}, [zoomFocus, zoomKey, segments]);

	const choose = (path: readonly SunburstNode[], trigger?: ZoomTrigger) => {
		const destination = pathKey(path);
		if (trigger && destination !== zoomKey) {
			setZoomFocus({ trigger, destination, returnPath: zoom.slice(path.length) });
		}
		if (destination !== zoomKey && pointedKey !== undefined) {
			setPointedKey(undefined);
			onHover?.(null);
		}
		if (!zoomPath) setLocalZoom(path);
		onSelect?.(path.at(-1) ?? root, path);
	};
	const zoomTo = (depth: number, trigger?: ZoomTrigger) => choose(zoom.slice(0, depth), trigger);
	const handleEscape = (event: KeyboardEvent<ZoomTrigger>) => {
		if (event.key !== "Escape" || zoom.length === 0 || event.defaultPrevented) return;
		if (event.altKey || event.ctrlKey || event.metaKey) return;
		event.preventDefault();
		event.stopPropagation();
		if (!event.repeat) zoomTo(zoom.length - 1, event.currentTarget);
	};
	const breadcrumbKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
		if (event.altKey || event.ctrlKey || event.metaKey) return;
		// Keep the button's native keyboard click, but not a parent key shortcut.
		if (event.key === "Enter" || event.key === " ") event.stopPropagation();
		else handleEscape(event);
	};

	return (
		<div className={styles.sunburst} data-sunburst="">
			{/* biome-ignore lint/a11y/useSemanticElements: an SVG chart group has no fieldset equivalent. */}
			<svg
				ref={chartRef}
				className={styles.chart}
				viewBox={`0 0 ${size} ${size}`}
				role="group"
				aria-label={labels.chart}
			>
				<title>{labels.summary}</title>
				{arcs.map(({ segment, key, d, fill, label }) => {
					const peer = segment.node.id === undefined ? undefined : peerColor.get(segment.node.id);
					return (
						// biome-ignore lint/a11y/useSemanticElements: an SVG segment cannot be a <button>.
						<path
							key={key}
							className={styles.segment}
							d={d}
							fill={fill}
							data-sunburst-selected={
								selectedId !== undefined && segment.node.id === selectedId ? "" : undefined
							}
							data-sunburst-changed={
								segment.node.id !== undefined && highlighted.has(segment.node.id) ? "" : undefined
							}
							data-sunburst-peer={peer !== undefined ? "" : undefined}
							style={peer === undefined ? undefined : ({ "--sunburst-peer-stroke": peer } as CSSProperties)}
							tabIndex={segmentIdOf(segment.node) === focusableId ? 0 : -1}
							role="button"
							aria-label={label}
							data-sunburst-segment={segment.node.name}
							onClick={(event) =>
								choose([...zoom, ...segment.path], event.detail === 0 ? event.currentTarget : undefined)
							}
							onPointerEnter={(event) => {
								if (event.pointerType === "touch") return;
								setPointedKey(key);
								onHover?.(segment.node);
							}}
							onPointerLeave={() => {
								setPointedKey((before) => (before === key ? undefined : before));
								if (pointedKey === key) onHover?.(null);
							}}
							onFocus={() => {
								setFocusedId(segmentIdOf(segment.node));
								onHover?.(segment.node);
							}}
							onBlur={() => onHover?.(null)}
							onKeyDown={(event) => {
								if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
								if (event.key === "Enter" || event.key === " ") {
									event.preventDefault();
									event.stopPropagation();
									if (!event.repeat) choose([...zoom, ...segment.path], event.currentTarget);
								} else if (event.key === "Escape") {
									handleEscape(event);
								} else if (
									event.key === "ArrowRight" ||
									event.key === "ArrowDown" ||
									event.key === "ArrowLeft" ||
									event.key === "ArrowUp" ||
									event.key === "Home" ||
									event.key === "End"
								) {
									// Roving focus across the drawn segments in layout order.
									event.preventDefault();
									const chart = event.currentTarget.closest("svg");
									const paths = chart
										? [...chart.querySelectorAll<SVGPathElement>("[data-sunburst-segment]")]
										: [];
									const index = paths.indexOf(event.currentTarget);
									const next =
										event.key === "Home"
											? paths[0]
											: event.key === "End"
												? paths.at(-1)
												: paths[
														(index +
															(event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1) +
															paths.length) %
															paths.length
													];
									next?.focus();
								}
							}}
						>
							<title>{label}</title>
						</path>
					);
				})}
				{pointed ? (
					// biome-ignore lint/a11y/noAriaHiddenOnFocusable: an inert SVG group of strokes is not focusable.
					<g className={styles.pointerOutline} data-sunburst-pointer-outline="" aria-hidden="true">
						<path className={styles.pointerHalo} d={pointed.d} vectorEffect="non-scaling-stroke" />
						<path className={styles.pointerInk} d={pointed.d} vectorEffect="non-scaling-stroke" />
					</g>
				) : null}
				{upLabel !== undefined ? (
					<>
						{/* biome-ignore lint/a11y/useSemanticElements: the SVG circle is the hit target for the chart's centre. */}
						<circle
							aria-label={upLabel}
							className={styles.zoomOut}
							cx={centre}
							cy={centre}
							data-sunburst-up=""
							r={inner - 2}
							role="button"
							tabIndex={0}
							onClick={(event) => zoomTo(zoom.length - 1, event.detail === 0 ? event.currentTarget : undefined)}
							onKeyDown={(event) => {
								if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
								if (event.key === "Enter" || event.key === " ") {
									event.preventDefault();
									event.stopPropagation();
									if (!event.repeat) zoomTo(zoom.length - 1, event.currentTarget);
								} else handleEscape(event);
							}}
						>
							<title>{upLabel}</title>
						</circle>
						<path className={styles.upMark} d={`M ${centre - 5} ${centre - inner * 0.54} l 5 -5 5 5`} />
					</>
				) : null}
				{/* The label box fits inside the circular hole, including its corners. */}
				<foreignObject
					className={styles.centreLabel}
					x={centre - inner * 0.86}
					y={centre - inner * 0.45}
					width={inner * 1.72}
					height={inner * 0.9}
				>
					<div className={styles.centre} aria-hidden="true">
						<div className={styles.centreSize}>{labels.formatSize(focus.size)}</div>
						<div className={styles.centreName}>{focus.name}</div>
					</div>
				</foreignObject>
			</svg>
			<nav aria-label={labels.chart} className={styles.breadcrumb}>
				<button
					type="button"
					className={styles.crumb}
					aria-current={zoom.length === 0 ? "true" : undefined}
					title={labels.root}
					ref={zoom.length === 0 ? currentCrumbRef : undefined}
					onClick={(event) => zoomTo(0, event.detail === 0 ? event.currentTarget : undefined)}
					onKeyDown={breadcrumbKeyDown}
				>
					{labels.root}
				</button>
				{zoom.map((node, index) => (
					<span key={`${node.id ?? node.name}-${index}`} className={styles.crumbGroup}>
						<span aria-hidden="true" className={styles.crumbSep}>
							/
						</span>
						<button
							type="button"
							className={styles.crumb}
							aria-current={index === zoom.length - 1 ? "true" : undefined}
							title={node.name}
							ref={index === zoom.length - 1 ? currentCrumbRef : undefined}
							onClick={(event) => zoomTo(index + 1, event.detail === 0 ? event.currentTarget : undefined)}
							onKeyDown={breadcrumbKeyDown}
						>
							{node.name}
						</button>
					</span>
				))}
			</nav>
			<p className={styles.summary}>{labels.hint ?? labels.summary}</p>
		</div>
	);
}
