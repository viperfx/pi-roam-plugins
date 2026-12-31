// Which artifacts may be drawn before the person opened them. A document's and a board's view only show what is in them.
// A widget is a page with scripts of its own, and what another plugin's kind does in its view isn't known here: of those
// only the icon shows until a press opens them.

import { idOf, type ThingId } from "@earendil-works/pi-roam/v1";
import { WidgetKind } from "@earendil-works/pi-roam/v1/html-widgets";

const PLAIN: ReadonlySet<string> = new Set(["pi.markdown-documents.document", "pi.canvas.board"]);

/** Whether an artifact of `kind` only shows what is in it, so that it may be drawn without having been opened. */
export const isPlain = (kind: string): boolean => PLAIN.has(kind);

/** Widget `thing` as an id of its kind. */
export function widgetOf(thing: ThingId) {
	return idOf(WidgetKind, { thing, kind: WidgetKind.name });
}
