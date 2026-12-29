import { arr, bool, int, lit, nul, obj, type Schema, str } from "@earendil-works/pi-roam/v1";

export const MAX_LAYOUT_SECTIONS = 64;
export const MAX_SECTION_PINS = 24;

export function dashboardSectionSchema<const Section extends string>(
	section: Section,
	pinId?: Schema<string>,
	perEnvironment = false,
) {
	return obj({
		thing: str({ min: 1, max: 128, pattern: "^[a-zA-Z0-9._:-]+$" }),
		environment: perEnvironment ? int({ min: 1, max: Number.MAX_SAFE_INTEGER }) : nul(),
		section: lit(section),
		collapsed: bool(),
		pins: arr(pinId ?? str(), { max: pinId ? MAX_SECTION_PINS : 0 }),
	});
}

export type DashboardSection<Section extends string = string> = {
	thing: string;
	environment: number | null;
	section: Section;
	collapsed: boolean;
	pins: string[];
};

export type SectionScope<Section extends string> = Pick<DashboardSection<Section>, "thing" | "environment" | "section">;

export function findSection<Section extends string>(
	value: DashboardSection<Section>[],
	scope: SectionScope<Section>,
): DashboardSection<Section> {
	return value.find((row) => sameSection(row, scope)) ?? { ...scope, collapsed: false, pins: [] };
}

export function saveSection<Section extends string>(
	value: DashboardSection<Section>[],
	next: DashboardSection<Section>,
): DashboardSection<Section>[] {
	const rest = value.filter((row) => !sameSection(row, next));
	// Defaults need no row. Keep the most recently edited non-default sections at the bound.
	return next.collapsed || next.pins.length ? [next, ...rest].slice(0, MAX_LAYOUT_SECTIONS) : rest;
}

export function togglePin(pins: string[], id: string): string[] {
	return pins.includes(id) ? pins.filter((pin) => pin !== id) : [id, ...pins].slice(0, MAX_SECTION_PINS);
}

function sameSection(a: SectionScope<string>, b: SectionScope<string>) {
	return a.thing === b.thing && a.environment === b.environment && a.section === b.section;
}
