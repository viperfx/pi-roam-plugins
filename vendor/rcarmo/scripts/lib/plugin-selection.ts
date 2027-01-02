/** CI must never reinterpret an empty or invalid input as "all plugins". */
export function requestedPlugins(
	known: readonly string[],
	value: string | undefined,
	single: boolean,
): readonly string[] {
	if (single) {
		if (!value || !/^[a-z][a-z0-9]*$/u.test(value) || !known.includes(value)) {
			throw new Error("CI requires exactly one known SELECTED_PLUGINS slug.");
		}
		return [value];
	}
	const selected = (value ?? "")
		.split(",")
		.map((slug) => slug.trim())
		.filter(Boolean);
	return selected.length ? known.filter((slug) => selected.includes(slug)) : known;
}
