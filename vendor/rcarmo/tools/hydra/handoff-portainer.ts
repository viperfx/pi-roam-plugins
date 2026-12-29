#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { readBootstrap, readCredential } from "./handoff-ssh.ts";

const limit = 2048;
const hex = /^[a-f0-9]{64}$/;
const timeoutMs = 180_000;
type Request = (path: string, data?: object, readJson?: boolean) => Promise<Record<string, unknown>>;

export function baseUrl(value: string) {
	const url = new URL(value);
	if (
		url.protocol !== "https:" ||
		!url.hostname ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		!/^[A-Za-z0-9./_-]*$/.test(url.pathname)
	)
		throw new Error("Use a credential-free HTTPS Portainer URL");
	return url.href.replace(/\/+$/, "");
}

export async function run(request: Request, container: string, block: Buffer, signal: AbortSignal, pollMs = 1000) {
	if (!hex.test(container) || !block.length || block.length > limit || block.includes(0)) return false;
	const body = new TextDecoder("utf-8", { fatal: true }).decode(block);
	const answer = await request(`/containers/${container}/exec`, {
		AttachStdout: false,
		AttachStderr: false,
		Tty: false,
		Cmd: ["/bin/sh", "-c", body],
	});
	const id = answer.Id;
	if (typeof id !== "string" || !hex.test(id)) return false;
	// Start exactly once. Poll only inspect, including when its first response still says Running.
	await request(`/exec/${id}/start`, { Detach: true, Tty: false }, false);
	for (;;) {
		signal.throwIfAborted();
		const status = await request(`/exec/${id}/json`);
		if (status.Running === false) return status.ExitCode === 0;
		if (status.Running !== true) return false;
		await delay(pollMs, undefined, { signal });
	}
}

async function main() {
	const { values } = parseArgs({
		options: {
			url: { type: "string" },
			endpoint: { type: "string" },
			container: { type: "string" },
			"token-file": { type: "string" },
		},
	});
	const endpoint = Number(values.endpoint);
	if (!values.url || !values.container || !values["token-file"] || !Number.isSafeInteger(endpoint) || endpoint < 1)
		return false;
	const base = `${baseUrl(values.url)}/api/endpoints/${endpoint}/docker`;
	const token = (await readCredential(values["token-file"])).toString("ascii");
	if (!/^[\x21-\x7e]{1,4096}$/.test(token)) return false;
	const block = await readBootstrap(limit);
	const signal = AbortSignal.timeout(timeoutMs);
	const request: Request = async (path, data, readJson = true) => {
		const response = await fetch(base + path, {
			method: data ? "POST" : "GET",
			redirect: "error",
			signal,
			headers: { "X-API-Key": token, "Content-Type": "application/json" },
			...(data ? { body: JSON.stringify(data) } : {}),
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error("Portainer refused the request");
		}
		if (!readJson) {
			await response.body?.cancel();
			return {};
		}
		if (!response.body) throw new Error("Portainer returned no status");
		const bytes: Uint8Array[] = [];
		let size = 0;
		const reader = response.body.getReader();
		try {
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				size += chunk.value.length;
				if (size > 65_536) throw new Error("Oversized Portainer response");
				bytes.push(chunk.value);
			}
		} finally {
			await reader.cancel();
		}
		const parsed: unknown = JSON.parse(Buffer.concat(bytes, size).toString("utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid Portainer response");
		return parsed as Record<string, unknown>;
	};
	return run(request, values.container, block, signal);
}

if (import.meta.main) process.exitCode = (await main().catch(() => false)) ? 0 : 1;
