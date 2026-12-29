const numbers = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const ramUnits = ["MB", "GB", "TB", "PB"];
const binaryUnits = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];

function formatReading(
	bytes: number | null,
	units: readonly string[],
	base: number,
	divisor: number,
	suffix = "",
): string {
	if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return "–";
	let unit = 0;
	while (unit < units.length - 1 && bytes >= divisor * base) {
		divisor *= base;
		unit++;
	}
	const value = bytes / divisor;
	const text = value > 0 && value < 0.01 ? `<${numbers.format(0.01)}` : numbers.format(value);
	return `${text} ${units[unit]}${suffix}`;
}

/** Decimal memory units, with MB as the smallest displayed unit. */
export function formatRamBytes(bytes: number | null): string {
	return formatReading(bytes, ramUnits, 1000, 1_000_000);
}

/** Binary byte units for capacity and cumulative data counters. */
export function formatBinaryBytes(bytes: number | null): string {
	return formatReading(bytes, binaryUnits, 1024, 1);
}

/** Binary bytes per second; never use this for cumulative counters. */
export function formatByteRate(bytesPerSecond: number | null): string {
	return formatReading(bytesPerSecond, binaryUnits, 1024, 1, "/s");
}
