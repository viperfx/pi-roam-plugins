// Copied verbatim (with this note) from `viperfx.dreamwiki`'s `src/projects.ts` — a deliberate copy, not a shared
// import, so each plugin's per-plugin package build stays independent (no cross-plugin coupling). Keep the two in
// sync by hand if the resolution rule ever changes. `viperfx.board` uses it to route a delegated task to a
// per-project channel; `viperfx.dreamwiki` uses it to group a day's signals by project.
//
// Resolving a session to the active Roam project it belongs to, kept pure and unit-testable: the live workspace reads
// are injected (`WorkspaceTree`), so the walk itself has no dependency on the server, SQLite, or a context. The server
// wires `infoOf`/`piRoot` to real `Workspace.info` reads under its root principal (a session's id is its workspace's
// id, so a session resolves like any workspace).
//
// The rule, mirroring how the Grok journal is grouped by bot: a session's project is its nearest containing coding
// project (workspace kind `pi.coding.project`) ancestor; failing that, the nearest *named* ancestor workspace below
// the Pi root; failing that, `null` (the caller buckets it under `Other`). The session's own workspace is never its
// project (we start from its parent), so a scratch session living directly under Pi resolves to `null`.

/** The coding Project workspace kind. Not exported to plugins, so it is matched as a bare string (per the memory). */
export const CODING_PROJECT_KIND = "pi.coding.project";

/** The minimal facts about a workspace this resolver needs: its name, workspace kind, and its parent (`null` at top). */
export interface WorkspaceFacts {
	readonly name: string;
	readonly kind: string;
	readonly parent: string | null;
}

/** The injected live-tree reads: the Pi root workspace id, and a workspace's facts (`null` when it has no line). */
export interface WorkspaceTree {
	/** The Pi root workspace id (`Things.pi`): the top of every ancestry walk. */
	readonly piRoot: () => Promise<string>;
	/** Workspace `workspace`'s facts, or `null` when it is not (or no longer) a workspace. */
	readonly infoOf: (workspace: string) => Promise<WorkspaceFacts | null>;
}

/** A safety bound on the ancestry walk, so a cycle or an unexpectedly deep tree can never loop forever. */
const MAX_DEPTH = 64;

/**
 * The active Roam project of a single session, by walking its ancestry: the nearest `pi.coding.project` ancestor's
 * name, else the nearest named ancestor workspace below Pi, else `null`. The session's own workspace is skipped (we
 * start from its parent). `infoOf` reads are memoized in `cache` so sibling sessions share their ancestors' reads.
 */
async function projectOfSession(
	session: string,
	tree: WorkspaceTree,
	piRoot: string,
	cache: Map<string, WorkspaceFacts | null>,
): Promise<string | null> {
	const read = async (id: string): Promise<WorkspaceFacts | null> => {
		if (cache.has(id)) return cache.get(id) ?? null;
		const facts = await tree.infoOf(id);
		cache.set(id, facts);
		return facts;
	};

	const self = await read(session);
	// A session living directly under (or being) the Pi root has no containing project.
	let cursor = self?.parent ?? null;
	let nearestNamed: string | null = null;
	for (let depth = 0; cursor !== null && cursor !== piRoot && depth < MAX_DEPTH; depth += 1) {
		const facts = await read(cursor);
		if (!facts) break;
		if (facts.kind === CODING_PROJECT_KIND) return facts.name.trim() || null;
		if (nearestNamed === null && facts.name.trim() !== "") nearestNamed = facts.name.trim();
		cursor = facts.parent;
	}
	return nearestNamed;
}

/**
 * Resolves each distinct session id to its active Roam project name (or `null` for the `Other` bucket), as one map.
 * Walks every session's ancestry against the injected live tree, memoizing workspace reads across sessions so shared
 * ancestors are read once. Any session whose reads throw resolves to `null` rather than failing the whole run.
 */
export async function resolveSessionProjects(
	sessionIds: readonly string[],
	tree: WorkspaceTree,
): Promise<ReadonlyMap<string, string | null>> {
	const result = new Map<string, string | null>();
	if (sessionIds.length === 0) return result;
	const piRoot = await tree.piRoot();
	const cache = new Map<string, WorkspaceFacts | null>();
	for (const session of sessionIds) {
		try {
			result.set(session, await projectOfSession(session, tree, piRoot, cache));
		} catch {
			result.set(session, null);
		}
	}
	return result;
}

/**
 * The active Roam project name of a single session, or `null` when it resolves to none (a scratch/root session, or an
 * id whose reads throw). A thin fail-open wrapper over `resolveSessionProjects` for the board's delegate path, which
 * resolves exactly one session at a time.
 */
export async function resolveSessionProject(session: string, tree: WorkspaceTree): Promise<string | null> {
	const map = await resolveSessionProjects([session], tree);
	return map.get(session) ?? null;
}

/**
 * The WORKSPACE ID of the nearest `pi.coding.project` ancestor of a session, or `null` when it has none (a scratch or
 * root session, or an id whose reads throw). Unlike `resolveSessionProject` (which returns a project *name* for channel
 * routing), this returns the project workspace's id so a durable result document can be placed in the project itself,
 * where it accumulates as a project artifact. Fail-open and pure, mirroring the same ancestry walk.
 */
export async function resolveProjectWorkspace(session: string, tree: WorkspaceTree): Promise<string | null> {
	try {
		const piRoot = await tree.piRoot();
		const cache = new Map<string, WorkspaceFacts | null>();
		const read = async (id: string): Promise<WorkspaceFacts | null> => {
			if (cache.has(id)) return cache.get(id) ?? null;
			const facts = await tree.infoOf(id);
			cache.set(id, facts);
			return facts;
		};
		const self = await read(session);
		let cursor = self?.parent ?? null;
		for (let depth = 0; cursor !== null && cursor !== piRoot && depth < MAX_DEPTH; depth += 1) {
			const facts = await read(cursor);
			if (!facts) break;
			if (facts.kind === CODING_PROJECT_KIND) return cursor;
			cursor = facts.parent;
		}
		return null;
	} catch {
		return null;
	}
}
