const options = {
	notation: "compact",
	maximumFractionDigits: 1,
	// The same display is used for lower bounds from a partial history. Never round up.
	roundingMode: "trunc",
} as const satisfies Intl.NumberFormatOptions;
const local = new Intl.NumberFormat(undefined, options);

export function modelTokenTotal(tokens: number, locale?: string): string {
	return (locale === undefined ? local : new Intl.NumberFormat(locale, options)).format(tokens);
}
