export default {
	group: "collaborate",
	summary: "Check where a worker file write will land before creating its parent folders.",
	entry: "Worker: [`resolveWriteTarget`](worker.ts).",
	caption: "A regular file needs explicit approval to overwrite.",
	html: `<strong>Example · existing workbook</strong>
		<dl class="trace"><dt>Target</dt><dd><code>reports/capacity.xlsx</code></dd><dt>Overwrite</dt><dd><code>false</code></dd><dt>Result</dt><dd>The target already exists. Pass <code>overwrite: true</code> to replace it.</dd></dl>`,
};
