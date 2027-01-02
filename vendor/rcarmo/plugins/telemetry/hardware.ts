// Demand-driven hardware meters for `rcarmo.telemetry` (issue #6): CPU, memory, disk capacity,
// I/O pressure, network rates, temperatures, GPU utilisation and NPU presence for This device.
//
// Sampling is strictly demand-driven: `DemandMeters` runs its 2s interval only while at least one
// viewer is active — zero idle polling.
// Sensors that cannot be read are reported through `unavailable` with null/empty values; nothing
// is fabricated. No process command lines, user data, or hostnames are read or returned.

import { readdir, readFile, statfs } from "node:fs/promises";
import { cpus, freemem, loadavg, platform as osPlatform, totalmem } from "node:os";
import {
	HARDWARE_HISTORY_MAX,
	HARDWARE_MACHINE_LABEL,
	HARDWARE_SAMPLE_INTERVAL_MS,
	type HardwareSnapshot,
	type PressureReading,
} from "./contract.ts";

/** Injectable host readers so tests can drive every sensor (and its absence) deterministically. */
export interface HardwareIo {
	readonly platform: string;
	readonly mounts: readonly string[];
	readText(path: string): Promise<string | null>;
	listDir(path: string): Promise<string[]>;
	statfs(path: string): Promise<{ readonly totalBytes: number; readonly freeBytes: number } | null>;
	/** Aggregate CPU jiffies/times; `idle` and `total` in the same unit. Null when unreadable. */
	cpuTimes(): { readonly idle: number; readonly total: number; readonly cores: number } | null;
	memory(): { readonly totalBytes: number; readonly freeBytes: number };
	load1(): number | null;
}

export function nodeHardwareIo(): HardwareIo {
	const platform = osPlatform();
	return {
		platform,
		mounts: platform === "win32" ? ["C:\\"] : ["/"],
		async readText(path) {
			try {
				return await readFile(path, "utf8");
			} catch {
				return null;
			}
		},
		async listDir(path) {
			try {
				return await readdir(path);
			} catch {
				return [];
			}
		},
		async statfs(path) {
			try {
				const stats = await statfs(path);
				return { totalBytes: stats.blocks * stats.bsize, freeBytes: stats.bavail * stats.bsize };
			} catch {
				return null;
			}
		},
		cpuTimes() {
			const list = cpus();
			if (list.length === 0) return null;
			let idle = 0;
			let total = 0;
			for (const cpu of list) {
				idle += cpu.times.idle;
				total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
			}
			return { idle, total, cores: list.length };
		},
		memory: () => ({ totalBytes: totalmem(), freeBytes: freemem() }),
		load1: () => (platform === "win32" ? null : (loadavg()[0] ?? null)),
	};
}

/** Parses the aggregate `cpu` line of `/proc/stat` into idle/total jiffies. */
export function parseProcStat(text: string): { idle: number; total: number; cores: number } | null {
	let aggregate: { idle: number; total: number } | null = null;
	let cores = 0;
	for (const line of text.split("\n")) {
		const match = /^(cpu\d*)\s+([\d\s]+)$/.exec(line.trim());
		if (!match) continue;
		const fields = match[2]!.trim().split(/\s+/).map(Number);
		if (fields.length < 5 || fields.some((n) => !Number.isFinite(n))) continue;
		if (match[1] === "cpu") {
			// user nice system idle iowait irq softirq steal. Guest and guest_nice are already in user/nice.
			const idle = (fields[3] ?? 0) + (fields[4] ?? 0);
			aggregate = { idle, total: fields.slice(0, 8).reduce((sum, n) => sum + n, 0) };
		} else {
			cores += 1;
		}
	}
	return aggregate ? { ...aggregate, cores } : null;
}

/** Parses `MemTotal`/`MemAvailable` (KiB) from `/proc/meminfo`. */
export function parseMeminfo(text: string): { totalBytes: number; availableBytes: number } | null {
	const read = (key: string): number | null => {
		const match = new RegExp(`^${key}:\\s+(\\d+)\\s+kB$`, "m").exec(text);
		return match ? Number(match[1]) * 1024 : null;
	};
	const total = read("MemTotal");
	const available = read("MemAvailable") ?? read("MemFree");
	return total !== null && available !== null && total > 0 ? { totalBytes: total, availableBytes: available } : null;
}

/** Parses one `/proc/pressure/<resource>` file (`some`/`full` avg10 percentages). */
export function parsePressure(text: string): PressureReading | null {
	const read = (kind: string): number | null => {
		const match = new RegExp(`^${kind}\\s+avg10=([\\d.]+)`, "m").exec(text);
		return match ? Number(match[1]) : null;
	};
	const some = read("some");
	const full = read("full");
	if (some === null || !Number.isFinite(some)) return null;
	return {
		someAvg10: Math.min(100, Math.max(0, some)),
		fullAvg10: full === null || !Number.isFinite(full) ? 0 : Math.min(100, Math.max(0, full)),
	};
}

/** Parses `/proc/net/dev` receive/transmit byte counters, excluding loopback. */
export function parseNetDev(text: string): { name: string; rxBytes: number; txBytes: number }[] {
	const rows: { name: string; rxBytes: number; txBytes: number }[] = [];
	for (const line of text.split("\n")) {
		const match = /^\s*([A-Za-z0-9_.-]+):\s+([\d\s]+)$/.exec(line);
		if (!match || match[1] === "lo") continue;
		const fields = match[2]!.trim().split(/\s+/).map(Number);
		if (fields.length < 16 || fields.some((n) => !Number.isFinite(n))) continue;
		rows.push({ name: match[1]!.slice(0, 32), rxBytes: fields[0]!, txBytes: fields[8]! });
	}
	return rows.sort((a, b) => b.rxBytes + b.txBytes - (a.rxBytes + a.txBytes));
}

/**
 * Parses `/proc/net/route` for the primary interface: the lowest-metric up route with
 * destination and mask both 0.0.0.0 (the default route). Null when there is none.
 */
export function parseDefaultRouteInterface(text: string): string | null {
	let best: { name: string; metric: number } | null = null;
	for (const line of text.split("\n")) {
		const fields = line.trim().split(/\s+/);
		// Iface Destination Gateway Flags RefCnt Use Metric Mask ...
		if (fields.length < 8 || fields[1] !== "00000000" || fields[7] !== "00000000") continue;
		const flags = Number.parseInt(fields[3]!, 16);
		const metric = Number(fields[6]);
		if (!Number.isFinite(flags) || !(flags & 0x1) || !Number.isFinite(metric)) continue; // RTF_UP
		if (!best || metric < best.metric) best = { name: fields[0]!.slice(0, 32), metric };
	}
	return best?.name ?? null;
}

function clampPercent(value: number): number {
	return Math.min(100, Math.max(0, value));
}

function sensorLabel(raw: string, fallback: string): string {
	const cleaned = raw
		.replace(/[^A-Za-z0-9 _.-]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 64);
	return cleaned || fallback;
}

interface PreviousCounters {
	readonly atMs: number;
	readonly cpu: { idle: number; total: number; cores: number } | null;
	readonly cpuFromProc: boolean;
	readonly net: ReadonlyMap<string, { rxBytes: number; txBytes: number }>;
}

/**
 * One-shot sampler. Rates (CPU %, network B/s) need two readings, so the first sample after
 * construction or a baseline reset reports them as null rather than inventing a value.
 */
export class HardwareSampler {
	readonly #io: HardwareIo;
	readonly #now: () => number;
	#previous: PreviousCounters | null = null;
	#baselineGeneration = 0;
	sampleCount = 0;

	constructor(io: HardwareIo = nodeHardwareIo(), now: () => number = Date.now) {
		this.#io = io;
		this.#now = now;
	}

	resetBaseline(): void {
		this.#baselineGeneration += 1;
		this.#previous = null;
	}

	async sample(): Promise<HardwareSnapshot> {
		this.sampleCount += 1;
		const generation = this.#baselineGeneration;
		const previous = this.#previous;
		const io = this.#io;
		const atMs = this.#now();
		const unavailable: string[] = [];
		const linux = io.platform === "linux";

		// CPU: /proc/stat on Linux, os.cpus() times elsewhere.
		let cpu: { idle: number; total: number; cores: number } | null = null;
		if (linux) {
			const text = await io.readText("/proc/stat");
			cpu = text === null ? null : parseProcStat(text);
		}
		const cpuFromProc = cpu !== null;
		cpu ??= io.cpuTimes();
		let cpuPercent: number | null = null;
		if (cpu === null) {
			unavailable.push("cpu");
		} else if (previous?.cpu && previous.cpuFromProc === cpuFromProc && previous.cpu.cores === cpu.cores) {
			const totalDelta = cpu.total - previous.cpu.total;
			const idleDelta = cpu.idle - previous.cpu.idle;
			if (totalDelta > 0 && idleDelta >= 0 && idleDelta <= totalDelta) {
				cpuPercent = (1 - idleDelta / totalDelta) * 100;
			}
		}

		// Memory: MemAvailable on Linux (honest usable figure), os totals elsewhere.
		let memory: HardwareSnapshot["memory"];
		const meminfo = linux ? await io.readText("/proc/meminfo") : null;
		const parsedMemory = meminfo === null ? null : parseMeminfo(meminfo);
		if (parsedMemory) {
			const used = Math.max(0, parsedMemory.totalBytes - parsedMemory.availableBytes);
			memory = {
				totalBytes: parsedMemory.totalBytes,
				usedBytes: used,
				percent: clampPercent((used / parsedMemory.totalBytes) * 100),
			};
		} else {
			const { totalBytes, freeBytes } = io.memory();
			const used = Math.max(0, totalBytes - freeBytes);
			memory = {
				totalBytes,
				usedBytes: used,
				percent: totalBytes > 0 ? clampPercent((used / totalBytes) * 100) : 0,
			};
		}

		// Disks: capacity of the configured mounts only (never a walk of user folders).
		const disks: HardwareSnapshot["disks"][number][] = [];
		for (const mount of io.mounts.slice(0, 8)) {
			const stats = await io.statfs(mount);
			if (stats && stats.totalBytes > 0) {
				disks.push({
					mount: mount.slice(0, 200),
					totalBytes: stats.totalBytes,
					freeBytes: Math.min(stats.freeBytes, stats.totalBytes),
					percent: clampPercent(((stats.totalBytes - stats.freeBytes) / stats.totalBytes) * 100),
				});
			}
		}
		if (disks.length === 0) unavailable.push("disk");

		// Pressure stall information (Linux /proc/pressure).
		let pressure: HardwareSnapshot["pressure"] = null;
		if (linux) {
			const [cpuText, memoryText, ioText] = await Promise.all([
				io.readText("/proc/pressure/cpu"),
				io.readText("/proc/pressure/memory"),
				io.readText("/proc/pressure/io"),
			]);
			const parsed = {
				cpu: cpuText === null ? null : parsePressure(cpuText),
				memory: memoryText === null ? null : parsePressure(memoryText),
				io: ioText === null ? null : parsePressure(ioText),
			};
			if (parsed.cpu || parsed.memory || parsed.io) pressure = parsed;
		}
		if (pressure === null) unavailable.push("pressure");

		// Network rates from /proc/net/dev counters, primary interface only: the one carrying
		// the default route (/proc/net/route). When no default route can be read, fall back to
		// the busiest non-loopback interface; when the primary has no counters, stay unavailable
		// rather than showing a different interface.
		// TODO(non-Linux): /proc/net/dev + /proc/net/route are Linux-only. On macOS/Windows/other
		// platforms network stays silently unavailable (empty + `unavailable`, no pane error)
		// until someone adds a per-platform counter/default-route source behind HardwareIo.
		const network: HardwareSnapshot["network"][number][] = [];
		const netCounters = new Map<string, { rxBytes: number; txBytes: number }>();
		if (linux) {
			const [text, routeText] = await Promise.all([
				io.readText("/proc/net/dev"),
				io.readText("/proc/net/route"),
			]).catch(
				(): [null, null] => [null, null], // Unreadable /proc: fail silently, unavailable below.
			);
			const elapsedSec = previous ? (atMs - previous.atMs) / 1000 : 0;
			const rows = text === null ? [] : parseNetDev(text);
			for (const row of rows) netCounters.set(row.name, row);
			const primaryName = routeText === null ? null : parseDefaultRouteInterface(routeText);
			const row = primaryName === null ? rows[0] : rows.find((entry) => entry.name === primaryName);
			if (row) {
				const before = previous?.net.get(row.name);
				const rate = (current: number, previous: number | undefined): number | null =>
					before && previous !== undefined && elapsedSec > 0 && current >= previous
						? (current - previous) / elapsedSec
						: null;
				network.push({
					name: row.name,
					rxBytesPerSec: rate(row.rxBytes, before?.rxBytes),
					txBytesPerSec: rate(row.txBytes, before?.txBytes),
				});
			}
		}
		if (network.length === 0) unavailable.push("network");

		// Temperatures from thermal zones; absent in most containers/VMs.
		const temperatures: HardwareSnapshot["temperatures"][number][] = [];
		if (linux) {
			for (const zone of (await io.listDir("/sys/class/thermal"))
				.filter((n) => n.startsWith("thermal_zone"))
				.sort()) {
				if (temperatures.length >= 8) break;
				const [type, temp] = await Promise.all([
					io.readText(`/sys/class/thermal/${zone}/type`),
					io.readText(`/sys/class/thermal/${zone}/temp`),
				]);
				const milli = temp === null ? Number.NaN : Number(temp.trim());
				if (!Number.isFinite(milli)) continue;
				const celsius = milli / 1000;
				if (celsius < -50 || celsius > 200) continue;
				temperatures.push({ label: sensorLabel(type ?? "", zone), celsius });
			}
		}
		if (temperatures.length === 0) unavailable.push("temperature");

		// Accelerators: amdgpu-style busy percent via DRM sysfs, NPU presence via accel class.
		// Missing nodes (containerised ARM64, most VMs) stay labelled unavailable.
		const accelerators: HardwareSnapshot["accelerators"][number][] = [];
		if (linux) {
			for (const card of (await io.listDir("/sys/class/drm")).filter((n) => /^card\d+$/.test(n)).sort()) {
				if (accelerators.length >= 4) break;
				const base = `/sys/class/drm/${card}/device`;
				const [busy, vramUsed, vramTotal] = await Promise.all([
					io.readText(`${base}/gpu_busy_percent`),
					io.readText(`${base}/mem_info_vram_used`),
					io.readText(`${base}/mem_info_vram_total`),
				]);
				if (busy === null && vramUsed === null) continue;
				const busyValue = busy === null ? Number.NaN : Number(busy.trim());
				const used = vramUsed === null ? Number.NaN : Number(vramUsed.trim());
				const total = vramTotal === null ? Number.NaN : Number(vramTotal.trim());
				accelerators.push({
					label: `GPU ${card}`,
					kind: "gpu",
					percent: Number.isFinite(busyValue) ? clampPercent(busyValue) : null,
					memoryPercent:
						Number.isFinite(used) && Number.isFinite(total) && total > 0
							? clampPercent((used / total) * 100)
							: null,
				});
			}
			for (const accel of (await io.listDir("/sys/class/accel")).filter((n) => /^accel\d+$/.test(n)).sort()) {
				if (accelerators.length >= 4) break;
				accelerators.push({ label: `NPU ${accel}`, kind: "npu", percent: null, memoryPercent: null });
			}
		}
		if (accelerators.length === 0) unavailable.push("accelerator");

		if (generation === this.#baselineGeneration) this.#previous = { atMs, cpu, cpuFromProc, net: netCounters };

		return {
			sampledAt: new Date(atMs).toISOString(),
			platform: io.platform.slice(0, 32),
			machineLabel: HARDWARE_MACHINE_LABEL,
			cpuPercent,
			cpuCores: cpu?.cores ?? 0,
			load1: io.load1(),
			memory,
			disks,
			pressure,
			network,
			temperatures,
			accelerators,
			unavailable: unavailable.slice(0, 16),
			history: [],
		};
	}
}

export interface DemandMetersOptions {
	readonly intervalMs?: number;
	readonly setIntervalFn?: (fn: () => void, ms: number) => { unref?: () => void };
	readonly clearIntervalFn?: (handle: { unref?: () => void }) => void;
}

/**
 * Refcounted demand gate around a sampler: the interval exists only while subscribers > 0.
 * History is a bounded ring (60 samples ≈ 2 minutes at 2s) attached to every snapshot.
 */
export class DemandMeters {
	readonly #sampler: HardwareSampler;
	readonly #intervalMs: number;
	readonly #setIntervalFn: NonNullable<DemandMetersOptions["setIntervalFn"]>;
	readonly #clearIntervalFn: NonNullable<DemandMetersOptions["clearIntervalFn"]>;
	readonly #listeners = new Set<(snapshot: HardwareSnapshot) => void>();
	#timer: { unref?: () => void } | undefined;
	#history: HardwareSnapshot["history"][number][] = [];
	#inFlight = false;
	#generation = 0;
	latest: HardwareSnapshot | null = null;
	errorCount = 0;

	constructor(sampler: HardwareSampler, options: DemandMetersOptions = {}) {
		this.#sampler = sampler;
		this.#intervalMs = options.intervalMs ?? HARDWARE_SAMPLE_INTERVAL_MS;
		this.#setIntervalFn = options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
		this.#clearIntervalFn =
			options.clearIntervalFn ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
	}

	get subscribers(): number {
		return this.#listeners.size;
	}

	get polling(): boolean {
		return this.#timer !== undefined;
	}

	subscribe(listener: (snapshot: HardwareSnapshot) => void): () => void {
		this.#listeners.add(listener);
		if (this.#listeners.size === 1) {
			const generation = this.#generation;
			void this.#tick(generation);
			this.#timer = this.#setIntervalFn(() => void this.#tick(generation), this.#intervalMs);
			this.#timer.unref?.();
		} else if (this.latest) {
			listener(this.latest);
		}
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			this.#listeners.delete(listener);
			if (this.#listeners.size === 0) this.#stop();
		};
	}

	close(): void {
		this.#listeners.clear();
		this.#stop();
	}

	#stop(): void {
		if (this.#timer !== undefined) this.#clearIntervalFn(this.#timer);
		this.#timer = undefined;
		this.#generation += 1;
		this.#sampler.resetBaseline();
		this.#history = [];
		this.latest = null;
	}

	async #tick(generation: number): Promise<void> {
		if (this.#inFlight || this.#listeners.size === 0 || generation !== this.#generation) return;
		this.#inFlight = true;
		try {
			const snapshot = await this.#sampler.sample();
			if (generation !== this.#generation) return;
			this.#history = [
				...this.#history,
				{
					at: snapshot.sampledAt,
					cpuPercent: snapshot.cpuPercent,
					memoryPercent: snapshot.memory.percent,
					network: snapshot.network,
				},
			].slice(-HARDWARE_HISTORY_MAX);
			this.latest = { ...snapshot, history: this.#history };
			for (const listener of this.#listeners) {
				if (generation !== this.#generation) break;
				listener(this.latest);
			}
		} catch {
			if (generation === this.#generation) this.errorCount += 1;
		} finally {
			this.#inFlight = false;
			// Reopen may have skipped its immediate tick while the old read was still finishing.
			if (generation !== this.#generation) void this.#tick(this.#generation);
		}
	}
}
