import type { KeptTerminals } from "@earendil-works/pi-roam/v1/server/environments";
import { WEBTERM_SCOPE } from "./contract.ts";

/** A missing connector or a failed admission is not evidence that the remote PTY is gone. */
export async function closeKeptTerminal(
	id: string,
	resolve: () => Pick<KeptTerminals, "close"> | Promise<Pick<KeptTerminals, "close">>,
): Promise<void> {
	const terminals = await resolve();
	try {
		await terminals.close(WEBTERM_SCOPE, id);
	} catch (error) {
		// Idempotent only for a not-found response from this exact kept-terminal operation.
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
}
