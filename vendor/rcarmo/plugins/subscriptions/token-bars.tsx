import { Tooltip } from "@earendil-works/elanor-react";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { memo, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { messages } from "./messages.ts";
import type { ModelUsageHistogram } from "./model-usage.ts";
import { binAt, binBoundary, binTimeFormatter, boundaryTicks, fitBoundaryTicks } from "./model-usage-axis.ts";

const numbers = new Intl.NumberFormat();
const interval = binTimeFormatter();

// The footer is decorative; both views draw the same token breakdown and leave zero bins blank.
export const TokenBars = memo(function TokenBars({
	histogram,
	miniature = false,
}: {
	histogram: ModelUsageHistogram;
	miniature?: boolean;
}) {
	const pattern = useId();
	const width = miniature ? 22 : 120;
	const height = miniature ? 13 : 34;
	const { bars } = histogram;
	const scale = (height - 1) / Math.max(...bars.map(({ total }) => total), 1);
	const step = width / bars.length;
	const bar = Math.min(step * 0.8, miniature ? 10 : 24);
	return (
		<svg
			aria-hidden="true"
			className="subscriptions-token-bars"
			viewBox={`0 0 ${width} ${height}`}
			preserveAspectRatio="none"
			focusable="false"
		>
			<defs>
				<pattern id={pattern} patternUnits="userSpaceOnUse" width="1.5" height="3">
					<rect width="1.5" height="3" className="subscriptions-token-pattern-base" />
					<path d="M0 1.5H1.5" className="subscriptions-token-pattern-line" />
				</pattern>
			</defs>
			{miniature ? null : <path className="subscriptions-token-baseline" d={`M0 ${height - 0.5} H${width}`} />}
			{bars.map(({ total, cacheRead }, index) => {
				if (total === 0) return null;
				const x = step * index + (step - bar) / 2;
				const cached = cacheRead * scale;
				const other = (total - cacheRead) * scale;
				return (
					<g key={x} data-token-bin="">
						{cached > 0 ? (
							<rect
								data-part="cached"
								fill={`url(#${pattern})`}
								x={x}
								y={height - 1 - cached}
								width={bar}
								height={cached}
							/>
						) : null}
						{other > 0 ? (
							<rect data-part="other" x={x} y={height - 1 - cached - other} width={bar} height={other} />
						) : null}
						{cached >= 1 && other >= 1 ? (
							<path className="subscriptions-token-divider" d={`M${x} ${height - 1 - cached} h${bar}`} />
						) : null}
					</g>
				);
			})}
		</svg>
	);
});

const TokenAxis = memo(function TokenAxis({ start, end, count }: { start: number; end: number; count: number }) {
	const axis = useRef<HTMLDivElement>(null);
	const measure = useRef<HTMLDivElement>(null);
	const ticks = useMemo(() => boundaryTicks({ start, end }, count), [start, end, count]);
	const [visible, setVisible] = useState<number[]>([]);
	useLayoutEffect(() => {
		const track = axis.current;
		const ruler = measure.current;
		if (!track || !ruler) return;
		function layout() {
			if (!track || !ruler) return;
			const width = track.getBoundingClientRect().width;
			const widths = Array.from(ruler.children, (node) => node.getBoundingClientRect().width);
			const next = fitBoundaryTicks(ticks, widths, width);
			setVisible((old) => (old.length === next.length && old.every((index, i) => index === next[i]) ? old : next));
		}
		layout();
		const observer = new ResizeObserver(layout);
		observer.observe(track);
		observer.observe(ruler); // Localised text and live font metrics, including after font loading.
		return () => observer.disconnect();
	}, [ticks]);
	return (
		<div className="subscriptions-model-times" ref={axis} aria-hidden="true">
			<div className="subscriptions-model-time-measure">
				<div ref={measure}>
					{ticks.map(({ fraction, label }) => (
						<span key={fraction} dir="auto">
							{label}
						</span>
					))}
				</div>
			</div>
			{visible.map((index) => {
				const tick = ticks[index];
				return tick ? (
					<span
						className="subscriptions-model-tick"
						data-edge={tick.fraction === 0 ? "start" : tick.fraction === 1 ? "end" : undefined}
						key={tick.fraction}
						style={{ left: `${tick.fraction * 100}%` }}
					>
						<time dateTime={new Date(tick.at).toISOString()} dir="auto">
							{tick.label}
						</time>
					</span>
				) : null;
			})}
		</div>
	);
});

// Like SparklineInspector, give the plot one native range in the tab order. Pointer position maps to bar cells,
// including their gutters. The native range thumb would map to a different scale, so handle pointer input ourselves.
export function TokenHistory({ histogram }: { histogram: ModelUsageHistogram }) {
	const { t } = useMessages(messages);
	const id = useId();
	const anchor = useRef<HTMLSpanElement>(null);
	const pinned = useRef(false); // Keyboard or tap selection stays open until blur, Escape or an outside press.
	const [selected, setSelected] = useState(() =>
		Math.max(
			0,
			histogram.bars.findLastIndex(({ total }) => total > 0),
		),
	);
	const [open, setOpen] = useState(false);
	const { bars, start, end } = histogram;
	const count = bars.length;
	const index = Math.min(selected, count - 1);
	const data = bars[index];
	if (!data) return null;
	const { total, cacheRead } = data;
	const when = interval(binBoundary(histogram, count, index), binBoundary(histogram, count, index + 1));
	const tokens = t("modelUsageBinTotal", numbers.format(total), total === 1);
	const cached = numbers.format(cacheRead);
	const other = numbers.format(total - cacheRead);
	function pointAt(input: HTMLInputElement, x: number) {
		const { left, width } = input.getBoundingClientRect();
		if (width > 0) setSelected(binAt((x - left) / width, count));
	}
	return (
		<div className="subscriptions-token-history">
			<div className="subscriptions-token-plot">
				<TokenBars histogram={histogram} />
				<span
					aria-hidden="true"
					className="subscriptions-token-marker"
					data-inspecting={open ? "" : undefined}
					ref={anchor}
					style={{ left: `${(index / count) * 100}%`, width: `${100 / count}%` }}
				/>
				<Tooltip.Root
					onOpenChange={(next, { reason }) => {
						if (!next && reason === "trigger-hover" && pinned.current) return;
						if (!next) pinned.current = false;
						setOpen(next);
					}}
					open={open}
					triggerId={id}
				>
					<Tooltip.Trigger
						id={id}
						closeOnClick={false}
						delay={140}
						render={
							<input
								aria-label={t("modelUsageBars")}
								aria-valuetext={t("modelUsageBarValue", tokens, cached, other, when)}
								className="subscriptions-token-inspector"
								min={0}
								max={count - 1}
								onBlur={() => {
									pinned.current = false;
									setOpen(false);
								}}
								onFocus={(event) => {
									if (event.currentTarget.matches(":focus-visible")) {
										pinned.current = true;
										setOpen(true);
									}
								}}
								onChange={(event) => {
									setSelected(event.currentTarget.valueAsNumber);
									setOpen(true);
								}}
								onKeyDown={(event) => {
									if (event.key === "Escape" && open) {
										event.preventDefault();
										event.stopPropagation();
										pinned.current = false;
										setOpen(false);
									} else if (/^(Arrow(Left|Right|Up|Down)|Home|End)$/.test(event.key)) {
										pinned.current = true;
										setOpen(true);
									}
								}}
								onPointerDown={(event) => {
									if (event.isPrimary && event.button === 0) event.preventDefault();
								}}
								onPointerEnter={(event) => {
									if (!pinned.current && event.pointerType !== "touch")
										pointAt(event.currentTarget, event.clientX);
								}}
								onPointerMove={(event) => {
									if (
										event.pointerType !== "touch" &&
										(!pinned.current || event.movementX || event.movementY)
									) {
										pointAt(event.currentTarget, event.clientX);
									}
								}}
								onPointerUp={(event) => {
									if (!event.isPrimary || event.button !== 0) return;
									pointAt(event.currentTarget, event.clientX);
									pinned.current = true;
									event.currentTarget.focus({ preventScroll: true });
									setOpen(true);
								}}
								type="range"
								value={index}
							/>
						}
					/>
					<Tooltip.Portal>
						<Tooltip.Positioner anchor={anchor} sideOffset={24}>
							<Tooltip.Popup className="subscriptions-token-tooltip" role="tooltip">
								<span>{when}</span>
								<strong>{tokens}</strong>
								<dl>
									<dt>{t("modelUsageCacheReads")}</dt>
									<dd>{cached}</dd>
									<dt>{t("modelUsageOtherTokens")}</dt>
									<dd>{other}</dd>
								</dl>
							</Tooltip.Popup>
						</Tooltip.Positioner>
					</Tooltip.Portal>
				</Tooltip.Root>
			</div>
			<TokenAxis start={start} end={end} count={count} />
		</div>
	);
}
