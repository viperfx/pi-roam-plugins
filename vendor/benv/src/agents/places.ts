// Where a project's threads may run: the machines a person ticked, and what keeps threads to them. No server or page
// code.

import type { Place } from "../../contract.ts";

/** A place as a spawn's `location` gives it. */
export function locationWords({ machine, folder }: { readonly machine: string; readonly folder: string }): string {
	return `location: { machine: "${machine}", folder: "${folder}" }`;
}

/** A machine as the orchestrator's prompt lists it: where threads start on it, and how many open ones it has. */
export function placeLine(place: Place, threads: number): string {
	const busy = threads === 0 ? "no open threads" : threads === 1 ? "1 open thread" : `${threads} open threads`;
	return `${place.name}: \`${locationWords(place)}\` (${busy})`;
}

/**
 * The machine a spawn's `asked` means, found as Pi's spawn tool finds it: by id, else by a name, as written, that exactly
 * one of the session's `machines` has (ticked or not); none where Pi would refuse it.
 */
export function machineNamed(
	asked: string,
	machines: readonly { readonly machine: string; readonly name: string }[],
): string | undefined {
	if (machines.some(({ machine }) => machine === asked)) return asked;
	const named = machines.filter(({ name }) => name === asked);
	return named.length === 1 ? named[0]!.machine : undefined;
}

/** Why a thread may not work on `machine` (none: it works nowhere) while the person ticked `places`, or nothing. */
export function notHere(machine: string | undefined, places: readonly Place[]): string | undefined {
	if (places.some((place) => place.machine === machine)) return undefined;
	const lines = places.map((place) => placeLine(place, 0).replace(/ \(.*\)$/, "")).join("; ");
	return `projects: the person chose where this project's threads run. Start it with one of these: ${lines}. If the work can only be done elsewhere, ask the person to tick that machine in the project's Machines tab (beside Context).`;
}

/** What of a conversation's own choices says whether and where it is a thread, as the session's settings keep them. */
type Choices = { readonly name?: string; readonly archived?: true; readonly location?: object | null };

/** The conversation Pi means by a thread's `name`: of several, the one that isn't archived. */
export function threadNow<K>(conversations: ReadonlyMap<K, Choices>, name: string | undefined): K | undefined {
	const named = [...conversations].filter(([, choices]) => name !== undefined && choices.name === name);
	return (named.find(([, { archived }]) => archived !== true) ?? named[0])?.[0];
}

/** Whether a conversation is an open thread without a place of its own: it works where the main one does. */
export const followsMain = ({ name, archived, location }: Choices): boolean =>
	name !== undefined && archived !== true && location === undefined;

const TICK = "the project's Machines tab (beside Context)";

/**
 * Why a thread may not work on `asked`, as the call names it, in a project whose Machines nobody changed yet: its own
 * machine alone counts as ticked there. `own` is that machine, none where the project works nowhere; `machines` are the
 * session's, which no longer has an `own` that was removed from Pi.
 */
export function notOwn(
	asked: string,
	own: string | undefined,
	machines: readonly { readonly machine: string; readonly name: string }[],
): string | undefined {
	if (own === undefined || !machines.some(({ machine }) => machine === own))
		return `projects: this project's own machine isn't in Pi, and no other is ticked for its threads. Ask the person to tick one in ${TICK}.`;
	if (machineNamed(asked, machines) === own) return undefined;
	return `projects: this project's threads run only on its own machine until the person ticks others. Leave \`location\` out, or give \`machine: "${own}"\`. If the work can only be done elsewhere, ask the person to tick that machine in ${TICK}.`;
}
