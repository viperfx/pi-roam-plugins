import { Button, IconButton } from "@earendil-works/elanor-react";
import { callerKeyOf } from "@earendil-works/pi-roam/v1";
import { GroupIcon, HistoryIcon, Popover, RowNote, useMessages, usePopup } from "@earendil-works/pi-roam/v1/web";
import { PresenceCursor } from "../../shared/presence-cursor/presence-cursor.tsx";
import { type MindmapChangeRecord, type MindmapPoint, type MindmapViewer, messages } from "./contract.ts";
import type { MindmapLayoutResult, MindmapViewportTransform } from "./layout.ts";
import styles from "./mindmap.module.css";
import { type MindmapRoomRead, useMindmapCursors } from "./presence.web.tsx";

export const viewerKey = (viewer: MindmapViewer): string => JSON.stringify([callerKeyOf(viewer.by), viewer.tab]);

export function MindmapLiveControls({
	people,
	following,
	onFollow,
	activity,
	activeChange,
	canInspect,
	onHighlight,
	guide,
	describeTarget,
	onDismissGuide,
}: {
	readonly people: readonly MindmapViewer[];
	readonly following: string | null;
	readonly onFollow: (key: string | null) => void;
	readonly activity: readonly MindmapChangeRecord[];
	readonly activeChange: string | null;
	readonly canInspect: (entry: MindmapChangeRecord) => boolean;
	readonly onHighlight: (change: MindmapChangeRecord | null) => void;
	readonly guide: MindmapViewer | undefined;
	readonly onDismissGuide: () => void;
	readonly describeTarget: (id: string) => string;
}) {
	const { t } = useMessages(messages);
	const participants = usePopup();
	const changes = usePopup();
	return (
		<div className={styles.toolbarGroup} data-mindmap-live-controls="">
			<Popover.Root popup={participants}>
				<Popover.Trigger
					render={
						<Button
							density="compact"
							hierarchy="tertiary"
							title={t("participantsCount", people.length)}
							aria-label={t("participantsCount", people.length)}
							data-mindmap-people=""
						/>
					}
				>
					<GroupIcon />
					{people.length}
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Positioner align="start" side="bottom" sideOffset={4}>
						<Popover.Popup aria-label={t("participantsHeading")} className={styles.popoverBody}>
							<h4 className={styles.popoverHeading}>{t("participantsHeading")}</h4>
							{people.length === 0 ? (
								<RowNote>{t("participantsEmpty")}</RowNote>
							) : (
								<ul className={styles.liveList}>
									{people.map((one) => {
										const key = viewerKey(one);
										return (
											<li key={key}>
												<Button
													aria-pressed={key === following}
													disabled={!one.viewport}
													density="compact"
													hierarchy="secondary"
													data-mindmap-follow={key}
													onClick={() => {
														participants.onOpenChange(false);
														onFollow(key === following ? null : key);
													}}
												>
													{key === following
														? t("followingParticipant", one.name)
														: t("followParticipant", one.name)}
												</Button>
											</li>
										);
									})}
								</ul>
							)}
						</Popover.Popup>
					</Popover.Positioner>
				</Popover.Portal>
			</Popover.Root>
			{following ? (
				<Button density="compact" hierarchy="secondary" onClick={() => onFollow(null)}>
					{t("stopFollowing")}
				</Button>
			) : null}
			<Popover.Root popup={changes}>
				<Popover.Trigger
					render={
						<IconButton aria-label={t("activityButton")} title={t("activityButton")} data-mindmap-activity="" />
					}
				>
					<HistoryIcon />
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Positioner align="start" side="bottom" sideOffset={4}>
						<Popover.Popup aria-label={t("activityHeading")} className={styles.popoverBody}>
							<h4 className={styles.popoverHeading}>{t("activityHeading")}</h4>
							<RowNote>{t("activityScope")}</RowNote>
							{activeChange ? (
								<Button density="compact" hierarchy="secondary" onClick={() => onHighlight(null)}>
									{t("activityClearHighlights")}
								</Button>
							) : null}
							{activity.length === 0 ? (
								<RowNote>{t("activityEmpty")}</RowNote>
							) : (
								<ol className={styles.liveList}>
									{[...activity].reverse().map((entry) => {
										const actor =
											entry.actor.kind === "external" ? t("externalUpdateActor") : entry.actor.name;
										return (
											<li className={styles.liveEntry} key={entry.id}>
												<strong>{actor}</strong>
												<span>{entry.summary}</span>
												{entry.deletedNodes.length > 0 ? (
													<RowNote>
														{t(
															"activityDeleted",
															entry.deletedNodes
																.slice(0, 5)
																.map((node) => node.title)
																.join(", "),
														)}
													</RowNote>
												) : null}
												<Button
													aria-label={t("activityInspectNamed", entry.summary)}
													aria-pressed={entry.id === activeChange}
													disabled={!canInspect(entry)}
													density="compact"
													hierarchy="secondary"
													data-mindmap-activity-item={entry.id}
													onClick={() => onHighlight(entry.id === activeChange ? null : entry)}
												>
													{t("activityInspect")}
												</Button>
											</li>
										);
									})}
								</ol>
							)}
						</Popover.Popup>
					</Popover.Positioner>
				</Popover.Portal>
			</Popover.Root>
			{guide?.callouts?.length ? (
				<MindmapCallouts callouts={guide.callouts} describeTarget={describeTarget} />
			) : null}

			{guide ? (
				<Button density="compact" hierarchy="secondary" onClick={onDismissGuide}>
					{t("dismissGuidance")}
				</Button>
			) : null}
		</div>
	);
}

function MindmapCallouts({
	callouts,
	describeTarget,
}: {
	readonly callouts: NonNullable<MindmapViewer["callouts"]>;
	readonly describeTarget: (id: string) => string;
}) {
	const { t } = useMessages(messages);
	const popup = usePopup();
	return (
		<Popover.Root popup={popup}>
			<Popover.Trigger render={<Button density="compact" hierarchy="secondary" data-mindmap-guide-trigger="" />}>
				{t("guideCalloutCount", callouts.length)}
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Positioner align="start" side="bottom" sideOffset={4}>
					<Popover.Popup
						aria-label={t("guideCalloutHeading")}
						className={styles.guidePanel}
						data-mindmap-guide-panel=""
					>
						<h4 className={styles.popoverHeading}>{t("guideCalloutHeading")}</h4>
						{/* biome-ignore lint/a11y/noNoninteractiveTabindex: Long, selectable callouts need a keyboard scroll target. */}
						<ul className={styles.guideList} aria-label={t("guideCalloutHeading")} tabIndex={0}>
							{callouts.map((item, index) => (
								<li
									className={styles.guideEntry}
									data-mindmap-guide-callout=""
									data-tone={item.tone ?? "info"}
									key={`${item.nodeId}:${index}`}
								>
									<RowNote>
										{t(
											"guideCalloutTarget",
											describeTarget(item.nodeId),
											t(
												item.tone === "warning"
													? "guideToneWarning"
													: item.tone === "danger"
														? "guideToneDanger"
														: item.tone === "ok"
															? "guideToneSuccess"
															: "guideToneInfo",
											),
										)}
									</RowNote>
									<strong>{item.label}</strong>
									{item.detail ? <span>{item.detail}</span> : null}
								</li>
							))}
						</ul>
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	);
}

function resolvePoint(point: MindmapPoint, layout: MindmapLayoutResult, toLocal: ReadonlyMap<string, string>) {
	if (!point.nodeId) return point;
	const id = toLocal.get(point.nodeId),
		node = id ? layout.nodeById.get(id) : undefined;
	return node ? { x: node.x + (point.offsetX ?? 0), y: node.y + (point.offsetY ?? 0) } : undefined;
}

// Owns motion subscriptions so high-frequency cursor updates do not rerender the editable tree.
export function MindmapLiveOverlay({
	read,
	visible,
	myTab,
	toLocal,
	revision,
	layout,
	transform,
	guide,
}: {
	readonly read: MindmapRoomRead;
	readonly visible: boolean;
	readonly myTab: string;
	readonly toLocal: ReadonlyMap<string, string>;
	readonly revision: string;
	readonly layout: MindmapLayoutResult;
	readonly transform: MindmapViewportTransform;
	readonly guide: MindmapViewer | undefined;
}) {
	const cursors = useMindmapCursors(read, myTab);
	if (!visible) return null;
	const anchored = guide?.point ? layout.nodeById.get(guide.point) : undefined;
	const position = (point: Pick<MindmapPoint, "x" | "y">) => ({
		left: transform.panX + point.x * transform.zoom,
		top: transform.panY + point.y * transform.zoom,
	});
	return (
		<div className={styles.liveOverlay}>
			<div aria-hidden="true">
				{[...cursors].map(([key, { name, cursor, pulse, who, revision: pointRevision }]) => {
					if (!cursor || pointRevision !== revision) return null;
					const p = resolvePoint(cursor, layout, toLocal);
					return p ? (
						<PresenceCursor
							key={key}
							identity={key}
							name={name}
							x={transform.panX + p.x * transform.zoom}
							y={transform.panY + p.y * transform.zoom}
							shape={who.kind === "agent" ? "arrow" : "dot"}
							{...(pulse !== undefined ? { pulseKey: pulse } : {})}
						/>
					) : null;
				})}
				{anchored ? (
					<span className={styles.guidePoint} data-mindmap-guide-point="" style={position(anchored)} />
				) : null}
			</div>
		</div>
	);
}
