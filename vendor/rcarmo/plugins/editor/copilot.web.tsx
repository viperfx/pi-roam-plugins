import { isolateHistory } from "@codemirror/commands";
import { type EditorState, type Extension, Prec, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, keymap, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { Button, Stack } from "@earendil-works/elanor-react";
import { BACKGROUND_CONTEXT, type WorkspaceId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { type Held, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import { getCM } from "@replit/codemirror-vim";
import { useMemo, useState } from "react";
import { EditorCopilotPreference, type EditorFileSnapshot } from "./contract.ts";
import { Copilot, canSuggest, type Suggestion } from "./copilot.ts";
import { messages } from "./messages.ts";

const READ = ["status", "notice"] as const;
type Client = Held<typeof Copilot>["plain"];
class Ghost extends WidgetType {
	readonly text: string;
	constructor(text: string) {
		super();
		this.text = text;
	}
	eq(other: Ghost) {
		return this.text === other.text;
	}
	get lineBreaks() {
		return this.text.split("\n").length - 1;
	}
	toDOM(view: EditorView) {
		const span = view.dom.ownerDocument.createElement("span");
		span.className = "cm-copilot";
		span.textContent = this.text;
		span.setAttribute("aria-hidden", "true");
		return span;
	}
}
// A CodeMirror End key can land after the retained CR. Render and accept
// before it so insertion never splits the CRLF pair.
function caret(state: EditorState) {
	const pos = state.selection.main.head;
	return pos && state.doc.sliceString(pos - 1, pos + 1) === "\r\n" ? pos - 1 : pos;
}
const show = StateEffect.define<Suggestion | null>();
const offer = StateField.define<Suggestion | null>({
	create: () => null,
	update(value, tr) {
		if (tr.docChanged || tr.selection || tr.reconfigured) return null;
		for (const effect of tr.effects) if (effect.is(show)) return effect.value;
		return value;
	},
	provide: (field) =>
		EditorView.decorations.compute([field], (state) => {
			const item = state.field(field);
			if (!item) return Decoration.none;
			const pos = caret(state);
			const text = item.text.slice(pos - item.from, item.text.length - (item.to - pos)).replace(/\r\n/g, "\n");
			return Decoration.set([Decoration.widget({ widget: new Ghost(text), side: 1 }).range(pos)]);
		}),
});
function eligible(view: EditorView) {
	const { selection, readOnly } = view.state;
	const vim = getCM(view)?.state.vim;
	return (
		view.hasFocus &&
		!view.composing &&
		!readOnly &&
		selection.ranges.length === 1 &&
		selection.main.empty &&
		(!vim || vim.insertMode)
	);
}
function inlineCopilot(client: Client, path: string, language: string, announce: string): Extension {
	const feedback = (item: Suggestion, event: "shown" | "accepted") => {
		void client.feedback({ id: item.id, event }, BACKGROUND_CONTEXT).catch(() => {});
	};
	const plugin = ViewPlugin.fromClass(
		class {
			timer: ReturnType<typeof setTimeout> | undefined;
			controller: AbortController | undefined;
			destroy() {
				clearTimeout(this.timer);
				this.controller?.abort();
			}
			update(update: ViewUpdate) {
				if (
					!(
						update.docChanged ||
						update.selectionSet ||
						update.focusChanged ||
						update.transactions.some((tr) => tr.reconfigured)
					)
				)
					return;
				this.destroy();
				const { view, state } = update;
				if (update.focusChanged && !view.hasFocus && state.field(offer))
					queueMicrotask(() => {
						if (view.plugin(plugin) && !view.hasFocus) view.dispatch({ effects: show.of(null) });
					});
				if (!update.transactions.some((tr) => tr.docChanged && tr.isUserEvent("input.type")) || !eligible(view))
					return;
				const cursor = caret(state);
				this.timer = setTimeout(async () => {
					const source = state.doc.toString();
					if (!eligible(view) || !canSuggest(path, source)) return;
					const controller = new AbortController();
					this.controller = controller;
					const tabSize = state.tabSize === 2 || state.tabSize === 8 ? state.tabSize : 4;
					const item = await client
						.suggest(
							{ source, cursor, language, tabSize },
							withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
						)
						.catch(() => null);
					if (
						!item ||
						controller.signal.aborted ||
						view.state.doc !== state.doc ||
						caret(view.state) !== cursor ||
						!eligible(view)
					)
						return;
					view.dispatch({ effects: [show.of(item), EditorView.announce.of(announce)] });
					feedback(item, "shown");
				}, 300);
			}
		},
	);
	return [
		offer,
		plugin,
		EditorView.theme({
			".cm-copilot": {
				color: "var(--semantic-color-text-secondary)",
				fontStyle: "italic",
				pointerEvents: "none",
				userSelect: "none",
				whiteSpace: "pre-wrap",
			},
		}),
		Prec.highest(
			keymap.of([
				{
					key: "Tab",
					run: (view) => {
						const item = view.state.field(offer);
						if (!item || !eligible(view)) return false;
						view.dispatch({
							changes: { from: item.from, to: item.to, insert: item.text },
							selection: { anchor: item.from + item.text.length - (item.to - caret(view.state)) },
							userEvent: "input.complete",
							annotations: isolateHistory.of("full"),
							scrollIntoView: true,
						});
						feedback(item, "accepted");
						return true;
					},
				},
				{
					key: "Escape",
					run: (view) => {
						view.plugin(plugin)?.destroy();
						if (!view.state.field(offer)) return false;
						view.dispatch({ effects: show.of(null) });
						// Vim must still see this Escape to leave Insert mode.
						return !getCM(view)?.state.vim;
					},
				},
			]),
		),
	];
}

export function useCopilot(
	file: EditorFileSnapshot | null,
	workspace: WorkspaceId | undefined,
	language: string | undefined,
	enabled: boolean,
) {
	const { t } = useMessages(messages);
	const [blocked, setBlocked] = useState(false);
	const [optedIn] = usePreference(EditorCopilotPreference);
	const [buffer] = useState(() => crypto.getRandomValues(new Uint32Array(4)).join("-"));
	const path = file?.path ?? "";
	const eligibleFile = useMemo(
		() => optedIn && file?.writable && canSuggest(path, file.content),
		[optedIn, file, path],
	);
	const hold = useHeld(
		Copilot,
		eligibleFile && enabled && workspace !== undefined && file
			? { workspace, machine: file.machine, path, buffer }
			: undefined,
		READ,
	);
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	const data = hold.kind === "ready" ? hold.held.data : undefined;
	const kind = data?.status.kind;
	const announce = t("copilotAvailable");
	const canRequest = kind === "idle" || kind === "starting" || kind === "ready" || kind === "inactive";
	const extension = useMemo(
		() => (client && canRequest ? inlineCopilot(client, path, language ?? "plaintext", announce) : []),
		[client, canRequest, path, language, announce],
	);
	if (!client || !data || !kind) return { extension, controls: null };
	const action = (action: Parameters<Client["control"]>[0]["action"]) =>
		void client.control({ action }, BACKGROUND_CONTEXT).catch(() => {});
	const buttons = {
		idle: ["start", "copilotStart"],
		starting: ["start", "copilotStart"],
		ready: ["signOut", "copilotReady"],
		signingOut: ["signOut", "copilotSigningOut"],
		signOutFailed: ["signOut", "copilotSignOutFailed"],
		login: ["signIn", "copilotLogin"],
		inactive: ["stop", "copilotInactive"],
		error: ["start", "copilotRetry"],
	} as const;
	return {
		extension,
		controls: (
			<Stack direction="row" wrap="wrap" align="center" gap="xSmall" data-editor-copilot="">
				{kind === "waiting" || kind === "device" ? (
					<>
						<span data-selectable="">{t("copilotCode", data.status.code ?? "")}</span>
						{kind === "device" ? (
							<>
								<Button
									density="compact"
									hierarchy="secondary"
									onClick={() => {
										// A user gesture opens the approved destination, never a server-supplied URL.
										const tab = window.open("about:blank", "_blank");
										setBlocked(!tab);
										if (!tab) return;
										tab.opener = null;
										tab.location.replace("https://github.com/login/device");
										action("confirm");
									}}
								>
									{t("copilotConfirm")}
								</Button>
								{blocked && <output>{t("copilotBlocked")}</output>}
							</>
						) : (
							<span>{t("copilotWaiting")}</span>
						)}
						<Button density="compact" hierarchy="tertiary" onClick={() => action("stop")}>
							{t("copilotStop")}
						</Button>
					</>
				) : (
					<Button
						density="compact"
						hierarchy="tertiary"
						pending={kind === "starting" || kind === "signingOut"}
						title={kind === "error" ? t("copilotFailed") : undefined}
						onClick={() => action(buttons[kind][0])}
					>
						{t(buttons[kind][1])}
					</Button>
				)}
				{data.notice && (
					<>
						<output>{data.notice}</output>
						<Button density="compact" hierarchy="tertiary" onClick={() => action("dismiss")}>
							{t("copilotDismiss")}
						</Button>
					</>
				)}
			</Stack>
		),
	};
}
