import { useLayoutEffect, useState } from "react";
import { changesSubtree } from "../dom-observer/changes.ts";

const FOOTER = "[data-coding-rail-foot]";
const PI_MARK = "[data-coding-pi-mark]";
const DRAWER = "[data-coding-drawer-kept]";
const SIDEBAR = "[data-coding-sidebar]";
const SLOT = "[data-rcarmo-rail-foot-slot]";

type FooterSlot = {
	readonly id: number;
	readonly slot: HTMLElement;
	readonly collapsed: boolean;
	readonly drawer: HTMLElement | null;
};

/** An in-footer portal target per Coding rail. Mount the caller only while it has a control to show. */
export function useRailFooterSlots(name: string): readonly FooterSlot[] {
	const [slots, setSlots] = useState<readonly FooterSlot[]>([]);

	useLayoutEffect(() => {
		const targets = new Map<HTMLElement, { readonly id: number; readonly slot: HTMLElement }>();
		let nextId = 0;
		let active = true;
		let previous: readonly FooterSlot[] = [];
		const sync = () => {
			if (!active) return;
			const footers = new Set(document.querySelectorAll<HTMLElement>(FOOTER));
			const next: FooterSlot[] = [];
			for (const footer of footers) {
				const drawer = footer.closest<HTMLElement>(DRAWER);
				const sidebar = footer.closest(SIDEBAR);
				const mark = footer.querySelector(`:scope > ${PI_MARK}`);
				if (!mark || (!drawer && !sidebar) || (drawer && !drawer.hasAttribute("data-coding-drawer"))) {
					footers.delete(footer);
					continue;
				}
				let target = targets.get(footer);
				if (target && target.slot.parentElement !== footer) {
					target.slot.remove();
					targets.delete(footer);
					target = undefined;
				}
				if (!target) {
					// Controllers can overlap during navigation or reload. Each name owns one slot in a footer.
					if (
						[...footer.querySelectorAll<HTMLElement>(`:scope > ${SLOT}`)].some(
							(slot) => slot.dataset.rcarmoRailFootSlot === name,
						)
					)
						continue;
					const slot = footer.ownerDocument.createElement("span");
					slot.dataset.rcarmoRailFootSlot = name;
					target = { id: ++nextId, slot };
					targets.set(footer, target);
				}
				placeAfterMark(footer, mark, target.slot);
				next.push({ ...target, collapsed: sidebar?.hasAttribute("data-collapsed") ?? false, drawer });
			}
			for (const [footer, { slot }] of targets) {
				if (footers.has(footer)) continue;
				slot.remove();
				targets.delete(footer);
			}
			if (
				previous.length === next.length &&
				previous.every(
					(p, i) => p.slot === next[i]?.slot && p.collapsed === next[i].collapsed && p.drawer === next[i].drawer,
				)
			)
				return;
			previous = next;
			setSlots(next);
		};

		const observer = new MutationObserver((records) => {
			if (
				records.some((record) => {
					const { target } = record;
					if (!(target instanceof HTMLElement)) return false;
					if (record.type === "attributes") {
						return record.attributeName !== "data-collapsed" || target.matches(SIDEBAR);
					}
					return targets.has(target) || changesSubtree(record, `${FOOTER},${PI_MARK},${SLOT}`);
				})
			)
				sync();
		});
		observer.observe(document.body, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: [
				"data-coding-rail-foot",
				"data-coding-pi-mark",
				"data-coding-sidebar",
				"data-collapsed",
				"data-coding-drawer",
			],
		});
		sync();
		return () => {
			active = false;
			observer.disconnect();
			for (const { slot } of targets.values()) slot.remove();
		};
	}, [name]);

	return slots;
}

/** Follow the native home link in DOM and tab order without moving any host control. */
function placeAfterMark(footer: HTMLElement, mark: Element, slot: HTMLElement) {
	const after = mark.nextElementSibling;
	if (after === slot) return;
	if (slot.parentElement === footer && typeof footer.moveBefore === "function") {
		footer.moveBefore(slot, after);
		return;
	}
	const focused = footer.ownerDocument.activeElement;
	footer.insertBefore(slot, after);
	if (focused instanceof HTMLElement && slot.contains(focused) && footer.ownerDocument.activeElement !== focused) {
		focused.focus({ preventScroll: true });
	}
}
