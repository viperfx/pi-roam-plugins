import { randomBytes } from "node:crypto";
import { type FileHandle, lstat, open, rename, rm } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import type { PairingOptions } from "./contract.ts";
import { type CheckAuthority, locked, readStateFile, slotOf, statePath, withStateDirectory } from "./grants.ts";
import { validOrigin } from "./relay.ts";
import { parseReleaseBase } from "./release-download.ts";
import { archivePreparation, installerCommand, validExecutionUser } from "./setup.ts";

export { slotOf } from "./grants.ts";
export function directory(dataDir?: string) {
	const dir = process.env.PI_HYDRA_DIR ?? (dataDir ? join(dataDir, "hydra") : undefined);
	if (!dir?.startsWith("/")) throw new Error("Set PI_HYDRA_DIR to the private parent directory.");
	return dir;
}

// Keep the full relay origin in private parent state. The settings view
// needs only the capabilities, never the download URL or endpoint identity.
export function validRoute(route: string) {
	if (route === "auto" || route === "public") return true;
	const direct = /^([0-9.]+):([0-9]{1,5})$/.exec(route);
	if (direct)
		return direct[1] !== "0.0.0.0" && isIPv4(direct[1] ?? "") && Number(direct[2]) > 0 && Number(direct[2]) <= 65535;
	if (route.startsWith("auto+")) return route.startsWith("auto+https://") && validOrigin(route.slice(5));
	return validOrigin(route);
}
function mode(route: string) {
	if (!validRoute(route)) return "unavailable";
	if (route === "auto" || route === "public") return route;
	if (route.startsWith("auto+")) return "private-auto";
	return route.includes("://") ? "private" : "direct";
}
const distributionLimit = 4096;

export async function setupMode(dir: string) {
	return withStateDirectory(dir, async (root) => {
		const contents = await readStateFile(statePath(root, "distribution"), distributionLimit);
		return mode(contents.trim().split(/\s+/)[0] ?? "");
	}).catch(() => "unavailable");
}
function clientRoute(parent: string, options?: PairingOptions) {
	if (!options) return parent;
	const current = mode(parent);
	if (current !== options.mode || current === "unavailable")
		throw new Error("Parent settings changed. Reopen machine settings.");
	const { rendezvous, relay } = options;
	if (rendezvous && current !== "auto" && current !== "private-auto")
		throw new Error("Rendezvous is disabled on this parent.");
	if (relay && (current === "direct" || !relay.startsWith("https://") || !validOrigin(relay)))
		throw new Error("Use an HTTPS relay origin without a path, credentials or query.");
	const route = rendezvous ? parent : parent === "auto" ? "public" : parent.replace(/^auto\+/, "");
	return relay ? `${route},${relay}` : route;
}

async function readDistribution(root: FileHandle, options?: PairingOptions | "no-lookup") {
	const peer = await readStateFile(statePath(root, "public"), 64);
	const [address, base, x64, arm64, extra] = (await readStateFile(statePath(root, "distribution"), distributionLimit))
		.trim()
		.split(/\s+/);
	const release = base && parseReleaseBase(base);
	if (
		extra !== undefined ||
		!address ||
		!validRoute(address) ||
		!release ||
		!x64 ||
		!arm64 ||
		![peer, x64, arm64].every((v) => /^[a-f0-9]{64}$/.test(v))
	)
		throw new Error("Invalid Hydra distribution settings.");
	const route = clientRoute(
		address,
		options === "no-lookup" ? { mode: mode(address), rendezvous: false, relay: "" } : options,
	);
	return { peer, route, base: release.base, x64, arm64 };
}

const installLease = ".provisioning";
const leaseBytes = 32;
const invitationMs = 10 * 60_000;

function missing(error: unknown) {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function statEntry(folder: FileHandle, name: string) {
	return lstat(statePath(folder, name)).catch((error) => {
		if (!missing(error)) throw error;
	});
}

async function fresh(folder: FileHandle, name: string) {
	const stamp = await statEntry(folder, name);
	if (!stamp) return false;
	if (!stamp.isFile() || stamp.uid !== process.geteuid?.()) throw new Error("Invalid Hydra invitation state.");
	const age = Date.now() - stamp.mtimeMs;
	return age >= 0 && age < invitationMs;
}

async function withUnpairedSlot<T>(root: FileHandle, slot: string, use: (folder: FileHandle) => Promise<T>) {
	return withStateDirectory(statePath(root, slot), async (folder) => {
		if (await statEntry(folder, "peer")) throw new Error("Already paired.");
		return use(folder);
	});
}

async function writeTicket(folder: FileHandle, authorize?: CheckAuthority) {
	const file = statePath(folder, "invite");
	const ticket = randomBytes(32).toString("hex");
	const pending = statePath(folder, ".invite.pending");
	await rm(pending, { force: true }); // Inactive staging from an interrupted rotation.
	const handle = await open(pending, "wx", 0o600);
	let published = false;
	try {
		try {
			await handle.writeFile(ticket);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await authorize?.();
		await rename(pending, file);
		published = true;
		await folder.sync();
		await authorize?.();
		return ticket;
	} catch (error) {
		// Roll forward, never restore the ticket that this rotation superseded.
		await rm(published ? file : pending, { force: true });
		await folder.sync();
		throw error;
	}
}

async function removeIfEqual(folder: FileHandle, name: string, expected: string) {
	const file = statePath(folder, name);
	const value = await readStateFile(file, expected.length).catch((error) => {
		if (!missing(error)) throw error;
	});
	if (value === expected) await rm(file);
}

async function retireTicket(dir: string, slot: string, ticket?: string, lease?: string) {
	return locked(dir, (root) =>
		withStateDirectory(statePath(root, slot), async (folder) => {
			if (ticket) {
				await removeIfEqual(folder, "invite", ticket);
				await removeIfEqual(folder, ".invite.claiming", ticket);
				await folder.sync();
			}
			if (lease) {
				await removeIfEqual(folder, installLease, lease);
				await folder.sync();
			}
		}),
	).catch((error) => {
		// Removal of the slot or consumption of the invitation is already safe.
		if (!missing(error)) throw error;
	});
}

// The sidecar and Pi run under the same trusted account. Never derive paths or
// shell syntax from machine names. No invitation travels to the download site.
async function createInvitation(dir: string, machine: string, options?: PairingOptions, authorize?: CheckAuthority) {
	const executionUser = options?.executionUser ?? "";
	if (!validExecutionUser(executionUser)) throw new Error("Invalid Hydra execution account.");
	const slot = slotOf(machine);
	let issued: string | undefined;
	try {
		const result = await locked(dir, async (root) => {
			await authorize?.();
			const setup = await readDistribution(root, options);
			const ticket = await withUnpairedSlot(root, slot, async (folder) => {
				if (await fresh(folder, installLease)) throw new Error("An approved Hydra installation is in progress.");
				issued = await writeTicket(folder, authorize);
				return issued;
			});
			return { ...setup, ticket };
		});
		// Closing the slot and lock descriptors can yield, too. Never deliver a
		// record to a caller who has since lost access. Retire only our own grant.
		await authorize?.();
		const { peer, route, ticket, ...assets } = result;
		return { ...assets, executionUser, record: `${peer} ${route} ${slot} ${ticket}` };
	} catch (error) {
		if (issued) await retireTicket(dir, slot, issued);
		throw error;
	}
}

export async function inviteRecord(dir: string, machine: string, options: PairingOptions, authorize?: CheckAuthority) {
	return (await createInvitation(dir, machine, options, authorize)).record;
}

export async function invite(dir: string, machine: string, options?: PairingOptions, authorize?: CheckAuthority) {
	const { base, x64, arm64, executionUser, record } = await createInvitation(dir, machine, options, authorize);
	return installationBlock({ base, x64, arm64 }, executionUser, record);
}

export function installationBlock(
	{ base, x64, arm64 }: Parameters<typeof archivePreparation>[0],
	executionUser: string,
	record: string,
) {
	return [
		`(`,
		`  set +x +v; set -eu; umask 077`,
		...archivePreparation({ base, x64, arm64 }).map((line) => `  ${line}`),
		`  ${installerCommand(executionUser)} <<'HYDRA_PAIRING'`,
		record,
		`HYDRA_PAIRING`,
		`)`,
	].join("\n");
}

async function readProvisionDistribution(root: FileHandle) {
	if (!(await lstat(statePath(root, "connect"))).isSocket()) throw new Error("The Hydra parent needs to be running.");
	return readDistribution(root, "no-lookup");
}

export function provisionDistribution(dir: string, machine: string) {
	return withStateDirectory(dir, (root) =>
		withUnpairedSlot(root, slotOf(machine), () => readProvisionDistribution(root)),
	);
}
export type ProvisionDistribution = Awaited<ReturnType<typeof provisionDistribution>>;

async function checkProvisionDistribution(root: FileHandle, expected: ProvisionDistribution) {
	const current = await readProvisionDistribution(root);
	if ((["peer", "route", "base", "x64", "arm64"] as const).some((key) => current[key] !== expected[key]))
		throw new Error("The Hydra parent distribution changed after review.");
}

export async function provisionInvitation(
	dir: string,
	machine: string,
	expected: ProvisionDistribution,
	authorize: CheckAuthority,
) {
	const slot = slotOf(machine);
	let lease: string | undefined;
	let ticket: string | undefined;
	try {
		const issued = await locked(dir, (root) =>
			withUnpairedSlot(root, slot, async (folder) => {
				await authorize();
				await checkProvisionDistribution(root, expected);
				if (await fresh(folder, installLease)) throw new Error("An approved Hydra installation is in progress.");
				if ((await fresh(folder, "invite")) || (await fresh(folder, ".invite.claiming")))
					throw new Error("An invitation is already pending.");
				const file = statePath(folder, installLease);
				await rm(file, { force: true });
				const nonce = randomBytes(leaseBytes / 2).toString("hex");
				const handle = await open(file, "wx", 0o600);
				lease = nonce;
				try {
					await handle.writeFile(nonce);
					await handle.sync();
				} finally {
					await handle.close();
				}
				// Make the lease durable before publishing an invitation. A crash
				// leaves the slot fenced only for the invitation's normal lifetime.
				await folder.sync();
				ticket = await writeTicket(folder, authorize);
				return { nonce, ticket };
			}),
		);
		await authorize();
		return {
			record: `${expected.peer} ${expected.route} ${slot} ${issued.ticket}\n`,
			validate: () =>
				locked(dir, (root) =>
					withUnpairedSlot(root, slot, async (folder) => {
						await checkProvisionDistribution(root, expected);
						if (
							!(await fresh(folder, installLease)) ||
							!(await fresh(folder, "invite")) ||
							(await readStateFile(statePath(folder, installLease), leaseBytes)) !== issued.nonce ||
							(await readStateFile(statePath(folder, "invite"), 64)) !== issued.ticket
						)
							throw new Error("The Hydra installation invitation changed.");
					}),
				),
			retire: () => retireTicket(dir, slot, issued.ticket, issued.nonce),
		};
	} catch (error) {
		if (lease) await retireTicket(dir, slot, ticket, lease);
		throw error;
	}
}
