import { isDeepStrictEqual } from "node:util";
import { assertLockObject, compareLockClosure, lookupLockPackage, parseBunLock } from "./bun-lock-closure.ts";

const PI_ENV = "@earendil-works/pi-env";
const SDK = "@earendil-works/pi-roam";

function lock(text: string) {
	const { rows, config, workspaces, root } = parseBunLock(text, "Hydra");
	const hydra = assertLockObject(workspaces["plugins/hydra"], "Hydra workspace");
	const rootSDK = assertLockObject(root.devDependencies, "root devDependencies")[SDK];
	if (typeof rootSDK !== "string" || hydra.name !== "pi-roam-hydra")
		throw new Error("Missing Hydra workspace or root SDK pin");
	return { rows, config, hydra, rootSDK };
}

/** Compare the archive's hoisted pi-env and SDK plus the SDK closure exercised
 * by the smoke/connector. Compare resolved rows on both sides, not unrelated
 * lock entries or placement of an otherwise identical transitive package. */
export function hydraLockChanged(before: string, after: string): boolean {
	const old = lock(before);
	const next = lock(after);
	if (
		!isDeepStrictEqual(old.config, next.config) ||
		!isDeepStrictEqual(old.hydra, next.hydra) ||
		old.rootSDK !== next.rootSDK
	)
		return true;
	const changed = compareLockClosure(old.rows, next.rows, "Hydra");
	for (const name of [PI_ENV, SDK]) {
		// Packaging reads these exact hoisted locations, not an arbitrary nested copy.
		if (!Object.hasOwn(old.rows, name) || !Object.hasOwn(next.rows, name))
			throw new Error(`Missing hoisted ${name} in Hydra lock`);
		if (changed(name, name, true)) return true;
	}
	return changed(
		lookupLockPackage(old.rows, "pi-roam-hydra", SDK),
		lookupLockPackage(next.rows, "pi-roam-hydra", SDK),
		true,
	);
}
