// Verbatim excerpts from Kurowire v0.16.1 (869974225e197ad592db5c8f6eea120a32da1650).
// MIT, Copyright (c) 2026 Aleksandr Pasevin. Full text: ../../kurowire-MIT.txt.
// Source: questions/form.tsx. Field bounds and key isolation are applied by the caller.

import styles from "../decision-form.module.css";

/** Whether the browser itself makes a field as tall as its words, and what its edges add to them. */
const GROWS = typeof CSS !== "undefined" && CSS.supports("field-sizing", "content");
const EDGES = 2;

/** A field for one's own words: Enter goes on, with Shift it begins a new line. */
function Words({
	label,
	placeholder,
	words,
	disabled,
	focus = false,
	onWrite,
	onEnter,
	onLeave,
}: {
	readonly label: string;
	readonly placeholder: string;
	readonly words: string;
	readonly disabled: boolean;
	/** Whether it takes the keys as it comes. */
	readonly focus?: boolean;
	readonly onWrite: (words: string) => void;
	readonly onEnter: () => void;
	readonly onLeave?: () => void;
}) {
	return (
		<textarea
			aria-label={label}
			className={styles.field}
			data-words={words === "" ? undefined : ""}
			disabled={disabled}
			onBlur={onLeave}
			onChange={({ target }) => onWrite(target.value)}
			onKeyDown={(event) => {
				if (
					event.key === "Enter" &&
					!(event.shiftKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing)
				) {
					event.preventDefault();
					onEnter();
				}
			}}
			placeholder={placeholder}
			ref={(field) => {
				if (field !== null && !GROWS) {
					// As tall as what is in it: only the conversation scrolls.
					field.style.blockSize = "auto";
					field.style.blockSize = `${field.scrollHeight + EDGES}px`;
				}
				if (focus && field !== null && document.activeElement !== field) {
					field.focus({ preventScroll: true });
				}
			}}
			rows={1}
			value={words}
		/>
	);
}

export { Words };
