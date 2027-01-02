import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** A form owns one disposable staged handle. A late reply cannot replace an edited or closed draft. */
export function useStagedCredential<T>() {
	const [value, setValue] = useState<T>();
	const current = useRef<{ ticket: number; drop?: () => void }>({ ticket: 0 });
	const dispose = useCallback(() => {
		const { ticket, drop } = current.current;
		current.current = { ticket: ticket + 1 };
		drop?.();
	}, []);
	useLayoutEffect(() => dispose, [dispose]);
	return {
		value,
		reset() {
			dispose();
			setValue(undefined);
		},
		begin: () => ++current.current.ticket,
		finish(ticket: number, staged: T, drop: () => void) {
			if (ticket !== current.current.ticket) {
				drop();
				return false;
			}
			current.current.drop = drop;
			setValue(staged);
			return true;
		},
	};
}
