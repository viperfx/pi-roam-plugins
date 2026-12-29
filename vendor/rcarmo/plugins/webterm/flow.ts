/** One input operation can paste at most 256 KiB before JSON framing. */
export const MAX_INPUT_BYTES = 256 * 1024;
/** Match the host's raw WebSocket message limit, including JSON escaping. */
export const MAX_INPUT_FRAME_BYTES = 1024 * 1024;
/** More than the full retained replay, but bounded per connection. */
export const MAX_SOCKET_OUTPUT_BYTES = 1024 * 1024;
const INPUT_BYTES_PER_SECOND = 128 * 1024;
const MIN_INPUT_CHARGE = 512;

/** Charge every write and resize against the same budget, regardless of caller or socket. */
export class TerminalInputBudget {
	#remaining = MAX_INPUT_BYTES;
	#at = performance.now();

	take(bytes: number, now = performance.now()): boolean {
		const elapsed = Math.max(0, now - this.#at);
		this.#at = now;
		this.#remaining = Math.min(MAX_INPUT_BYTES, this.#remaining + (elapsed * INPUT_BYTES_PER_SECOND) / 1000);
		const charge = Math.max(bytes, MIN_INPUT_CHARGE);
		if (charge > this.#remaining) return false;
		this.#remaining -= charge;
		return true;
	}
}
