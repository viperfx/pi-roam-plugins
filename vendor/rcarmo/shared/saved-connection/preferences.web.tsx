import { Button, Stack, Text } from "@earendil-works/elanor-react";
import {
	type Context,
	type ThingId,
	type ThingListRow,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	CheckRow,
	ErrorLine,
	RowHeading,
	RowList,
	RowNote,
	useAction,
	useLocate,
	usePageView,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import { MeModalRoute } from "@earendil-works/pi-roam/v1/web/chrome";
import { openModalRoute } from "@earendil-works/pi-roam/v1/web/kit";
import type { PreferenceSectionProps } from "@earendil-works/pi-roam/v1/web/preferences";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { LoadingStatus } from "../loading-status/loading-status.tsx";
import { TargetPicker } from "../target-picker/target-picker.tsx";
import { type ConnectionMatch, connectionPreferenceLabels } from "./preferences.ts";

type Kind = NonNullable<NonNullable<Parameters<typeof useThings>[1]>["kind"]>;
type Labels = Record<keyof typeof connectionPreferenceLabels, string>;
type Scope = { scope: WorkspaceId; home: WorkspaceId; thing: ThingId };
type Option = Scope & { label: string; value: string };
const pieceFor = ({ scope, home, thing }: Scope) => ["connection", scope, home, thing];
const optionFor = (scope: WorkspaceId, row: ThingListRow, place: string): Option => ({
	scope,
	home: row.from ?? scope,
	thing: row.thing,
	label: `${row.name} · ${place}`,
	value: row.thing,
});
const available = (row: ThingListRow) => row.available && row.letIn && !row.hidden && row.blocked === null;

function locatedConnection(location: ReturnType<typeof useLocate>, kind: Kind) {
	return location.kind === "ready" &&
		(location.placement === "here" || location.placement === "above") &&
		location.row.kind === kind.name &&
		available(location.row)
		? location.row
		: undefined;
}

export function localizeConnectionLabels(t: (key: keyof Labels) => string): Labels {
	return Object.fromEntries(
		(Object.keys(connectionPreferenceLabels) as (keyof Labels)[]).map((key) => [key, t(key)]),
	) as Labels;
}

export function ConnectionPreferencesAction({
	section,
	kind,
	workspace,
	thing,
	label,
	disabled,
}: {
	section: string;
	kind: Kind;
	workspace: WorkspaceId;
	thing: ThingId;
	label: string;
	disabled: boolean;
}) {
	const location = useLocate({ kind: "thing", workspace, thing });
	const row = locatedConnection(location, kind);
	return (
		<div>
			<Button
				type="button"
				density="compact"
				hierarchy="secondary"
				disabled={disabled || !row}
				onClick={() => {
					if (row)
						openModalRoute(MeModalRoute, [
							section,
							...pieceFor({ scope: workspace, home: row.from ?? workspace, thing }),
						]);
				}}
			>
				{label}
			</Button>
		</div>
	);
}

/** Resolve a route hint through live placement and permission checks. Its IDs cannot grant access. */
export function ConnectionSelector({
	root,
	kind,
	piece,
	onPiece,
	labels,
	render,
}: PreferenceSectionProps & {
	root: WorkspaceId;
	kind: Kind;
	labels: Labels;
	render: (target: Scope) => ReactNode;
}) {
	const page = usePageView();
	const path = page.kind === "app" || page.kind === "target" ? page.path : [];
	const active = path.at(-1)?.workspace ?? root;
	const admissibleScope = (raw: string | undefined) =>
		raw === root ? root : path.find((row) => row.workspace === raw)?.workspace;
	const scope = piece.length === 4 && piece[0] === "connection" ? admissibleScope(piece[1]) : undefined;
	const global = useThings(root, { kind });
	const current = useThings(active, { kind });
	const intended = useLocate(
		scope && piece[3] ? { kind: "thing", workspace: scope, thing: piece[3] as ThingId } : undefined,
	);
	const place = (workspace: WorkspaceId) =>
		workspace === root
			? labels.connectionThisPi
			: (path.find((row) => row.workspace === workspace)?.name ?? workspace);
	const options = new Map<string, Option>();
	const collect = (workspace: WorkspaceId, rows: readonly ThingListRow[]) => {
		for (const row of rows) {
			if (!available(row)) continue;
			const option = optionFor(workspace, row, place(row.from ?? workspace));
			if (!options.has(option.value)) options.set(option.value, option);
		}
	};
	if (current.kind === "ready") collect(active, current.rows);
	if (global.kind === "ready") collect(root, global.rows);
	const exact = locatedConnection(intended, kind);
	const selection =
		scope && exact && exact.thing === piece[3] && (exact.from ?? scope) === piece[2]
			? optionFor(scope, exact, place(exact.from ?? scope))
			: undefined;
	if (selection) options.set(selection.value, selection);
	const labelsInUse = new Map<string, number>();
	for (const { label } of options.values()) labelsInUse.set(label, 1 + (labelsInUse.get(label) ?? 0));
	const items = Array.from(options.values(), ({ label, value }) => ({
		label: labelsInUse.get(label) === 1 ? label : `${label} · ${value}`,
		value,
	})).sort((a, b) => a.label.localeCompare(b.label));
	return (
		<Stack gap="small">
			<RowHeading>{labels.connections}</RowHeading>
			{options.size > 0 && (
				<TargetPicker
					label={labels.connections}
					placeholder={labels.connectionChoose}
					items={items}
					value={selection?.value ?? null}
					onChange={(value) => {
						const target = options.get(value);
						if (target) onPiece(pieceFor(target), "replace");
					}}
				/>
			)}
			{selection ? (
				<ConnectionAtHome
					key={JSON.stringify(pieceFor(selection))}
					target={selection}
					kind={kind}
					labels={labels}
					render={render}
				/>
			) : scope && intended.kind === "loading" ? (
				<LoadingStatus label={labels.connections} />
			) : piece.length ? (
				<RowNote>{labels.connectionUnavailable}</RowNote>
			) : options.size === 0 && (global.kind === "loading" || current.kind === "loading") ? (
				<LoadingStatus label={labels.connections} />
			) : options.size === 0 ? (
				<RowNote>{labels.connectionNone}</RowNote>
			) : null}
		</Stack>
	);
}

function ConnectionAtHome({
	target,
	kind,
	labels,
	render,
}: {
	target: Scope;
	kind: Kind;
	labels: Labels;
	render: (target: Scope) => ReactNode;
}) {
	const home = useLocate({ kind: "thing", workspace: target.home, thing: target.thing });
	if (home.kind === "loading") return <LoadingStatus label={labels.connections} />;
	const row = locatedConnection(home, kind);
	if (row?.thing !== target.thing || row.from !== null || !row.ticks.includes("edit"))
		return <RowNote>{labels.connectionNeedsEdit}</RowNote>;
	return <>{render(target)}</>;
}

export function SavedConnectionControls({
	baseUrl,
	stamp,
	skipVerification,
	credentialConfigured,
	scope,
	labels,
	testLabel,
	save,
	probe,
}: {
	baseUrl: string;
	stamp: ConnectionMatch["stamp"];
	skipVerification: boolean;
	credentialConfigured: boolean;
	scope: WorkspaceId;
	labels: Labels;
	testLabel: string;
	save(next: boolean, match: ConnectionMatch, ctx: Context): Promise<unknown>;
	probe(match: ConnectionMatch, ctx: Context): Promise<{ ok: boolean; text: string; note?: string }>;
}) {
	const action = useAction();
	const binding = JSON.stringify([baseUrl, stamp]);
	const pending = useRef<{ request: AbortController; test: boolean }>(null);
	const [reply, setReply] = useState<{ binding: string; text?: string; note?: string; error?: string }>();
	useLayoutEffect(() => {
		// A live edit retires both the displayed result and any late text for the previous binding.
		setReply((previous) => (previous?.binding === binding ? previous : undefined));
		return () => pending.current?.request.abort();
	}, [binding]);
	const result = reply?.binding === binding ? reply : undefined;
	const run = (
		test: boolean,
		task: (match: ConnectionMatch, ctx: Context) => Promise<{ ok: boolean; text: string; note?: string } | undefined>,
	) => {
		if (action.pending || pending.current) return;
		const request = new AbortController();
		pending.current = { request, test };
		setReply(undefined);
		void action
			.run((ctx) => task({ scope, stamp }, withAbortSignal(request.signal, ctx)))
			.then((result) => {
				if (pending.current?.request === request) pending.current = null;
				if (request.signal.aborted) return;
				if (result.kind === "failed") setReply({ binding, error: result.error });
				if (result.kind === "done" && result.value) {
					const { ok, text, note } = result.value;
					setReply(ok ? { binding, text, note } : { binding, error: text });
				}
			});
	};
	return (
		<Stack gap="small">
			<div style={{ overflowWrap: "anywhere" }}>
				<RowNote>{labels.connectionDestination}</RowNote>
				<Text>{baseUrl}</Text>
			</div>
			<RowNote>{labels.connectionSharedChanges}</RowNote>
			{baseUrl.startsWith("https://") && (
				<RowList>
					<CheckRow
						label={labels.connectionSkipVerification}
						description={labels.connectionLocalNetworks}
						checked={skipVerification}
						disabled={action.pending}
						onChange={(next) =>
							run(false, async (match, ctx) => {
								await save(next, match, ctx);
								return undefined;
							})
						}
					/>
				</RowList>
			)}
			{baseUrl.startsWith("http://") && <RowNote>{labels.connectionHttp}</RowNote>}
			<div>
				<Button
					type="button"
					hierarchy="secondary"
					density="compact"
					pending={action.pending && pending.current?.test === true}
					disabled={!credentialConfigured || action.pending}
					onClick={() => run(true, probe)}
				>
					{testLabel}
				</Button>
			</div>
			<ErrorLine text={result?.error} />
			{result?.text && <output style={{ overflowWrap: "anywhere" }}>{result.text}</output>}
			{result?.note && <RowNote>{result.note}</RowNote>}
		</Stack>
	);
}
