import { isDeepStrictEqual } from "node:util";

export function assertLockObject(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Expected an object for ${label}`);
	return value as Record<string, unknown>;
}

export function parseBunLock(text: string, purpose: string) {
	const { packages, workspaces, ...config } = assertLockObject(Bun.JSONC.parse(text), `${purpose} lock`);
	if (config.lockfileVersion !== 2 || config.configVersion !== 1)
		throw new Error(`Unsupported Bun lock format for ${purpose}`);
	const rows = assertLockObject(packages, "lock packages");
	const workspaceRows = assertLockObject(workspaces, "lock workspaces");
	return { rows, config, workspaces: workspaceRows, root: assertLockObject(workspaceRows[""], "root lock workspace") };
}

/** Bun hoisted v2 lock keys are package paths; a scoped name counts as one package. */
function parent(path: string) {
	const parts = path.split("/");
	parts.length -= parts.at(-2)?.startsWith("@") ? 2 : 1;
	return parts.join("/");
}

export function lookupLockPackage(rows: Record<string, unknown>, scope: string, name: string): string | undefined {
	for (;;) {
		const candidate = scope ? `${scope}/${name}` : name;
		if (Object.hasOwn(rows, candidate)) return candidate;
		if (!scope) return;
		scope = parent(scope);
	}
}

/** Compare resolved rows, not their physical hoisting, for a bounded set of roots. */
export function compareLockClosure(before: Record<string, unknown>, after: Record<string, unknown>, purpose: string) {
	const seen = new Set<string>();
	const changed = (a: string | undefined, b: string | undefined, required: boolean): boolean => {
		if (!a && !b) {
			if (required) throw new Error(`A required ${purpose} dependency did not resolve in either lock`);
			return false;
		}
		if (!a || !b) return true;
		const pair = JSON.stringify([a, b]);
		if (seen.has(pair)) return false;
		seen.add(pair);
		const row = before[a];
		const other = after[b];
		if (!Array.isArray(row) || !Array.isArray(other) || typeof row[0] !== "string" || typeof other[0] !== "string") {
			throw new Error(`Unrecognised ${purpose} dependency row: ${a} / ${b}`);
		}
		if (!isDeepStrictEqual(row, other)) return true;
		const metadata = assertLockObject(row[2], `lock metadata for ${a}`);
		const optional =
			metadata.optionalDependencies === undefined
				? {}
				: assertLockObject(metadata.optionalDependencies, `optionalDependencies for ${a}`);
		for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
			if (metadata[field] === undefined) continue;
			for (const [name, range] of Object.entries(assertLockObject(metadata[field], `${field} for ${a}`))) {
				if (!/^(?:@[\w.-]+\/)?[\w.-]+$/u.test(name) || typeof range !== "string")
					throw new Error(`Unrecognised ${purpose} dependency in ${a}: ${name}`);
				if (
					changed(
						lookupLockPackage(before, a, name),
						lookupLockPackage(after, b, name),
						field === "dependencies" && !Object.hasOwn(optional, name),
					)
				)
					return true;
			}
		}
		return false;
	};
	return changed;
}
