export default {
	group: "collaborate",
	summary: "Bind UTF-8 file snapshots to their canonical path and raw bytes before saving.",
	entry: "Server: [`createFileRevisionGuard`](server.ts).",
	caption: "A changed hash stops the save and returns the newer bytes without overwriting.",
	html: `<strong>Example · roadmap board save</strong>
		<dl class="trace"><dt>Target</dt><dd><code>boards/roadmap.kanban.md</code></dd><dt>Expected</dt><dd><code>9f3a…41c0</code></dd><dt>On disk</dt><dd><code>c71e…08b2</code></dd><dt>Result</dt><dd>Stale revision — draft preserved, disk untouched.</dd></dl>`,
};
