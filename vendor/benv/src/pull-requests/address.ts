// The address of a pull request in the one way it is kept: GitHub reads several as the same one. No server or page code.

import { type Outputs, PULLS_KEPT, type Watch, type Watched } from "../../contract.ts";

const ADDRESS = /^https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/pull\/[1-9][0-9]*$/;
/** As long as `PullUrl` allows. */
const LONGEST = 300;

/** `url` in small letters, its number without zeros before it; none for anything else. */
export function pullAddress(url: string): string | undefined {
	const small = url.toLowerCase();
	return small.length <= LONGEST && ADDRESS.test(small) ? small : undefined;
}

/** The pull requests among `urls`, each once. */
export function pullAddresses(urls: readonly string[]): readonly string[] {
	return [...new Set(urls.flatMap((url) => pullAddress(url) ?? []))];
}

/** Threads' outputs with each pull request once, also those an earlier version kept as they were written. */
export function outputsOnce(outputs: Outputs): Outputs {
	return Object.fromEntries(
		Object.entries(outputs).map(([thread, output]) => [
			thread,
			{ ...output, pulls: [...pullAddresses(output.pulls)] },
		]),
	);
}

/** The pull requests followed, each once: of one kept twice what either was told, and the first one's thread. */
export function watchedOnce(watch: Watch): Watch {
	const once: Record<string, Watched> = {};
	for (const [url, watched] of Object.entries(watch)) {
		const address = pullAddress(url);
		if (address === undefined) continue;
		const known = once[address];
		once[address] =
			known === undefined
				? watched
				: {
						conversation: known.conversation,
						failed: known.failed || watched.failed,
						conflict: known.conflict || watched.conflict,
						said: known.said > watched.said ? known.said : watched.said,
						wakes: Math.max(known.wakes, watched.wakes),
					};
	}
	return once;
}

/** At most as many as one call may add, the first and the last ones: a command's own is among them. */
export function fewPulls(urls: readonly string[]): string[] {
	return urls.length <= PULLS_KEPT ? [...urls] : [...urls.slice(0, PULLS_KEPT / 2), ...urls.slice(-PULLS_KEPT / 2)];
}
