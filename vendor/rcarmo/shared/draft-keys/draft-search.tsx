import { IconButton, Search } from "@earendil-works/elanor-react";
import { CloseIcon } from "@earendil-works/pi-roam/v1/web";
import { type ComponentProps, useRef } from "react";
import { keepDraft } from "./draft-keys.ts";

// Pi 1.12 SearchField with a clear button clears even when another pane consumed Escape.
export function DraftSearch({
	clearLabel,
	onClear,
	clearDisabled,
	...props
}: Omit<ComponentProps<typeof Search>, "ref" | "onKeyDown" | "endAdornment"> & {
	clearLabel: string;
	onClear: (() => void) | undefined;
	clearDisabled?: boolean;
}) {
	const input = useRef<HTMLInputElement>(null);
	const clear = () => {
		if (clearDisabled || !onClear) return;
		onClear();
		input.current?.focus();
	};
	return (
		<Search
			{...props}
			ref={input}
			endAdornment={
				onClear ? (
					<IconButton
						aria-label={clearLabel}
						title={clearLabel}
						type="button"
						density="compact"
						hierarchy="tertiary"
						disabled={clearDisabled}
						onClick={clear}
					>
						<CloseIcon />
					</IconButton>
				) : undefined
			}
			onKeyDown={(event) => {
				if (event.key !== "Escape" || !onClear || keepDraft(event.nativeEvent)) return;
				event.preventDefault();
				event.stopPropagation();
				clear();
			}}
		/>
	);
}
