// What the session's machines are called, followed for as long as the session's objects live, so that an agent's prompt
// can name a file's machine without asking the server before each request.

import { type Context, reportError, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Machines } from "@earendil-works/pi-roam/v1/environments";
import { hold } from "@earendil-works/pi-roam/v1/worker";

export function machineNames() {
	/** The names seen last: a machine that was removed keeps its own. */
	let names: ReadonlyMap<string, string> = new Map();
	const first = Promise.withResolvers<void>();
	return {
		/** Follows the machines of `workspace` until `context` ends. */
		follow(workspace: WorkspaceId, context: Context): void {
			hold(Machines, { workspace }, context)
				.machines.watch(context)
				.then((watch) => {
					const take = () => {
						names = new Map([...names, ...watch.value.rows.map(({ machine, name }) => [machine, name] as const)]);
					};
					take();
					watch.start(async () => take());
				})
				.catch((error: unknown) => {
					// Files are told of with their machine's id then.
					if (context.abortSignal?.aborted !== true) reportError("projects: reading the machines", error, context);
				})
				.finally(() => first.resolve());
		},
		/** Resolves once the names are there, or can't be had. */
		ready: (_context: Context): Promise<void> => first.promise,
		now: () => names,
	};
}
