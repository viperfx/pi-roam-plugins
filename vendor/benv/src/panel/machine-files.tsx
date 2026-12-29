// The files of every machine a project uses, held side by side: a project's files may lie on any machine its threads
// ran on. A hook can't hold a changing number of machines, so each has a component that draws nothing and hands what
// it holds up.

import type { Context, SessionId } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { type FileEntry, Files } from "@earendil-works/pi-roam/v1/files";
import { useHeld } from "@earendil-works/pi-roam/v1/web";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import type { ProjectFile } from "../../contract.ts";
import { MAX_BYTES } from "./thumbnail.tsx";

/** What one machine's files answer. */
export type MachineFiles = {
	readonly info: (path: string, ctx: Context) => Promise<FileEntry>;
	readonly url: (path: string, ctx: Context) => Promise<string>;
};

export type FilesByMachine = ReadonlyMap<MachineId, MachineFiles>;

/** The files of `machines`, each once it is held, and what holds them: draw it anywhere. */
export function useMachineFiles(
	session: SessionId,
	machines: readonly MachineId[],
): readonly [FilesByMachine, ReactNode] {
	const [held, setHeld] = useState<FilesByMachine>(new Map());
	const onHeld = useCallback(
		(machine: MachineId, files: MachineFiles | undefined) =>
			setHeld((before) => {
				const next = new Map(before);
				if (files === undefined) next.delete(machine);
				else next.set(machine, files);
				return next;
			}),
		[],
	);
	// One element per machine, whatever order they come in.
	const names = [...new Set(machines)].sort().join();
	const holders = useMemo(
		() =>
			names === ""
				? null
				: names
						.split(",")
						.map((machine) => (
							<Holder key={machine} machine={machine as MachineId} onHeld={onHeld} session={session} />
						)),
		[names, onHeld, session],
	);
	return [held, holders];
}

const NO_READ = [] as const;

function Holder({
	session,
	machine,
	onHeld,
}: {
	readonly session: SessionId;
	readonly machine: MachineId;
	readonly onHeld: (machine: MachineId, files: MachineFiles | undefined) => void;
}): null {
	const hold = useHeld(Files, { workspace: session, machine }, NO_READ);
	const files = hold.kind === "ready" ? hold.held.plain : undefined;
	useEffect(() => {
		if (files === undefined) return;
		onHeld(machine, {
			info: (path, ctx) => files.info({ path }, ctx),
			url: async (path, ctx) => (await files.download({ path }, ctx)).url,
		});
		return () => onHeld(machine, undefined);
	}, [files, machine, onHeld]);
	return null;
}

/** What `pictureUrl` rejects with for a picture its machine doesn't have. */
export class NoSuchFile extends Error {}

/** Where a picture's bytes are; rejects while its machine isn't held, for one it doesn't have and for one too big. */
export async function pictureUrl(held: FilesByMachine, { machine, path }: ProjectFile, ctx: Context): Promise<string> {
	const files = held.get(machine);
	if (files === undefined) throw new Error("projects: this machine's files can't be read now");
	const info = await files.info(path, ctx).catch(() => {
		throw new NoSuchFile(`projects: ${path} isn't there`);
	});
	if (info.size > MAX_BYTES) throw new Error("projects: too big for a thumbnail");
	return files.url(path, ctx);
}
