// The deterministic consolidation pipeline, pure and side-effect-free so it unit-tests without SQLite, a model, or a
// clock. The server's nightly job and the "consolidate now" tool both run `consolidate` over a day's captured signals:
//   orient (pick the UTC day) -> group (by session) -> digest (deterministic fallback) -> build the dated note.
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

/** The UTC calendar day (`YYYY-MM-DD`) a timestamp falls in: the key a day's signals are grouped and dated under. */
export function utcDayOf(timestampMs: number): string {
	return new Date(timestampMs).toISOString().slice(0, 10);
}

/** The `[startMs, endMs)` epoch-millisecond window of UTC day `dayIso` (`YYYY-MM-DD`). */
export function dayWindow(dayIso: string): { readonly startMs: number; readonly endMs: number } {
	const startMs = Date.parse(`${dayIso}T00:00:00.000Z`);
	if (Number.isNaN(startMs)) throw new Error(`dreamwiki: invalid day ${dayIso}`);
	return { startMs, endMs: startMs + 86_400_000 };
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

/**
 * The full dated journal note: an H1 title, an attribution/provenance line (what made it, when, from how much, with
 * which model), the body, and a `## Sources` section. This is exactly the Markdown Milestone 2 will hand to an agent
 * turn to write to the wiki (note `journal-YYYY-MM-DD`, type `Journal`).
 */
export function buildNote(input: NoteInput): string {
	const when = new Date(input.generatedAtMs).toISOString();
	const sessions = input.groups.size;
	const synthesis = input.modelName ? `synthesized with ${input.modelName}` : "deterministic digest (no model)";
	const provenance =
		`_Consolidated by viperfx.dreamwiki (Memory) at ${when} from ${input.signalsCount} ` +
		`signal${input.signalsCount === 1 ? "" : "s"} across ${sessions} session${sessions === 1 ? "" : "s"}; ${synthesis}._`;
	return [`# Journal — ${input.dayIso}`, "", provenance, "", input.body.trim(), "", buildSources(input.groups)].join(
		"\n",
	);
}
