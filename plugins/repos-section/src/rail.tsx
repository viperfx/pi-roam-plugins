// The Repositories section of the coding app's sidebar: the coding-project workspaces right below the rail root, each
// the sidebar's own row (its link, its status, its menu), and each hidden from the tree below so it shows only once.
// The section folds; its open state is kept per person on this device in a stored page slot, per rail root, so it
// sticks across reloads (the coding app's rail folds work the same way). Its head is a quiet fold line, as the coding
// rail's Archive and badlogic.automation's Automations are: a folder icon, the label in the rows' own weight, the
// count of repositories, and a caret at its end (› folded, ⌄ open).

import { Button, SideNavigation } from "@earendil-works/elanor-react";
import { bool, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { ErrorLine, FolderIcon, KeyboardArrowDownIcon, useMessages, usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { type RailModel, type RailRow, RailRowView } from "@earendil-works/pi-roam/v1/web/coding";
import { memo, useId, useLayoutEffect, useMemo } from "react";
import { messages } from "../messages.ts";
import { reposWeb } from "../web-plugin.ts";
import styles from "./repos.module.css";
import { hideCss, isCodingProjectRow } from "./repos.ts";

/** Whether the Repositories section stands open, kept per person and device, per rail root; open until folded. */
const Open = reposWeb.pageSlot<boolean>("section-open", {
	initial: true,
	stored: { version: 1, schema: bool() },
});

/** The section; nothing where there are no coding projects right below the root. */
export function ReposSection({ root, model }: { readonly root: WorkspaceId; readonly model: RailModel }) {
	const { t } = useMessages(messages);
	const label = useId();
	const [open, setOpen] = usePageSlot(Open, root);
	const level = model.source.useLevel(root, model.rootPath);
	// The coding projects right below the root, in the rail's own order; the same objects while the level is unchanged.
	const rows = useMemo<readonly RailRow[]>(
		() => (level.kind === "ready" ? model.level(level.value).places.filter(isCodingProjectRow) : []),
		[level, model],
	);
	if (level.kind === "loading" || level.kind === "unavailable") return null;
	if (level.kind === "ready" && rows.length === 0) return null;
	return (
		<SideNavigation.Root aria-labelledby={label} data-repos-section={open ? "open" : "folded"}>
			{level.kind === "ready" ? <HiddenInTree rows={rows} /> : null}
			{/* The fold line and the rows share one list, as the Automations section does: the coding rail's rows gap
			 * (`styles.rows`: 0), so the line sits flush with the first row and the whole section keeps the rail's
			 * rhythm. A separate list per part would take `SideNavigation.Root`'s own gap between them — the gap this
			 * section used to show. */}
			<SideNavigation.List className={styles.rows}>
				<SideNavigation.Item>
					<FoldLine
						count={`${rows.length}`}
						labelId={label}
						onToggle={setOpen}
						open={open}
						title={t("repositories")}
						toggleLabel={open ? t("collapse") : t("expand")}
					/>
				</SideNavigation.Item>
				{level.kind === "ready" && open
					? rows.map((row) => <RepoRow key={row.workspace} model={model} row={row} />)
					: null}
			</SideNavigation.List>
			{level.kind === "failed" ? <ErrorLine text={level.error} /> : null}
		</SideNavigation.Root>
	);
}

/**
 * The section's one line, a quiet fold control over its whole width, as the coding rail's Archive and the Automations
 * section are: a folder icon, the label in the rows' own weight, the count, and a caret (› folded, ⌄ open) at its end.
 * The whole line toggles the fold; it keeps `aria-expanded` and names the action it does.
 */
function FoldLine({
	title,
	count,
	open,
	onToggle,
	labelId,
	toggleLabel,
}: {
	readonly title: string;
	readonly count: string;
	readonly open: boolean;
	readonly onToggle: (open: boolean) => void;
	readonly labelId: string;
	readonly toggleLabel: string;
}) {
	return (
		<Button
			aria-expanded={open}
			aria-label={toggleLabel}
			className={styles.fold}
			hierarchy="tertiary"
			onClick={() => onToggle(!open)}
			type="button"
		>
			<span className={styles.lead}>
				<FolderIcon />
			</span>
			<span className={styles.name} id={labelId}>
				{title}
			</span>
			<span className={styles.foldEnd}>
				<span className={styles.count}>{count}</span>
				<span aria-hidden className={styles.chevron}>
					<KeyboardArrowDownIcon />
				</span>
			</span>
		</Button>
	);
}

/**
 * Leaves the coding projects listed here out of the tree below, as the Projects section does with its sessions. The
 * sidebar offers plugins no way to say so, so this hides those rows by the ids the tree marks them with; if a later Pi
 * Roam changes the marks, a project shows in both places again and nothing else breaks. Cleaned up on unmount.
 */
function HiddenInTree({ rows }: { readonly rows: readonly RailRow[] }) {
	const css = useMemo(() => hideCss(rows.map((row) => row.workspace)), [rows]);
	useLayoutEffect(() => {
		if (css === "") return;
		// The page's content policy takes no style element.
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(css);
		document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
		return () => {
			document.adoptedStyleSheets = document.adoptedStyleSheets.filter((each) => each !== sheet);
		};
	}, [css]);
	return null;
}

/** One coding project: the sidebar's own row (its link, its status, its menu). */
const RepoRow = memo(function RepoRow({ row, model }: { readonly row: RailRow; readonly model: RailModel }) {
	return (
		<SideNavigation.Item data-repos-row={row.workspace}>
			<RailRowView model={model} row={row} />
		</SideNavigation.Item>
	);
});
