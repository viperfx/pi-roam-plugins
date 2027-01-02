export default {
	group: "choose",
	summary: "Normalise a model allowlist and filter, partition and rank the offered models.",
	entry: "Pure: [`normalizeModelAllowlistConfig`, `filterProviderRowsForAllowlist`, `partitionAllowlistProviderRows`, `rankedModels`](model-allowlist.ts).",
	caption:
		"Two of three offered models are allowlisted. Whether an empty list allows everything or nothing is each consumer's decision.",
	html: `<dl><dt>Example provider · Fast model</dt><dd>Allowed</dd><dt>Example provider · Deep model</dt><dd>Allowed</dd><dt>Other provider · Legacy model</dt><dd>Not listed</dd></dl>`,
};
