import type { Context, Watchable } from "@earendil-works/pi-roam/v1";

/** Retire a stream on the first loss of a live standing, including a terminal watch with no listener call. */
export async function watchStanding(source: Watchable<boolean>, ctx: Context, ready: () => void, retire: () => void) {
	const watch = await source.watch(ctx);
	const finished = Promise.withResolvers<void>();
	let bound = false;
	let ended = false;
	const stop = () => {
		if (ended) return;
		ended = true;
		retire();
		finished.resolve();
	};
	const apply = (ok: boolean) => {
		if (ended) return;
		if (ok && !bound) {
			bound = true;
			ready();
		} else if (!ok && bound) stop();
	};
	try {
		watch.start(async (call) => {
			if (call.kind === "value" && !call.retired) apply(call.value);
			else stop();
		});
		apply(watch.value);
		await Promise.race([watch.closed, finished.promise]);
	} finally {
		stop();
		await watch.stop();
	}
}
