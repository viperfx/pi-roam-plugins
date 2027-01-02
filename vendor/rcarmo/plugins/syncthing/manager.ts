import { createHash } from "node:crypto";
import { lstat, mkdir, opendir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Change, Folder, Offer, Snapshot } from "./contract.ts";
import type { Rest } from "./daemon.ts";

type Device = {
	addresses: string[];
	autoAcceptFolders: boolean;
	introducer: boolean;
	deviceID: string;
	name: string;
	paused: boolean;
};
type Directory = {
	id: string;
	label: string;
	path: string;
	type: Folder["direction"];
	paused: boolean;
	devices: { deviceID: string }[];
	versioning: { type: string; params: Record<string, string> };
};
type Config = {
	devices: Device[];
	folders: Directory[];
	options: {
		listenAddresses: string[];
		globalAnnounceEnabled: boolean;
		localAnnounceEnabled: boolean;
		relaysEnabled: boolean;
		natEnabled: boolean;
		maxSendKbps: number;
		maxRecvKbps: number;
	};
	defaults: { device: Device; folder: Directory };
};
type Offers = Record<
	string,
	{
		offeredBy: Record<
			string,
			{ time?: string; label: string; receiveEncrypted?: boolean; remoteEncrypted?: boolean }
		>;
	}
>;
type PendingDevices = Record<string, { time?: string; name: string }>;
/** A pending request as Syncthing reports it, with its first-seen time for reminders. */
export type PendingItem =
	| { readonly kind: "device"; readonly device: string; readonly name: string; readonly time: string }
	| {
			readonly kind: "folder";
			readonly device: string;
			readonly folder: string;
			readonly label: string;
			readonly encrypted: boolean;
			readonly time: string;
	  };
type Status = { state: string; needTotalItems: number; errors: number; error?: string };
function revision(config: Config) {
	return createHash("sha256").update(JSON.stringify(config)).digest("hex");
}
/** Most directory names one listing returns, and most entries one count reads. */
export const MAX_DIRECTORIES = 500;
export const MAX_COUNTED = 100_000;

/** A folder edit that must be reviewed, with the record and fingerprint it was judged against. */
export class NeedsReview extends Error {
	readonly before: Folder;
	readonly fingerprint: string;
	constructor(before: Folder, fingerprint: string) {
		super("This change needs the owner's review.");
		this.before = before;
		this.fingerprint = fingerprint;
	}
}

export function contains(parent: string, path: string) {
	const d = relative(parent, path);
	return !isAbsolute(d) && d !== ".." && !d.startsWith(`..${sep}`);
}
function conflict(): never {
	throw new Error(
		"Configuration or invitation changed. Your draft was not saved. Compare it with the refreshed list and reopen to edit.",
	);
}
function peerAddresses(raw = "") {
	const address = raw.trim();
	if (!address) return ["dynamic"];
	if (
		!/^tcp:\/\/(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\]):[0-9]{1,5}$/.test(address) ||
		Number(address.split(":").at(-1)) < 1 ||
		Number(address.split(":").at(-1)) > 65535
	)
		throw new Error("Use a TCP address with a host and port, for example tcp://studio.local:22000.");
	return [address, "dynamic"];
}
function validateID(id: string) {
	if (!/^[A-Z2-7]{7}(-[A-Z2-7]{7}){7}$/.test(id))
		throw new Error("Use the complete Syncthing device ID, including hyphens.");
}
function versioning(f: Folder) {
	const params: Record<string, string> = {};
	if (f.policy === "staggered") params.maxAge = String(f.days * 86400);
	if (f.policy === "simple" || f.policy === "trashcan") params.cleanoutDays = String(f.days);
	if (f.policy === "simple") params.keep = String(f.keep);
	return { type: f.policy === "off" ? "" : f.policy, params };
}
function display(f: Directory, root: string, localID: string): Folder {
	const { type, params } = f.versioning;
	if (type !== "" && type !== "trashcan" && type !== "simple" && type !== "staggered")
		throw new Error("Unsupported versioning in the managed profile.");
	if (!contains(root, f.path))
		throw new Error("The saved folders do not match the configured sync root. Restore the original root.");
	return {
		id: f.id,
		label: f.label,
		path: relative(root, f.path),
		peers: f.devices.map((d) => d.deviceID).filter((id) => id !== localID),
		direction: f.type,
		policy: type || "off",
		days: type === "staggered" ? Math.ceil(Number(params.maxAge ?? 0) / 86400) : Number(params.cleanoutDays ?? 0),
		keep: Number(params.keep ?? 5),
	};
}

export class Manager {
	private tail = Promise.resolve();
	private rest: Rest;
	readonly root: string;
	private dataDir: string;
	constructor(rest: Rest, root: string, dataDir: string) {
		this.rest = rest;
		this.root = root;
		this.dataDir = dataDir;
	}
	async browse(path: string) {
		const { absolute, entries, directories, truncated } = await this.inspect(path);
		return { absolute, entries, directories, ...(truncated ? { truncated } : {}) };
	}
	/**
	 * A destination below the sync root: its entries (counted up to MAX_COUNTED), up to
	 * MAX_DIRECTORIES subdirectory names, and an identity that changes when the directory is
	 * replaced or its entries change. Links, hidden and parent components are refused.
	 */
	async inspect(path: string) {
		const refused = () =>
			new Error(`Choose a directory below ${this.root} without symbolic links, hidden or parent components.`);
		if (
			!isAbsolute(this.root) ||
			this.root !== resolve(this.root) ||
			contains(this.root, this.dataDir) ||
			contains(this.dataDir, this.root)
		)
			throw refused();
		if (
			path !== "" &&
			path.split("/").some((s) => !s || s.startsWith(".") || s.trim() !== s || /[\p{Cc}\\]/u.test(s))
		)
			throw refused();
		const absolute = join(this.root, path);
		const absent = {
			absolute,
			entries: 0,
			directories: [] as string[],
			truncated: false,
			identity: "absent",
			complete: true,
		};
		// Validate the deepest existing ancestor on a first run without creating
		// the directory. Syncthing creates the configured folder after approval.
		for (let ancestor = this.root; ; ancestor = dirname(ancestor)) {
			const stat = await lstat(ancestor).catch((e) => {
				if (e.code !== "ENOENT") throw refused();
				return undefined;
			});
			if (stat) {
				if (!stat.isDirectory() || (await realpath(ancestor)) !== ancestor) throw refused();
				if (ancestor !== this.root) return absent;
				break;
			}
			if (ancestor === dirname(ancestor)) throw refused();
		}
		let current = this.root;
		for (const segment of path ? path.split("/") : []) {
			current = join(current, segment);
			const stat = await lstat(current).catch((e) => {
				if (e.code !== "ENOENT") throw refused();
				return undefined;
			});
			if (!stat) return absent;
			if (!stat.isDirectory() || stat.isSymbolicLink()) throw refused();
		}
		const info = await lstat(absolute);
		const names = createHash("sha256");
		const directories: string[] = [];
		let entries = 0;
		let truncated = false;
		const dir = await opendir(absolute);
		try {
			for await (const entry of dir) {
				if (++entries > MAX_COUNTED) {
					truncated = true;
					break;
				}
				names.update(`${entry.name}\0`);
				if (entry.isDirectory() && !entry.name.startsWith(".")) {
					if (directories.length < MAX_DIRECTORIES) directories.push(entry.name);
					else truncated = true;
				}
			}
		} finally {
			await dir.close().catch(() => undefined);
		}
		const identity = createHash("sha256")
			.update(JSON.stringify([info.dev, info.ino, entries, names.digest("hex")]))
			.digest("hex");
		// `complete` is false when the count stopped early: the identity then covers only a prefix.
		return {
			absolute,
			entries: Math.min(entries, MAX_COUNTED),
			directories: directories.sort(),
			truncated,
			identity,
			complete: entries <= MAX_COUNTED,
		};
	}
	/** Pending device and folder requests, with Syncthing's time for each, for Inbox reminders. */
	async pendingItems(): Promise<PendingItem[]> {
		const [devices, folders] = await Promise.all([
			this.rest<PendingDevices>("cluster/pending/devices"),
			this.rest<Offers>("cluster/pending/folders"),
		]);
		return [
			...Object.entries(devices).map(([device, d]) => ({
				kind: "device" as const,
				device,
				name: (d.name || "").slice(0, 256),
				time: d.time ?? "",
			})),
			...Object.entries(folders).flatMap(([folder, f]) =>
				Object.entries(f.offeredBy).map(([device, d]) => ({
					kind: "folder" as const,
					device,
					folder,
					label: (d.label || "").slice(0, 256),
					encrypted: !!(d.receiveEncrypted || d.remoteEncrypted),
					time: d.time ?? "",
				})),
			),
		];
	}
	/** The absolute path of a configured folder, checked against the sync root. */
	async folderPath(id: string): Promise<string> {
		const config = await this.rest<Config>("config");
		const folder = config.folders.find((f) => f.id === id);
		if (!folder || !contains(this.root, folder.path)) throw new Error("Folder not found.");
		return folder.path;
	}
	private async requests() {
		const [devices, folders] = await Promise.all([
			this.rest<PendingDevices>("cluster/pending/devices"),
			this.rest<Offers>("cluster/pending/folders"),
		]);
		const pending = Object.entries(devices).map(([id, d]) => ({ id, name: (d.name || "").slice(0, 256) }));
		const offers: Offer[] = Object.entries(folders).flatMap(([id, f]) =>
			Object.entries(f.offeredBy).map(([device, d]) => ({
				id,
				device,
				label: (d.label || "").slice(0, 256),
				encrypted: !!(d.receiveEncrypted || d.remoteEncrypted),
			})),
		);
		return { pending, offers };
	}
	async status(): Promise<Snapshot> {
		const [config, { myID: localID }, { version }, { connections }, requests] = await Promise.all([
			this.rest<Config>("config"),
			this.rest<{ myID: string }>("system/status"),
			this.rest<{ version: string }>("system/version"),
			this.rest<{ connections: Record<string, { connected: boolean }> }>("system/connections"),
			this.requests(),
		]);
		const opt = config.options;
		const folders: Snapshot["folders"] = [];
		for (const f of config.folders) {
			const folder = display(f, this.root, localID);
			let status: Status = { state: "unknown", needTotalItems: 0, errors: 0 };
			if (!f.paused) {
				try {
					status = await this.rest<Status>(`db/status?folder=${encodeURIComponent(f.id)}`);
				} catch {
					/* A new folder may still be starting. */
				}
			}
			const completion: Snapshot["folders"][number]["completion"] = [];
			if (!f.paused)
				for (const id of folder.peers) {
					if (!connections[id]?.connected) {
						completion.push({ id, state: "offline", percent: 0 });
						continue;
					}
					try {
						const result = await this.rest<{ remoteState: string; completion: number }>(
							`db/completion?folder=${encodeURIComponent(f.id)}&device=${encodeURIComponent(id)}`,
						);
						completion.push({
							id,
							state: result.remoteState ?? "unknown",
							percent: Math.floor(result.completion ?? 0),
						});
					} catch {
						completion.push({ id, state: "unknown", percent: 0 });
					}
				}
			folders.push({
				completion,
				folder,
				paused: f.paused,
				state: status.state ?? "unknown",
				needed: status.needTotalItems ?? 0,
				errors: status.errors ?? 0,
				error: status.error ?? "",
			});
		}
		return {
			revision: revision(config),
			localID,
			version,
			listen: opt.listenAddresses
				.map((address) => (address === "default" ? "tcp://0.0.0.0:22000" : address))
				.filter((address) => address.startsWith("tcp://")),
			root: this.root,
			...requests,
			settings: {
				name: config.devices.find((d) => d.deviceID === localID)?.name ?? "",
				local: opt.localAnnounceEnabled,
				global: opt.globalAnnounceEnabled,
				relays: opt.relaysEnabled,
				nat: opt.natEnabled,
				upload: opt.maxSendKbps,
				download: opt.maxRecvKbps,
			},
			peers: config.devices
				.filter((d) => d.deviceID !== localID)
				.map((d) => ({
					peer: { id: d.deviceID, name: d.name, address: d.addresses.find((a) => a.startsWith("tcp://")) ?? "" },
					paused: d.paused,
					connected: !!connections[d.deviceID]?.connected,
				})),
			folders,
		};
	}
	// One writer across every pane and preferences instance. Always preserve
	// unexposed Syncthing settings and compare against the original draft.
	apply(expected: string, change: Change) {
		const result = this.tail.then(() => this.save(expected, change));
		this.tail = result.catch(() => undefined);
		return result;
	}
	/**
	 * A fingerprint of only what a change depends on: its device or folder record, the
	 * request it answers and, for a new folder, the destination's entries. An approval
	 * stays valid while unrelated settings change, and goes stale when its target does.
	 */
	async fingerprint(c: Change): Promise<string> {
		const config = await this.rest<Config>("config");
		return this.scope(config, c);
	}
	private async scope(config: Config, c: Change): Promise<string> {
		const { myID } = await this.rest<{ myID: string }>("system/status");
		const device = (id: string) => config.devices.find((d) => d.deviceID === id) ?? null;
		const folder = (id: string) => config.folders.find((f) => f.id === id) ?? null;
		let subject: unknown;
		switch (c.kind) {
			case "settings":
				subject = { options: config.options, name: device(myID)?.name };
				break;
			case "peer":
				subject = {
					device: device(c.peer.id),
					pending: c.source === "pending" ? (await this.requests()).pending.some((d) => d.id === c.peer.id) : null,
				};
				break;
			case "dismiss":
				subject = (await this.pendingItems()).filter(
					(item) =>
						item.device === c.device && (c.folder ? item.kind === "folder" && item.folder === c.folder : true),
				);
				break;
			case "control":
				subject =
					c.target === "folder"
						? folder(c.id)
						: {
								device: device(c.id),
								// A removal ends these shares; any change to them stales the review.
								shares: config.folders
									.filter((f) => f.devices.some((d) => d.deviceID === c.id))
									.map((f) => ({ id: f.id, devices: f.devices.map((d) => d.deviceID).sort() })),
							};
				break;
			case "folder": {
				const offers = c.source === "offer" ? (await this.requests()).offers : [];
				subject = {
					folder: folder(c.folder.id),
					peers: c.folder.peers.map(device),
					offer: offers.find((o) => o.id === c.folder.id && o.device === c.from) ?? null,
					root: await realpath(this.root).catch(() => this.root),
					destination:
						c.source === "edit"
							? null
							: await this.inspect(c.folder.path).then(({ entries, identity }) => ({ entries, identity })),
				};
				break;
			}
		}
		return createHash("sha256")
			.update(JSON.stringify({ kind: c.kind, myID, subject }))
			.digest("hex");
	}
	/** Run work that must not interleave with configuration writes, such as a restore. */
	exclusive<T>(work: () => Promise<T>): Promise<T> {
		const result = this.tail.then(work);
		this.tail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}
	/** A fingerprint of one folder's whole record, for reviews that depend on its configuration. */
	async folderScope(id: string): Promise<string> {
		const config = await this.rest<Config>("config");
		const found = config.folders.find((f) => f.id === id) ?? null;
		return createHash("sha256").update(JSON.stringify(found)).digest("hex");
	}
	/**
	 * Describe a change and fingerprint it from the same state: the description is built
	 * between two equal fingerprints, so the owner reviews exactly what the fingerprint binds.
	 */
	async stableReview<T>(change: Change, describe: (snapshot: Snapshot) => Promise<T> | T) {
		for (let attempt = 0; attempt < 5; attempt++) {
			const before = await this.fingerprint(change);
			const described = await describe(await this.status());
			if ((await this.fingerprint(change)) === before) return { fingerprint: before, described };
		}
		throw new Error("Syncthing keeps changing. Retry the proposal shortly.");
	}
	/**
	 * Apply a change that needs no review. For a folder edit, `direct` decides against the
	 * record about to be written, inside the single writer; otherwise it throws NeedsReview.
	 */
	applyDirect(change: Change, direct?: (before: Folder) => boolean, authorise?: () => Promise<void>) {
		const result = this.tail.then(async () => {
			const config = await this.rest<Config>("config");
			if (direct && change.kind === "folder" && change.source === "edit") {
				const found = config.folders.find((f) => f.id === change.folder.id);
				if (!found) conflict();
				const { myID } = await this.rest<{ myID: string }>("system/status");
				const before = display(found, this.root, myID);
				if (!direct(before)) throw new NeedsReview(before, await this.scope(config, change));
			}
			await this.save(revision(config), change, authorise);
		});
		this.tail = result.catch(() => undefined);
		return result;
	}
	/**
	 * Apply a reviewed change if what it depends on still matches the reviewed fingerprint.
	 * Unrelated configuration changes since the review do not refuse it.
	 */
	applyReviewed(fingerprint: string, change: Change, authorise?: () => Promise<void>) {
		const result = this.tail.then(async () => {
			const config = await this.rest<Config>("config");
			if ((await this.scope(config, change)) !== fingerprint) conflict();
			await this.save(revision(config), change, authorise);
		});
		this.tail = result.catch(() => undefined);
		return result;
	}
	/**
	 * Write one change. `authorise`, when given, runs immediately before the mutation, after
	 * every read the write depends on, so an authority that ended meanwhile stops it.
	 */
	private async save(expected: string, c: Change, authorise?: () => Promise<void>) {
		const config = await this.rest<Config>("config");
		if (expected !== revision(config)) conflict();
		const { myID } = await this.rest<{ myID: string }>("system/status");
		const local = config.devices.find((d) => d.deviceID === myID);
		if (!local) conflict();
		switch (c.kind) {
			case "dismiss": {
				const device = encodeURIComponent(c.device);
				await authorise?.();
				await this.rest(
					c.folder
						? `cluster/pending/folders?folder=${encodeURIComponent(c.folder)}&device=${device}`
						: `cluster/pending/devices?device=${device}`,
					"DELETE",
				);
				return;
			}
			case "settings": {
				const s = c.settings;
				if (!s.name.trim()) throw new Error("Enter a device name.");
				local.name = s.name.trim();
				Object.assign(config.options, {
					globalAnnounceEnabled: s.global,
					localAnnounceEnabled: s.local,
					relaysEnabled: s.relays,
					natEnabled: s.nat,
					maxSendKbps: s.upload,
					maxRecvKbps: s.download,
				});
				break;
			}
			case "peer": {
				const { id, name } = c.peer;
				const addresses = peerAddresses(c.peer.address);
				validateID(id);
				if (id === myID) throw new Error("Enter the other device’s ID.");
				const existing = config.devices.find((d) => d.deviceID === id);
				if (c.source === "edit") {
					if (!existing) conflict();
					existing.name = name.trim();
					existing.addresses = addresses;
				} else {
					if (existing) throw new Error("Already paired with this device.");
					if (c.source === "pending" && !(await this.requests()).pending.some((d) => d.id === id)) conflict();
					config.devices.push({
						...config.defaults.device,
						addresses,
						deviceID: id,
						name: name.trim(),
						paused: false,
						autoAcceptFolders: false,
						introducer: false,
					});
				}
				break;
			}
			case "folder": {
				const f = c.folder;
				if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(f.id) || !f.path)
					throw new Error("Choose a path and a folder ID using letters, digits, dots, underscores or hyphens.");
				const existing = config.folders.find((d) => d.id === f.id);
				if (c.source === "new" && existing)
					throw new Error("Folder ID in use. Edit the existing folder to share it.");
				if (c.source === "edit" && !existing) conflict();
				if (c.source === "offer") {
					const offer = (await this.requests()).offers.find((o) => o.id === f.id && o.device === c.from);
					if (!offer || offer.encrypted || !f.peers.includes(offer.device)) conflict();
				}
				if (
					new Set(f.peers).size !== f.peers.length ||
					f.peers.some((id) => id === myID || !config.devices.some((d) => d.deviceID === id))
				)
					conflict();
				const { absolute, entries } = await this.browse(f.path);
				if (existing ? existing.path !== absolute : entries !== c.entries)
					throw new Error("The destination changed. Review its current contents before saving.");
				if (
					config.folders.some((d) => d !== existing && (contains(d.path, absolute) || contains(absolute, d.path)))
				)
					throw new Error("Choose a directory that does not overlap another sync folder.");
				const base = existing ?? config.defaults.folder;
				const next = {
					...base,
					id: f.id,
					label: f.label.trim(),
					path: absolute,
					type: f.direction,
					devices: [myID, ...f.peers].map(
						(deviceID) => base.devices.find((d) => d.deviceID === deviceID) ?? { deviceID },
					),
					versioning: { ...base.versioning, ...versioning(f) },
				};
				if (existing) Object.assign(existing, next);
				else {
					await mkdir(this.root, { recursive: true, mode: 0o700 });
					if ((await realpath(this.root)) !== this.root)
						throw new Error("The sync root changed. Review the destination again.");
					config.folders.push(next);
				}
				break;
			}
			case "control": {
				if (c.target === "peer" && c.id === myID) conflict();
				const target =
					c.target === "folder"
						? config.folders.find((f) => f.id === c.id)
						: config.devices.find((d) => d.deviceID === c.id);
				if (!target) conflict();
				if (c.action !== "remove") target.paused = c.action === "pause";
				else if (c.target === "folder") config.folders = config.folders.filter((f) => f.id !== c.id);
				else {
					config.devices = config.devices.filter((d) => d.deviceID !== c.id);
					for (const f of config.folders) f.devices = f.devices.filter((d) => d.deviceID !== c.id);
				}
				break;
			}
		}
		await authorise?.();
		await this.rest("config", "PUT", config);
	}
}
