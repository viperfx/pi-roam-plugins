// Keeps the shown pull requests' states fresh: asked for when the list shows and gets a new one, then every minute
// while the page is in front. The server asks GitHub at most once a minute for each.

import { useAction } from "@earendil-works/pi-roam/v1/web";
import { useEffect } from "react";
import type { Outputs } from "../../contract.ts";
import type { useProject } from "../shared/project-hold.ts";

const EVERY_MS = 60_000;

type Held = Extract<
	ReturnType<typeof useProject<readonly ["notes", "outputs", "pulls"]>>,
	{ readonly kind: "ready" }
>["held"];

export function usePullRefresh(held: Held | undefined, outputs: Outputs): void {
	const { overlap } = useAction(held);
	const read = held?.can.read;
	const pulls = Object.values(outputs)
		.flatMap((output) => output.pulls)
		.join();
	useEffect(() => {
		if (read === undefined || pulls === "") return;
		const refresh = () => {
			if (document.visibilityState === "visible") void overlap((ctx) => read.refreshPulls({}, ctx));
		};
		refresh();
		const timer = setInterval(refresh, EVERY_MS);
		document.addEventListener("visibilitychange", refresh);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", refresh);
		};
	}, [read, overlap, pulls]);
}
