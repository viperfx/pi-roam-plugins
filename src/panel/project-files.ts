// What the project's list shows, read live: the folder the project works in (a scratch folder's own files; any other
// folder as one row, since a repository's files would bury the rest), the files added to it, and the session's things.

import type { SessionId } from "@earendil-works/pi-roam/v1";
import { type FileEntry, Files, FolderListing } from "@earendil-works/pi-roam/v1/files";
import { useAction, useHeld, useRegistry, useScreenId, useSelection } from "@earendil-works/pi-roam/v1/web";
import { ThingPages } from "@earendil-works/pi-roam/v1/web/kit";
import { useConversationLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { useCallback, useEffect, useMemo, useState } from "react";
import { type Pin, type ProjectFile, SessionItems } from "../../contract.ts";
import { fileKey, fileName, type Item, sameFile, thingKey } from "../shared/items.ts";
import { useMachineFiles } from "./machine-files.tsx";

const HOME = ["home"] as const;
const LISTING = ["entries", "status"] as const;

/** What a machine said an added path is. */
type Read = FileEntry | "missing";

/** The project's items, and what acts on its machine; `runs` changes as threads start and stop, which reads again. */
export function useProjectFiles(session: SessionId, files: readonly ProjectFile[], pins: readonly Pin[], runs: string) {
	const location = useConversationLocation(session, undefined);
	const where = location.kind === "ready" ? (location.chosen ?? undefined) : undefined;
	const machineHold = useHeld(Files, where && { workspace: session, machine: where.machine }, HOME);
	const machine = machineHold.kind === "ready" ? machineHold.held : undefined;
	const home = machine?.data.home;
	// Only a folder made for this session lists its own files.
	const scratch = where !== undefined && home?.kind === "found" && isInside(where.folder, home.scratch);
	const screen = useScreenId();
	const listingHold = useHeld(
		FolderListing,
		where !== undefined && scratch
			? { workspace: session, machine: where.machine, path: where.folder, folders: false, hidden: false, screen }
			: undefined,
		LISTING,
	);
	const listing = listingHold.kind === "ready" ? listingHold.held : undefined;
	const things = useSelection(SessionItems, { workspace: session });
	const pages = useRegistry(ThingPages);

	// The added and pinned paths on the project's machine, each asked for once per read.
	const added = useMemo(() => {
		const pinned = pins.flatMap((pin) => (pin.kind === "file" ? [pin.file] : []));
		return [...files, ...pinned.filter((pin) => !files.some((file) => sameFile(file, pin)))];
	}, [files, pins]);
	const [reads, setReads] = useState<ReadonlyMap<string, Read>>(new Map());
	const [turn, setTurn] = useState(0);
	const { overlap } = useAction(machine);
	const machines = useMemo(() => added.map((file) => file.machine), [added]);
	const own = where?.machine;
	const [byMachine, holders] = useMachineFiles(session, own === undefined ? machines : [own, ...machines]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new turn or a thread's run is what asks for a new read.
	useEffect(() => {
		let current = true;
		const paths = [...added];
		if (where !== undefined && !scratch) paths.push({ machine: where.machine, path: where.folder });
		void overlap((ctx) =>
			Promise.all(
				paths.map(async (file): Promise<readonly [string, Read][]> => {
					const on = byMachine.get(file.machine);
					// A machine out of reach says nothing about its files.
					if (on === undefined) return [];
					try {
						return [[fileKey(file), await on.info(file.path, ctx)]];
					} catch {
						return [[fileKey(file), "missing"]];
					}
				}),
			),
		).then((result) => {
			if (current && result.kind === "done") setReads(new Map(result.value.flat()));
		});
		return () => {
			current = false;
		};
	}, [byMachine, overlap, where?.machine, where?.folder, scratch, added, turn, runs]);
	useEffect(() => {
		if (listing !== undefined && (turn > 0 || runs !== "")) void overlap((ctx) => listing.plain.refresh({}, ctx));
	}, [listing, overlap, turn, runs]);

	const items = useMemo((): readonly Item[] => {
		const all: Item[] = [];
		if (where !== undefined && home !== undefined && !scratch)
			all.push(itemOf({ machine: where.machine, path: where.folder }, reads, false, true));
		for (const file of added)
			all.push(
				itemOf(
					file,
					reads,
					files.some((one) => sameFile(one, file)),
				),
			);
		if (where !== undefined)
			for (const entry of listing?.data.entries.rows ?? []) {
				const file = { machine: where.machine, path: entry.path };
				all.push(itemOf(file, new Map([[fileKey(file), entry]]), false));
			}
		if (things.kind === "ready")
			for (const row of things.rows) {
				const page = pages?.get(row.kind)?.value;
				if (page === undefined || page.views.length === 0 || page.configuration === true) continue;
				// Every row of this Selection is a thing: its kind has a thing's page.
				const thing = row.row as Extract<Item, { kind: "thing" }>["thing"];
				all.push({
					key: thingKey(thing),
					kind: "thing",
					name: row.name,
					thing,
					thingKind: row.kind,
					at: row.touchedAt,
					pin: { kind: "thing", thing, name: row.name.slice(0, 200) },
				});
			}
		return all;
	}, [where, home, scratch, added, files, reads, listing?.data.entries, things, pages]);
	const status = listing?.data.status;
	return {
		items,
		where,
		machine,
		byMachine,
		holders,
		refresh: useCallback(() => setTurn((before) => before + 1), []),
		/** The folder lists more than the panel shows. */
		cut: status?.kind === "read" && status.count > (listing?.data.entries.rows.length ?? 0),
	};
}

/** An added file's row, as far as its machine has said what it is. */
function itemOf(file: ProjectFile, reads: ReadonlyMap<string, Read>, added: boolean, own?: true): Item {
	const key = fileKey(file);
	const read = reads.get(key);
	const known = read !== undefined && read !== "missing" ? read : undefined;
	return {
		key,
		name: fileName(file.path),
		file,
		added,
		pin: { kind: "file", file },
		kind:
			known !== undefined
				? known.kind === "directory"
					? "folder"
					: "file"
				: read === "missing"
					? "missing"
					: "unread",
		size: known?.size ?? 0,
		at: known?.modified,
		...(own === true ? { own } : {}),
	};
}

/** Whether `path` is below folder `folder` (none for the empty folder of a machine that made no scratch folder yet). */
function isInside(path: string, folder: string): boolean {
	return folder !== "" && (path.startsWith(`${folder}/`) || path.startsWith(`${folder}\\`));
}
