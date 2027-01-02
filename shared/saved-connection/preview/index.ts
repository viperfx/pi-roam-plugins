export default {
	group: "inspect",
	summary: "Keep a saved connection’s requests and results tied to its current settings.",
	entry: "Server: [`createSavedConnectionGate`](guard.server.ts), [`planCredentialRetirement`, `serveCredentialCleanup`](credential-cleanup.server.ts). Guide: [retire saved credentials](credential-cleanup.md).",
	caption: "The guard stops further requests. A request accepted by the remote service might still take effect.",
	html: `<strong>Example · Harbour inventory</strong>
		<dl class="trace"><dt>Request</dt><dd>Read containers</dd><dt>While waiting</dt><dd>Credential cleared</dd><dt>Result</dt><dd>Read cancelled, inventory unchanged</dd></dl>`,
};
