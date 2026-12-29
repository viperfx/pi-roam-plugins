import type { Preference } from "@earendil-works/pi-roam/v1";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import { useAction, useHeld, useHost, useMe } from "@earendil-works/pi-roam/v1/web";
import { useSyncExternalStore } from "react";
import { type DashboardSection, findSection, saveSection, togglePin } from "./view-layout.ts";

export type ResourceSectionLayout = {
	readonly collapsed: boolean;
	readonly pins: readonly string[];
	readonly disabled: boolean;
	toggleCollapsed(): void;
	togglePin(id: string): Promise<boolean>;
};

// Native preferences replace a value, with no CAS. Admit one write at a time per key in this
// page, including across source changes, remounts and other views sharing the same page host.
// This gate keeps no preference contents. Separate browser pages still use native last-write-wins.
const pageWrites = new WeakMap<object, Map<string, ReturnType<typeof writeGate>>>();
function writeGate() {
	let busy = false;
	const listeners = new Set<() => void>();
	const set = (next: boolean) => {
		busy = next;
		for (const notify of listeners) notify();
	};
	return {
		pending: () => busy,
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async once(run: () => Promise<boolean>) {
			if (busy) return false;
			set(true);
			try {
				return await run();
			} finally {
				set(false);
			}
		},
	};
}

function pageWriteGate(host: object, key: string) {
	let keys = pageWrites.get(host);
	if (!keys) {
		keys = new Map();
		pageWrites.set(host, keys);
	}
	let gate = keys.get(key);
	if (!gate) {
		gate = writeGate();
		keys.set(key, gate);
	}
	return gate;
}

export type DashboardLayout<Section extends string> = {
	readonly error: string | undefined;
	section(name: Section, environment?: number): ResourceSectionLayout | undefined;
};

export function useDashboardLayout<Section extends string>(
	preference: Preference<DashboardSection<Section>[]>,
	thing: string,
	visible: boolean,
	unavailable: string,
): DashboardLayout<Section> {
	const person = useMe();
	const privateView = visible && person?.kind === "person";
	const hold = useHeld(MyPreferences, privateView ? { key: preference.name } : undefined, ["current"]);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const gate = pageWriteGate(useHost(), preference.name);
	const pending = useSyncExternalStore(gate.subscribe, gate.pending);
	const action = useAction(held);
	const ready = privateView && held?.data.current.version === preference.version;
	const local = !privateView || (hold.kind !== "loading" && !ready);
	const value = ready ? readPreferenceValue(preference, held.data.current) : preference.default;
	const error = privateView
		? (action.error ?? (hold.kind === "failed" ? hold.error : local ? unavailable : undefined))
		: undefined;
	return {
		error,
		section(section, environment = undefined) {
			if (local) return undefined;
			const row = findSection(value, { thing, section, environment: environment ?? null });
			const save = (next: DashboardSection<Section>) =>
				ready
					? gate.once(async () => {
							const result = await action.run((ctx) =>
								held.plain.set({ version: preference.version, value: saveSection(value, next) }, ctx),
							);
							return result.kind === "done";
						})
					: Promise.resolve(false);
			return {
				collapsed: row.collapsed,
				pins: row.pins,
				disabled: !ready || pending,
				toggleCollapsed: () => void save({ ...row, collapsed: !row.collapsed }),
				togglePin: (id) => save({ ...row, pins: togglePin(row.pins, id) }),
			};
		},
	};
}
