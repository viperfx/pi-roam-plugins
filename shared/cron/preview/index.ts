export default {
	group: "integrate",
	summary: "Find the next cron firing in an IANA time zone.",
	entry: "Pure TypeScript: [`prepareCronSchedule`](cron.ts).",
	caption: "The evaluator calculates firing times. The consumer decides whether to run or skip them.",
	html: `<dl><dt>Expression</dt><dd><code>0 3 * * *</code></dd><dt>Time zone</dt><dd>Europe/Lisbon</dd><dt>Firing</dt><dd>03:00 local time</dd></dl>`,
};
