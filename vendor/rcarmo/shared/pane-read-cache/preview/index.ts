export default {
	group: "inspect",
	summary: "Share matching reads between instances of a data pane.",
	entry: "Web: [`PaneReadCache`](cache.ts).",
	caption: "The two views use one request. A different window needs its own read.",
	html: `<dl><dt>Session pane · 7 days</dt><dd>18,402 tokens</dd><dt>Second pane · 7 days</dt><dd>18,402 tokens</dd><dt>Shared reads</dt><dd>1</dd></dl>`,
};
