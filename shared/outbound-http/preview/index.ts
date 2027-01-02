export default {
	group: "inspect",
	summary: "Pin the destination of a draft probe and bound the results of a raw request batch.",
	entry: "Server: [`prepareDraftPin`](draft.server.ts), [`sendNodeHttp`](transport.server.ts), [`runOutboundBatch`](batch.server.ts), [`outboundLifetime`, `untilAborted`](lifetime.server.ts).",
	caption: "A deadline after dispatch counts the request as attempted. Its late response is discarded.",
	html: `<strong>Example batch · 2 of 3 attempted</strong>
		<dl class="trace"><dt>Cluster status</dt><dd>Received</dd><dt>Node inventory</dt><dd>Deadline expired after dispatch</dd><dt>Storage</dt><dd>Skipped</dd></dl>`,
};
