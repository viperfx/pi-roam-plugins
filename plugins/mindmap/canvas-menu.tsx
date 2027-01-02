import { ContextMenu, useMessages, usePopup } from "@earendil-works/pi-roam/v1/web";
import { type ReactElement, useLayoutEffect, useState } from "react";
import type { MindmapLayoutResult, PositionedMindmapNode } from "./layout.ts";
import { messages } from "./messages.ts";
import { describeNodeTitle } from "./mindmap-model.ts";

// A right click, keyboard context request or stationary release. Merely opening this menu
// never selects a card, commits an editor or performs a document mutation.
export function CanvasMenu({
	children,
	disabled,
	layout,
	edit,
	centre,
	fit,
}: {
	children: ReactElement;
	disabled: boolean;
	layout: MindmapLayoutResult;
	edit: (id: string) => void;
	centre: (node: PositionedMindmapNode) => void;
	fit: () => void;
}) {
	const popup = usePopup();
	const { t } = useMessages(messages);
	const [target, setTarget] = useState<{ layout: MindmapLayoutResult; node: PositionedMindmapNode | undefined }>();
	const current = target?.layout === layout && !disabled;
	const node = current ? target.node : undefined;
	useLayoutEffect(() => {
		if (popup.open && !current) popup.onOpenChange(false);
	}, [current, popup]);
	return (
		<ContextMenu.Root disabled={disabled} popup={popup}>
			<ContextMenu.Trigger
				render={children}
				onTouchStart={(e) => e.preventBaseUIHandler()}
				onContextMenu={(e) => {
					const el = e.target;
					if (
						disabled ||
						!(el instanceof Element) ||
						el.closest("input,textarea,select,button,a,[contenteditable],[data-canvas-gesture-ignore]")
					) {
						e.preventBaseUIHandler();
						return;
					}
					// Only the adapter knows whether touch ended in a hold, swipe, pinch or drag.
					if (e.nativeEvent instanceof PointerEvent && e.nativeEvent.pointerType === "touch") {
						e.preventBaseUIHandler();
						e.preventDefault();
						e.stopPropagation();
						return;
					}
					const id = el.closest<HTMLElement>("[data-node-id]")?.dataset.nodeId;
					setTarget({ layout, node: id ? layout.nodeById.get(id) : undefined });
				}}
			/>
			<ContextMenu.Portal>
				<ContextMenu.Positioner>
					<ContextMenu.Popup data-mindmap-context-menu="">
						{node && <ContextMenu.Item onClick={() => edit(node.id)}>{t("editNode")}</ContextMenu.Item>}
						{node && (
							<ContextMenu.Item onClick={() => centre(node)}>
								{t("focusSelected", describeNodeTitle(node.node))}
							</ContextMenu.Item>
						)}
						<ContextMenu.Item onClick={fit}>{t("zoomFit")}</ContextMenu.Item>
					</ContextMenu.Popup>
				</ContextMenu.Positioner>
			</ContextMenu.Portal>
		</ContextMenu.Root>
	);
}
