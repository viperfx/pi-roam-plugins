import {
	type AdmitSelf,
	type AnyKind,
	allow,
	arr,
	BACKGROUND_CONTEXT,
	type Ctx,
	constant,
	deny,
	type FollowObserver,
	type IdOf,
	type Implementation,
	type JsonValue,
	type KindName,
	Locate,
	type LocateAnswer,
	map,
	type PathRow,
	type PiRoamPrincipal,
	plugin,
	type Self,
	type Static,
	str,
	type ThingId,
	type ThingListRow,
	ThingsList,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import type { StandIn } from "./component.ts";

type Row = { thing: ThingId; kind: KindName; name: string; ticks: readonly string[] };
export type FixtureTree = {
	workspace: WorkspaceId;
	kind: KindName;
	name: string;
	things?: readonly Row[];
	children?: readonly FixtureTree[];
};
type TestSelf = Self<PiRoamPrincipal>;

export function standInValue<T extends JsonValue>(initial: T) {
	let value = initial;
	const observers = new Set<FollowObserver<unknown>>();
	return {
		get value() {
			return value;
		},
		set(next: T) {
			value = next;
			for (const o of observers)
				o.advance({ kind: "value", value, ops: [["r", value]], retired: false }, BACKGROUND_CONTEXT);
		},
		watch(self: TestSelf) {
			return self.follow<T>(async (observer) => {
				observers.add(observer);
				return {
					value,
					detach() {
						observers.delete(observer);
					},
				};
			});
		},
	};
}

// Things supplied by a test use real Chord admissions, so an open hold loses access too.
const Grants = plugin("test.services").local("grants", { version: 1, params: {}, members: { ticks: map(arr(str())) } });
export type FixtureRows = (workspace: WorkspaceId, thing: ThingId) => Row | undefined;

export function standIn<K extends AnyKind>(
	Kind: K,
	implementation: (params: {
		self: TestSelf;
		thing: IdOf<K>;
	}) => Omit<Implementation<K["contract"], Ctx<PiRoamPrincipal>>, "name">,
): StandIn {
	return {
		serve(host, rows) {
			const make = (
				{ workspace, thing }: { workspace: WorkspaceId; thing: IdOf<K> },
				_principal: PiRoamPrincipal,
				_grant: unknown,
				self: TestSelf,
			) => ({ name: constant(rows(workspace, thing)!.name), ...implementation({ self, thing }) });
			const admit = (
				{ workspace, thing }: { workspace: WorkspaceId; thing: ThingId },
				principal: PiRoamPrincipal,
				self: AdmitSelf,
			) => {
				return self.derive([self.get(Grants, {}).ticks], ([ticks]) => {
					const granted = ticks[thing] ?? [];
					return rows(workspace, thing)?.kind === Kind.name && granted.length > 0 && principal.kind === "person"
						? allow({ caller: { kind: "person", person: principal.person }, granted })
						: deny("This thing isn't visible");
				});
			};
			// A generic kind's contract loses the admission overload here. The factory above is checked against K.
			Reflect.apply(host.serve, host, [Kind.contract, make, { admit }]);
		},
	};
}

export function treeFixture(pi: WorkspaceId, tree?: FixtureTree) {
	const paths = new Map<WorkspaceId, Static<typeof PathRow>[]>();
	const rows = new Map<ThingId, Row & { home: WorkspaceId }>();
	const visit = (entry: FixtureTree, above: Static<typeof PathRow>[]) => {
		const { workspace, kind, name } = entry;
		const path = [...above, { workspace, kind, name, present: true, opensWith: null }];
		paths.set(workspace, path);
		for (const row of entry.things ?? []) rows.set(row.thing, { ...row, home: workspace });
		for (const child of entry.children ?? []) visit(child, path);
	};
	if (tree) {
		visit(tree, []);
		// Global settings read the real Pi ID from their Workspace hold before listing fixture Things.
		paths.set(pi, paths.get(tree.workspace)!);
	}
	const grants = standInValue(
		Object.fromEntries([...rows].map(([thing, row]) => [thing, [...row.ticks]])) as Record<string, string[]>,
	);
	function visible(workspace: WorkspaceId, all: Record<string, string[]>): Static<typeof ThingListRow>[] {
		const path = paths.get(workspace || pi) ?? [];
		return [...rows.values()].flatMap(({ thing, name, kind, home }) => {
			const ticks = all[thing] ?? [];
			const level = path.findIndex((place) => place.workspace === home);
			if (level === -1 || !ticks.length) return [];
			return [
				{
					thing,
					name,
					kind,
					ticks,
					implements: ids.kind(""),
					view: null,
					from: level === path.length - 1 ? null : home,
					level,
					hidden: false,
					available: true,
					letIn: true,
					fixed: false,
					kept: null,
					blocked: null,
					shares: false,
					places: true,
				},
			];
		});
	}
	const serve: StandIn[] = [];
	if (rows.size)
		serve.push({
			serve(host) {
				host.serve(Grants, (_params, self) => ({ ticks: grants.watch(self) }));
				const admit = () => constant(allow({}));
				host.serve(
					Locate,
					({ workspace, thing, under, person, group }, _principal, _grant, self) => ({
						located: self.derive([self.get(Grants, {}).ticks], ([ticks]): Static<typeof LocateAnswer> => {
							const path = paths.get(workspace);
							if (!path || person || group || (under && !path.some((place) => place.workspace === under)))
								return { kind: "denied" };
							if (!thing) return { kind: "ready", placement: "workspace", path, row: path.at(-1)! };
							const row = visible(workspace, ticks).find((row) => row.thing === thing);
							return row
								? { kind: "ready", placement: row.from === null ? "here" : "above", path, row }
								: { kind: "denied" };
						}),
					}),
					{ admit },
				);
				host.serve(
					ThingsList,
					({ workspace, kind, from }, _principal, _grant, self) => ({
						list: self.derive([self.get(Grants, {}).ticks], ([ticks]) => ({
							rows: visible(workspace, ticks).filter(
								(row) =>
									(!kind || kind === row.kind) && (!from || from === (row.from === null ? "here" : "above")),
							),
							moreAfter: false,
						})),
					}),
					{ admit },
				);
			},
		});
	return {
		serve,
		rows(workspace: WorkspaceId, thing: ThingId) {
			const row = rows.get(thing);
			return row && paths.get(workspace)?.some((place) => place.workspace === row.home) ? row : undefined;
		},
		setTicks(thing: ThingId, ticks: readonly string[]) {
			if (!rows.has(thing)) throw new Error(`Unknown fixture thing ${thing}`);
			grants.set({ ...grants.value, [thing]: [...ticks] });
		},
	};
}
