import { Composer, type ComposerChip, type ComposerValue, IconButton, Tooltip } from "@earendil-works/elanor-react";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { usePaneShown } from "@earendil-works/pi-roam/v1/web/layout";
import { type ComposerButtonProps, WorkingMark } from "@earendil-works/pi-roam/v1/web/transcript";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { browserRecognition } from "./browser-recognition.ts";
import { Dictation, type DictationState } from "./dictation.ts";
import { messages } from "./messages.ts";
import styles from "./voice.module.css";

export function DictationButton({ where, insert, focus }: ComposerButtonProps) {
	// The new-session composer has no session/conversation binding yet.
	if (where.session === undefined || where.conversation === undefined) return null;
	return <BoundButton key={JSON.stringify([where.session, where.conversation])} insert={insert} focus={focus} />;
}

// The host's public icon set does not include a microphone. The button sizes and colours this glyph.
function MicIcon() {
	return (
		<svg
			aria-hidden="true"
			focusable="false"
			viewBox="0 0 20 20"
			width="20"
			height="20"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.5"
			strokeLinecap="round"
		>
			<rect x="7.5" y="2.5" width="5" height="9.5" rx="2.5" />
			<path d="M5 9.5v.5a5 5 0 0 0 10 0v-.5M10 15v2.5m-2.5 0h5" />
		</svg>
	);
}

const identity = (value: ComposerValue<ComposerChip>) => value;
const isActive = (state: DictationState) =>
	state === "starting" || state === "listening" || state === "processing" || state === "finishing";

function BoundButton({ insert, focus }: Pick<ComposerButtonProps, "insert" | "focus">) {
	const { t, locale } = useMessages(messages);
	const recognition = browserRecognition();
	const actions = Composer.useActions();
	const value = Composer.useValue(identity);
	const { disabled, readOnly } = Composer.useStatus();
	const shown = usePaneShown();
	const writable = shown && !disabled && !readOnly;
	const [state, setState] = useState<DictationState>("ready");
	const [hintOpen, setHintOpen] = useState(false);
	const hint = useId();
	const binding = useRef<{ readonly read: typeof actions.getValue; readonly insert: typeof insert } | undefined>(
		undefined,
	);
	const [dictation] = useState(
		() =>
			new Dictation<ComposerValue<ComposerChip>>({
				read: () => (!document.hidden ? binding.current?.read() : undefined),
				insert: (text) => binding.current?.insert(text),
				show: (next) => {
					setState(next);
					setHintOpen(next === "finishing" || !isActive(next));
				},
				watch: (signal, cancel) => {
					document.addEventListener(
						"visibilitychange",
						() => {
							if (document.hidden) cancel("hidden");
						},
						{ signal },
					);
					window.addEventListener("pagehide", () => cancel("hidden"), { signal });
					// Stop before a speech insert could commit or replace a pending input-method edit.
					document.addEventListener("compositionstart", () => cancel("draft-changed"), { capture: true, signal });
				},
			}),
	);
	useLayoutEffect(
		() => () => {
			binding.current = undefined;
			dictation.cancel("unmounted");
		},
		[dictation],
	);
	useLayoutEffect(() => {
		if (binding.current && binding.current.read !== actions.getValue) dictation.cancel("inactive");
		binding.current = writable ? { read: actions.getValue, insert } : undefined;
		if (!writable) dictation.cancel(shown ? "inactive" : "hidden");
	}, [actions, dictation, insert, shown, writable]);
	useLayoutEffect(() => dictation.observe(value), [dictation, value]);

	const supported = recognition.kind === "available";
	const pressed = isActive(state);
	const waiting = pressed && state !== "listening";
	const status = t(!supported ? recognition.kind : writable ? state : "unavailable");
	const description = supported && writable && state === "ready" ? `${status} ${t("privacy")}` : status;
	return (
		<>
			<Tooltip.Root open={shown && hintOpen} triggerId={`${hint}-trigger`} onOpenChange={setHintOpen}>
				<Tooltip.Trigger
					id={`${hint}-trigger`}
					closeOnClick={false}
					render={
						<IconButton
							aria-label={t("dictate")}
							aria-pressed={pressed}
							aria-disabled={!supported || !writable || undefined}
							aria-describedby={hint}
							hierarchy={pressed ? "secondary" : "tertiary"}
							semantic={pressed ? "information" : "neutral"}
							density="default"
							onClick={(event) => {
								if (dictation.active) dictation.stop();
								else if (recognition.kind === "available" && writable) {
									dictation.start(recognition.backend, locale ?? navigator.language, value);
									// Keyboard/AT activation returns to the editor's caret. A pointer press already keeps
									// the host's focus, including when a phone's keyboard is down.
									if (event.detail === 0 && dictation.active) focus();
								} else setHintOpen(true);
							}}
						/>
					}
				>
					<MicIcon />
					{waiting ? <WorkingMark className={styles.progress} working /> : null}
				</Tooltip.Trigger>
				<Tooltip.Portal>
					<Tooltip.Positioner side="top" align="end">
						<Tooltip.Popup className={styles.hint} role="tooltip">
							{description}
						</Tooltip.Popup>
					</Tooltip.Positioner>
				</Tooltip.Portal>
			</Tooltip.Root>
			<span className={styles.unseen} id={hint}>
				{description}
			</span>
			<output className={styles.unseen} aria-atomic="true">
				{state === "ready" ? "" : status}
			</output>
		</>
	);
}
