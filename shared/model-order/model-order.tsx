import { Chip, IconButton } from "@earendil-works/elanor-react";
import { ExpandLessIcon, ExpandMoreIcon } from "@earendil-works/pi-roam/v1/web";
import { type KeyboardEvent, type PointerEvent, useId, useRef, useState } from "react";
import styles from "./model-order.module.css";
import {
	dropIndexForPointer,
	type ModelOrderItem,
	modelOrderIds,
	moveModelId,
	moveModelIdTo,
	sameModelOrder,
} from "./model-order.ts";

export type { ModelOrderItem } from "./model-order.ts";

/** Every word the list shows, supplied translated by the consumer. */
export type ModelOrderLabels = {
	/** Accessible name for the list, e.g. "Model order, least to most powerful". */
	readonly listLabel: string;
	/** Chip on the first row, e.g. "Least powerful". Omit to leave the first row unmarked. */
	readonly leastPowerful?: string | undefined;
	/** Second chip on the first row when it is also the fallback, e.g. "Fallback". Omit to show one chip. */
	readonly fallback?: string | undefined;
	/** Chip on the last row, e.g. "Most powerful". Omit to leave the last row unmarked. */
	readonly mostPowerful?: string | undefined;
	/** Shown instead of the list when there are no items. */
	readonly empty: string;
	/** Accessible name for a row's drag handle, given the model's label. */
	readonly dragHandle: (label: string) => string;
	/** How dragging and the arrow keys work, read with the handle. */
	readonly dragInstructions?: string | undefined;
	/** Accessible name for a row's move-towards-least-powerful button. */
	readonly moveUp: (label: string) => string;
	/** Accessible name for a row's move-towards-most-powerful button. */
	readonly moveDown: (label: string) => string;
	/** Live-region announcement after a move: label, 1-based position and list size. */
	readonly moved: (label: string, position: number, total: number) => string;
};

type Props = {
	/** Models in rank order, least powerful first. Duplicate ids keep their first row. */
	readonly items: readonly ModelOrderItem[];
	/** The full ordered id list after a drag, keyboard move or button move. Not called for a no-op. */
	readonly onChange: (ids: string[]) => void;
	readonly labels: ModelOrderLabels;
	/** Controls stay visible but inert, and the list dims. */
	readonly disabled?: boolean | undefined;
	/** No drag handles or move buttons: the order is shown, not edited. */
	readonly readOnly?: boolean | undefined;
};

type Drag = { readonly id: string; readonly from: number; readonly over: number; readonly midpoints: number[] };

/**
 * Rank models least to most powerful. The first row is marked least powerful
 * (and fallback, when labelled) because that is the model a router can fall
 * back to. Reorder by dragging a row's handle, by focusing the handle and
 * pressing ArrowUp/ArrowDown/Home/End, or with the move buttons; every move
 * is announced in a polite live region and reported through `onChange`.
 * The consumer owns persistence and permissions: this only edits a draft
 * order it is handed, in the host's semantic tokens, so it follows the
 * pane's light or dark scheme and narrow widths.
 */
export function ModelOrder({ items, onChange, labels, disabled = false, readOnly = false }: Props) {
	const ids = modelOrderIds(items);
	const byId = new Map<string, (typeof items)[number]>();
	for (const item of items) if (!byId.has(item.id)) byId.set(item.id, item);
	const rows = ids.map((id) => byId.get(id)!);
	const [drag, setDrag] = useState<Drag | undefined>(undefined);
	const [announcement, setAnnouncement] = useState<{ text: string; seq: number }>({ text: "", seq: 0 });
	const rowRefs = useRef(new Map<string, HTMLLIElement>());
	const instructionsId = useId();
	const editable = !disabled && !readOnly && rows.length > 1;

	function commit(next: readonly string[], movedId: string) {
		if (sameModelOrder(next, ids)) return;
		onChange([...next]);
		const item = byId.get(movedId);
		if (item) {
			setAnnouncement((prev) => ({
				text: labels.moved(item.label, next.indexOf(movedId) + 1, next.length),
				seq: prev.seq + 1,
			}));
		}
	}

	function onHandleKeyDown(event: KeyboardEvent<HTMLButtonElement>, id: string) {
		if (!editable) return;
		const delta = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
		if (delta !== 0) {
			event.preventDefault();
			commit(moveModelId(ids, id, delta), id);
		} else if (event.key === "Home" || event.key === "End") {
			event.preventDefault();
			commit(moveModelIdTo(ids, id, event.key === "Home" ? 0 : ids.length - 1), id);
		} else if (event.key === "Escape" && drag) {
			event.preventDefault();
			setDrag(undefined);
		}
	}

	function onHandlePointerDown(event: PointerEvent<HTMLButtonElement>, id: string, index: number) {
		if (!editable || event.button !== 0) return;
		const midpoints = ids.map((rowId) => {
			const rect = rowRefs.current.get(rowId)?.getBoundingClientRect();
			return rect ? rect.top + rect.height / 2 : Number.POSITIVE_INFINITY;
		});
		event.currentTarget.setPointerCapture(event.pointerId);
		setDrag({ id, from: index, over: index, midpoints });
	}

	function onHandlePointerMove(event: PointerEvent<HTMLButtonElement>) {
		if (!drag) return;
		const over = dropIndexForPointer(drag.midpoints, event.clientY);
		if (over !== drag.over) setDrag({ ...drag, over });
	}

	function onHandlePointerUp() {
		if (!drag) return;
		const { id, from, over } = drag;
		setDrag(undefined);
		// `over` is an insertion index (midpoints passed); convert to final index.
		commit(moveModelIdTo(ids, id, over > from ? over - 1 : over), id);
	}

	if (rows.length === 0) {
		return (
			<div className={styles.container}>
				<div className={styles.empty}>{labels.empty}</div>
			</div>
		);
	}

	return (
		<div className={styles.container} data-disabled={disabled || undefined} data-readonly={readOnly || undefined}>
			{labels.dragInstructions && !readOnly ? (
				<span id={instructionsId} className={styles.visuallyHidden}>
					{labels.dragInstructions}
				</span>
			) : null}
			<ol aria-label={labels.listLabel} className={styles.list}>
				{rows.map((item, index) => {
					const hints = [item.provider, item.priceHint, item.capabilityHint].filter(
						(hint): hint is string => typeof hint === "string" && hint.length > 0,
					);
					return (
						<li
							key={item.id}
							ref={(node) => {
								if (node) rowRefs.current.set(item.id, node);
								else rowRefs.current.delete(item.id);
							}}
							className={styles.row}
							data-first={index === 0 || undefined}
							data-dragging={drag?.id === item.id || undefined}
							data-drop-target={
								(drag !== undefined &&
									(drag.over === index || (drag.over === rows.length && index === rows.length - 1)) &&
									drag.from !== index) ||
								undefined
							}
							data-model-order-id={item.id}
						>
							<span aria-hidden="true" className={styles.rank}>
								{index + 1}
							</span>
							{readOnly ? null : (
								<button
									type="button"
									className={styles.handle}
									aria-label={labels.dragHandle(item.label)}
									aria-describedby={labels.dragInstructions ? instructionsId : undefined}
									data-model-order-handle={item.id}
									disabled={!editable}
									onKeyDown={(event) => onHandleKeyDown(event, item.id)}
									onPointerDown={(event) => onHandlePointerDown(event, item.id, index)}
									onPointerMove={onHandlePointerMove}
									onPointerUp={onHandlePointerUp}
									onPointerCancel={() => setDrag(undefined)}
									onLostPointerCapture={() => setDrag(undefined)}
								>
									<span aria-hidden="true" className={styles.grip}>
										<i />
										<i />
										<i />
										<i />
										<i />
										<i />
									</span>
								</button>
							)}
							<span className={styles.main}>
								<span className={styles.labelLine}>
									<span className={styles.label}>{item.label}</span>
									{index === 0 && labels.leastPowerful ? (
										<Chip.Root variant="soft" density="compact">
											<Chip.Label>{labels.leastPowerful}</Chip.Label>
										</Chip.Root>
									) : null}
									{index === 0 && labels.fallback ? (
										<Chip.Root variant="soft" density="compact">
											<Chip.Label>{labels.fallback}</Chip.Label>
										</Chip.Root>
									) : null}
									{index === rows.length - 1 && rows.length > 1 && labels.mostPowerful ? (
										<Chip.Root variant="outline" density="compact">
											<Chip.Label>{labels.mostPowerful}</Chip.Label>
										</Chip.Root>
									) : null}
									{item.tierLabel ? (
										<Chip.Root variant="outline" density="compact">
											<Chip.Label>{item.tierLabel}</Chip.Label>
										</Chip.Root>
									) : null}
									{item.badge ? (
										<Chip.Root variant="outline" density="compact">
											<Chip.Label>{item.badge}</Chip.Label>
										</Chip.Root>
									) : null}
								</span>
								{hints.length > 0 ? (
									<span className={styles.hints}>
										{hints.map((hint) => (
											<span key={hint} className={styles.hint}>
												{hint}
											</span>
										))}
									</span>
								) : null}
							</span>
							{readOnly ? null : (
								<span className={styles.controls}>
									<IconButton
										type="button"
										aria-label={labels.moveUp(item.label)}
										title={labels.moveUp(item.label)}
										data-model-order-up={item.id}
										density="compact"
										hierarchy="tertiary"
										disabled={!editable || index === 0}
										onClick={() => commit(moveModelId(ids, item.id, -1), item.id)}
									>
										<ExpandLessIcon />
									</IconButton>
									<IconButton
										type="button"
										aria-label={labels.moveDown(item.label)}
										title={labels.moveDown(item.label)}
										data-model-order-down={item.id}
										density="compact"
										hierarchy="tertiary"
										disabled={!editable || index === rows.length - 1}
										onClick={() => commit(moveModelId(ids, item.id, 1), item.id)}
									>
										<ExpandMoreIcon />
									</IconButton>
								</span>
							)}
						</li>
					);
				})}
			</ol>
			<output aria-live="polite" aria-atomic="true" className={styles.visuallyHidden}>
				{announcement.text}
				{announcement.seq % 2 === 1 ? " " : ""}
			</output>
		</div>
	);
}
