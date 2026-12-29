import { addAbortListener } from "node:events";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import type { RefreshScale } from "../../shared/resource-dashboard/refresh.ts";
import { pinVersion, slotOf } from "./grants.ts";
import { type Report, type Sample, windows } from "./metrics.ts";

function integer(text: string | undefined) {
	if (!text || !/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error("Bad Hydra counter");
	return Number(text);
}
function rate(field: string | undefined) {
	return field === "-" ? null : integer(field) / 1000;
}
export function parseReport(data: string, scale: RefreshScale): Report {
	if (!data.endsWith("\n")) throw new Error("Incomplete status");
	const [path, ...lines] = data.slice(0, -1).split("\n");
	const { count, step } = windows[scale];
	if (lines.length > count || (path !== "direct" && path !== "relay" && path !== "connecting" && path !== "offline"))
		throw new Error("Bad Hydra status");
	const samples: Sample[] = [];
	for (const row of lines) {
		const fields = row.split(" ");
		const at = integer(fields[0]);
		const last = integer(fields[1]);
		const kind = fields[2];
		if (
			fields.length !== 11 ||
			(kind !== "direct" && kind !== "relay") ||
			at <= (samples.at(-1)?.at ?? -1) ||
			at % step !== 0 ||
			last < at ||
			last >= at + step ||
			last > 8640000000000
		)
			throw new Error("Bad Hydra sample");
		samples.push({
			at,
			last,
			path: kind,
			rtt: integer(fields[3]) / 1000,
			streams: integer(fields[4]) / 1000,
			rx: rate(fields[5]),
			tx: rate(fields[6]),
			rxPackets: rate(fields[7]),
			txPackets: rate(fields[8]),
			lost: rate(fields[9]),
			window: integer(fields[10]) / 1000,
		});
	}
	return { path, samples };
}
export const emptyReport = (path: "unavailable" | "loading" | "unpaired"): Report => ({ path, samples: [] });

// H/T/W are not hex slot prefixes. Diagnostics cannot start pi-env, even
// against a daemon predating the diagnostics protocol.
export async function readReport(
	dir: string,
	machine: string,
	scale: RefreshScale,
	signal: AbortSignal,
): Promise<Report> {
	const id = slotOf(machine);
	if (!existsSync(join(dir, id, "peer"))) return emptyReport("unpaired");
	const client = createConnection({ path: join(dir, "connect"), signal });
	const deadline = setTimeout(() => client.destroy(new Error("Hydra parent timeout")), 1500);
	try {
		client.write(`${windows[scale].code}${id}`);
		let data = "";
		for await (const chunk of client) {
			data += chunk.toString("utf8");
			if (data.length > 32768) throw new Error("Oversize Hydra report");
		}
		return parseReport(data, scale);
	} finally {
		clearTimeout(deadline);
		client.destroy();
	}
}

const REFRESH_COOLDOWN_MS = 1_000;
const POLL_MS = 15_000;
const MAX_REPORT_KEYS = 512;

type Publish = (report: Report) => void;

// Read access is checked by Chord for every subscriber. Once admitted, readers of
// the same machine and window share the query, even across sessions and pane reopens.
export function reportFollowers() {
	const entries = new Map<string, ReturnType<typeof reportEntry>>();
	return (dir: string, machine: string, scale: RefreshScale, publish: Publish, lifetime?: AbortSignal) => {
		lifetime?.throwIfAborted();
		const key = JSON.stringify([dir, machine, scale]);
		let entry = entries.get(key);
		if (!entry) {
			for (const [oldKey, old] of entries) if (old.expired()) entries.delete(oldKey);
			if (entries.size >= MAX_REPORT_KEYS) throw new Error("Too many Hydra reports");
			entry = reportEntry(dir, machine, scale);
			entries.set(key, entry);
		}
		return entry.follow(publish, lifetime);
	};
}

function reportEntry(dir: string, machine: string, scale: RefreshScale) {
	const readers = new Set<Publish>();
	let latest: { generation: ReturnType<typeof generation>; report: Report } | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let inFlight: { life: AbortController; done: Promise<null> } | undefined;
	let queued: PromiseWithResolvers<null> | undefined;
	let nextAt = 0;

	function generation() {
		try {
			return pinVersion(dir, machine);
		} catch {
			return null;
		}
	}

	function publishAll(report: Report) {
		for (const publish of readers) publish(report);
	}

	function discard(next: ReturnType<typeof generation>) {
		latest = undefined;
		publishAll(emptyReport(next === null ? "unavailable" : next === undefined ? "unpaired" : "loading"));
	}

	function schedule(delay: number, run: () => void) {
		clearTimeout(timer);
		timer = setTimeout(run, Math.ceil(delay));
		timer.unref();
	}

	function refresh(): Promise<null> {
		if (inFlight) return inFlight.done;
		if (queued) return queued.promise;
		const delay = nextAt - performance.now();
		if (delay > 0) {
			// One trailing refresh at most. Older requests neither reset the deadline nor queue more queries.
			const waiting = Promise.withResolvers<null>();
			queued = waiting;
			schedule(delay, () => {
				queued = undefined;
				waiting.resolve(refresh());
			});
			return waiting.promise;
		}
		clearTimeout(timer);
		const life = new AbortController();
		const current = generation();
		let changed = false;
		const reading = current
			? readReport(dir, machine, scale, life.signal).catch(() => emptyReport("unavailable"))
			: Promise.resolve(emptyReport(current === null ? "unavailable" : "unpaired"));
		const done = reading
			.then((next) => {
				if (!life.signal.aborted) {
					const observed = generation();
					changed = observed !== current;
					if (changed) discard(observed);
					else {
						latest = { generation: current, report: next };
						publishAll(next);
					}
				}
				return null;
			})
			.finally(() => {
				inFlight = undefined;
				nextAt = performance.now() + REFRESH_COOLDOWN_MS;
				// A replacement or a reader that arrived during abort still needs a first report.
				if (readers.size)
					schedule(changed || life.signal.aborted ? REFRESH_COOLDOWN_MS : POLL_MS, () => void refresh());
			});
		inFlight = { life, done };
		if (latest && latest.generation !== current) discard(current);
		return done;
	}
	return {
		expired: () => !readers.size && !inFlight && performance.now() >= nextAt,
		follow(publish: Publish, lifetime?: AbortSignal) {
			// A separate subscription even if two callers pass the same function.
			const reader: Publish = (next) => publish(next);
			const end = lifetime && addAbortListener(lifetime, stop);
			function stop() {
				end?.[Symbol.dispose]();
				if (!readers.delete(reader) || readers.size) return;
				clearTimeout(timer);
				queued?.resolve(null);
				queued = undefined;
				latest = undefined;
				inFlight?.life.abort();
			}
			readers.add(reader);
			// A retained machine ID is not a retained pairing. Never hand a new reader old history.
			if (latest) {
				const current = generation();
				if (latest.generation === current) publish(latest.report);
				else discard(current);
			}
			if (!latest) void refresh();
			return { refresh: () => (readers.has(reader) ? refresh() : Promise.resolve(null)), stop };
		},
	};
}
