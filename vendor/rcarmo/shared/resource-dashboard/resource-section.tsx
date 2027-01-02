import {
	ChevronLeftIcon,
	ChevronRightIcon,
	ExpandMoreIcon,
	KeepIcon,
	KeepOffIcon,
	SearchField,
} from "@earendil-works/pi-roam/v1/web";
import { type ComponentProps, type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { DashboardAction } from "./dashboard-action.tsx";
import styles from "./resource-dashboard.module.css";
import type { ResourceSectionLayout } from "./view-layout.web.ts";

type Data = Readonly<Record<`data-${string}`, string>>;
export type ResourceSectionLabels = {
	readonly collapse: string;
	readonly expand: string;
	readonly previous: string;
	readonly next: string;
	readonly matchCount: (matches: string, total: string) => string;
	readonly loading: string;
};

export function ResourceSection<T>({
	title,
	labels,
	items,
	searchText,
	placeholder,
	clearLabel,
	empty,
	render,
	controls,
	total = items.length,
	loading = false,
	unavailable,
	pageSize = 12,
	stablePaging = false,
	onQueryChange,
	searchData,
	listData,
	layout,
	pinning,
}: {
	title: string;
	labels: ResourceSectionLabels;
	items: readonly T[];
	searchText: (item: T) => string;
	placeholder: string;
	clearLabel: string;
	empty: string;
	render: (item: T, pin: ReactNode) => ReactNode;
	controls?: (resetPage: () => void) => ReactNode;
	total?: number;
	loading?: boolean;
	unavailable?: string | undefined;
	pageSize?: number;
	/** Keep pager controls in place and focusable at page boundaries in anchored pickers. */
	stablePaging?: boolean;
	onQueryChange?: ((query: string) => void) | undefined;
	searchData?: Data;
	listData?: Data;
	layout?: ResourceSectionLayout | undefined;
	pinning?: { id: (item: T) => string; label: (item: T, pinned: boolean) => string };
}) {
	const id = useId();
	const [query, setQuery] = useState("");
	const [page, setPage] = useState(0);
	const [localCollapsed, setLocalCollapsed] = useState(false);
	const collapsed = layout?.collapsed ?? localCollapsed;
	const disclosure = useRef<HTMLButtonElement>(null);
	const pinButtons = useRef(new Map<string, HTMLButtonElement>());
	const interaction = useRef(0);
	const [focus, setFocus] = useState<{ key: string; trigger: HTMLElement; turn: number }>();
	const canPin = !!(layout && pinning);
	useLayoutEffect(() => {
		const doc = disclosure.current?.ownerDocument;
		if (!canPin || !doc) return;
		const changed = () => {
			interaction.current += 1;
		};
		const moved = (event: FocusEvent) => {
			// Removing a card can leave focus on the document. A later gesture or actual focus move wins.
			if (event.target !== doc.body && event.target !== doc.documentElement) changed();
		};
		const tabbed = (event: KeyboardEvent) => {
			if (event.key === "Tab") changed();
		};
		doc.addEventListener("focusin", moved, true);
		doc.addEventListener("pointerdown", changed, true);
		doc.addEventListener("keydown", tabbed, true);
		return () => {
			changed();
			doc.removeEventListener("focusin", moved, true);
			doc.removeEventListener("pointerdown", changed, true);
			doc.removeEventListener("keydown", tabbed, true);
		};
	}, [canPin]);
	useLayoutEffect(() => {
		if (!focus) return;
		const doc = focus.trigger.ownerDocument;
		if (
			focus.turn === interaction.current &&
			(doc.activeElement === focus.trigger || doc.activeElement === doc.body)
		) {
			(pinButtons.current.get(focus.key) ?? disclosure.current)?.focus();
		}
		setFocus(undefined);
	}, [focus]);
	const changePage = (next: number) => {
		interaction.current += 1;
		setPage(next);
	};

	const terms = query.trim().toLowerCase().split(/\s+/);
	const pins = new Set(layout?.pins);
	const pinned: T[] = [];
	const unpinned: T[] = [];
	for (const item of items) {
		const text = searchText(item).toLowerCase();
		if (terms.every((term) => text.includes(term))) {
			(pinning && pins.has(pinning.id(item)) ? pinned : unpinned).push(item);
		}
	}
	const matches = [...pinned, ...unpinned];
	const pages = Math.ceil(matches.length / pageSize);
	const current = Math.max(0, Math.min(page, pages - 1));
	const start = current * pageSize;
	const pinAction = (item: T) => {
		if (!layout || !pinning) return null;
		const key = pinning.id(item);
		const pinned = pins.has(key);
		return (
			<DashboardAction
				label={pinning.label(item, pinned)}
				disabled={layout.disabled}
				focusableWhenDisabled
				ref={(button) => {
					if (button) pinButtons.current.set(key, button);
					else pinButtons.current.delete(key);
				}}
				onClick={async (event) => {
					const trigger = event.currentTarget;
					const restore = trigger.ownerDocument.activeElement === trigger;
					const turn = interaction.current;
					if (!(await layout.togglePin(key)) || turn !== interaction.current) return;
					setPage(0);
					if (restore) setFocus({ key, trigger, turn });
				}}
			>
				{pinned ? <KeepOffIcon /> : <KeepIcon />}
			</DashboardAction>
		);
	};
	return (
		<section className={styles.section} data-stable-paging={stablePaging || undefined}>
			<div className={styles.filterRow}>
				<DashboardAction
					label={collapsed ? labels.expand : labels.collapse}
					aria-expanded={!collapsed}
					aria-controls={id}
					disabled={layout?.disabled ?? false}
					focusableWhenDisabled
					ref={disclosure}
					onClick={layout ? layout.toggleCollapsed : () => setLocalCollapsed(!collapsed)}
				>
					{collapsed ? <ChevronRightIcon /> : <ExpandMoreIcon />}
				</DashboardAction>
				<h3 className={styles.heading}>
					{title}{" "}
					<span className={styles.count} aria-live="polite">
						{loading
							? "…"
							: unavailable
								? "–"
								: matches.length === total
									? total
									: labels.matchCount(String(matches.length), String(total))}
					</span>
				</h3>
				{!collapsed && !unavailable ? (
					<>
						{controls?.(() => changePage(0))}
						<div className={styles.searchSlot}>
							<SearchField
								autoFocus={false}
								clearLabel={clearLabel}
								{...(searchData ? { data: searchData } : {})}
								onChange={(value) => {
									setQuery(value);
									onQueryChange?.(value);
									changePage(0);
								}}
								placeholder={placeholder}
								value={query}
							/>
						</div>
					</>
				) : null}
			</div>
			<div className={styles.sectionBody} id={id} hidden={collapsed}>
				{collapsed ? null : pages > 1 && !loading && !unavailable ? (
					<div className={styles.pager}>
						<DashboardAction
							label={labels.previous}
							focusableWhenDisabled={stablePaging}
							disabled={!current}
							onClick={() => changePage(current - 1)}
						>
							<ChevronLeftIcon />
						</DashboardAction>
						<span>
							{start + 1}–{Math.min(start + pageSize, matches.length)} / {matches.length}
						</span>
						<DashboardAction
							label={labels.next}
							focusableWhenDisabled={stablePaging}
							disabled={current === pages - 1}
							onClick={() => changePage(current + 1)}
						>
							<ChevronRightIcon />
						</DashboardAction>
					</div>
				) : null}
				{collapsed ? null : loading || unavailable || !matches.length ? (
					<p className={styles.empty}>{loading ? labels.loading : (unavailable ?? empty)}</p>
				) : (
					<ul className={styles.cards} {...listData}>
						{matches.slice(start, start + pageSize).map((item) => render(item, pinAction(item)))}
					</ul>
				)}
			</div>
		</section>
	);
}

export function ResourceCard({ className, ...props }: ComponentProps<"li">) {
	return <li {...props} className={className ? `${styles.card} ${className}` : styles.card} />;
}
