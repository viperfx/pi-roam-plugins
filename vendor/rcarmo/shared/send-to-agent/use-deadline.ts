import { useEffect, useReducer } from "react";

/** Rerender the sharing source at its next deadline, independently of display ticks. */
export function usePaneSendDeadline(deadline: number) {
	const [, invalidate] = useReducer((tick: number) => tick + 1, 0);
	useEffect(() => {
		if (!Number.isFinite(deadline)) return;
		let timer: ReturnType<typeof setTimeout>;
		const wake = () => {
			const remaining = deadline - Date.now();
			if (remaining > 0) timer = setTimeout(wake, Math.min(remaining, 0x7fff_ffff));
			else invalidate();
		};
		wake();
		return () => clearTimeout(timer);
	}, [deadline]);
}
