// The bot-heartbeat (liveness ping), pure and injectable so it unit-tests without a server or the network. A ping is a
// tiny tracked task: it reuses the whole delegate machinery (mint id + nonce, store row, wake the webhook, return
// through the native result route), so its round-trip needs no new wire path.
//
// Semantics are TWO-LAYER:
//   - SYNCHRONOUS — the return reports `woke`: whether the bot's webhook accepted the doorbell (same signal delegate
//     gives). That alone confirms the webhook is reachable and the routine is wired.
//   - ASYNCHRONOUS — the bot's heartbeat returns through `POST /result/:taskId` and is delivered into the session like
//     any result. If none arrives, the watchdog times the ping task out, so the session still gets a clear notice.
//
// A full round-trip can take seconds (the bot's routine has to run), so it is NOT awaited synchronously; the heartbeat
// (or the timeout) lands in-session. Keep the ping body tiny and secret-free (it rides `wake.ts`, which never logs or
// returns the webhook URL/key).

/** The canned task text a ping delegates: instruct the bot to reply at once with a trivial heartbeat, no work. */
export function buildPingTask(): string {
	return [
		"LIVENESS PING (board heartbeat). No work is required — this only checks you are reachable and answering.",
		'Reply IMMEDIATELY by POSTing {"nonce":"<the nonce>","taskId":"<the taskId>","result":"alive"} to callbackUrl.',
		"Do not research, browse, or do anything else; just post the heartbeat.",
	].join(" ");
}

/** The human note returned from a ping, explaining what to expect next (the synchronous answer carries `woke`). */
export function buildPingNote(woke: boolean): string {
	return woke
		? "Woke the bot. Its heartbeat will arrive in this session shortly; if none comes within the task timeout, you'll get a timeout notice instead."
		: "The bot's wake webhook did not fire (waking off, no webhook config, or it failed), so no heartbeat will come. The ping task is still tracked.";
}
