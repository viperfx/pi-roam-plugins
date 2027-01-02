export default {
	group: "collaborate",
	summary: "Keep unanswered questions open and send reviewed answers to the conversation that asked.",
	entry: "Shared: [`decisionProtocol`](protocol.ts). Server: [`serveDecisions`](service.server.ts). Worker: [`serveDelivery`](delivery.worker.ts). Web: [`decisionRequestForm`](form.web.tsx).",
	caption:
		"The first answer is visible to the agent. The second question stays in Inbox until it is answered or skipped.",
	html: `<dl class="dr-preview">
		<div><dt>Decision</dt><dd><strong>Workshop booking</strong><br>Which day and which room?</dd></div>
		<div><dt>Sent to the workshop conversation</dt><dd>Which day? Thursday.</dd></div>
		<div><dt>Still open in Inbox</dt><dd>Which room?</dd></div>
	</dl>`,
};
