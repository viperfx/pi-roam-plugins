import { outboundLifetime, untilAborted } from "../../shared/outbound-http/lifetime.server.ts";
import type { SavedConnectionDispatch } from "../../shared/saved-connection/guard.server.ts";
import {
	type ProxmoxApiRequestInput,
	type ProxmoxAuthConfig,
	type ProxmoxHttpTransport,
	requestProxmoxApi,
} from "./client.ts";

const REQUEST_MS = 7_000;
const MAX_COMMAND_BYTES = 48 * 1024;
const MAX_STDIN_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;

export type QgaTarget = { readonly node: string; readonly vmid: number };
export type QgaExit = {
	readonly exited: true;
	readonly exitCode: number | null;
	readonly signal: number | null;
	readonly stdout: string;
	readonly stderr: string;
};

const invalidResult = () => new Error("Proxmox returned an invalid guest agent response.");

function object(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidResult();
	return value as Record<string, unknown>;
}

function integer(value: unknown, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw invalidResult();
	return value;
}

function optionalText(value: unknown): string {
	if (value === undefined) return "";
	if (typeof value !== "string" || Buffer.byteLength(value) > MAX_RESPONSE_BYTES) throw invalidResult();
	return value;
}

function boolean(value: unknown) {
	if (value === true || value === 1) return true;
	if (value === false || value === 0) return false;
	throw invalidResult();
}

/** Decode only a known base64 field produced by our in-guest wrapper, never raw QGA output. */
export function decodeQgaFrame(text: string, limit: number): Buffer {
	if (text.length > 4 * Math.ceil(limit / 3)) throw invalidResult();
	const bytes = Buffer.from(text, "base64");
	if (bytes.length > limit || bytes.toString("base64") !== text) throw invalidResult();
	return bytes;
}

/** The Linux guest adapter's only QGA wire operations. No generic paths, QGA file handles or retries. */
export function qgaTransport(
	auth: ProxmoxAuthConfig,
	target: QgaTarget,
	dispatch: SavedConnectionDispatch,
	approve: (signal: AbortSignal) => Promise<void>,
	transport?: ProxmoxHttpTransport,
) {
	if (new URL(auth.baseUrl).protocol !== "https:") throw new Error("Proxmox guest work requires HTTPS.");
	if (auth.readOnly !== false || auth.allowDestructive !== true)
		throw new Error("Proxmox guest work requires cluster mutations and destructive workflows to be enabled.");
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(target.node)) throw invalidResult();
	const vmid = integer(target.vmid, 100, 999_999_999);
	const path = `/nodes/${encodeURIComponent(target.node)}/qemu/${vmid}/agent`;

	async function call(input: ProxmoxApiRequestInput, signal: AbortSignal, onDispatch?: () => void) {
		const request = outboundLifetime(signal, { ms: REQUEST_MS, message: "Proxmox guest agent request timed out." });
		try {
			const response = await requestProxmoxApi(
				{
					...auth,
					dispatch: (start) =>
						dispatch(start, async () => {
							await untilAborted(request.signal, () => approve(request.signal));
							request.check();
						}),
				},
				{ ...input, timeoutMs: REQUEST_MS },
				{
					signal: request.signal,
					transport,
					onDispatch,
					check: request.check,
					maxResponseBytes: MAX_RESPONSE_BYTES,
				},
			);
			request.check();
			return object(object(response.body).data);
		} finally {
			request.close();
		}
	}

	return {
		async start(argv: readonly string[], input: string, signal: AbortSignal, onDispatch: () => void) {
			// Proxmox base64-encodes input-data itself. Only ASCII frames go through its JSON interface.
			if (
				argv.length === 0 ||
				argv.length > 32 ||
				!argv[0]?.startsWith("/") ||
				argv.some((part) => part.includes("\0")) ||
				Buffer.byteLength(JSON.stringify(argv)) > MAX_COMMAND_BYTES ||
				input.length > MAX_STDIN_BYTES ||
				/[^\x20-\x7e\n]/.test(input)
			)
				throw new Error("The guest agent request exceeds its command or input limits.");
			const started = await call(
				{ method: "POST", path: `${path}/exec`, body: { command: argv, "input-data": input }, bodyMode: "json" },
				signal,
				onDispatch,
			);
			return integer(started.pid, 1, 2_147_483_647);
		},
		async status(pid: number, signal: AbortSignal): Promise<QgaExit | { readonly exited: false }> {
			const row = await call(
				{ method: "GET", path: `${path}/exec-status`, query: { pid: integer(pid, 1, 2_147_483_647) } },
				signal,
			);
			if (!boolean(row.exited)) return { exited: false };
			if (
				(row["out-truncated"] !== undefined && boolean(row["out-truncated"])) ||
				(row["err-truncated"] !== undefined && boolean(row["err-truncated"]))
			)
				throw new Error("The guest agent truncated its result.");
			if ((row.exitcode === undefined) === (row.signal === undefined)) throw invalidResult();
			return {
				exited: true,
				exitCode: row.exitcode === undefined ? null : integer(row.exitcode, 0, 255),
				signal: row.signal === undefined ? null : integer(row.signal, 1, 64),
				stdout: optionalText(row["out-data"]),
				stderr: optionalText(row["err-data"]),
			};
		},
	};
}
