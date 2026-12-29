import { Button, EmptyState, Field, IconButton, Input, SegmentedControl } from "@earendil-works/elanor-react";
import {
	BACKGROUND_CONTEXT,
	type Context,
	lastName,
	uuidv7,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
	AddIcon,
	CodeIcon,
	ConfirmPopover,
	DeleteIcon,
	DownloadIcon,
	EditIcon,
	ErrorLine,
	type Held,
	LinkIcon,
	MoveUpIcon,
	NotAvailable,
	OpenInNewIcon,
	Popover,
	RedoIcon,
	RefreshIcon,
	RestartAltIcon,
	RowNote,
	SubdirectoryArrowRightIcon,
	UndoIcon,
	useHeld,
	useMessages,
	usePopup,
} from "@earendil-works/pi-roam/v1/web";
import { type SessionTabs, useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import { FilePane } from "@earendil-works/pi-roam/v1/web/files";
import { type PaneId, usePaneShown } from "@earendil-works/pi-roam/v1/web/layout";
import { useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { type SidePartProps, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	type PointerEvent as ReactPointerEvent,
	type WheelEvent as ReactWheelEvent,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { CompactMarkdown } from "../../shared/compact-markdown/compact-markdown.tsx";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { closableSidePaneIds } from "../../shared/pane-close/pane-close.ts";
import { usePaneCloseProtection } from "../../shared/pane-close/protection.ts";
import { type SendTarget, SendToAgent } from "../../shared/send-to-agent/send-to-agent.tsx";
import { WorkspacePathFinder } from "../../shared/workspace-finder/path-typeahead.tsx";
import {
	type MindmapChangeRecord,
	type MindmapDocument,
	type MindmapFileSnapshot,
	type MindmapLayout,
	type MindmapLook,
	type MindmapNode,
	type MindmapSaveResult,
	MindmapService,
	type MindmapSpot,
	messages,
	parseMindmapYaml,
	serializeMindmapYaml,
	validateMindmapDocument,
} from "./contract.ts";
import { MindmapPane, mindmapPaneKey, mindmapPaneRoute } from "./contract.web.ts";
import {
	computeFitTransform,
	computeMindmapLayout,
	ensureNodeVisibleTransform,
	estimateTextLinePx,
	MAX_ZOOM,
	MIN_ZOOM,
	type MindmapLayoutResult,
	type MindmapViewportTransform,
	makeEdgeKey,
	navigateMindmapNode,
	type PositionedMindmapNode,
} from "./layout.ts";
import { MindmapLiveControls, MindmapLiveOverlay, viewerKey } from "./live-controls.web.tsx";
import styles from "./mindmap.module.css";
import { persistedNodeIds } from "./mindmap-diff.ts";
import {
	addChildNode,
	addCrossLink,
	addSiblingNode,
	captureSubtreeClipboard,
	deleteNode,
	describeNodeTitle,
	EMPTY_MINDMAP_HISTORY,
	findNode,
	findParent,
	flattenAllNodes,
	isDescendantOrSelf,
	linksForNode,
	type MindmapClipboardPayload,
	type MindmapHistory,
	moveNodePosition,
	pasteSubtree,
	preserveCommittedIds,
	previewMindmap,
	promoteNode,
	recordHistory,
	redoHistory,
	removeCrossLink,
	reorderSibling,
	reparentNode,
	resetNodePositions,
	switchMindmapLayout,
	toggleNodeCollapsed,
	undoHistory,
	updateCrossLinkLabel,
	updateNodeText,
	validReparentTargets,
} from "./mindmap-model.ts";
import { MindmapPresencePublisher, useMindmapRoom } from "./presence.web.tsx";
import { type MindmapColorScheme, rasterizeMindmapSvgToPng, renderMindmapExportSvg } from "./svg-export.ts";

const EMPTY_READ = [] as const;
const AUTOSAVE_DEBOUNCE_MS = 220;
const ZOOM_FACTOR = 1.25;

type MindmapClient = Held<typeof MindmapService, typeof EMPTY_READ>["plain"];

function detectColorScheme(): MindmapColorScheme {
	if (typeof document !== "undefined") {
		const explicit =
			document.documentElement.getAttribute("data-color-scheme") ??
			document.documentElement.getAttribute("data-theme");
		if (explicit === "dark") return "dark";
		if (explicit === "light") return "light";
	}
	if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
		try {
			if (window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
		} catch {
			// Ignore unsupported media queries.
		}
	}
	return "light";
}

function useActiveColorScheme(): MindmapColorScheme {
	const [scheme, setScheme] = useState<MindmapColorScheme>(detectColorScheme);
	useEffect(() => {
		const sync = () => {
			const next = detectColorScheme();
			setScheme((prev) => (prev === next ? prev : next));
		};
		sync();
		const observer = new MutationObserver(sync);
		observer.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-color-scheme", "data-theme", "class"],
		});
		const mql = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
		mql?.addEventListener?.("change", sync);
		return () => {
			observer.disconnect();
			mql?.removeEventListener?.("change", sync);
		};
	}, []);
	return scheme;
}

function downloadBlob(filePath: string, suffix: "svg" | "png", blob: Blob): void {
	const base =
		lastName(filePath)
			.replace(/\.mindmap\.ya?ml$/i, "")
			.trim() || "mindmap";
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = `${base}-mindmap.${suffix}`;
	document.body.append(link);
	try {
		link.click();
	} finally {
		link.remove();
		window.setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
}

function hasManualPositions(node: MindmapNode): boolean {
	if (node.position !== undefined) return true;
	return node.children.some(hasManualPositions);
}

function mindmapTabs(tabs: SessionTabs, spot: MindmapSpot | undefined): PaneId[] {
	if (!spot) {
		return tabs.views
			.filter((view) => view.closable && view.pane === `side:${MindmapPane.part}`)
			.map((view) => view.pane);
	}
	const key = mindmapPaneKey(spot);
	return closableSidePaneIds(tabs.views, MindmapPane.part, (piece) => {
		const parsed = mindmapPaneRoute.parse(piece);
		return !!parsed && mindmapPaneKey(parsed.value) === key;
	});
}

function findHitNode(
	layoutResult: MindmapLayoutResult,
	worldX: number,
	worldY: number,
	excludeId: string,
): PositionedMindmapNode | undefined {
	const pad = 14;
	let best: PositionedMindmapNode | undefined;
	let bestDist = Number.POSITIVE_INFINITY;
	for (const candidate of layoutResult.nodes) {
		if (candidate.id === excludeId) continue;
		const halfW = candidate.width / 2 + pad;
		const halfH = candidate.height / 2 + pad;
		if (Math.abs(worldX - candidate.x) <= halfW && Math.abs(worldY - candidate.y) <= halfH) {
			const dist = Math.hypot(worldX - candidate.x, worldY - candidate.y);
			if (dist < bestDist) {
				bestDist = dist;
				best = candidate;
			}
		}
	}
	return best;
}

function formatZoomPercent(zoom: number): string {
	const pct = zoom * 100;
	if (pct < 1) return `${pct.toFixed(1)}%`;
	if (pct < 10 && Math.abs(pct - Math.round(pct)) >= 0.05) return `${pct.toFixed(1)}%`;
	return `${Math.round(pct)}%`;
}

function trySerializeValidDocument(
	doc: MindmapDocument,
): { readonly ok: true; readonly yaml: string } | { readonly ok: false; readonly message: string } {
	const problems = validateMindmapDocument(doc);
	if (problems.length > 0) {
		return { ok: false, message: problems[0]!.message };
	}
	try {
		return { ok: true, yaml: serializeMindmapYaml(doc) };
	} catch (err) {
		return { ok: false, message: err instanceof Error ? err.message : String(err) };
	}
}

type SaveStatus = "clean" | "unsaved" | "saving" | "saved" | "conflict" | "refused";
type ConflictRecord = Extract<MindmapSaveResult, { readonly ok: false }>;

interface FrozenTarget {
	readonly workspace: WorkspaceId;
	readonly machine: MachineId;
	readonly path: string;
}

interface CheckedRouteRecord {
	readonly requestKey: string;
	readonly kind: "mindmap" | "other-file";
	readonly spot: MindmapSpot;
}

export function MindmapSidePane({ session, conversation, route }: SidePartProps<MindmapSpot | undefined>) {
	const { t } = useMessages(messages);
	const hold = useHeld(MindmapService, {}, EMPTY_READ);
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	const tabs = useSessionTabs();
	const side = useSessionSide();
	const convLoc = useConversationLocation(session, conversation);
	const sessionMachine = convLoc.kind === "ready" ? (convLoc.chosen?.machine ?? undefined) : undefined;
	const sessionFolder = convLoc.kind === "ready" ? (convLoc.chosen?.folder ?? undefined) : undefined;

	const routeMachine = route.value?.machine;
	const routePath = route.value?.path;
	const currentRequestKey =
		routeMachine !== undefined && routePath !== undefined ? `${routeMachine}:${routePath}` : undefined;

	const [pathInput, setPathInput] = useState(routePath ?? "");
	const [localSpot, setLocalSpot] = useState<MindmapSpot>();
	const [checkedRoute, setCheckedRoute] = useState<CheckedRouteRecord>();
	const [loadErr, setLoadErr] = useState<string>();
	const [resolvingRoute, setResolvingRoute] = useState(false);
	const [pinnedDirty, setPinnedDirty] = useState<{
		readonly spot: MindmapSpot;
		readonly closeKey: string;
	} | null>(null);

	const unsavedRef = useRef(false);
	const pinnedDirtyRef = useRef<{ readonly spot: MindmapSpot; readonly closeKey: string } | null>(null);
	const activeVerifiedRef = useRef<{ readonly spot: MindmapSpot; readonly closeKey: string } | null>(null);
	const replacing = useRef<{ from: PaneId; to: MindmapSpot } | null>(null);

	const onUnsavedChange = useCallback((dirty: boolean) => {
		unsavedRef.current = dirty;
		if (dirty) {
			if (pinnedAtRouteKeyRef.current === null) {
				pinnedAtRouteKeyRef.current = lastSettledRouteKeyRef.current;
			}
			const current = pinnedDirtyRef.current ?? activeVerifiedRef.current;
			if (current) {
				pinnedDirtyRef.current = current;
				setPinnedDirty((prev) =>
					prev &&
					prev.spot.machine === current.spot.machine &&
					prev.spot.path === current.spot.path &&
					prev.closeKey === current.closeKey
						? prev
						: current,
				);
			}
		} else if (pinnedDirtyRef.current !== null) {
			pinnedDirtyRef.current = null;
			setPinnedDirty(null);
		} else {
			pinnedAtRouteKeyRef.current = null;
		}
	}, []);

	const currentRouteCloseKey = mindmapPaneKey(route.value);
	usePaneCloseProtection(MindmapPane.part, currentRouteCloseKey, pinnedDirty !== null);

	useEffect(() => {
		const move = replacing.current;
		if (!tabs || !move || tabs.shown === move.from) return;
		replacing.current = null;
		if (!unsavedRef.current && mindmapTabs(tabs, move.to).includes(tabs.shown)) {
			tabs.close([move.from]);
		}
	}, [tabs]);

	const finderActionRef = useRef<{ seq: number; controller: AbortController | null }>({
		seq: 0,
		controller: null,
	});
	const verifiedFinderTargetRef = useRef<MindmapSpot | null>(null);
	const cancelPendingFinderOpen = useCallback(() => {
		finderActionRef.current.seq += 1;
		if (finderActionRef.current.controller) {
			finderActionRef.current.controller.abort();
			finderActionRef.current.controller = null;
		}
		verifiedFinderTargetRef.current = null;
	}, []);

	useEffect(() => () => cancelPendingFinderOpen(), [cancelPendingFinderOpen]);

	const isPinnedDirty = pinnedDirty !== null;
	const prevRequestKeyRef = useRef(currentRequestKey);
	const lastSettledRouteKeyRef = useRef(currentRequestKey ?? "");
	const pinnedAtRouteKeyRef = useRef<string | null>(null);

	// Scope route-sync and finder cancellation strictly to real external `currentRequestKey` transitions,
	// never to `localSpot` picker opens or `isPinnedDirty` autosave transitions on an unchanged route.
	useEffect(() => {
		if (prevRequestKeyRef.current === currentRequestKey) return;
		prevRequestKeyRef.current = currentRequestKey;
		cancelPendingFinderOpen();
		const pinned = pinnedDirtyRef.current;
		if (unsavedRef.current && pinned) {
			setPathInput(pinned.spot.path);
			const sameAsPinned = routeMachine === pinned.spot.machine && routePath === pinned.spot.path;
			setLoadErr(sameAsPinned ? undefined : routeNavRef.current.t("unsavedSwitchBlocked"));
			return;
		}
		lastSettledRouteKeyRef.current = currentRequestKey ?? "";
		setPathInput(routePath ?? "");
		setLocalSpot(undefined);
		setLoadErr(undefined);
	}, [cancelPendingFinderOpen, currentRequestKey, routeMachine, routePath]);

	// Catch up deferred external route transitions ONLY when the external route key `(currentRequestKey ?? "")`
	// actually changed away from `pinnedAtRouteKeyRef.current` while `pinnedDirty` was active.
	// Standalone `localSpot` edits/cancels/saves where the incoming `route` prop stayed on `B` or empty `""`
	// have `(currentRequestKey ?? "") === pinnedRouteKey`, so `localSpot` and any in-flight finder Open stay intact.
	useEffect(() => {
		if (pinnedDirty !== null) {
			if (pinnedAtRouteKeyRef.current === null) {
				pinnedAtRouteKeyRef.current = lastSettledRouteKeyRef.current;
			}
			return;
		}
		const pinnedRouteKey = pinnedAtRouteKeyRef.current;
		pinnedAtRouteKeyRef.current = null;
		if (pinnedRouteKey === null) return;
		const nowRouteKey = currentRequestKey ?? "";
		if (nowRouteKey !== pinnedRouteKey) {
			lastSettledRouteKeyRef.current = nowRouteKey;
			setPathInput(routePath ?? "");
			setLocalSpot(undefined);
			setLoadErr(undefined);
		}
	}, [currentRequestKey, pinnedDirty, routePath]);

	const activeSpot = pinnedDirty?.spot ?? localSpot ?? route.value;
	const effectiveMachine = activeSpot?.machine ?? sessionMachine;
	// Never pass a session folder belonging to a different machine.
	const effectiveFolder =
		effectiveMachine !== undefined && effectiveMachine === sessionMachine ? sessionFolder : undefined;

	const openTargetSpot = useCallback(
		(spot: MindmapSpot) => {
			const currentActive =
				pinnedDirtyRef.current?.spot ?? activeVerifiedRef.current?.spot ?? localSpot ?? route.value;
			const isSameTarget = currentActive !== undefined && mindmapPaneKey(currentActive) === mindmapPaneKey(spot);

			if (!side || !tabs) {
				if (unsavedRef.current && currentActive && !isSameTarget) {
					setPathInput(currentActive.path);
					setLoadErr(routeNavRef.current.t("unsavedSwitchBlocked"));
					return;
				}
				setLoadErr(undefined);
				setPathInput(spot.path);
				setLocalSpot(spot);
				setCheckedRoute({
					requestKey: `${spot.machine}:${spot.path}`,
					kind: "mindmap",
					spot,
				});
				return;
			}
			const existing = mindmapTabs(tabs, spot)[0];
			const currentKey = mindmapPaneKey(route.value);
			const nextKey = mindmapPaneKey(spot);
			if (currentKey === nextKey && !unsavedRef.current) {
				setLoadErr(undefined);
				setPathInput(spot.path);
				setCheckedRoute({
					requestKey: `${spot.machine}:${spot.path}`,
					kind: "mindmap",
					spot,
				});
				return;
			}
			// Never discard or close a tab that has unsaved edits; open the new file beside it.
			if (unsavedRef.current) {
				if (currentActive) setPathInput(currentActive.path);
				setLoadErr(undefined);
				if (!isSameTarget) {
					side.open(MindmapPane, spot);
				}
				return;
			}
			setLoadErr(undefined);
			setPathInput(spot.path);
			const sources = mindmapTabs(tabs, route.value);
			const from = sources.length === 1 ? sources[0] : undefined;
			if (!from) {
				side.open(MindmapPane, spot);
				return;
			}
			replacing.current = { from, to: spot };
			if (existing) {
				tabs.show(existing);
			} else {
				route.replace(spot);
			}
		},
		[localSpot, route, side, tabs],
	);

	// Finder resolution never unmounts an already-open mind map on missing or non-mindmap inputs,
	// and caches the verified target so `onOpenFile` never starts an uncancelled duplicate resolve.
	const resolveFinderPath = useCallback(
		async (typedPath: string, context: Context) => {
			if (!client || !effectiveMachine) return undefined;
			cancelPendingFinderOpen();
			const seq = finderActionRef.current.seq;
			setLoadErr(undefined);
			try {
				const target = await client.resolveTarget(
					{
						workspace: session,
						machine: effectiveMachine,
						...(effectiveFolder !== undefined ? { folder: effectiveFolder } : {}),
						path: typedPath,
					},
					context,
				);
				if (context.abortSignal?.aborted || finderActionRef.current.seq !== seq) return undefined;
				if (target.kind === "missing") {
					setLoadErr(routeNavRef.current.t("missingFile"));
					return undefined;
				}
				if (target.kind === "directory") {
					return { kind: "directory" as const, machine: target.machine, path: target.resolvedPath };
				}
				if (target.kind === "other-file") {
					if (side) {
						side.open(FilePane, { machine: target.machine, path: target.resolvedPath });
					} else {
						setLoadErr(routeNavRef.current.t("notMindmapFile"));
					}
					return undefined;
				}
				verifiedFinderTargetRef.current = { machine: target.machine, path: target.resolvedPath };
				return { kind: "file" as const, machine: target.machine, path: target.resolvedPath };
			} catch (err) {
				if (!context.abortSignal?.aborted && finderActionRef.current.seq === seq) {
					setLoadErr(err instanceof Error ? err.message : String(err));
				}
				return undefined;
			}
		},
		[cancelPendingFinderOpen, client, effectiveFolder, effectiveMachine, session, side],
	);

	const handleFinderOpen = useCallback(
		(path: string, machine = effectiveMachine) => {
			if (!client || !machine) return;
			const preverified = verifiedFinderTargetRef.current;
			verifiedFinderTargetRef.current = null;
			if (preverified && preverified.machine === machine && preverified.path === path) {
				cancelPendingFinderOpen();
				openTargetSpot(preverified);
				return;
			}
			cancelPendingFinderOpen();
			const seq = finderActionRef.current.seq;
			const controller = new AbortController();
			finderActionRef.current.controller = controller;
			void client
				.resolveTarget(
					{
						workspace: session,
						machine,
						...(machine === sessionMachine && sessionFolder ? { folder: sessionFolder } : {}),
						path,
					},
					withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
				)
				.then(
					(resolved) => {
						if (controller.signal.aborted || finderActionRef.current.seq !== seq) return;
						finderActionRef.current.controller = null;
						if (resolved.kind === "missing") {
							setLoadErr(routeNavRef.current.t("missingFile"));
							return;
						}
						if (resolved.kind === "directory") {
							const dir = resolved.resolvedPath.endsWith("/")
								? resolved.resolvedPath
								: `${resolved.resolvedPath}/`;
							setPathInput(dir);
							return;
						}
						if (resolved.kind === "other-file") {
							if (side) {
								side.open(FilePane, { machine: resolved.machine, path: resolved.resolvedPath });
							} else {
								setLoadErr(routeNavRef.current.t("notMindmapFile"));
							}
							return;
						}
						openTargetSpot({ machine: resolved.machine, path: resolved.resolvedPath });
					},
					(err) => {
						if (!controller.signal.aborted && finderActionRef.current.seq === seq) {
							finderActionRef.current.controller = null;
							setLoadErr(err instanceof Error ? err.message : String(err));
						}
					},
				);
		},
		[cancelPendingFinderOpen, client, effectiveMachine, openTargetSpot, session, sessionFolder, sessionMachine, side],
	);

	const handleFinderInputChange = useCallback(
		(next: string) => {
			cancelPendingFinderOpen();
			setPathInput(next);
		},
		[cancelPendingFinderOpen],
	);

	const routeNavRef = useRef({ route, side, tabs, t });
	routeNavRef.current = { route, side, tabs, t };
	const clientRef = useRef(client);
	clientRef.current = client;
	const checkedRouteRef = useRef(checkedRoute);
	checkedRouteRef.current = checkedRoute;

	// Canonicalize restored or agent-opened route targets before mounting the document editor.
	// Keyed strictly by exact `(session, routeMachine, routePath)` request identity so:
	// 1. Live conversation machine/folder changes never reload an open draft.
	// 2. Navigating the route to a new/missing path never leaves the previous file's board editable.
	const hasClient = client !== undefined;
	useEffect(() => {
		const activeClient = clientRef.current;
		if (!hasClient || !activeClient || !routeMachine || !routePath || localSpot || isPinnedDirty) return;
		const reqKey = `${routeMachine}:${routePath}`;
		// Freeze verified route target for the lifetime of `(session, routeMachine, routePath)` so
		// language/theme/client re-renders never re-resolve and unmount an open draft after external disk deletion.
		if (checkedRouteRef.current?.requestKey === reqKey) return;
		const controller = new AbortController();
		setResolvingRoute(true);
		setLoadErr(undefined);
		void activeClient
			.resolveTarget(
				{
					workspace: session,
					machine: routeMachine,
					path: routePath,
					expectedCanonicalPath: routePath,
				},
				withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
			)
			.then(
				(resolved) => {
					if (controller.signal.aborted) return;
					setResolvingRoute(false);
					const nav = routeNavRef.current;
					if (resolved.kind === "missing") {
						setCheckedRoute(undefined);
						setLoadErr(nav.t("missingFile"));
						return;
					}
					if (resolved.kind === "directory") {
						setCheckedRoute(undefined);
						const dir = resolved.resolvedPath.endsWith("/") ? resolved.resolvedPath : `${resolved.resolvedPath}/`;
						setPathInput(dir);
						return;
					}
					const canonicalSpot: MindmapSpot = {
						machine: resolved.machine,
						path: resolved.resolvedPath,
					};
					if (resolved.kind === "other-file") {
						setCheckedRoute({ requestKey: reqKey, kind: "other-file", spot: canonicalSpot });
						return;
					}
					if (resolved.machine !== routeMachine || resolved.resolvedPath !== routePath) {
						setCheckedRoute(undefined);
						setLoadErr(
							"Mind map target changed on disk (symbolic link or path replacement); open the target file explicitly.",
						);
						return;
					}
					setCheckedRoute({ requestKey: reqKey, kind: "mindmap", spot: canonicalSpot });
				},
				(err) => {
					if (!controller.signal.aborted) {
						setResolvingRoute(false);
						setCheckedRoute(undefined);
						setLoadErr(err instanceof Error ? err.message : String(err));
					}
				},
			);
		return () => controller.abort();
	}, [hasClient, isPinnedDirty, localSpot, routeMachine, routePath, session]);

	if (hold.kind === "loading") {
		return (
			<div className={styles.pane} data-mindmap-pane="loading">
				<LoadingStatus label={t("loading")} />
			</div>
		);
	}
	if (hold.kind === "unavailable") {
		return (
			<div className={styles.pane} data-mindmap-pane="unavailable">
				<NotAvailable />
				<RowNote>{hold.why ?? t("unavailable")}</RowNote>
			</div>
		);
	}
	if (hold.kind === "failed") {
		return (
			<div className={styles.pane} data-mindmap-pane="failed">
				<ErrorLine text={hold.error} />
			</div>
		);
	}

	const readyClient = hold.held.plain;
	const exactChecked =
		currentRequestKey !== undefined && checkedRoute?.requestKey === currentRequestKey ? checkedRoute : undefined;
	const candidateSpot = localSpot ?? (exactChecked?.kind === "mindmap" ? exactChecked.spot : undefined);
	const candidateCloseKey = candidateSpot
		? mindmapPaneKey(localSpot ? candidateSpot : (route.value ?? candidateSpot))
		: "";
	const verifiedSpot = pinnedDirty ? pinnedDirty.spot : candidateSpot;
	const verifiedCloseKey = pinnedDirty ? pinnedDirty.closeKey : candidateCloseKey;
	activeVerifiedRef.current = verifiedSpot ? { spot: verifiedSpot, closeKey: verifiedCloseKey } : null;
	const rejectedOtherSpot =
		!pinnedDirty && !localSpot && exactChecked?.kind === "other-file" ? exactChecked.spot : undefined;

	return (
		<section
			aria-label={t("paneTitle")}
			className={styles.pane}
			data-coding-session={session}
			data-mindmap-pane="ready"
		>
			<div className={styles.finderBar}>
				<WorkspacePathFinder
					findFiles={effectiveMachine ? readyClient.findFiles : undefined}
					folder={effectiveFolder}
					folderLabel={t("typeaheadFolder")}
					machine={effectiveMachine}
					noMatchesLabel={t("typeaheadNoMatches")}
					onChange={handleFinderInputChange}
					onOpenFile={handleFinderOpen}
					openLabel={t("openFileButton")}
					placeholder={t("pathPlaceholder")}
					resolvePath={effectiveMachine ? resolveFinderPath : undefined}
					value={pathInput}
					workspace={session}
				/>
			</div>

			<ErrorLine text={loadErr} />
			<LoadingStatus label={resolvingRoute ? t("loading") : undefined} />

			{rejectedOtherSpot ? (
				<section
					aria-label={t("notMindmapFile")}
					className={styles.diagnosticsPanel}
					data-mindmap-fallback="other-file"
				>
					<div className={styles.diagnosticsHeader}>
						<h3 className={styles.diagnosticsTitle}>{t("notMindmapFile")}</h3>
						{side ? (
							<Button
								density="compact"
								onClick={() =>
									side.open(FilePane, {
										machine: rejectedOtherSpot.machine,
										path: rejectedOtherSpot.path,
									})
								}
							>
								<OpenInNewIcon />
								{t("openInFiles")}
							</Button>
						) : null}
					</div>
				</section>
			) : verifiedSpot ? (
				<MindmapDocumentHost
					client={readyClient}
					closeKey={verifiedCloseKey}
					key={`${session}\0${verifiedSpot.machine}\0${verifiedSpot.path}`}
					onUnsavedChange={onUnsavedChange}
					sendTarget={{ session, conversation }}
					target={{
						workspace: session,
						machine: verifiedSpot.machine,
						path: verifiedSpot.path,
					}}
				/>
			) : !resolvingRoute ? (
				<EmptyState.Root data-mindmap-empty="">
					<EmptyState.Body>
						<EmptyState.Copy>
							<EmptyState.Description>
								{effectiveMachine ? t("emptyPane") : t("noMachine")}
							</EmptyState.Description>
						</EmptyState.Copy>
					</EmptyState.Body>
				</EmptyState.Root>
			) : null}
		</section>
	);
}

function MindmapDocumentHost({
	client,
	target,
	sendTarget,
	closeKey,
	onUnsavedChange,
}: {
	readonly client: MindmapClient;
	readonly target: FrozenTarget;
	readonly closeKey: string;
	readonly sendTarget: SendTarget;
	readonly onUnsavedChange: (unsaved: boolean) => void;
}) {
	const { t } = useMessages(messages);
	const [loaded, setLoaded] = useState<{
		readonly snapshot: MindmapFileSnapshot;
		readonly epoch: number;
	}>();
	const [initialError, setInitialError] = useState<string>();
	const [reloading, setReloading] = useState(false);
	const [reloadError, setReloadError] = useState<string>();
	const mountedRef = useRef(true);

	const hostClientRef = useRef(client);
	hostClientRef.current = client;

	useEffect(() => {
		mountedRef.current = true;
		let active = true;
		setLoaded(undefined);
		setInitialError(undefined);
		setReloadError(undefined);
		void hostClientRef.current
			.readFile(
				{
					workspace: target.workspace,
					machine: target.machine,
					path: target.path,
					expectedCanonicalPath: target.path,
				},
				BACKGROUND_CONTEXT,
			)
			.then(
				(snapshot) => {
					if (!active) return;
					if (snapshot.machine !== target.machine || snapshot.path !== target.path) {
						setInitialError("Mind map target changed on disk; refusing to retarget open tab.");
						return;
					}
					setLoaded({ snapshot, epoch: 0 });
				},
				(err) => {
					if (active) {
						setInitialError(err instanceof Error ? err.message : String(err));
					}
				},
			);
		return () => {
			active = false;
			mountedRef.current = false;
		};
	}, [target.machine, target.path, target.workspace]);

	// Non-destructive reload: keeps the current editor and local draft mounted until `readFile` succeeds
	// AND matches the frozen canonical `(machine, path)` target.
	const triggerReload = useCallback(async () => {
		if (reloading) return;
		setReloading(true);
		setReloadError(undefined);
		try {
			const snapshot = await client.readFile(
				{
					workspace: target.workspace,
					machine: target.machine,
					path: target.path,
					expectedCanonicalPath: target.path,
				},
				BACKGROUND_CONTEXT,
			);
			if (!mountedRef.current) return;
			if (snapshot.machine !== target.machine || snapshot.path !== target.path) {
				setReloadError("Mind map target changed on disk; keeping your draft in this tab.");
				return;
			}
			onUnsavedChange(false);
			setLoaded((prev) => ({ snapshot, epoch: (prev?.epoch ?? 0) + 1 }));
		} catch (err) {
			if (mountedRef.current) {
				setReloadError(err instanceof Error ? err.message : String(err));
			}
		} finally {
			if (mountedRef.current) {
				setReloading(false);
			}
		}
	}, [client, onUnsavedChange, reloading, target.machine, target.path, target.workspace]);

	if (!loaded) {
		if (initialError !== undefined) {
			return <ErrorLine text={initialError} />;
		}
		return <LoadingStatus label={t("loading")} />;
	}

	return (
		<>
			<ErrorLine text={reloadError} />
			<MindmapEditorSurface
				client={client}
				closeKey={closeKey}
				key={`${loaded.snapshot.revision}\0${loaded.epoch}`}
				onReloadDisk={triggerReload}
				onUnsavedChange={onUnsavedChange}
				reloading={reloading}
				snapshot={loaded.snapshot}
				sendTarget={sendTarget}
				target={target}
			/>
		</>
	);
}

function MindmapEditorSurface({
	client,
	target,
	sendTarget,
	snapshot,
	closeKey,
	reloading,
	onReloadDisk,
	onUnsavedChange,
}: {
	readonly client: MindmapClient;
	readonly target: FrozenTarget;
	readonly snapshot: MindmapFileSnapshot;
	readonly sendTarget: SendTarget;
	readonly closeKey: string;
	readonly reloading: boolean;
	readonly onReloadDisk: () => Promise<void>;
	readonly onUnsavedChange: (unsaved: boolean) => void;
}) {
	const { t } = useMessages(messages);
	const side = useSessionSide();
	const scheme = useActiveColorScheme();
	const svgMarkerId = useId().replace(/[^a-zA-Z0-9_-]/g, "");

	const initialParsed = useMemo(() => parseMindmapYaml(snapshot.content), [snapshot.content]);
	const initialSerialized = useMemo(
		() => (initialParsed.ok ? trySerializeValidDocument(initialParsed.document) : undefined),
		[initialParsed],
	);

	const openInFiles = useCallback(() => {
		side?.open(FilePane, { machine: snapshot.machine, path: snapshot.path });
	}, [side, snapshot.machine, snapshot.path]);

	if (!snapshot.valid || !initialParsed.ok || !initialSerialized?.ok) {
		const diagnostics = !initialParsed.ok
			? initialParsed.diagnostics
			: snapshot.diagnostics.length > 0
				? snapshot.diagnostics
				: [
						{
							severity: "error" as const,
							message: initialSerialized?.ok === false ? initialSerialized.message : t("diagnosticsLead"),
						},
					];
		return (
			<section
				aria-label={t("diagnosticsHeading")}
				className={styles.diagnosticsPanel}
				data-mindmap-diagnostics=""
				data-mindmap-scheme={scheme}
			>
				<div className={styles.diagnosticsHeader}>
					<h3 className={styles.diagnosticsTitle}>{t("diagnosticsHeading")}</h3>
					<div className={styles.bannerActions}>
						<Button density="compact" onClick={() => void onReloadDisk()} pending={reloading}>
							<RefreshIcon />
							{t("reloadDisk")}
						</Button>
						{side ? (
							<Button density="compact" onClick={openInFiles}>
								<OpenInNewIcon />
								{t("openInFiles")}
							</Button>
						) : null}
					</div>
				</div>
				<RowNote>{t("diagnosticsLead")}</RowNote>
				<ul className={styles.diagnosticsList}>
					{diagnostics.map((diag, idx) => (
						<li key={`${idx}-${diag.line ?? 0}-${diag.column ?? 0}`}>
							{diag.line !== undefined ? (
								<span className={styles.diagnosticsLocation}>
									{diag.column !== undefined
										? t("diagnosticLineCol", diag.line, diag.column)
										: t("diagnosticLine", diag.line)}
									:
								</span>
							) : null}
							<span>{diag.message}</span>
						</li>
					))}
				</ul>
				<pre className={styles.sourceDrawer} data-mindmap-raw-source="" data-selectable="">
					{snapshot.content}
				</pre>
			</section>
		);
	}

	return (
		<MindmapValidCanvas
			client={client}
			closeKey={closeKey}
			initialDoc={initialParsed.document}
			initialSerializedYaml={initialSerialized.yaml}
			sendTarget={sendTarget}
			onOpenInFiles={side ? openInFiles : undefined}
			onReloadDisk={onReloadDisk}
			onUnsavedChange={onUnsavedChange}
			reloading={reloading}
			scheme={scheme}
			snapshot={snapshot}
			svgMarkerId={svgMarkerId}
			target={target}
		/>
	);
}

interface ActiveDragState {
	readonly kind: "node" | "pan" | "crosslink";
	readonly pointerId: number;
	readonly startClientX: number;
	readonly startClientY: number;
	readonly startPanX: number;
	readonly startPanY: number;
	readonly nodeId?: string | undefined;
	readonly startNodeX?: number | undefined;
	readonly startNodeY?: number | undefined;
	currentWorldX: number;
	currentWorldY: number;
	moved: boolean;
	hoverTargetId: string | null;
}

function ReloadDiskControl({
	unsaved,
	reloading,
	label,
	title,
	warning,
	confirmLabel,
	onConfirm,
	dataAttr,
}: {
	readonly unsaved: boolean;
	readonly reloading: boolean;
	readonly label: string;
	readonly title: string;
	readonly warning: string;
	readonly confirmLabel: string;
	readonly onConfirm: () => Promise<void>;
	readonly dataAttr?: boolean;
}) {
	if (!unsaved) {
		return (
			<Button
				density="compact"
				{...(dataAttr ? { "data-mindmap-reload-disk": "" } : {})}
				hierarchy="secondary"
				onClick={() => void onConfirm()}
				pending={reloading}
			>
				<RefreshIcon />
				{label}
			</Button>
		);
	}
	return (
		<ConfirmPopover
			act={confirmLabel}
			onConfirm={onConfirm}
			text={warning}
			title={title}
			trigger={
				<Button
					density="compact"
					{...(dataAttr ? { "data-mindmap-reload-disk": "" } : {})}
					hierarchy="secondary"
					pending={reloading}
				>
					<RefreshIcon />
					{label}
				</Button>
			}
		/>
	);
}

function wireIdentity(local: MindmapDocument, persisted: MindmapDocument) {
	const toWire = persistedNodeIds(local, persisted);
	const toLocal = new Map([...toWire].map(([a, b]) => [b, a]));
	return { toWire, toLocal };
}

function MindmapValidCanvas({
	client,
	target,
	snapshot,
	initialDoc,
	initialSerializedYaml,
	sendTarget,
	scheme,
	svgMarkerId,
	closeKey,
	reloading,
	onOpenInFiles,
	onReloadDisk,
	onUnsavedChange,
}: {
	readonly client: MindmapClient;
	readonly target: FrozenTarget;
	readonly snapshot: MindmapFileSnapshot;
	readonly initialDoc: MindmapDocument;
	readonly initialSerializedYaml: string;
	readonly sendTarget: SendTarget;
	readonly scheme: MindmapColorScheme;
	readonly svgMarkerId: string;
	readonly closeKey: string;
	readonly reloading: boolean;
	readonly onOpenInFiles: (() => void) | undefined;
	readonly onReloadDisk: () => Promise<void>;
	readonly onUnsavedChange: (unsaved: boolean) => void;
}) {
	const { t } = useMessages(messages);
	const tRef = useRef(t);
	tRef.current = t;
	const shown = usePaneShown();

	const frozenTargetRef = useRef<FrozenTarget>({
		workspace: target.workspace,
		machine: target.machine,
		path: target.path,
	});
	const baseRevisionRef = useRef(snapshot.revision);
	const [tabId] = useState(() => uuidv7());
	const room = useMindmapRoom(shown ? target : undefined, tabId);
	const [following, setFollowing] = useState<string | null>(null);
	const [dismissedGuide, setDismissedGuide] = useState<string | null>(null);
	const [activeChange, setActiveChange] = useState<MindmapChangeRecord | null>(null);
	const [liveReadError, setLiveReadError] = useState(false);
	const [remoteAnnouncement, setRemoteAnnouncement] = useState<{ revision: string; text: string }>();
	const hasSeenRoomFile = useRef(false);
	const savedYamlRef = useRef(initialSerializedYaml);
	const savedDocument = useRef(initialDoc);
	const rawSavedYaml = useRef(snapshot.content);
	const committedIds = useRef(new WeakSet<symbol>());
	const latestDocument = useRef(initialDoc);
	const [ids, setIds] = useState(() => wireIdentity(initialDoc, initialDoc));
	const [stableSource, setStableSource] = useState(initialSerializedYaml === snapshot.content);
	const latestYamlRef = useRef(initialSerializedYaml);
	const conflictRef = useRef<ConflictRecord | null>(null);
	const saveErrorRef = useRef<string | undefined>(undefined);
	const unmountedRef = useRef(false);
	const saveInFlightRef = useRef(false);
	const autosaveTimerRef = useRef<number | null>(null);

	const [doc, setDoc] = useState<MindmapDocument>(initialDoc);
	const [previewLayout, setPreviewLayout] = useState<MindmapLayout>();
	const [previewBranches, setPreviewBranches] = useState<ReadonlyMap<string, boolean>>(() => new Map());
	const [history, setHistory] = useState<MindmapHistory>(EMPTY_MINDMAP_HISTORY);
	const [requestedSelection, setSelectedNodeIdState] = useState<string | null>(initialDoc.root.id);
	const selectedNodeIdRef = useRef<string | null>(initialDoc.root.id);
	const setSelectedNodeId = useCallback((next: string | null) => {
		selectedNodeIdRef.current = next;
		setSelectedNodeIdState(next);
	}, []);
	const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
	const [editingDraft, setEditingDraft] = useState("");
	const [clipboardSubtree, setClipboardSubtree] = useState<MindmapClipboardPayload | null>(null);

	const [saveStatus, setSaveStatus] = useState<SaveStatus>("clean");
	const [isSaving, setIsSaving] = useState(false);
	const [conflict, setConflict] = useState<ConflictRecord | null>(null);
	const [saveError, setSaveError] = useState<string | undefined>();
	const [mutationError, setMutationError] = useState<string | undefined>();
	const [exportError, setExportError] = useState<string | undefined>();
	const [showSource, setShowSource] = useState(false);

	// Popover & per-directed-pair cross-link form draft states
	const movePopup = usePopup();
	const linksPopup = usePopup();
	const exportPopup = usePopup();
	const [linkTargetChoice, setLinkTargetChoice] = useState("");
	const [pendingNewLinkDrafts, setPendingNewLinkDrafts] = useState<
		Readonly<Record<string, { readonly from: string; readonly to: string; readonly label: string }>>
	>({});
	const [editingLinkLabels, setEditingLinkLabels] = useState<
		Readonly<Record<string, { readonly from: string; readonly to: string; readonly value: string }>>
	>({});

	const viewportRef = useRef<HTMLDivElement>(null);
	const editorRootRef = useRef<HTMLDivElement>(null);
	const nodeElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
	const focusedTreeCard = useRef<HTMLElement | null>(null);
	const inlineTextareaRef = useRef<HTMLTextAreaElement>(null);
	const isComposingRef = useRef(false);
	const undoBtnRef = useRef<HTMLButtonElement>(null);
	const redoBtnRef = useRef<HTMLButtonElement>(null);
	const pendingNodeFocusRef = useRef<string | null>(null);
	const pendingToolbarFocusRef = useRef<"undo" | "redo" | null>(null);

	// Drag preview state (does not mutate `doc` until `pointerup`; `pointercancel` aborts cleanly)
	const dragRef = useRef<ActiveDragState | null>(null);
	const [dragOverlay, setDragOverlay] = useState<{
		readonly kind: "node" | "crosslink";
		readonly nodeId: string;
		readonly x: number;
		readonly y: number;
		readonly hoverTargetId: string | null;
	} | null>(null);

	const [snapshotWritable, setSnapshotWritable] = useState(snapshot.writable);
	const previouslyAdmitted = useRef(false);
	if (room.canEdit !== undefined) previouslyAdmitted.current = true;
	const fileUnavailable =
		hasSeenRoomFile.current && (room.roomSnapshot === null || room.roomSnapshot?.valid === false);
	const writable =
		stableSource &&
		!liveReadError &&
		!fileUnavailable &&
		(room.canEdit ?? (!previouslyAdmitted.current && snapshotWritable));
	const writableRef = useRef(writable);
	writableRef.current = writable;
	const displayDoc = useMemo(
		() => (writable ? doc : previewMindmap(doc, previewLayout, previewBranches)),
		[doc, writable, previewLayout, previewBranches],
	);
	const layoutResult = useMemo(() => computeMindmapLayout(displayDoc), [displayDoc]);
	// Derive the selection from the rendered tree before restoring write controls. A read-only
	// projection can make a collapsed descendant visible, but it is not editable on the saved tree.
	let visibleSelection = requestedSelection;
	while (visibleSelection && !layoutResult.nodeById.has(visibleSelection))
		visibleSelection = findParent(doc.root, visibleSelection)?.parent.id ?? null;
	const selectedNodeId = visibleSelection ?? doc.root.id;
	useEffect(() => {
		function trackCard(event: Event) {
			const el =
				event.target instanceof HTMLElement
					? event.target.closest<HTMLElement>('[role="treeitem"][data-node-id]')
					: null;
			focusedTreeCard.current = el && viewportRef.current?.contains(el) ? el : null;
		}
		document.addEventListener("focusin", trackCard);
		document.addEventListener("pointerdown", trackCard);
		return () => {
			document.removeEventListener("focusin", trackCard);
			document.removeEventListener("pointerdown", trackCard);
		};
	}, []);

	useEffect(() => {
		if (writable) {
			setPreviewLayout(undefined);
			setPreviewBranches((old) => (old.size ? new Map() : old));
		}
	}, [writable]);

	const [transform, setTransform] = useState<MindmapViewportTransform>(() =>
		computeFitTransform(layoutResult, 760, 480),
	);
	const hasFittedInitialRef = useRef(false);

	// Retain close protection for any unfinished new or existing link label draft even if the Popover closes.
	const hasPendingLinkDraft =
		Object.values(pendingNewLinkDrafts).some((entry) => entry.label.trim().length > 0) ||
		Object.keys(editingLinkLabels).length > 0;
	// Protect the tab whenever a write is in flight, even if Undo temporarily matches prior saved text.
	const isUnsaved =
		isSaving ||
		reloading ||
		saveStatus === "unsaved" ||
		saveStatus === "saving" ||
		saveStatus === "conflict" ||
		saveStatus === "refused" ||
		editingNodeId !== null ||
		hasPendingLinkDraft;

	const blockedFromLiveUpdate = useRef(isUnsaved);
	blockedFromLiveUpdate.current = isUnsaved;
	const currentDocumentRef = useRef(doc);
	currentDocumentRef.current = doc;
	const latestClientRef = useRef(client);
	latestClientRef.current = client;
	usePaneCloseProtection(MindmapPane.part, closeKey, isUnsaved);
	useLayoutEffect(() => {
		onUnsavedChange(isUnsaved);
	}, [isUnsaved, onUnsavedChange]);

	const clearAutosaveTimer = useCallback(() => {
		if (autosaveTimerRef.current !== null) {
			window.clearTimeout(autosaveTimerRef.current);
			autosaveTimerRef.current = null;
		}
	}, []);

	useEffect(() => {
		unmountedRef.current = false;
		return () => {
			unmountedRef.current = true;
			clearAutosaveTimer();
		};
	}, [clearAutosaveTimer]);

	// Reconcile `editingNodeId` whenever the edited node is removed OR hidden behind a collapsed ancestor,
	// and prune orphaned link-label drafts whose endpoints no longer exist.
	useLayoutEffect(() => {
		if (editingNodeId !== null && !layoutResult.nodeById.has(editingNodeId)) {
			setEditingNodeId(null);
		}
	}, [editingNodeId, layoutResult]);

	useEffect(() => {
		setPendingNewLinkDrafts((prev) => {
			const keys = Object.keys(prev);
			if (keys.length === 0) return prev;
			let changed = false;
			const next: Record<string, { readonly from: string; readonly to: string; readonly label: string }> = {};
			for (const [k, entry] of Object.entries(prev)) {
				const validEndpoints = Boolean(findNode(doc.root, entry.from) && findNode(doc.root, entry.to));
				const alreadyLinked = doc.links.some((l) => l.from === entry.from && l.to === entry.to);
				if (validEndpoints && !alreadyLinked && entry.label.trim().length > 0) {
					next[k] = entry;
				} else {
					changed = true;
				}
			}
			return changed ? next : prev;
		});
		setEditingLinkLabels((prev) => {
			const keys = Object.keys(prev);
			if (keys.length === 0) return prev;
			let changed = false;
			const next: Record<string, { readonly from: string; readonly to: string; readonly value: string }> = {};
			for (const [k, entry] of Object.entries(prev)) {
				if (doc.links.some((l) => l.from === entry.from && l.to === entry.to)) {
					next[k] = entry;
				} else {
					changed = true;
				}
			}
			return changed ? next : prev;
		});
	}, [doc.links, doc.root]);

	// Cancel active drags and close action popovers when a disk reload starts.
	useEffect(() => {
		if (!reloading) return;
		if (dragRef.current) {
			dragRef.current = null;
			setDragOverlay(null);
		}
		movePopup.onOpenChange(false);
		linksPopup.onOpenChange(false);
	}, [linksPopup, movePopup, reloading]);

	// Fit once when real viewport dimensions become measurable.
	useLayoutEffect(() => {
		if (hasFittedInitialRef.current) return;
		const el = viewportRef.current;
		if (!el) return;
		const rect = el.getBoundingClientRect();
		if (rect.width > 40 && rect.height > 40) {
			hasFittedInitialRef.current = true;
			setTransform(computeFitTransform(layoutResult, rect.width, rect.height));
		}
	}, [layoutResult]);

	// Restore focus to a target node card (or enabled Undo/Redo toolbar button when the clicked one became disabled)
	// AND pan the viewport if the focused node is clipped.
	useLayoutEffect(() => {
		if (requestedSelection !== selectedNodeId) {
			const previousCard = focusedTreeCard.current;
			if (
				previousCard?.dataset.nodeId === requestedSelection &&
				(document.activeElement === previousCard ||
					(!previousCard.isConnected && document.activeElement === document.body))
			)
				pendingNodeFocusRef.current = selectedNodeId;
			setSelectedNodeId(selectedNodeId);
		}
		if (pendingNodeFocusRef.current && !layoutResult.nodeById.has(pendingNodeFocusRef.current))
			pendingNodeFocusRef.current = selectedNodeId;

		const toolbarTarget = pendingToolbarFocusRef.current;
		if (toolbarTarget !== null) {
			pendingToolbarFocusRef.current = null;
			const btn = toolbarTarget === "redo" ? redoBtnRef.current : undoBtnRef.current;
			if (btn && !btn.disabled) {
				btn.focus({ preventScroll: true });
			}
		}
		const focusId = pendingNodeFocusRef.current;
		if (!focusId) return;
		const el = nodeElementsRef.current.get(focusId);
		const positioned = layoutResult.nodeById.get(focusId);
		pendingNodeFocusRef.current = null;
		if (positioned && viewportRef.current) {
			const rect = viewportRef.current.getBoundingClientRect();
			if (rect.width > 40 && rect.height > 40) {
				setTransform((prev) => ensureNodeVisibleTransform(prev, positioned, rect.width, rect.height));
			}
		}
		if (el) {
			el.focus({ preventScroll: true });
		}
	});

	useEffect(() => {
		isComposingRef.current = false;
		if (editingNodeId) {
			inlineTextareaRef.current?.focus();
			inlineTextareaRef.current?.select();
		}
	}, [editingNodeId]);

	/**
	 * Single awaited save queue loop: serializes saves within this tab without recursive `finally`
	 * races, clears any armed debounce timer on entry/conflict/error, and keeps the tab protected
	 * until the latest in-memory YAML matches the last persisted YAML and no write remains in flight.
	 */
	const runSaveLoop = useCallback(
		async (overrideExpectedRevision?: string) => {
			clearAutosaveTimer();
			if (reloading || unmountedRef.current || saveInFlightRef.current) return;
			if (!writableRef.current) {
				if (!conflictRef.current && latestYamlRef.current !== savedYamlRef.current) {
					const msg = tRef.current("liveWriteAccessLost");
					saveErrorRef.current = msg;
					setSaveError(msg);
					setSaveStatus("refused");
				}
				return;
			}

			const frozen = frozenTargetRef.current;
			if (
				frozen.workspace !== target.workspace ||
				frozen.machine !== snapshot.machine ||
				frozen.path !== snapshot.path
			) {
				const refusedMsg = tRef.current("saveRefused");
				saveErrorRef.current = refusedMsg;
				setSaveError(refusedMsg);
				setSaveStatus("refused");
				return;
			}

			saveInFlightRef.current = true;
			setIsSaving(true);
			setSaveStatus("saving");
			saveErrorRef.current = undefined;
			setSaveError(undefined);

			let pendingOverride = overrideExpectedRevision;

			try {
				while (!unmountedRef.current && writableRef.current) {
					clearAutosaveTimer();
					const docToSave = preserveCommittedIds(latestDocument.current, committedIds.current);
					if (docToSave !== latestDocument.current) {
						const normalized = trySerializeValidDocument(docToSave);
						if (!normalized.ok) throw new Error(normalized.message);
						latestDocument.current = docToSave;
						latestYamlRef.current = normalized.yaml;
						setDoc(docToSave);
					}
					const yamlToSave = latestYamlRef.current;
					if (pendingOverride === undefined && yamlToSave === savedYamlRef.current) {
						setSaveStatus("saved");
						break;
					}

					const expectedRevision = pendingOverride ?? baseRevisionRef.current;
					pendingOverride = undefined;

					const result = await client.saveFile(
						{
							workspace: frozen.workspace,
							machine: frozen.machine,
							path: frozen.path,
							content: yamlToSave,
							expectedRevision,
							expectedCanonicalPath: frozen.path,
						},
						BACKGROUND_CONTEXT,
					);
					if (unmountedRef.current) return;

					if (!result.ok) {
						clearAutosaveTimer();
						conflictRef.current = result;
						setConflict(result);
						setSaveStatus("conflict");
						return;
					}
					if (result.path !== frozen.path) {
						clearAutosaveTimer();
						const mismatchMsg = "Mind map target changed on disk; refusing to retarget open tab.";
						saveErrorRef.current = mismatchMsg;
						setSaveError(mismatchMsg);
						setSaveStatus("refused");
						return;
					}

					const persisted = parseMindmapYaml(yamlToSave);
					if (!persisted.ok) throw new Error("Saved mind map could not be reopened.");
					const remaps = wireIdentity(docToSave, persisted.document);
					const wireExplicit = new Set(
						flattenAllNodes(persisted.document.root)
							.map((entry) => entry.node)
							.filter((node) => node.sourceExplicitId)
							.map((node) => node.id),
					);
					for (const { node } of flattenAllNodes(docToSave.root)) {
						if (
							node.instanceToken &&
							!node.sourceExplicitId &&
							wireExplicit.has(remaps.toWire.get(node.id) ?? "")
						)
							committedIds.current.add(node.instanceToken);
					}
					baseRevisionRef.current = result.revision;
					savedDocument.current = persisted.document;
					rawSavedYaml.current = yamlToSave;
					setIds(remaps);
					savedYamlRef.current = yamlToSave;
					conflictRef.current = null;
					setConflict(null);
					saveErrorRef.current = undefined;
					setSaveError(undefined);

					const latest = latestDocument.current;
					if (latest === docToSave) {
						const promoted = preserveCommittedIds(latest, committedIds.current);
						if (promoted !== latest) {
							latestDocument.current = promoted;
							setDoc(promoted);
						}
						setSaveStatus("saved");
						break;
					}
					// A queued edit or Undo is normalised on the next pass before comparing bytes.
				}
				if (!unmountedRef.current && latestYamlRef.current !== savedYamlRef.current && !writableRef.current) {
					const msg = tRef.current("liveWriteAccessLost");
					saveErrorRef.current = msg;
					setSaveError(msg);
					setSaveStatus("refused");
				}
			} catch (err) {
				clearAutosaveTimer();
				if (!unmountedRef.current) {
					const msg = err instanceof Error ? err.message : String(err);
					saveErrorRef.current = msg;
					setSaveError(msg);
					setSaveStatus(conflictRef.current ? "conflict" : "refused");
				}
			} finally {
				saveInFlightRef.current = false;
				if (!unmountedRef.current) {
					setIsSaving(false);
				}
			}
		},
		[clearAutosaveTimer, client, reloading, snapshot.machine, snapshot.path, target.workspace],
	);

	useEffect(() => {
		if (
			!writable &&
			!saveInFlightRef.current &&
			!conflictRef.current &&
			latestYamlRef.current !== savedYamlRef.current
		)
			void runSaveLoop();
	}, [writable, runSaveLoop]);

	const enqueueSerializedSave = useCallback(
		(nextYaml: string, nextDoc: MindmapDocument) => {
			if (!writable || reloading) return;
			latestYamlRef.current = nextYaml;
			latestDocument.current = nextDoc;
			clearAutosaveTimer();

			// While a write is already in flight, `runSaveLoop` will observe `latestYamlRef.current`
			// after the current request settles; never mark `"saved"` early or arm an overlapping timer.
			if (saveInFlightRef.current) {
				setIsSaving(true);
				setSaveStatus("saving");
				return;
			}

			// Do not auto-retry over an unresolved disk conflict or write refusal.
			if (conflictRef.current !== null) {
				setSaveStatus("conflict");
				return;
			}
			if (saveErrorRef.current !== undefined) {
				setSaveStatus("refused");
				return;
			}

			if (nextYaml === savedYamlRef.current) {
				setSaveStatus("saved");
				return;
			}

			setSaveStatus("unsaved");
			autosaveTimerRef.current = window.setTimeout(() => {
				autosaveTimerRef.current = null;
				void runSaveLoop();
			}, AUTOSAVE_DEBOUNCE_MS);
		},
		[clearAutosaveTimer, reloading, runSaveLoop, writable],
	);

	const applyMutation = useCallback(
		(candidate: MindmapDocument, label: string, nextSelected?: string | null, focusNode = false): boolean => {
			if (!writableRef.current || reloading) return false;
			const nextDoc = preserveCommittedIds(candidate, committedIds.current);
			const checked = trySerializeValidDocument(nextDoc);
			if (!checked.ok) {
				setMutationError(checked.message);
				return false;
			}
			setMutationError(undefined);
			if (editingNodeId !== null && !findNode(nextDoc.root, editingNodeId)) {
				setEditingNodeId(null);
			}
			setHistory((prev) => recordHistory(prev, doc, label));
			setDoc(nextDoc);
			if (nextSelected !== undefined) {
				setSelectedNodeId(nextSelected);
				if (focusNode && nextSelected) {
					pendingNodeFocusRef.current = nextSelected;
				}
			}
			enqueueSerializedSave(checked.yaml, nextDoc);
			return true;
		},
		[doc, editingNodeId, enqueueSerializedSave, reloading, setSelectedNodeId],
	);

	const resolveVisibleSelection = useCallback(
		(previousDoc: MindmapDocument, restoredDoc: MindmapDocument, preferredId: string | null): string => {
			const restoredLayout = computeMindmapLayout(restoredDoc);
			let cursor = preferredId;
			while (cursor) {
				if (restoredLayout.nodeById.has(cursor)) return cursor;
				cursor =
					findParent(restoredDoc.root, cursor)?.parent.id ??
					findParent(previousDoc.root, cursor)?.parent.id ??
					null;
			}
			return restoredDoc.root.id;
		},
		[],
	);

	// Room snapshots are invalidations, not unconditional replacements. Re-read with the
	// current caller's authority and preserve any draft started while the request was in flight.
	const roomSnapshot = room.roomSnapshot;
	useEffect(() => {
		if (roomSnapshot === undefined) return;
		if (roomSnapshot) hasSeenRoomFile.current = true;
		if (roomSnapshot?.revision === baseRevisionRef.current) {
			setLiveReadError(false);
			if (!conflict || saveInFlightRef.current || reloading) return;
			const abort = new AbortController();
			// A cached heartbeat is not evidence that the disk is back at our base.
			void latestClientRef.current
				.readFile(
					{ ...frozenTargetRef.current, expectedCanonicalPath: target.path },
					withAbortSignal(abort.signal, BACKGROUND_CONTEXT),
				)
				.then(
					(snap) => {
						if (
							abort.signal.aborted ||
							conflictRef.current !== conflict ||
							!snap.valid ||
							snap.path !== target.path ||
							snap.machine !== target.machine ||
							snap.revision !== baseRevisionRef.current
						)
							return;
						const message = tRef.current("baseRestored");
						setConflict(null);
						conflictRef.current = null;
						setSaveError(message);
						saveErrorRef.current = message;
						setSaveStatus("refused");
					},
					() => {},
				);
			return () => abort.abort();
		}
		if (!hasSeenRoomFile.current || isUnsaved || saveInFlightRef.current) return;
		if (!roomSnapshot?.valid) {
			setLiveReadError(true);
			return;
		}
		const controller = new AbortController();
		const stillClean = () =>
			!controller.signal.aborted &&
			!blockedFromLiveUpdate.current &&
			!saveInFlightRef.current &&
			savedYamlRef.current === latestYamlRef.current;
		void latestClientRef.current
			.readFile(
				{
					workspace: target.workspace,
					machine: target.machine,
					path: target.path,
					expectedCanonicalPath: target.path,
				},
				withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
			)
			.then(
				(next) => {
					if (!stillClean()) return;
					if (next.machine !== target.machine || next.path !== target.path || !next.valid) {
						setLiveReadError(true);
						return;
					}
					setSnapshotWritable(next.writable);
					if (next.revision === baseRevisionRef.current) return;
					const parsed = parseMindmapYaml(next.content);
					const serialized = parsed.ok ? trySerializeValidDocument(parsed.document) : undefined;
					if (!parsed.ok || !serialized?.ok) {
						setLiveReadError(true);
						return;
					}
					const previous = currentDocumentRef.current;
					const current = parsed.document;
					// A shorthand positional ID can identify a different node after an external reorder.
					// Only use same-session agent lineage, or an explicit persisted ID otherwise.
					const selectedId = selectedNodeIdRef.current;
					const wire = selectedId ? ids.toWire.get(selectedId) : undefined;
					const activity = room.activity.findLast(
						(entry) => entry.revision === next.revision && entry.previousRevision === baseRevisionRef.current,
					);
					const remap = wire ? activity?.idRemaps?.find((row) => row.from === wire) : undefined;
					const removed = wire && activity?.deletedNodes.some((node) => node.id === wire);
					const reused =
						wire &&
						!remap &&
						(activity?.idRemaps?.some((row) => row.to === wire) || activity?.addedNodeIds.includes(wire));
					const explicit =
						wire &&
						findNode(savedDocument.current.root, wire)?.sourceExplicitId &&
						findNode(current.root, wire)?.sourceExplicitId;
					const related =
						!removed && !reused ? (remap?.to ?? (activity?.idRemaps || explicit ? wire : undefined)) : undefined;
					const selected = resolveVisibleSelection(current, current, related ?? null);
					const focused = document.activeElement?.closest("[data-node-id]");
					if (
						focused &&
						viewportRef.current?.contains(focused) &&
						focused.getAttribute("data-node-id") !== selected
					) {
						pendingNodeFocusRef.current = selected;
					}
					baseRevisionRef.current = next.revision;
					savedYamlRef.current = serialized.yaml;
					latestYamlRef.current = serialized.yaml;
					savedDocument.current = current;
					rawSavedYaml.current = next.content;
					latestDocument.current = current;
					committedIds.current = new WeakSet();
					setPreviewLayout(undefined);
					setPreviewBranches(new Map());
					setIds(wireIdentity(current, current));
					setStableSource(serialized.yaml === next.content);
					setActiveChange(null);
					setRemoteAnnouncement({
						revision: next.revision,
						text: activity
							? tRef.current(
									"liveSavedChange",
									activity.actor.kind === "external"
										? tRef.current("externalUpdateActor")
										: activity.actor.name,
									activity.summary,
								)
							: tRef.current("liveRefreshed"),
					});
					setSelectedNodeId(selected);
					setHistory(EMPTY_MINDMAP_HISTORY);
					dragRef.current = null;
					setDragOverlay(null);
					setDoc({
						...current,
						reservedIds: new Set([...(previous.reservedIds ?? []), ...(current.reservedIds ?? [])]),
					});
					setLiveReadError(false);
				},
				() => {
					if (stillClean()) setLiveReadError(true);
				},
			);
		return () => controller.abort();
	}, [
		roomSnapshot,
		conflict,
		reloading,
		room.activity,
		ids,
		isUnsaved,
		resolveVisibleSelection,
		setSelectedNodeId,
		target.machine,
		target.path,
		target.workspace,
	]);

	const handleUndo = useCallback(() => {
		if (!writable || reloading || editingNodeId !== null) return;
		const activeEl = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
		const focusWasTreeItem = Boolean(activeEl?.closest('[role="treeitem"]'));
		const focusWasUndoBtn = activeEl !== null && activeEl === undoBtnRef.current;
		const res = undoHistory(history, doc);
		if (!res.restored) return;
		const restored = preserveCommittedIds(res.restored, committedIds.current);
		const checked = trySerializeValidDocument(restored);
		if (!checked.ok) {
			setMutationError(checked.message);
			return;
		}
		setMutationError(undefined);
		setHistory(res.history);
		setDoc(restored);
		const keepSel = resolveVisibleSelection(doc, restored, selectedNodeId);
		setSelectedNodeId(keepSel);
		if (focusWasTreeItem) {
			pendingNodeFocusRef.current = keepSel;
		} else if (focusWasUndoBtn && res.history.undoStack.length === 0 && res.history.redoStack.length > 0) {
			pendingToolbarFocusRef.current = "redo";
		}
		enqueueSerializedSave(checked.yaml, restored);
	}, [
		doc,
		editingNodeId,
		enqueueSerializedSave,
		history,
		reloading,
		resolveVisibleSelection,
		selectedNodeId,
		writable,
		setSelectedNodeId,
	]);

	const handleRedo = useCallback(() => {
		if (!writable || reloading || editingNodeId !== null) return;
		const activeEl = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
		const focusWasTreeItem = Boolean(activeEl?.closest('[role="treeitem"]'));
		const focusWasRedoBtn = activeEl !== null && activeEl === redoBtnRef.current;
		const res = redoHistory(history, doc);
		if (!res.restored) return;
		const restored = preserveCommittedIds(res.restored, committedIds.current);
		const checked = trySerializeValidDocument(restored);
		if (!checked.ok) {
			setMutationError(checked.message);
			return;
		}
		setMutationError(undefined);
		setHistory(res.history);
		setDoc(restored);
		const keepSel = resolveVisibleSelection(doc, restored, selectedNodeId);
		setSelectedNodeId(keepSel);
		if (focusWasTreeItem) {
			pendingNodeFocusRef.current = keepSel;
		} else if (focusWasRedoBtn && res.history.redoStack.length === 0 && res.history.undoStack.length > 0) {
			pendingToolbarFocusRef.current = "undo";
		}
		enqueueSerializedSave(checked.yaml, restored);
	}, [
		doc,
		editingNodeId,
		enqueueSerializedSave,
		history,
		reloading,
		resolveVisibleSelection,
		selectedNodeId,
		writable,
		setSelectedNodeId,
	]);

	const startEditing = useCallback(
		(nodeId: string) => {
			if (!writable || reloading || editingNodeId !== null) return;
			const targetNode = findNode(doc.root, nodeId);
			if (!targetNode) return;
			setMutationError(undefined);
			setSelectedNodeId(nodeId);
			setEditingNodeId(nodeId);
			setEditingDraft(targetNode.text);
		},
		[doc.root, editingNodeId, reloading, writable, setSelectedNodeId],
	);

	const commitInlineEdit = useCallback((): boolean => {
		if (!editingNodeId) return true;
		if (reloading) return false;
		const targetId = editingNodeId;
		const updated = updateNodeText(doc, targetId, editingDraft);
		if (!updated) {
			setMutationError(undefined);
			setEditingNodeId(null);
			pendingNodeFocusRef.current = targetId;
			return true;
		}
		const committed = applyMutation(updated.document, updated.label, targetId, true);
		if (!committed) {
			inlineTextareaRef.current?.focus();
			return false;
		}
		setEditingNodeId(null);
		pendingNodeFocusRef.current = targetId;
		return true;
	}, [applyMutation, doc, editingDraft, editingNodeId, reloading]);

	const cancelInlineEdit = useCallback(() => {
		if (!editingNodeId || reloading) return;
		const targetId = editingNodeId;
		setMutationError(undefined);
		setEditingNodeId(null);
		pendingNodeFocusRef.current = targetId;
	}, [editingNodeId, reloading]);

	const commitPendingLinkLabel = useCallback(
		(fromId: string, toId: string): boolean => {
			if (reloading) return false;
			const edgeKey = makeEdgeKey(fromId, toId);
			const rawDraft = editingLinkLabels[edgeKey];
			if (rawDraft === undefined) return true;
			const updated = updateCrossLinkLabel(doc, fromId, toId, rawDraft.value);
			if (updated && !applyMutation(updated.document, updated.label)) {
				return false;
			}
			setEditingLinkLabels((prev) => {
				const { [edgeKey]: _removed, ...rest } = prev;
				return rest;
			});
			return true;
		},
		[applyMutation, doc, editingLinkLabels, reloading],
	);

	const handleFit = useCallback(
		(forLayout = layoutResult) => {
			const rect = viewportRef.current?.getBoundingClientRect();
			const w = rect && rect.width > 40 ? rect.width : 760;
			const h = rect && rect.height > 40 ? rect.height : 480;
			setTransform(computeFitTransform(forLayout, w, h));
		},
		[layoutResult],
	);

	const handleZoomStep = useCallback((factor: number) => {
		const rect = viewportRef.current?.getBoundingClientRect();
		const cx = rect && rect.width > 0 ? rect.width / 2 : 380;
		const cy = rect && rect.height > 0 ? rect.height / 2 : 240;
		setTransform((prev) => {
			const nextZoom = Math.max(
				MIN_ZOOM,
				Math.min(MAX_ZOOM, Math.round(prev.zoom * factor * 1_000_000) / 1_000_000),
			);
			const ratio = nextZoom / prev.zoom;
			return {
				zoom: nextZoom,
				panX: Math.round((cx - (cx - prev.panX) * ratio) * 10) / 10,
				panY: Math.round((cy - (cy - prev.panY) * ratio) * 10) / 10,
			};
		});
	}, []);

	const handleLayoutSwitch = useCallback(
		(nextLayout: MindmapLayout) => {
			if (reloading || editingNodeId !== null || displayDoc.layout === nextLayout) return;
			if (!writable) {
				setPreviewLayout(nextLayout);
				handleFit(computeMindmapLayout({ ...displayDoc, layout: nextLayout }));
				return;
			}
			const switched = switchMindmapLayout(doc, nextLayout);
			if (switched && applyMutation(switched.document, switched.label))
				handleFit(computeMindmapLayout(switched.document));
		},
		[reloading, editingNodeId, displayDoc, writable, doc, applyMutation, handleFit],
	);

	const handleToggleCollapsed = useCallback(
		(nodeId: string, focusNode = true) => {
			if (reloading || editingNodeId !== null) return;
			if (!writable) {
				const node = findNode(displayDoc.root, nodeId);
				if (!node || node === displayDoc.root || !node.children.length) return;
				setPreviewBranches((prev) => new Map(prev).set(nodeId, !node.collapsed));
				setSelectedNodeId(nodeId);
				if (focusNode) pendingNodeFocusRef.current = nodeId;
				return;
			}
			const toggled = toggleNodeCollapsed(doc, nodeId);
			if (toggled) applyMutation(toggled.document, toggled.label, nodeId, focusNode);
		},
		[reloading, editingNodeId, writable, displayDoc, doc, applyMutation, setSelectedNodeId],
	);

	const handleAddChild = useCallback(
		(focusCreated = true) => {
			if (reloading || editingNodeId !== null) return;
			const targetId = selectedNodeIdRef.current ?? doc.root.id;
			const res = addChildNode(doc, targetId, "New node", clipboardSubtree?.allReferencedIds);
			if (!res) return;
			applyMutation(res.document, res.label, res.createdId, focusCreated);
		},
		[applyMutation, clipboardSubtree, doc, editingNodeId, reloading],
	);

	const handleAddSibling = useCallback(
		(focusCreated = true) => {
			if (reloading || editingNodeId !== null) return;
			const currentId = selectedNodeIdRef.current;
			if (!currentId || currentId === doc.root.id) return;
			const res = addSiblingNode(doc, currentId, "New node", clipboardSubtree?.allReferencedIds);
			if (!res) return;
			applyMutation(res.document, res.label, res.createdId, focusCreated);
		},
		[applyMutation, clipboardSubtree, doc, editingNodeId, reloading],
	);

	const handleDeleteSelected = useCallback(
		(focusNext = true) => {
			if (reloading || editingNodeId !== null) return;
			if (!layoutResult.nodeById.has(selectedNodeId) || selectedNodeId === doc.root.id) return;
			const res = deleteNode(doc, selectedNodeId);
			if (!res) return;
			applyMutation(res.document, res.label, res.nextSelectedId, focusNext);
		},
		[applyMutation, doc, editingNodeId, reloading, layoutResult, selectedNodeId],
	);

	const handleExportSvg = useCallback(() => {
		setExportError(undefined);
		try {
			const exported = renderMindmapExportSvg(displayDoc, layoutResult, {
				scheme,
				selectedNodeId,
			});
			const blob = new Blob([exported.svg], { type: "image/svg+xml;charset=utf-8" });
			downloadBlob(snapshot.path, "svg", blob);
			exportPopup.onOpenChange(false);
		} catch (err) {
			setExportError(err instanceof Error ? err.message : t("exportFailed"));
		}
	}, [displayDoc, exportPopup, layoutResult, scheme, selectedNodeId, snapshot.path, t]);

	const handleExportPng = useCallback(async () => {
		setExportError(undefined);
		try {
			const exported = renderMindmapExportSvg(displayDoc, layoutResult, {
				scheme,
				selectedNodeId,
			});
			const pngBlob = await rasterizeMindmapSvgToPng(exported, 2);
			downloadBlob(snapshot.path, "png", pngBlob);
			exportPopup.onOpenChange(false);
		} catch (err) {
			setExportError(err instanceof Error ? err.message : t("exportFailed"));
		}
	}, [displayDoc, exportPopup, layoutResult, scheme, selectedNodeId, snapshot.path, t]);

	const cancelActiveDrag = useCallback(() => {
		if (!dragRef.current) return;
		dragRef.current = null;
		setDragOverlay(null);
	}, []);

	const handleCanvasKeyDown = useCallback(
		(event: ReactKeyboardEvent<HTMLElement>) => {
			if (editingNodeId || reloading) return;
			const targetEl = event.target as HTMLElement | null;
			// Leave nested interactive controls (collapse buttons, Markdown links, inputs) to their native keys.
			if (targetEl?.closest("input, textarea, select, button, a")) {
				return;
			}
			// Never intercept Tab or Shift+Tab: preserve standard browser focus navigation into and out of the tree.
			if (event.key === "Tab") {
				return;
			}

			const eventNodeId = event.currentTarget.getAttribute("data-node-id");
			const focusedNodeId = eventNodeId && layoutResult.nodeById.has(eventNodeId) ? eventNodeId : selectedNodeId;

			if (event.ctrlKey || event.metaKey) {
				if (event.key === "Enter" && writable) {
					event.preventDefault();
					const res = addChildNode(
						doc,
						focusedNodeId ?? doc.root.id,
						"New node",
						clipboardSubtree?.allReferencedIds,
					);
					if (res) applyMutation(res.document, res.label, res.createdId, true);
					return;
				}
				const lower = event.key.toLowerCase();
				if (lower === "z") {
					event.preventDefault();
					if (event.shiftKey) handleRedo();
					else handleUndo();
					return;
				}
				if (lower === "y") {
					event.preventDefault();
					handleRedo();
					return;
				}
				if (lower === "c" && focusedNodeId) {
					const captured = captureSubtreeClipboard(doc, focusedNodeId, false);
					if (captured) {
						event.preventDefault();
						setClipboardSubtree(captured);
					}
					return;
				}
				if (lower === "x" && writable && focusedNodeId && focusedNodeId !== doc.root.id) {
					const captured = captureSubtreeClipboard(doc, focusedNodeId, true);
					if (captured) {
						event.preventDefault();
						const deleted = deleteNode(doc, focusedNodeId);
						if (deleted && applyMutation(deleted.document, deleted.label, deleted.nextSelectedId, true)) {
							setClipboardSubtree(captured);
						}
					}
					return;
				}
				if (lower === "v" && writable && focusedNodeId && clipboardSubtree) {
					event.preventDefault();
					const pasted = pasteSubtree(doc, focusedNodeId, clipboardSubtree);
					if (pasted && applyMutation(pasted.document, pasted.label, pasted.pastedId, true)) {
						if (pasted.nextClipboard) {
							setClipboardSubtree(pasted.nextClipboard);
						}
					}
					return;
				}
				return;
			}

			if (event.altKey && writable && focusedNodeId && focusedNodeId !== doc.root.id) {
				if (event.key === "ArrowUp") {
					event.preventDefault();
					const res = reorderSibling(doc, focusedNodeId, -1);
					if (res) applyMutation(res.document, res.label, focusedNodeId, true);
					return;
				}
				if (event.key === "ArrowDown") {
					event.preventDefault();
					const res = reorderSibling(doc, focusedNodeId, 1);
					if (res) applyMutation(res.document, res.label, focusedNodeId, true);
					return;
				}
				if (event.key === "ArrowLeft") {
					event.preventDefault();
					const res = promoteNode(doc, focusedNodeId);
					if (res.ok) applyMutation(res.document, res.label, focusedNodeId, true);
					return;
				}
			}

			switch (event.key) {
				case "ArrowUp":
				case "ArrowDown":
				case "ArrowLeft":
				case "ArrowRight": {
					event.preventDefault();
					const dir =
						event.key === "ArrowUp"
							? "up"
							: event.key === "ArrowDown"
								? "down"
								: event.key === "ArrowLeft"
									? "left"
									: "right";
					const nextId = navigateMindmapNode(displayDoc, layoutResult, focusedNodeId, dir);
					setSelectedNodeId(nextId);
					pendingNodeFocusRef.current = nextId;
					break;
				}
				case "Enter": {
					if (!writable || !focusedNodeId) return;
					event.preventDefault();
					if (event.shiftKey) {
						const res =
							focusedNodeId === doc.root.id
								? addChildNode(doc, doc.root.id, "New node", clipboardSubtree?.allReferencedIds)
								: addSiblingNode(doc, focusedNodeId, "New node", clipboardSubtree?.allReferencedIds);
						if (res) applyMutation(res.document, res.label, res.createdId, true);
					} else {
						startEditing(focusedNodeId);
					}
					break;
				}
				case "F2": {
					if (!writable || !focusedNodeId) return;
					event.preventDefault();
					startEditing(focusedNodeId);
					break;
				}
				case "Delete":
				case "Backspace": {
					if (!writable || !focusedNodeId || focusedNodeId === doc.root.id) return;
					event.preventDefault();
					const res = deleteNode(doc, focusedNodeId);
					if (res) applyMutation(res.document, res.label, res.nextSelectedId, true);
					break;
				}
				case " ": {
					if (!focusedNodeId || focusedNodeId === doc.root.id) return;
					const node = findNode(doc.root, focusedNodeId);
					if (!node || node.children.length === 0) return;
					event.preventDefault();
					handleToggleCollapsed(focusedNodeId, true);
					break;
				}
				case "Escape": {
					cancelActiveDrag();
					break;
				}
			}
		},
		[
			applyMutation,
			cancelActiveDrag,
			clipboardSubtree,
			doc,
			displayDoc,
			editingNodeId,
			handleRedo,
			handleToggleCollapsed,
			handleUndo,
			layoutResult,
			reloading,
			selectedNodeId,
			startEditing,
			writable,
			setSelectedNodeId,
		],
	);

	// Global pointer listeners during active node drag, cross-link drag, or canvas pan.
	// `pointercancel` aborts the gesture without committing any reparent, position, or link change.
	useEffect(() => {
		const clientToWorld = (clientX: number, clientY: number, tr: MindmapViewportTransform) => {
			const rect = viewportRef.current?.getBoundingClientRect();
			const left = rect?.left ?? 0;
			const top = rect?.top ?? 0;
			return {
				x: (clientX - left - tr.panX) / tr.zoom,
				y: (clientY - top - tr.panY) / tr.zoom,
			};
		};

		const onPointerMove = (ev: PointerEvent) => {
			const drag = dragRef.current;
			if (!drag || ev.pointerId !== drag.pointerId) return;

			const dxPx = ev.clientX - drag.startClientX;
			const dyPx = ev.clientY - drag.startClientY;
			if (!drag.moved && Math.hypot(dxPx, dyPx) > 4) {
				drag.moved = true;
			}

			if (drag.kind === "pan") {
				if (!drag.moved) return;
				setTransform((prev) => ({
					...prev,
					panX: Math.round((drag.startPanX + dxPx) * 10) / 10,
					panY: Math.round((drag.startPanY + dyPx) * 10) / 10,
				}));
				return;
			}

			const world = clientToWorld(ev.clientX, ev.clientY, transform);
			drag.currentWorldX = world.x;
			drag.currentWorldY = world.y;

			if (drag.kind === "crosslink" && drag.nodeId) {
				const hit = findHitNode(layoutResult, world.x, world.y, drag.nodeId);
				drag.hoverTargetId = hit?.id ?? null;
				setDragOverlay({
					kind: "crosslink",
					nodeId: drag.nodeId,
					x: world.x,
					y: world.y,
					hoverTargetId: drag.hoverTargetId,
				});
				return;
			}

			if (drag.kind === "node" && drag.nodeId && drag.moved) {
				const nextX = (drag.startNodeX ?? 0) + dxPx / transform.zoom;
				const nextY = (drag.startNodeY ?? 0) + dyPx / transform.zoom;
				drag.currentWorldX = nextX;
				drag.currentWorldY = nextY;

				let validDropId: string | null = null;
				if (drag.nodeId !== doc.root.id) {
					const hit = findHitNode(layoutResult, nextX, nextY, drag.nodeId);
					const moving = findNode(doc.root, drag.nodeId);
					if (hit && moving && !isDescendantOrSelf(moving, hit.id)) {
						validDropId = hit.id;
					}
				}
				drag.hoverTargetId = validDropId;
				setDragOverlay({
					kind: "node",
					nodeId: drag.nodeId,
					x: nextX,
					y: nextY,
					hoverTargetId: validDropId,
				});
			}
		};

		const onPointerUp = (ev: PointerEvent) => {
			const drag = dragRef.current;
			if (!drag || ev.pointerId !== drag.pointerId) return;
			dragRef.current = null;
			setDragOverlay(null);

			if (drag.kind === "crosslink" && drag.nodeId && drag.hoverTargetId && writable) {
				const pairKey = makeEdgeKey(drag.nodeId, drag.hoverTargetId);
				const pendingLabel = pendingNewLinkDrafts[pairKey]?.label;
				const linked = addCrossLink(doc, drag.nodeId, drag.hoverTargetId, pendingLabel);
				if (linked && applyMutation(linked.document, linked.label)) {
					setPendingNewLinkDrafts((prev) => {
						if (!(pairKey in prev)) return prev;
						const { [pairKey]: _drop, ...rest } = prev;
						return rest;
					});
				}
				return;
			}

			if (drag.kind === "node" && drag.nodeId && drag.moved && writable) {
				const rawHit =
					drag.nodeId !== doc.root.id
						? findHitNode(layoutResult, drag.currentWorldX, drag.currentWorldY, drag.nodeId)
						: undefined;
				if (rawHit) {
					const reparented = reparentNode(doc, drag.nodeId, rawHit.id);
					if (reparented.ok) {
						applyMutation(reparented.document, reparented.label, drag.nodeId);
					}
					return;
				}
				const moved = moveNodePosition(doc, drag.nodeId, {
					x: drag.currentWorldX,
					y: drag.currentWorldY,
				});
				if (moved) {
					applyMutation(moved.document, moved.label, drag.nodeId);
				}
			}
		};

		const onPointerCancel = (ev: PointerEvent) => {
			const drag = dragRef.current;
			if (!drag || ev.pointerId !== drag.pointerId) return;
			dragRef.current = null;
			setDragOverlay(null);
		};

		window.addEventListener("pointermove", onPointerMove);
		window.addEventListener("pointerup", onPointerUp);
		window.addEventListener("pointercancel", onPointerCancel);
		return () => {
			window.removeEventListener("pointermove", onPointerMove);
			window.removeEventListener("pointerup", onPointerUp);
			window.removeEventListener("pointercancel", onPointerCancel);
		};
	}, [applyMutation, doc, layoutResult, pendingNewLinkDrafts, transform, writable]);

	const handleViewportPointerDown = useCallback(
		(event: ReactPointerEvent<HTMLDivElement>) => {
			if (event.button !== 0 || reloading) return;
			const targetEl = event.target as HTMLElement | null;
			if (targetEl?.closest("[data-node-id]")) return;
			if (editingNodeId && !commitInlineEdit()) return;
			dragRef.current = {
				kind: "pan",
				pointerId: event.pointerId,
				startClientX: event.clientX,
				startClientY: event.clientY,
				startPanX: transform.panX,
				startPanY: transform.panY,
				currentWorldX: 0,
				currentWorldY: 0,
				moved: false,
				hoverTargetId: null,
			};
		},
		[commitInlineEdit, editingNodeId, reloading, transform.panX, transform.panY],
	);

	const handleViewportWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
		event.preventDefault();
		const rect = viewportRef.current?.getBoundingClientRect();
		const ox = event.clientX - (rect?.left ?? 0);
		const oy = event.clientY - (rect?.top ?? 0);
		const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1;
		setTransform((prev) => {
			const nextZoom = Math.max(
				MIN_ZOOM,
				Math.min(MAX_ZOOM, Math.round(prev.zoom * factor * 1_000_000) / 1_000_000),
			);
			const ratio = nextZoom / prev.zoom;
			return {
				zoom: nextZoom,
				panX: Math.round((ox - (ox - prev.panX) * ratio) * 10) / 10,
				panY: Math.round((oy - (oy - prev.panY) * ratio) * 10) / 10,
			};
		});
	}, []);

	const handleNodePointerDown = useCallback(
		(event: ReactPointerEvent<HTMLDivElement>, item: PositionedMindmapNode) => {
			if (event.button !== 0 || reloading) return;
			const targetEl = event.target as HTMLElement | null;
			if (targetEl?.closest("textarea, input, button, a") || editingNodeId === item.id) {
				return;
			}
			event.stopPropagation();
			if (editingNodeId && editingNodeId !== item.id) {
				if (!commitInlineEdit()) return;
			}
			setSelectedNodeId(item.id);
			nodeElementsRef.current.get(item.id)?.focus({ preventScroll: true });

			if (!writable) return;

			if (event.ctrlKey || event.metaKey) {
				event.preventDefault();
				dragRef.current = {
					kind: "crosslink",
					pointerId: event.pointerId,
					startClientX: event.clientX,
					startClientY: event.clientY,
					startPanX: transform.panX,
					startPanY: transform.panY,
					nodeId: item.id,
					currentWorldX: item.x,
					currentWorldY: item.y,
					moved: true,
					hoverTargetId: null,
				};
				setDragOverlay({
					kind: "crosslink",
					nodeId: item.id,
					x: item.x,
					y: item.y,
					hoverTargetId: null,
				});
				return;
			}

			dragRef.current = {
				kind: "node",
				pointerId: event.pointerId,
				startClientX: event.clientX,
				startClientY: event.clientY,
				startPanX: transform.panX,
				startPanY: transform.panY,
				nodeId: item.id,
				startNodeX: item.x,
				startNodeY: item.y,
				currentWorldX: item.x,
				currentWorldY: item.y,
				moved: false,
				hoverTargetId: null,
			};
		},
		[commitInlineEdit, editingNodeId, reloading, transform.panX, transform.panY, writable, setSelectedNodeId],
	);

	const handleNodeBodyClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
		const anchor = (event.target as HTMLElement | null)?.closest("a");
		if (!anchor) return;
		const href = anchor.getAttribute("href") ?? "";
		event.preventDefault();
		event.stopPropagation();
		if (/^(?:https?:|mailto:)/i.test(href)) {
			window.open(href, "_blank", "noopener,noreferrer");
		}
	}, []);

	const allFlattened = useMemo(() => flattenAllNodes(doc.root), [doc.root]);
	const moveTargets = useMemo(
		() => (selectedNodeId ? validReparentTargets(doc, selectedNodeId) : []),
		[doc, selectedNodeId],
	);
	const currentNodeLinks = useMemo(
		() => (selectedNodeId ? linksForNode(doc, selectedNodeId) : []),
		[doc, selectedNodeId],
	);
	const availableLinkTargets = useMemo(() => {
		if (!selectedNodeId) return [];
		return allFlattened.filter((entry) => {
			if (entry.node.id === selectedNodeId) return false;
			return !doc.links.some((l) => l.from === selectedNodeId && l.to === entry.node.id);
		});
	}, [allFlattened, doc.links, selectedNodeId]);

	useEffect(() => {
		if (availableLinkTargets.length === 0) {
			setLinkTargetChoice("");
		} else if (!availableLinkTargets.some((e) => e.node.id === linkTargetChoice)) {
			setLinkTargetChoice(availableLinkTargets[0]!.node.id);
		}
	}, [availableLinkTargets, linkTargetChoice]);

	const serializedYaml = useMemo(() => {
		if (!stableSource) return rawSavedYaml.current;
		const res = trySerializeValidDocument(doc);
		return res.ok ? res.yaml : savedYamlRef.current;
	}, [doc, stableSource]);
	const hasAnyManualPos = useMemo(() => hasManualPositions(doc.root), [doc.root]);

	const sourceNodeForLinkDrag =
		dragOverlay?.kind === "crosslink" ? layoutResult.nodeById.get(dragOverlay.nodeId) : undefined;

	const effectiveStatus: SaveStatus = isSaving ? "saving" : saveStatus;
	const statusText = !writable
		? t("readOnly")
		: effectiveStatus === "saving"
			? t("saving")
			: effectiveStatus === "unsaved"
				? t("unsaved")
				: effectiveStatus === "saved"
					? t("saved")
					: undefined;

	useEffect(() => {
		const rootEl = editorRootRef.current;
		if (!rootEl) return;
		const onRootKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented) return;
			const targetEl = event.target as HTMLElement | null;
			if (
				targetEl &&
				(targetEl.tagName === "INPUT" ||
					targetEl.tagName === "TEXTAREA" ||
					targetEl.tagName === "SELECT" ||
					targetEl.closest('[role="treeitem"]'))
			) {
				return;
			}
			if (event.ctrlKey || event.metaKey) {
				const lower = event.key.toLowerCase();
				if (lower === "z") {
					event.preventDefault();
					if (event.shiftKey) handleRedo();
					else handleUndo();
				} else if (lower === "y") {
					event.preventDefault();
					handleRedo();
				}
			}
		};
		rootEl.addEventListener("keydown", onRootKeyDown);
		return () => rootEl.removeEventListener("keydown", onRootKeyDown);
	}, [handleRedo, handleUndo]);

	const handleLinksPopupOpenChange = useCallback(
		(nextOpen: boolean) => {
			if (reloading && nextOpen) return;
			if (!nextOpen) {
				let baseDoc = doc;
				for (const entry of Object.values(editingLinkLabels)) {
					const updated = updateCrossLinkLabel(baseDoc, entry.from, entry.to, entry.value);
					if (updated) {
						if (!applyMutation(updated.document, updated.label)) {
							return;
						}
						baseDoc = updated.document;
					}
				}
				if (Object.keys(editingLinkLabels).length > 0) {
					setEditingLinkLabels({});
				}
			}
			linksPopup.onOpenChange(nextOpen);
		},
		[applyMutation, doc, editingLinkLabels, linksPopup, reloading],
	);

	const activePairKey = selectedNodeId && linkTargetChoice ? makeEdgeKey(selectedNodeId, linkTargetChoice) : null;
	const activePairNewLinkLabel = activePairKey !== null ? (pendingNewLinkDrafts[activePairKey]?.label ?? "") : "";
	const hiddenPendingLinkDrafts = Object.entries(pendingNewLinkDrafts).filter(
		([pairKey, entry]) =>
			entry.label.trim().length > 0 && (availableLinkTargets.length === 0 || pairKey !== activePairKey),
	);

	const displayRevision = baseRevisionRef.current;
	const liveFileChanged =
		roomSnapshot !== undefined && hasSeenRoomFile.current && roomSnapshot?.revision !== displayRevision;
	const people = useMemo(
		() => room.here.filter((viewer) => viewer.tab !== tabId && viewer.tab !== "guide"),
		[room.here, tabId],
	);
	const viewMatchesFile = !isUnsaved && !liveFileChanged && !liveReadError;
	const currentGuide = viewMatchesFile
		? room.here.findLast((viewer) => viewer.tab === "guide" && viewer.revision === displayRevision)
		: undefined;
	const guideKey = currentGuide?.guideId ?? null;
	const toLocal = (id: string) => ids.toLocal.get(id);
	const localIds = (wire: readonly string[]) => wire.flatMap((id) => toLocal(id) ?? []);
	const localEdges = <T extends { readonly from: string; readonly to: string }>(edges: readonly T[]) =>
		edges.flatMap((edge) => {
			const from = toLocal(edge.from),
				to = toLocal(edge.to);
			return from && to ? [{ ...edge, from, to }] : [];
		});
	const guide =
		currentGuide && guideKey !== dismissedGuide
			? {
					...currentGuide,
					point: currentGuide.point ? (toLocal(currentGuide.point) ?? null) : null,
					selectedNodeId: currentGuide.selectedNodeId ? (toLocal(currentGuide.selectedNodeId) ?? null) : null,
					highlights: localIds(currentGuide.highlights),
					highlightedLinks: localEdges(currentGuide.highlightedLinks ?? []),
					callouts: currentGuide.callouts?.flatMap((callout) => {
						const nodeId = toLocal(callout.nodeId);
						return nodeId ? [{ ...callout, nodeId }] : [];
					}),
				}
			: undefined;
	const followed = following ? people.find((viewer) => viewerKey(viewer) === following) : undefined;
	useEffect(() => {
		if (following && (!followed || isUnsaved)) {
			setFollowing(null);
			return;
		}
		if (!viewMatchesFile || !followed?.viewport || followed.revision !== displayRevision) return;
		const rect = viewportRef.current?.getBoundingClientRect();
		if (!rect || rect.width <= 0 || rect.height <= 0) return;
		const vp = followed.viewport;
		const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.min(rect.width / vp.w, rect.height / vp.h)));
		const next = {
			zoom,
			panX: rect.width / 2 - (vp.x + vp.w / 2) * zoom,
			panY: rect.height / 2 - (vp.y + vp.h / 2) * zoom,
		};
		setTransform((prev) =>
			prev.zoom === next.zoom && prev.panX === next.panX && prev.panY === next.panY ? prev : next,
		);
	}, [following, followed, displayRevision, isUnsaved, viewMatchesFile]);

	const activity = room.activity;
	const remoteChange = roomSnapshot
		? activity.findLast((entry) => entry.revision === roomSnapshot.revision)
		: undefined;
	const active = viewMatchesFile && activeChange?.revision === displayRevision ? activeChange : null;
	const affectedIds = (entry: MindmapChangeRecord) =>
		localIds([
			...entry.addedNodeIds,
			...entry.updatedNodeIds,
			...entry.movedNodeIds,
			...entry.deletedNodes.flatMap(({ parentId }) => (parentId === null ? [] : [parentId])),
			...[...entry.addedLinks, ...entry.updatedLinks].flatMap(({ from, to }) => [from, to]),
		]);
	const highlightedNodes = new Set([
		...(active ? affectedIds(active) : []),
		...(guide?.highlights ?? []),
		...(guide?.callouts?.map(({ nodeId }) => nodeId) ?? []),
		...(guide?.selectedNodeId ? [guide.selectedNodeId] : []),
		...(guide?.point ? [guide.point] : []),
	]);
	const highlightedEdges = new Set(
		[
			...localEdges(active ? [...active.addedLinks, ...active.updatedLinks] : []),
			...(guide?.highlightedLinks ?? []),
		].map(({ from, to }) => makeEdgeKey(from, to)),
	);
	const inspectChange = (change: MindmapChangeRecord | null) => {
		setActiveChange(change);
		setFollowing(null);
		if (!change || !viewMatchesFile || change.revision !== displayRevision) return;
		const candidate = affectedIds(change).find((id) => layoutResult.nodeById.has(id));
		if (!candidate) return;
		setSelectedNodeId(candidate);
		const positioned = layoutResult.nodeById.get(candidate),
			rect = viewportRef.current?.getBoundingClientRect();
		if (positioned && rect)
			setTransform((prev) => ensureNodeVisibleTransform(prev, positioned, rect.width, rect.height));
	};

	function currentLook(): Omit<MindmapLook, "tab"> {
		const rect = viewportRef.current?.getBoundingClientRect();
		const { panX, panY, zoom } = transform;
		const limit = (n: number) => Math.min(1_000_000, Math.max(-1_000_000, n));
		return {
			revision: baseRevisionRef.current,
			cursor: null,
			viewport:
				viewMatchesFile && rect && rect.width > 0 && rect.height > 0
					? {
							x: limit(-panX / zoom),
							y: limit(-panY / zoom),
							w: Math.min(2_000_000, rect.width / zoom),
							h: Math.min(2_000_000, rect.height / zoom),
						}
					: null,
			selectedNodeId: viewMatchesFile && selectedNodeId ? (ids.toWire.get(selectedNodeId) ?? null) : null,
			point: null,
			highlights: [],
		};
	}

	const actionsBlocked = reloading || editingNodeId !== null;

	return (
		<div
			onKeyDownCapture={(e) => {
				if (e.key === "Tab" || e.key.startsWith("Arrow")) setFollowing(null);
			}}
			aria-busy={reloading || undefined}
			className={styles.editorRoot}
			data-mindmap-editor=""
			data-mindmap-layout={displayDoc.layout}
			data-mindmap-reloading={reloading ? "true" : undefined}
			data-mindmap-scheme={scheme}
			data-mindmap-status={effectiveStatus}
			ref={editorRootRef}
		>
			<div aria-label={t("paneTitle")} className={styles.toolbar} role="toolbar">
				<SegmentedControl.Root<MindmapLayout>
					aria-label={t("layoutLabel")}
					density="compact"
					disabled={actionsBlocked}
					onValueChange={([val]) => {
						if (val) handleLayoutSwitch(val);
					}}
					value={[displayDoc.layout]}
				>
					<SegmentedControl.Item data-mindmap-layout-option="horizontal-tree" value="horizontal-tree">
						{t("layoutHorizontal")}
					</SegmentedControl.Item>
					<SegmentedControl.Item data-mindmap-layout-option="vertical-tree" value="vertical-tree">
						{t("layoutVertical")}
					</SegmentedControl.Item>
					<SegmentedControl.Item data-mindmap-layout-option="radial" value="radial">
						{t("layoutRadial")}
					</SegmentedControl.Item>
					<SegmentedControl.Item data-mindmap-layout-option="force-directed" value="force-directed">
						{t("layoutForce")}
					</SegmentedControl.Item>
				</SegmentedControl.Root>

				<div className={styles.toolbarGroup}>
					<IconButton
						aria-label={t("zoomOut")}
						data-mindmap-zoom-out=""
						onClick={() => {
							setFollowing(null);
							handleZoomStep(1 / ZOOM_FACTOR);
						}}
						title={t("zoomOut")}
					>
						<span aria-hidden="true">−</span>
					</IconButton>
					<span className={styles.zoomReadout} data-mindmap-zoom="">
						{formatZoomPercent(transform.zoom)}
					</span>
					<IconButton
						aria-label={t("zoomIn")}
						data-mindmap-zoom-in=""
						onClick={() => {
							setFollowing(null);
							handleZoomStep(ZOOM_FACTOR);
						}}
						title={t("zoomIn")}
					>
						<span aria-hidden="true">+</span>
					</IconButton>
					<Button
						density="compact"
						data-mindmap-zoom-fit=""
						hierarchy="secondary"
						onClick={() => {
							setFollowing(null);
							handleFit();
						}}
					>
						{t("zoomFit")}
					</Button>
					{writable ? (
						<IconButton
							aria-label={t("resetPositions")}
							data-mindmap-reset-positions=""
							disabled={!hasAnyManualPos || actionsBlocked}
							onClick={() => {
								const reset = resetNodePositions(doc);
								if (reset) applyMutation(reset.document, reset.label);
							}}
							title={t("resetPositions")}
						>
							<RestartAltIcon />
						</IconButton>
					) : null}
				</div>

				<div className={styles.toolbarGroup}>
					{writable ? (
						<>
							<IconButton
								aria-label={t("undo")}
								data-mindmap-undo=""
								disabled={history.undoStack.length === 0 || actionsBlocked}
								onClick={handleUndo}
								ref={undoBtnRef}
								title={t("undo")}
							>
								<UndoIcon />
							</IconButton>
							<IconButton
								aria-label={t("redo")}
								data-mindmap-redo=""
								disabled={history.redoStack.length === 0 || actionsBlocked}
								onClick={handleRedo}
								ref={redoBtnRef}
								title={t("redo")}
							>
								<RedoIcon />
							</IconButton>
							<Button
								density="compact"
								data-mindmap-add-child=""
								disabled={!selectedNodeId || actionsBlocked}
								hierarchy="secondary"
								onClick={() => handleAddChild(true)}
							>
								<SubdirectoryArrowRightIcon />
								{t("addChild")}
							</Button>
							<Button
								density="compact"
								data-mindmap-add-sibling=""
								disabled={!selectedNodeId || selectedNodeId === doc.root.id || actionsBlocked}
								hierarchy="secondary"
								onClick={() => handleAddSibling(true)}
							>
								<AddIcon />
								{t("addSibling")}
							</Button>
							<IconButton
								aria-label={t("editNode")}
								data-mindmap-edit-node=""
								disabled={!selectedNodeId || actionsBlocked}
								onClick={() => selectedNodeId && startEditing(selectedNodeId)}
								title={t("editNode")}
							>
								<EditIcon />
							</IconButton>
							<IconButton
								aria-label={t("deleteNode")}
								data-mindmap-delete-node=""
								disabled={!selectedNodeId || selectedNodeId === doc.root.id || actionsBlocked}
								onClick={() => handleDeleteSelected(true)}
								title={t("deleteNode")}
							>
								<DeleteIcon />
							</IconButton>

							<Popover.Root popup={movePopup}>
								<Popover.Trigger
									render={
										<Button
											density="compact"
											data-mindmap-move-trigger=""
											disabled={!selectedNodeId || selectedNodeId === doc.root.id || actionsBlocked}
											hierarchy="secondary"
										/>
									}
								>
									<MoveUpIcon />
									{t("moveNode")}
								</Popover.Trigger>
								<Popover.Portal>
									<Popover.Positioner align="start" side="bottom" sideOffset={4}>
										<Popover.Popup aria-label={t("moveNodeHeading")} className={styles.popoverBody}>
											<h4 className={styles.popoverHeading}>{t("moveNodeHeading")}</h4>
											{moveTargets.length === 0 ? (
												<RowNote>{t("noMoveTargets")}</RowNote>
											) : (
												<div className={styles.targetList}>
													{moveTargets.map((entry) => (
														<button
															className={styles.targetOption}
															data-mindmap-move-option={entry.node.id}
															key={entry.node.id}
															onClick={() => {
																if (!selectedNodeId) return;
																const moved = reparentNode(doc, selectedNodeId, entry.node.id);
																if (moved.ok) {
																	movePopup.onOpenChange(false);
																	applyMutation(moved.document, moved.label, selectedNodeId, true);
																}
															}}
															style={{
																paddingInlineStart: `${8 + entry.depth * 12}px`,
															}}
															type="button"
														>
															{describeNodeTitle(entry.node)}
														</button>
													))}
												</div>
											)}
										</Popover.Popup>
									</Popover.Positioner>
								</Popover.Portal>
							</Popover.Root>
						</>
					) : null}

					<Popover.Root popup={{ ...linksPopup, onOpenChange: handleLinksPopupOpenChange }}>
						<Popover.Trigger
							render={
								<Button
									density="compact"
									data-mindmap-links-trigger=""
									disabled={!selectedNodeId || actionsBlocked}
									hierarchy="secondary"
								/>
							}
						>
							<LinkIcon />
							{t("crossLinks")}
						</Popover.Trigger>
						<Popover.Portal>
							<Popover.Positioner align="start" side="bottom" sideOffset={4}>
								<Popover.Popup aria-label={t("crossLinksHeading")} className={styles.popoverBody}>
									<h4 className={styles.popoverHeading}>{t("crossLinksHeading")}</h4>
									{writable ? <RowNote>{t("startPointerLink")}</RowNote> : null}
									{currentNodeLinks.length === 0 ? (
										<RowNote>{t("noCrossLinks")}</RowNote>
									) : !writable ? (
										<ul className={styles.diagnosticsList} data-mindmap-readonly-links="">
											{currentNodeLinks.map((link) => {
												const edgeKey = makeEdgeKey(link.from, link.to);
												const fromTitle = describeNodeTitle(findNode(doc.root, link.from));
												const toTitle = describeNodeTitle(findNode(doc.root, link.to));
												return (
													<li data-mindmap-link-row={edgeKey} key={edgeKey}>
														{fromTitle} → {toTitle}
														{link.label ? `: ${link.label}` : ""}
													</li>
												);
											})}
										</ul>
									) : (
										<div className={styles.targetList}>
											{currentNodeLinks.map((link) => {
												const edgeKey = makeEdgeKey(link.from, link.to);
												const fromTitle = describeNodeTitle(findNode(doc.root, link.from));
												const toTitle = describeNodeTitle(findNode(doc.root, link.to));
												const currentInputVal = editingLinkLabels[edgeKey]?.value ?? link.label ?? "";
												return (
													<div className={styles.linkRow} data-mindmap-link-row={edgeKey} key={edgeKey}>
														<div className={styles.linkRowTop}>
															<span>
																{fromTitle} → {toTitle}
															</span>
															<IconButton
																aria-label={t("removeCrossLink")}
																data-mindmap-remove-link={edgeKey}
																onClick={() => {
																	setEditingLinkLabels((prev) => {
																		const { [edgeKey]: _drop, ...rest } = prev;
																		return rest;
																	});
																	const removed = removeCrossLink(doc, link.from, link.to);
																	if (removed) {
																		applyMutation(removed.document, removed.label);
																	}
																}}
																title={t("removeCrossLink")}
															>
																<DeleteIcon />
															</IconButton>
														</div>
														<Input
															aria-label={t("crossLinkLabel")}
															data-mindmap-existing-link-label={edgeKey}
															onBlur={() => commitPendingLinkLabel(link.from, link.to)}
															onKeyDown={(e) => {
																if (
																	e.key === "Enter" &&
																	!e.nativeEvent.isComposing &&
																	e.keyCode !== 229
																) {
																	e.preventDefault();
																	commitPendingLinkLabel(link.from, link.to);
																}
															}}
															onValueChange={(next) => {
																setEditingLinkLabels((prev) => ({
																	...prev,
																	[edgeKey]: {
																		from: link.from,
																		to: link.to,
																		value: next,
																	},
																}));
															}}
															placeholder={t("crossLinkLabel")}
															value={currentInputVal}
														/>
													</div>
												);
											})}
										</div>
									)}

									{writable
										? hiddenPendingLinkDrafts.map(([pairKey, draft]) => (
												<div
													className={styles.linkRow}
													data-mindmap-pending-link-draft={pairKey}
													key={pairKey}
												>
													<RowNote>
														{t(
															"pendingLinkDraftNote",
															describeNodeTitle(findNode(doc.root, draft.from)),
															describeNodeTitle(findNode(doc.root, draft.to)),
														)}
													</RowNote>
													<Button
														density="compact"
														data-mindmap-discard-link-draft={pairKey}
														hierarchy="secondary"
														onClick={() =>
															setPendingNewLinkDrafts((prev) => {
																const { [pairKey]: _drop, ...rest } = prev;
																return rest;
															})
														}
													>
														{t("discardLinkDraft")}
													</Button>
												</div>
											))
										: null}

									{writable ? (
										availableLinkTargets.length === 0 ? (
											<RowNote>{t("noLinkTargets")}</RowNote>
										) : (
											<>
												<Field.Root>
													<Field.Label>{t("crossLinkTarget")}</Field.Label>
													<select
														aria-label={t("crossLinkTarget")}
														className={styles.nativeSelect}
														data-mindmap-link-target-select=""
														onChange={(e) => setLinkTargetChoice(e.target.value)}
														value={linkTargetChoice}
													>
														{availableLinkTargets.map((entry) => (
															<option key={entry.node.id} value={entry.node.id}>
																{describeNodeTitle(entry.node)}
															</option>
														))}
													</select>
												</Field.Root>
												<Field.Root>
													<Field.Label>{t("crossLinkLabel")}</Field.Label>
													<Input
														data-mindmap-link-label-input=""
														onValueChange={(next) => {
															if (!selectedNodeId || !linkTargetChoice) return;
															const pKey = makeEdgeKey(selectedNodeId, linkTargetChoice);
															if (!next.trim()) {
																setPendingNewLinkDrafts((prev) => {
																	if (!(pKey in prev)) return prev;
																	const { [pKey]: _drop, ...rest } = prev;
																	return rest;
																});
															} else {
																setPendingNewLinkDrafts((prev) => ({
																	...prev,
																	[pKey]: {
																		from: selectedNodeId,
																		to: linkTargetChoice,
																		label: next,
																	},
																}));
															}
														}}
														placeholder={t("crossLinkLabel")}
														value={activePairNewLinkLabel}
													/>
												</Field.Root>
												<Button
													density="compact"
													data-mindmap-add-link=""
													disabled={!selectedNodeId || !linkTargetChoice}
													onClick={() => {
														if (!selectedNodeId || !linkTargetChoice) return;
														const pKey = makeEdgeKey(selectedNodeId, linkTargetChoice);
														const added = addCrossLink(
															doc,
															selectedNodeId,
															linkTargetChoice,
															activePairNewLinkLabel,
														);
														if (added && applyMutation(added.document, added.label)) {
															setPendingNewLinkDrafts((prev) => {
																if (!(pKey in prev)) return prev;
																const { [pKey]: _drop, ...rest } = prev;
																return rest;
															});
														}
													}}
												>
													{t("addCrossLink")}
												</Button>
											</>
										)
									) : null}
								</Popover.Popup>
							</Popover.Positioner>
						</Popover.Portal>
					</Popover.Root>
				</div>

				{room.read ? (
					<MindmapLiveControls
						people={people}
						following={following}
						onFollow={setFollowing}
						activity={activity}
						activeChange={active?.id ?? null}
						canInspect={(entry) =>
							viewMatchesFile &&
							entry.revision === displayRevision &&
							affectedIds(entry).some((id) => layoutResult.nodeById.has(id))
						}
						onHighlight={inspectChange}
						guide={guide}
						describeTarget={(id) => {
							const node = findNode(doc.root, id);
							return node ? describeNodeTitle(node) : id;
						}}
						onDismissGuide={() => setDismissedGuide(guideKey)}
					/>
				) : null}
				<div className={styles.toolbarSpacer} />

				{statusText ? (
					<span
						className={styles.statusBadge}
						data-mindmap-status-badge=""
						data-tone={!writable ? "warning" : undefined}
					>
						{statusText}
					</span>
				) : null}

				<div className={styles.toolbarGroup}>
					<Popover.Root popup={exportPopup}>
						<Popover.Trigger
							render={<Button density="compact" data-mindmap-export-trigger="" hierarchy="secondary" />}
						>
							<DownloadIcon />
							{t("exportMenu")}
						</Popover.Trigger>
						<Popover.Portal>
							<Popover.Positioner align="end" side="bottom" sideOffset={4}>
								<Popover.Popup aria-label={t("exportMenu")} className={styles.popoverBody}>
									<Button density="compact" data-mindmap-export-svg="" onClick={handleExportSvg}>
										{t("exportSvg")}
									</Button>
									<Button
										density="compact"
										data-mindmap-export-png=""
										hierarchy="secondary"
										onClick={() => void handleExportPng()}
									>
										{t("exportPng")}
									</Button>
								</Popover.Popup>
							</Popover.Positioner>
						</Popover.Portal>
					</Popover.Root>

					<Button
						aria-pressed={showSource}
						density="compact"
						data-mindmap-source-toggle=""
						hierarchy="secondary"
						onClick={() => setShowSource((s) => !s)}
					>
						<CodeIcon />
						{showSource ? t("hideSource") : t("toggleSource")}
					</Button>

					<SendToAgent
						compact
						target={sendTarget}
						t={t}
						source={t("shareSource")}
						disabled={!shown}
						context={() => {
							const id = selectedNodeId ? ids.toWire.get(selectedNodeId) : undefined;
							const saved = id ? findNode(savedDocument.current.root, id) : undefined;
							return [
								t("sharePath", snapshot.path),
								t("shareRevision", displayRevision),
								...(saved ? [t("shareNode", saved.id, describeNodeTitle(saved))] : []),
							].join("\n");
						}}
						guard={{
							denied: t("shareAccessDenied"),
							authorize: async (ctx) => {
								const res = await client.readFile(
									{ ...frozenTargetRef.current, expectedCanonicalPath: snapshot.path },
									ctx,
								);
								return (
									res.valid &&
									res.revision === displayRevision &&
									res.machine === snapshot.machine &&
									res.path === snapshot.path
								);
							},
						}}
					/>

					{onOpenInFiles ? (
						<Button density="compact" data-mindmap-open-files="" hierarchy="secondary" onClick={onOpenInFiles}>
							<OpenInNewIcon />
							{t("openInFiles")}
						</Button>
					) : null}
				</div>
			</div>

			<output className={styles.liveAnnouncement} aria-atomic="true" data-mindmap-live-announcement="">
				{remoteAnnouncement ? <span key={remoteAnnouncement.revision}>{remoteAnnouncement.text}</span> : null}
			</output>
			{room.read ? <MindmapPresencePublisher read={room.read} tab={tabId} current={currentLook} /> : null}
			{!conflict && !saveError && (liveReadError || (liveFileChanged && isUnsaved && !isSaving)) ? (
				<div className={styles.banner} data-mindmap-live-change="">
					<output>
						{isUnsaved
							? remoteChange && remoteChange.actor.kind !== "external"
								? t("conflictUpdatedBy", remoteChange.actor.name)
								: t("liveDraftNotice")
							: t("liveFileNotice")}
					</output>
					<ReloadDiskControl
						confirmLabel={t("reloadConfirm")}
						label={t("reloadDisk")}
						onConfirm={onReloadDisk}
						reloading={reloading}
						title={t("reloadTitle")}
						unsaved={isUnsaved}
						warning={t("reloadWarning")}
					/>
				</div>
			) : null}
			{conflict ? (
				<div className={styles.banner} data-mindmap-conflict={conflict.reason} role="alert">
					<span>
						{conflict.reason === "missing"
							? t("missingBanner")
							: conflict.reason === "busy"
								? t("busyBanner")
								: conflict.remoteValid === false
									? t("conflictMalformedBanner")
									: remoteChange?.revision === conflict.remoteRevision &&
											remoteChange?.actor.kind !== "external" &&
											remoteChange
										? t("conflictUpdatedBy", remoteChange.actor.name)
										: t("conflictBanner")}
					</span>
					{!writable || saveError ? <RowNote>{saveError ?? t("liveWriteAccessLost")}</RowNote> : null}
					<div className={styles.bannerActions}>
						<ReloadDiskControl
							confirmLabel={t("reloadConfirm")}
							dataAttr
							label={t("reloadDisk")}
							onConfirm={onReloadDisk}
							reloading={reloading}
							title={t("reloadTitle")}
							unsaved={isUnsaved}
							warning={t("reloadWarning")}
						/>
						{conflict.reason === "stale" && conflict.remoteRevision && conflict.remoteValid === true ? (
							<Button
								density="compact"
								data-mindmap-overwrite-disk=""
								disabled={!writable || reloading}
								hierarchy="secondary"
								onClick={() => void runSaveLoop(conflict.remoteRevision)}
								pending={isSaving}
							>
								{t("overwriteDisk")}
							</Button>
						) : conflict.reason === "busy" ? (
							<Button
								density="compact"
								data-mindmap-retry-save=""
								disabled={!writable || reloading}
								hierarchy="secondary"
								onClick={() => void runSaveLoop()}
								pending={isSaving}
							>
								{t("retrySave")}
							</Button>
						) : null}
						{onOpenInFiles ? (
							<Button density="compact" hierarchy="secondary" onClick={onOpenInFiles}>
								{t("openInFiles")}
							</Button>
						) : null}
					</div>
				</div>
			) : null}

			{saveError && !conflict ? (
				<div className={styles.banner} data-mindmap-save-refused="" role="alert">
					<span>
						{t("saveRefused")} ({saveError})
					</span>
					<div className={styles.bannerActions}>
						<Button
							density="compact"
							data-mindmap-retry-save=""
							disabled={!writable || reloading}
							onClick={() => void runSaveLoop()}
							pending={isSaving}
						>
							{t("retrySave")}
						</Button>
						<ReloadDiskControl
							confirmLabel={t("reloadConfirm")}
							label={t("reloadDisk")}
							onConfirm={onReloadDisk}
							reloading={reloading}
							title={t("reloadTitle")}
							unsaved={isUnsaved}
							warning={t("reloadWarning")}
						/>
					</div>
				</div>
			) : null}

			{!stableSource ? <RowNote>{t("sourceFormattingReadonly")}</RowNote> : null}
			<ErrorLine text={mutationError ?? exportError} />
			{!writable && editingNodeId !== null ? <RowNote>{t("liveWriteAccessLost")}</RowNote> : null}

			<div className={styles.workspaceSplit}>
				<div
					className={styles.canvasViewport}
					data-creating-link={dragOverlay?.kind === "crosslink" ? "true" : undefined}
					data-mindmap-viewport=""
					onPointerDownCapture={() => setFollowing(null)}
					onPointerDown={handleViewportPointerDown}
					onPointerMove={(event) => {
						if (!viewMatchesFile || dragRef.current || event.pointerType !== "mouse") return;
						const rect = event.currentTarget.getBoundingClientRect();
						const x = (event.clientX - rect.left - transform.panX) / transform.zoom;
						const y = (event.clientY - rect.top - transform.panY) / transform.zoom;
						if (Math.abs(x) > 1_000_000 || Math.abs(y) > 1_000_000) return;
						const card =
							event.target instanceof Element ? event.target.closest<HTMLElement>("[data-node-id]") : null;
						const local = card?.dataset.nodeId;
						const nodeId = local ? ids.toWire.get(local) : undefined;
						const positioned = local ? layoutResult.nodeById.get(local) : undefined;
						const offsetX = positioned ? x - positioned.x : 0;
						const offsetY = positioned ? y - positioned.y : 0;
						room.pointAt(displayRevision, {
							x,
							y,
							...(nodeId && positioned && Math.abs(offsetX) <= 10_000 && Math.abs(offsetY) <= 10_000
								? { nodeId, offsetX, offsetY }
								: {}),
						});
					}}
					onPointerLeave={() => room.pointAt(displayRevision, null)}
					onWheel={(event) => {
						setFollowing(null);
						handleViewportWheel(event);
					}}
					ref={viewportRef}
				>
					<svg aria-hidden="true" className={styles.connectorSvg} data-mindmap-svg="">
						<defs>
							<marker
								id={`${svgMarkerId}-arrow`}
								markerHeight="6"
								markerWidth="6"
								orient="auto"
								refX="8"
								refY="0"
								viewBox="0 -5 10 10"
							>
								<path className={styles.crossArrow} d="M0,-4.5L10,0L0,4.5" />
							</marker>
						</defs>
						<g
							data-mindmap-zoom-layer=""
							transform={`translate(${transform.panX}, ${transform.panY}) scale(${transform.zoom})`}
						>
							<g data-layer="tree-edges">
								{layoutResult.treeEdges.map((edge) => (
									<path className={styles.treeEdge} d={edge.path} data-tree-edge={edge.key} key={edge.key} />
								))}
							</g>
							<g data-layer="cross-links">
								{layoutResult.crossLinks.map((link) => {
									const pillW = link.label ? Math.max(32, estimateTextLinePx(link.label) + 14) : 0;
									return (
										<g
											data-crosslink={link.key}
											data-live-highlight={highlightedEdges.has(link.key) ? "true" : undefined}
											key={link.key}
										>
											<path
												className={styles.crossEdge}
												d={link.path}
												markerEnd={`url(#${svgMarkerId}-arrow)`}
											/>
											{link.label ? (
												<>
													<rect
														className={styles.crossLabelPill}
														height="20"
														rx="10"
														width={pillW}
														x={link.labelX - pillW / 2}
														y={link.labelY - 15}
													/>
													<text
														className={styles.crossLabelText}
														textAnchor="middle"
														x={link.labelX}
														y={link.labelY}
													>
														{link.label}
													</text>
												</>
											) : null}
										</g>
									);
								})}
							</g>
							{sourceNodeForLinkDrag && dragOverlay?.kind === "crosslink" ? (
								<line
									className={styles.linkPreview}
									data-mindmap-link-preview=""
									x1={sourceNodeForLinkDrag.x}
									x2={dragOverlay.x}
									y1={sourceNodeForLinkDrag.y}
									y2={dragOverlay.y}
								/>
							) : null}
						</g>
					</svg>

					<div
						aria-label={t("paneTitle")}
						className={styles.nodeLayer}
						role="tree"
						style={{
							transform: `translate(${transform.panX}px, ${transform.panY}px) scale(${transform.zoom})`,
						}}
					>
						{layoutResult.nodes.map((item) => {
							const isSelected = selectedNodeId === item.id;
							const isEditing = editingNodeId === item.id;
							const isRoot = item.depth === 0;
							const hasChildren = item.node.children.length > 0;
							const displayX =
								dragOverlay?.kind === "node" && dragOverlay.nodeId === item.id ? dragOverlay.x : item.x;
							const displayY =
								dragOverlay?.kind === "node" && dragOverlay.nodeId === item.id ? dragOverlay.y : item.y;
							const isDropTarget = dragOverlay?.kind === "node" && dragOverlay.hoverTargetId === item.id;
							const isLinkTarget = dragOverlay?.kind === "crosslink" && dragOverlay.hoverTargetId === item.id;

							return (
								<div
									aria-expanded={hasChildren && !isRoot ? !item.node.collapsed : undefined}
									aria-label={describeNodeTitle(item.node)}
									aria-level={item.depth + 1}
									aria-selected={isSelected}
									className={styles.nodeCard}
									data-drop-target={isDropTarget ? "true" : undefined}
									data-link-target={isLinkTarget ? "true" : undefined}
									data-live-highlight={highlightedNodes.has(item.id) ? "true" : undefined}
									data-node-id={item.id}
									data-readonly={!writable ? "true" : undefined}
									data-root={isRoot ? "true" : undefined}
									data-selected={isSelected ? "true" : undefined}
									key={item.id}
									onClick={(e) => {
										handleNodeBodyClick(e);
										const targetEl = e.target as HTMLElement | null;
										if (
											editingNodeId !== null ||
											reloading ||
											targetEl?.closest("textarea, input, button, a")
										) {
											return;
										}
										if (selectedNodeIdRef.current !== item.id) {
											setSelectedNodeId(item.id);
										}
									}}
									onDoubleClick={(e) => {
										const targetEl = e.target as HTMLElement | null;
										// Ignore double-clicks inside interactive controls or while any inline editor is active
										// so selecting a word inside `<textarea>` never resets the unsaved draft.
										if (editingNodeId !== null || targetEl?.closest("textarea, input, button, a")) {
											return;
										}
										e.stopPropagation();
										if (writable) startEditing(item.id);
									}}
									onFocus={(e) => {
										if (e.target === e.currentTarget && selectedNodeIdRef.current !== item.id) {
											setSelectedNodeId(item.id);
										}
									}}
									onKeyDown={handleCanvasKeyDown}
									onPointerDown={(e) => handleNodePointerDown(e, item)}
									ref={(el) => {
										if (el) nodeElementsRef.current.set(item.id, el);
										else nodeElementsRef.current.delete(item.id);
									}}
									role="treeitem"
									style={{
										left: `${Math.round((displayX - item.width / 2) * 10) / 10}px`,
										top: `${Math.round((displayY - item.height / 2) * 10) / 10}px`,
										width: `${isEditing ? Math.max(item.width, 200) : item.width}px`,
										minHeight: `${item.height}px`,
									}}
									tabIndex={isSelected || (!selectedNodeId && isRoot) ? 0 : -1}
								>
									{isEditing ? (
										<div className={styles.inlineEditorWrap}>
											<textarea
												aria-label={t("nodeEditorLabel")}
												className={styles.inlineTextarea}
												data-node-editor={item.id}
												onChange={(e) => {
													if (!reloading) setEditingDraft(e.target.value);
												}}
												onCompositionEnd={() => {
													isComposingRef.current = false;
												}}
												onCompositionStart={() => {
													isComposingRef.current = true;
												}}
												onKeyDown={(e) => {
													if (reloading) return;
													if (e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current) {
														return;
													}
													if (e.key === "Escape") {
														e.preventDefault();
														e.stopPropagation();
														cancelInlineEdit();
													} else if (e.key === "Enter" && !e.shiftKey) {
														e.preventDefault();
														e.stopPropagation();
														commitInlineEdit();
													}
												}}
												readOnly={reloading || !writable}
												ref={inlineTextareaRef}
												value={editingDraft}
											/>
											<div className={styles.inlineEditorActions}>
												<Button
													density="compact"
													disabled={reloading}
													hierarchy="secondary"
													onClick={(e) => {
														e.stopPropagation();
														cancelInlineEdit();
													}}
												>
													{t("cancelEdit")}
												</Button>
												<Button
													density="compact"
													data-node-editor-apply=""
													disabled={reloading || !writable}
													onClick={(e) => {
														e.stopPropagation();
														commitInlineEdit();
													}}
												>
													{t("applyEdit")}
												</Button>
											</div>
										</div>
									) : (
										<>
											<div className={styles.nodeBody}>
												<CompactMarkdown text={item.node.text} />
											</div>
											{hasChildren && !isRoot ? (
												<button
													aria-label={item.node.collapsed ? t("expandBranch") : t("collapseBranch")}
													className={styles.collapseButton}
													data-node-collapse={item.id}
													disabled={actionsBlocked}
													onClick={(e) => {
														e.stopPropagation();
														handleToggleCollapsed(item.id, false);
													}}
													title={item.node.collapsed ? t("expandBranch") : t("collapseBranch")}
													type="button"
												>
													{item.node.collapsed ? `+${item.hiddenChildCount}` : "−"}
												</button>
											) : null}
										</>
									)}
								</div>
							);
						})}
					</div>
					{room.read ? (
						<MindmapLiveOverlay
							visible={viewMatchesFile}
							read={room.read}
							myTab={tabId}
							toLocal={ids.toLocal}
							revision={displayRevision}
							layout={layoutResult}
							transform={transform}
							guide={guide}
						/>
					) : null}
				</div>

				{showSource ? (
					<pre className={styles.sourceDrawer} data-mindmap-source="" data-selectable="">
						{serializedYaml}
					</pre>
				) : null}
			</div>

			<div className={styles.shortcutBar} data-mindmap-shortcuts="">
				{t("shortcutsHint")}
			</div>
		</div>
	);
}
