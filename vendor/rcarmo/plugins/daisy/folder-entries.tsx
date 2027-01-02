import { Button } from "@earendil-works/elanor-react";
import {
	DescriptionIcon,
	FolderOpenIcon,
	LinkIcon,
	Popover,
	useMessages,
	usePopup,
} from "@earendil-works/pi-roam/v1/web";
import { ResourceSection } from "../../shared/resource-dashboard/resource-section.tsx";
import type { SunburstNode } from "../../shared/sunburst/sunburst.tsx";
import type { ScanResult } from "./contract.ts";
import styles from "./daisy.module.css";
import { messages } from "./messages.ts";
import { formatBytes, SCAN_WARNINGS } from "./model.ts";

const PAGE_SIZE = 8;

/** Only the current snapshot's direct children. A file selection keeps its siblings in reach. */
export function FolderEntries({
	result,
	root,
	zoom,
	select,
}: {
	result: ScanResult;
	root: SunburstNode;
	zoom: readonly SunburstNode[];
	select: (path: string, zoomPath: readonly string[]) => void;
}) {
	const { t } = useMessages(messages);
	const popup = usePopup();
	const ancestors = (zoom.at(-1) ?? root).kind === "dir" ? zoom : zoom.slice(0, -1);
	const folder = ancestors.at(-1) ?? root;
	const atLimit = ancestors.length >= result.depth;
	const items = popup.open ? (folder.children?.filter((child) => child.kind !== "other") ?? []) : [];
	return (
		<Popover.Root popup={popup}>
			<Popover.Trigger render={<Button type="button" hierarchy="secondary" density="compact" />}>
				{t("folderEntries")}
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Positioner align="start" sideOffset={4}>
					<Popover.Popup
						aria-label={t("folderEntries")}
						className={styles.setup}
						data-paged={items.length > PAGE_SIZE || undefined}
					>
						{popup.open && (
							<>
								<p className={styles.meta}>
									{t(result.method === "du" ? "allocatedEntries" : "apparentEntries")}
								</p>
								{result.truncated ||
								result.skipped ||
								result.nodes[0]?.partial ||
								result.warnings.includes(SCAN_WARNINGS.duPartial) ? (
									<p className={styles.meta}>{t("entriesLimited")}</p>
								) : null}
								{atLimit ? (
									<p className={styles.meta}>{t("entriesDepth", result.depth)}</p>
								) : !items.length ? (
									<p className={styles.meta}>{t("noEntries")}</p>
								) : (
									<ResourceSection
										key={folder.id}
										title={t("folderEntries")}
										labels={{
											collapse: t("collapseEntries"),
											expand: t("expandEntries"),
											previous: t("previousEntries"),
											next: t("nextEntries"),
											loading: t("loadingDaisy"),
											matchCount: (matches, total) => t("entryMatches", matches, total),
										}}
										items={items}
										searchText={(item) => item.name}
										placeholder={t("filterEntries")}
										clearLabel={t("clearFilter")}
										empty={t("noMatches")}
										pageSize={PAGE_SIZE}
										stablePaging={items.length > PAGE_SIZE}
										render={(item) => (
											<Entry
												key={item.id}
												item={item}
												choose={() => {
													if (!item.id) return;
													select(
														item.id,
														[...ancestors, item].map((node) => node.id ?? node.name),
													);
													popup.onOpenChange(false);
												}}
											/>
										)}
									/>
								)}
							</>
						)}
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	);
}

function Entry({ item, choose }: { item: SunburstNode; choose: () => void }) {
	const { t } = useMessages(messages);
	const Icon = item.kind === "dir" ? FolderOpenIcon : item.kind === "link" ? LinkIcon : DescriptionIcon;
	const kind = t(item.kind === "dir" ? "folderMatch" : item.kind === "link" ? "linkEntry" : "fileEntry");
	const size = formatBytes(item.size);
	return (
		<li className={styles.entry}>
			<Button
				hierarchy="tertiary"
				density="compact"
				aria-label={t("entryLabel", kind, item.name, size)}
				title={t("entryLabel", kind, item.name, `${item.size.toLocaleString()} B`)}
				onClick={choose}
			>
				<span className={styles.entryRow}>
					<Icon size={16} />
					<bdi>{item.name}</bdi>
					<span>{size}</span>
				</span>
			</Button>
		</li>
	);
}
