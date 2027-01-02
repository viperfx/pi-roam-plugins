import { checkValue, isFullPath, type SessionId } from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { useRegistry } from "@earendil-works/pi-roam/v1/web";
import { useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import { FilePane } from "@earendil-works/pi-roam/v1/web/files";
import { usePaneShown } from "@earendil-works/pi-roam/v1/web/layout";
import { SessionParts, type SessionSide, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { useCallback, useLayoutEffect, useRef } from "react";
import { mindmapPlugin } from "./plugin.ts";

// Side commands receive the frame's session even with no Mindmap tab open. Key by the
// actual opener object, not its text ID (different React roots can reuse an area key).
const owners = new WeakMap<SessionSide, Set<{ session: SessionId }>>();
export function useFilePreviewSession(session: SessionId) {
	const side = useSessionSide();
	useLayoutEffect(() => {
		if (!side) return;
		const leases = owners.get(side) ?? new Set<{ session: SessionId }>();
		const lease = { session };
		owners.set(side, leases);
		leases.add(lease);
		return () => {
			leases.delete(lease);
			if (!leases.size) owners.delete(side);
		};
	}, [session, side]);
}

// Pi Roam 1.12 FileViewerProps has no spot. The containing view selects one public
// SessionTab, never the focused tab. Require the File entry to reproduce that exact ID.
export function useFileLocation(path: string) {
	const tabs = useSessionTabs();
	const side = useSessionSide();
	const shown = usePaneShown();
	const entry = useRegistry(SessionParts)?.find((part) => part.part === FilePane.part);
	const root = useRef<HTMLElement>(null);
	// Focus changes update the tab model. They must not renew an already checked revision.
	const latest = useRef(tabs);
	useLayoutEffect(() => {
		latest.current = tabs;
		return () => {
			latest.current = undefined;
		};
	}, [tabs]);
	const locate = useCallback(() => {
		const tabs = latest.current;
		const element = root.current,
			area = tabs?.area.current;
		if (
			!element?.isConnected ||
			!shown ||
			!tabs ||
			!side ||
			!area?.contains(element) ||
			entry?.slot !== "side" ||
			entry.tabs !== "each"
		)
			return;
		const leases = owners.get(side);
		const owner = leases?.size === 1 ? leases.values().next().value : undefined;
		if (!owner || area.closest<HTMLElement>("[data-coding-session]")?.dataset.codingSession !== owner.session) return;
		const view = element.closest<HTMLElement>("[data-coding-view]");
		const pane = view?.dataset.codingView;
		if (!view || !pane || !area.contains(view) || !pane.startsWith(`side:${FilePane.part}/`)) return;
		const body = view.closest<HTMLElement>("[data-pane-body],[data-coding-strip-body]");
		if (!body || (body.dataset.codingStripBody ?? body.dataset.pane) !== pane || !area.contains(body)) return;
		const matches = tabs.views.filter((tab) => tab.pane === pane);
		if (matches.length !== 1 || matches[0]?.kind !== "part") return;
		if (
			!isFullPath(path) ||
			path !== path.trim() ||
			element.closest<HTMLElement>("[data-files-pane-file]")?.dataset.filesPaneFile !== path ||
			element.closest<HTMLElement>("[data-files-file]")?.dataset.filesFile !== path ||
			element.closest<HTMLElement>("[data-files-shown]")?.dataset.filesShown !== mindmapPlugin.id("preview") ||
			element.closest("[hidden],[inert],[data-pane-kept]")
		)
			return;
		try {
			const machine = decodeURIComponent(matches[0].pane.split("/")[1] ?? "");
			if (checkValue(MachineId, machine) !== undefined) return;
			const piece = entry.pieceOf({ machine, path });
			if (`side:${[entry.part, ...piece.map(encodeURIComponent)].join("/")}` !== pane) return;
			return { side, owner, machine: machine as MachineId };
		} catch {
			return;
		}
	}, [side, shown, entry, path]);
	return { root, locate };
}
