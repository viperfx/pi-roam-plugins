// The deterministic consolidation pipeline, pure and side-effect-free so it unit-tests without SQLite, a model, or a
// clock. The server's nightly job and the "consolidate now" tool both run `consolidate` over a day's captured signals:
//   orient (pick the America/Toronto day) -> group (by session) -> digest (deterministic fallback) -> build the note.
// Model synthesis, when configured, replaces only the note's body; everything else here stays deterministic. Session
// excerpts are untrusted input: this module only ever quotes them, never interprets them.

/** One captured turn signal: a slice of an assistant reply in a session, stamped on the server clock. */
export interface Signal {
	readonly session: string;
	readonly excerpt: string;
	readonly timestampMs: number;
}

/** The longest fallback digest handed to the model (keeps a day of signals well under a small model's context). */
export const MAX_DIGEST_CHARS = 24_000;

/**
 * The IANA time zone the daily journal is keyed on, matching the Grok bots' daily-journal convention (they name and
 * date `journal-YYYY-MM-DD` on the America/Toronto calendar day). Dream Wiki keys the same so its section lands in the
 * day's existing note rather than a UTC-shifted one.
 */
export const JOURNAL_TZ = "America/Toronto";

/**
 * The wall-clock of `utcMs` in `timeZone`, re-expressed as the epoch-ms of that same wall-clock read as if it were UTC.
 * `zonedWallAsUtc(ms) - ms` is the zone's UTC offset at that instant (DST-aware); the inverse of this maps a calendar
 * day's local midnight back to an epoch-ms.
 */
function zonedWallAsUtc(utcMs: number, timeZone: string): number {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hour12: false,
	}).formatToParts(new Date(utcMs));
	const map: Record<string, string> = {};
	for (const part of parts) map[part.type] = part.value;
	const hour = map.hour === "24" ? 0 : Number(map.hour);
	return Date.UTC(
		Number(map.year),
		Number(map.month) - 1,
		Number(map.day),
		hour,
		Number(map.minute),
		Number(map.second),
	);
}

/**
 * The calendar day (`YYYY-MM-DD`) a timestamp falls in, in `timeZone` (America/Toronto by default): the key a day's
 * signals are grouped and dated under. A late-evening-UTC timestamp maps to the Toronto day it belongs to, not the
 * UTC day. `en-CA` renders the date as `YYYY-MM-DD`.
 */
export function dayOf(timestampMs: number, timeZone: string = JOURNAL_TZ): string {
	return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
		new Date(timestampMs),
	);
}

/** The epoch-ms of the local midnight that begins calendar day `dayIso` in `timeZone`, resolving DST offset changes. */
function startOfZonedDay(dayIso: string, timeZone: string): number {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayIso);
	if (!match) throw new Error(`dreamwiki: invalid day ${dayIso}`);
	const wallAsUtc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0);
	// Invert the offset: guess with the wall time, then refine once against the resulting instant (covers DST edges).
	let utc = wallAsUtc - (zonedWallAsUtc(wallAsUtc, timeZone) - wallAsUtc);
	utc = wallAsUtc - (zonedWallAsUtc(utc, timeZone) - utc);
	return utc;
}

/**
 * The `[startMs, endMs)` epoch-millisecond window of calendar day `dayIso` (`YYYY-MM-DD`) in `timeZone`
 * (America/Toronto by default). The window length is not fixed at 24h: it is 23h or 25h across a DST transition.
 */
export function dayWindow(
	dayIso: string,
	timeZone: string = JOURNAL_TZ,
): { readonly startMs: number; readonly endMs: number } {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayIso);
	if (!match) throw new Error(`dreamwiki: invalid day ${dayIso}`);
	const startMs = startOfZonedDay(dayIso, timeZone);
	const nextIso = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1))
		.toISOString()
		.slice(0, 10);
	return { startMs, endMs: startOfZonedDay(nextIso, timeZone) };
}

/** The wiki note name for a day's journal entry, matching the vault's existing `journal-YYYY-MM-DD` convention. */
export function noteNameFor(dayIso: string): string {
	return `journal-${dayIso}`;
}

/** Collapses a captured excerpt to one trimmed line (signals are stored verbatim; display squashes whitespace). */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Groups a day's signals by session, in first-seen order, each session's excerpts in arrival order. */
export function groupBySession(signals: readonly Signal[]): Map<string, string[]> {
	const bySession = new Map<string, string[]>();
	for (const signal of signals) {
		const line = oneLine(signal.excerpt);
		if (line === "") continue;
		const list = bySession.get(signal.session);
		if (list) list.push(line);
		else bySession.set(signal.session, [line]);
	}
	return bySession;
}

/**
 * The deterministic fallback digest: a `### Session` section per session (latest 3 excerpts each), capped at
 * `MAX_DIGEST_CHARS`. It is both the note body when synthesis is off and the raw material handed to the model when on.
 */
export function buildDigest(groups: ReadonlyMap<string, string[]>): string {
	const lines: string[] = [];
	if (groups.size === 0) {
		lines.push("- No new session activity in this window.");
	} else {
		for (const [session, items] of groups) {
			const turns = items.length;
			lines.push(`### Session \`${session.slice(0, 8)}\` (${turns} turn signal${turns === 1 ? "" : "s"})`);
			for (const item of items.slice(-3)) lines.push(`- ${item}`);
			lines.push("");
		}
	}
	const digest = lines.join("\n").trimEnd();
	if (digest.length <= MAX_DIGEST_CHARS) return digest;
	const cut = digest.lastIndexOf("\n", MAX_DIGEST_CHARS);
	return `${digest.slice(0, cut > 0 ? cut : MAX_DIGEST_CHARS).trimEnd()}\n\n- Additional excerpts omitted.`;
}

/** The `## Sources` section: one line per session, with its full id and signal count, so a reader can navigate back. */
export function buildSources(groups: ReadonlyMap<string, string[]>): string {
	if (groups.size === 0) return "## Sources\n\n- (none)";
	const lines = ["## Sources", ""];
	for (const [session, items] of groups) {
		lines.push(`- Session \`${session}\` — ${items.length} signal${items.length === 1 ? "" : "s"}`);
	}
	return lines.join("\n");
}

/** What `buildNote` needs: the day, the grouped signals, the chosen body, and provenance for the attribution line. */
export interface NoteInput {
	readonly dayIso: string;
	readonly groups: ReadonlyMap<string, string[]>;
	/** The note body: the model's synthesized Markdown, or the deterministic digest when synthesis is off. */
	readonly body: string;
	readonly generatedAtMs: number;
	readonly signalsCount: number;
	/** The display name of the synthesis model, or `null` when the body is the deterministic digest. */
	readonly modelName: string | null;
}

/** The attribution/provenance line: what made the entry, when, from how many signals/sessions, with which model. */
export function provenanceLine(input: NoteInput): string {
	const when = new Date(input.generatedAtMs).toISOString();
	const sessions = input.groups.size;
	const synthesis = input.modelName ? `synthesized with ${input.modelName}` : "deterministic digest (no model)";
	return (
		`_Consolidated by viperfx.dreamwiki (Memory) at ${when} from ${input.signalsCount} ` +
		`signal${input.signalsCount === 1 ? "" : "s"} across ${sessions} session${sessions === 1 ? "" : "s"}; ${synthesis}._`
	);
}

/**
 * The source-labelled `## Dream Wiki (Roam)` section heading, matching the Grok bots' daily-journal convention of
 * `## <source> (<origin>)` (e.g. `## Chief of Staff (Grok)`). The exact run time lives in the provenance line just
 * underneath, so same-day appended runs are still distinguishable.
 */
export function consolidationHeading(): string {
	return "## Dream Wiki (Roam)";
}

/**
 * One consolidation section: a timestamped heading, the provenance line, the body, and a `## Sources` list. This is
 * the unit **appended** to an existing day note (`wiki.append_to_note`), and the body of a new note's first section.
 */
export function buildConsolidationSection(input: NoteInput): string {
	return [
		consolidationHeading(),
		"",
		provenanceLine(input),
		"",
		input.body.trim(),
		"",
		buildSources(input.groups),
	].join("\n");
}

/**
 * The YAML frontmatter that types the note as a `Journal` for the vault's typed-note system, dated at ISO midnight UTC
 * of the America/Toronto calendar day. Without it the note lands untyped; the `date` and the H1 title must match the
 * wiki's existing convention (the Grok bots date on the America/Toronto day too).
 */
export function buildFrontmatter(dayIso: string): string {
	return ["---", "type: Journal", `date: ${dayIso}T00:00:00.000Z`, "---"].join("\n");
}

/** The H1 title for a day's journal note: `# Journal YYYY-MM-DD` with a plain space, matching the wiki convention. */
export function buildTitle(dayIso: string): string {
	return `# Journal ${dayIso}`;
}

/**
 * The full dated journal note for a **new** note (`wiki.create_note`): YAML frontmatter typing it as `Journal`, the H1
 * title (`# Journal YYYY-MM-DD`, plain space), then the first consolidation section. Appended runs later add further
 * `## Dream Wiki (Roam)` sections via `buildConsolidationSection` (frontmatter and title omitted, so they are never
 * duplicated), so create and append read uniformly. Also the Markdown returned by "consolidate now" for inspection.
 * Wiki note `journal-YYYY-MM-DD`, type `Journal`.
 */
export function buildNote(input: NoteInput): string {
	return [buildFrontmatter(input.dayIso), "", buildTitle(input.dayIso), "", buildConsolidationSection(input)].join(
		"\n",
	);
}
