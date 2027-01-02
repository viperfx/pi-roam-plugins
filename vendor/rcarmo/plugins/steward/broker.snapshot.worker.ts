import { setTimeout as sleep } from "node:timers/promises";
import { PluginError } from "@earendil-works/pi-roam/v1";

type Definition = { kind: "bound"; revision: string; definition: unknown } | { kind: "plain"; definition: unknown };
/** One bounded retry only for an observed newer bound revision, before dispatch. */
export async function authorizedSnapshot<A>(args: {
	read: () => Promise<Definition>;
	authorize: (value: Definition) => Promise<A>;
	check: () => void;
	signal?: AbortSignal;
	wait?: () => Promise<void>;
}): Promise<{ definition: Definition; auth: A }> {
	const check = () => {
		args.signal?.throwIfAborted();
		args.check();
	};
	const newer = (a: Definition, b: Definition) =>
		a.kind === "bound" && b.kind === "bound" && a.revision !== b.revision;
	let current = await args.read();
	for (let attempt = 0; attempt < 2; attempt++) {
		check();
		let auth: A;
		try {
			auth = await args.authorize(current);
		} catch (error) {
			if (
				attempt ||
				current.kind !== "bound" ||
				!(error instanceof PluginError) ||
				error.code !== "pi.providers.stale"
			)
				throw error;
			// The worker's held definition can lag the server's stale refusal.
			let next: Definition = current;
			for (let poll = 0; poll < 40 && !newer(current, next); poll++) {
				check();
				await (args.wait?.() ?? sleep(25, undefined, { signal: args.signal }));
				next = await args.read();
			}
			if (!newer(current, next)) throw error;
			current = next;
			continue;
		}
		const after = await args.read();
		check();
		if (JSON.stringify(current) === JSON.stringify(after)) return { definition: current, auth };
		if (attempt || !newer(current, after)) throw new Error("provider definition changed");
		current = after;
	}
	throw new Error("provider definition changed");
}
