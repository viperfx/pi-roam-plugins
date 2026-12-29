import type { ModelUsageHistogram } from "./model-usage.ts";

type Period = Pick<ModelUsageHistogram, "start" | "end">;
type Clock = { locale?: string; timeZone?: string };
export type BoundaryTick = { at: number; fraction: number; label: string };

const DAY = 86_400_000;

/** The worker splits elapsed time into equal bins. Interior boundaries belong to the following bin. */
export function binBoundary({ start, end }: Period, count: number, index: number): number {
	return start + ((end - start) * index) / count;
}

export function binAt(fraction: number, count: number): number {
	return Math.max(0, Math.min(count - 1, Math.floor(fraction * count)));
}

function formatter({ locale, timeZone }: Clock, options: Intl.DateTimeFormatOptions) {
	return new Intl.DateTimeFormat(locale, { timeZone, ...options });
}

/** Compact local labels; the selector marks actual elapsed-time boundaries, not wall-clock intervals. */
export function boundaryTicks(period: Period, count: number, clock: Clock = {}): BoundaryTick[] {
	if (count < 1) return [];
	const { start, end } = period;
	const span = end - start;
	const edges = Array.from({ length: span === 0 ? 1 : count + 1 }, (_, index) => binBoundary(period, count, index));
	const date = formatter(clock, { year: "numeric", month: "numeric", day: "numeric" });
	const year = formatter(clock, { year: "numeric" });
	const hasDates = date.format(start) !== date.format(end);
	const offset = formatter(clock, { timeZoneName: "shortOffset" });
	const offsetAt = (at: number) => offset.formatToParts(at).find(({ type }) => type === "timeZoneName")?.value;
	const firstOffset = offsetAt(start);
	const showTime = span < 7 * DAY;
	const format = formatter(clock, {
		...(hasDates ? { month: "short", day: "numeric" } : {}),
		...(year.format(start) === year.format(end) ? {} : { year: "numeric" }),
		...(showTime ? { hour: "numeric", minute: "2-digit" } : {}),
		...(span < 120_000 ? { second: "2-digit" } : {}),
		...(span > 0 && span < 1_000 ? { fractionalSecondDigits: 3 } : {}),
		...(showTime && edges.some((at) => offsetAt(at) !== firstOffset) ? { timeZoneName: "shortOffset" } : {}),
	});
	return edges.map((at, index) => ({ at, fraction: index / count, label: format.format(at) }));
}

/** Exact to the recorded millisecond; independently format both ends so a DST fold can't mask a zone change. */
export function binTimeFormatter(clock: Clock = {}) {
	const options = {
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
		second: "2-digit",
	} as const;
	const zone = formatter(clock, { timeZoneName: "shortOffset" });
	const offset = (at: number) => zone.formatToParts(at).find(({ type }) => type === "timeZoneName")?.value ?? "";
	const seconds = formatter(clock, options);
	const millis = formatter(clock, { ...options, fractionalSecondDigits: 3 });
	return (from: number, until: number) => {
		// The samples are integer milliseconds. Round a fractional boundary up to its first included millisecond.
		const start = Math.ceil(from);
		const end = Math.ceil(until);
		const fmt = start % 1000 === 0 && end % 1000 === 0 ? seconds : millis;
		const startOffset = offset(start);
		const endOffset = offset(end);
		return startOffset === endOffset
			? `${fmt.formatRange(start, end)} ${startOffset}`
			: `${fmt.format(start)} ${startOffset} – ${fmt.format(end)} ${endOffset}`;
	};
}

/** Keep endpoints first, then split remaining intervals in visual order. Never move a tick to fit its label. */
export function fitBoundaryTicks(
	ticks: readonly BoundaryTick[],
	widths: readonly number[],
	plotWidth: number,
	gap = 8,
): number[] {
	const last = ticks.length - 1;
	if (last < 0 || plotWidth <= 0) return [];
	const chosen: { index: number; left: number; right: number }[] = [];
	function fit(index: number) {
		const tick = ticks[index]!;
		const width = widths[index];
		if (width === undefined || width <= 0 || chosen.some((item) => ticks[item.index]!.label === tick.label))
			return false;
		const left = index === 0 ? 0 : index === last ? plotWidth - width : tick.fraction * plotWidth - width / 2;
		const right = left + width;
		if (left < 0 || right > plotWidth || chosen.some((item) => left < item.right + gap && right + gap > item.left))
			return false;
		chosen.push({ index, left, right });
		return true;
	}
	const startFits = fit(0);
	if (last > 0) {
		const endFits = fit(last);
		if (startFits && (endFits || ticks[0]!.label === ticks[last]!.label)) {
			const intervals: [number, number][] = [[0, last]];
			for (const [left, right] of intervals) {
				if (right - left <= 1) continue;
				const mid = Math.floor((left + right) / 2);
				fit(mid);
				intervals.push([left, mid], [mid, right]);
			}
		}
	}
	return chosen.map(({ index }) => index).sort((a, b) => a - b);
}
