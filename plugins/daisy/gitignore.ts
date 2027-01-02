// Git-style wildmatch over UTF-8 bytes. Never compile file text as a regular
// expression or recursively enumerate the possible splits of * and **.

const encoder = new TextEncoder();
const slash = 47;
const fold = (byte: number) => (byte >= 65 && byte <= 90 ? byte + 32 : byte);

// One code unit per byte, including for non-ASCII names. Git's ? consumes one
// byte, not a Unicode code point. String indexing also keeps the parser simple.
function bytes(text: string): string {
	if (!/[\u0080-\uFFFF]/.test(text)) return text;
	let result = "";
	for (const byte of encoder.encode(text)) result += String.fromCharCode(byte);
	return result;
}

type Atom = number | "?" | Uint8Array;
type Token = Atom | "*" | "**/" | "**";

export interface GitignoreRule {
	readonly base: readonly string[];
	readonly negated: boolean;
	readonly dirOnly: boolean;
	readonly anchored: boolean;
	readonly caseInsensitive: boolean;
	readonly tokens: readonly Token[];
	readonly minWidth: number;
}

// POSIX classes in Git patterns use ASCII. These are fixed expressions over
// a single byte; neither the class contents nor the name form an expression.
const classes = new Map([
	["alnum", /[a-zA-Z0-9]/],
	["alpha", /[a-zA-Z]/],
	["blank", /[ \t]/],
	["cntrl", /[^ -~\x80-\xff]/],
	["digit", /[0-9]/],
	["graph", /[!-~]/],
	["lower", /[a-z]/],
	["print", /[ -~]/],
	["punct", /[!-/:-@[-`{-~]/],
	["space", /[ \t\r\n\v\f]/],
	["upper", /[A-Z]/],
	["xdigit", /[a-fA-F0-9]/],
]);

/** Parse through the closing ], distinguishing escaped hyphens from ranges. */
function bracket(pattern: string, start: number, insensitive: boolean) {
	let at = start + 1;
	const inverted = pattern[at] === "!" || pattern[at] === "^";
	if (inverted) at++;
	const first = at;
	const members = new Uint8Array(256);
	let previous: number | undefined;
	let close = -1;
	while (at < pattern.length) {
		const char = pattern[at]!;
		if (char === "]" && at > first) {
			if (inverted) for (let i = 0; i < members.length; i++) members[i] = 1 - members[i]!;
			return { members, end: at };
		}
		if (char === "[" && pattern[at + 1] === ":") {
			if (close < at + 2) close = pattern.indexOf("]", at + 2);
			if (close < 0) return undefined;
			if (pattern[close - 1] === ":") {
				const name = pattern.slice(at + 2, close - 1);
				const kind = classes.get(insensitive && name === "upper" ? "lower" : name);
				if (!kind) return undefined;
				for (let i = 0; i < 128; i++) if (kind.test(String.fromCharCode(i))) members[i] = 1;
				at = close + 1;
				previous = undefined;
				continue;
			}
		}
		if (char === "-" && previous !== undefined && pattern[at + 1] !== "]") {
			at++;
			if (pattern[at] === "\\") at++;
			const end = pattern.charCodeAt(at++);
			// Git has already matched the first byte even in a reversed range.
			for (let i = previous; i <= end; i++) members[insensitive ? fold(i) : i] = 1;
			previous = undefined;
		} else {
			if (char === "\\") at++;
			previous = pattern.charCodeAt(at++);
			members[previous] = 1;
		}
	}
	return undefined;
}

function compile(pattern: string, insensitive: boolean) {
	const tokens: Token[] = [];
	let minWidth = 0;
	for (let i = 0; i < pattern.length; i++) {
		const char = pattern[i]!;
		if (char === "*") {
			const start = i;
			while (pattern[i + 1] === "*") i++;
			// Only a whole path component can be recursive. In a**/b the slash is required.
			const recursive = i > start && (start === 0 || pattern[start - 1] === "/");
			if (recursive && pattern[i + 1] === "/") {
				tokens.push("**/");
				i++;
			} else if (recursive && (i + 1 === pattern.length || pattern.startsWith("\\/", i + 1))) {
				tokens.push("**");
			} else tokens.push("*");
			continue;
		}
		minWidth++;
		if (char === "?") tokens.push("?");
		else if (char === "[") {
			const group = bracket(pattern, i, insensitive);
			if (!group) return undefined;
			tokens.push(group.members);
			i = group.end;
		} else {
			if (char === "\\" && ++i === pattern.length) return undefined;
			const byte = pattern.charCodeAt(i);
			tokens.push(insensitive ? fold(byte) : byte);
		}
	}
	return { tokens, minWidth };
}

/** Trim only unquoted trailing spaces, leaving escapes for the pattern parser. */
function trimSpaces(line: string): string {
	let end = 0;
	for (let i = 0; i < line.length; i++) {
		if (line[i] === " ") continue;
		if (line[i] === "\\") i++;
		end = i + 1;
	}
	return line.slice(0, end);
}

/** Parse a folder's rules in source order. A malformed pattern cannot match. */
export function parseGitignore(
	text: string,
	base: readonly string[],
	options: { caseInsensitive?: boolean } = {},
): GitignoreRule[] {
	const rules: GitignoreRule[] = [];
	const caseInsensitive = options.caseInsensitive ?? false;
	for (const raw of text.replace(/^\uFEFF/, "").split("\n")) {
		// Git reads each line as a NUL-terminated pattern, not the whole file.
		const nul = raw.indexOf("\0");
		let line = trimSpaces(nul < 0 ? raw.replace(/\r$/, "") : raw.slice(0, nul));
		if (!line || line.startsWith("#")) continue;
		const negated = line.startsWith("!");
		if (negated) line = line.slice(1);
		const dirOnly = line.endsWith("/");
		if (dirOnly) line = line.slice(0, -1);
		const anchored = line.includes("/");
		if (line.startsWith("/")) line = line.slice(1);
		if (!line) continue;
		const compiled = compile(bytes(line), caseInsensitive);
		if (compiled) rules.push({ base, negated, dirOnly, anchored, caseInsensitive, ...compiled });
	}
	return rules;
}

function matchesByte(atom: Atom, byte: number, insensitive: boolean) {
	if (insensitive) byte = fold(byte);
	if (typeof atom === "number") return atom === byte;
	return byte !== slash && (atom === "?" || atom[byte] === 1);
}

function isAtom(token: Token): token is Atom {
	return token !== "*" && token !== "**/" && token !== "**";
}

function matches(rule: GitignoreRule, path: string, budget: { left: number }): boolean {
	const { tokens, caseInsensitive } = rule;
	if (rule.minWidth > path.length) return false;
	// Consume fixed ends once. Literal patterns and common suffix globs never
	// allocate a table. Only ambiguous runs need dynamic programming.
	let lo = 0;
	let hi = tokens.length;
	let end = path.length;
	while (lo < hi) {
		const token = tokens[lo]!;
		if (!isAtom(token)) break;
		if (!matchesByte(token, path.charCodeAt(lo++), caseInsensitive)) return false;
	}
	if (lo === hi) return lo === end;
	while (lo < hi) {
		const token = tokens[hi - 1]!;
		if (!isAtom(token)) break;
		if (!matchesByte(token, path.charCodeAt(--end), caseInsensitive)) return false;
		hi--;
	}
	if (hi === lo + 1) {
		if (tokens[lo] === "**/") return lo === end || path.charCodeAt(end - 1) === slash;
		return tokens[lo] === "**" || !path.slice(lo, end).includes("/");
	}
	// reachable[j] means the tokens processed so far can consume j bytes.
	// Each token visits each byte at most once, regardless of wildcard count.
	const width = end - lo;
	budget.left -= (hi - lo) * (width + 1);
	if (budget.left < 0) throw new Error("Daisy stopped because .gitignore matching exceeded its work limit.");
	const reachable = new Uint8Array(width + 1);
	reachable[0] = 1;
	for (let i = lo; i < hi; i++) {
		const token = tokens[i]!;
		if (isAtom(token)) {
			for (let j = width; j > 0; j--) {
				reachable[j] = reachable[j - 1] && matchesByte(token, path.charCodeAt(lo + j - 1), caseInsensitive) ? 1 : 0;
			}
			reachable[0] = 0;
		} else if (token === "*") {
			for (let j = 1; j <= width; j++)
				if (reachable[j - 1] && path.charCodeAt(lo + j - 1) !== slash) reachable[j] = 1;
		} else {
			// **/ can consume zero directories or stop after any following /.
			const start = reachable.indexOf(1);
			if (start < 0) return false;
			for (let j = start + 1; j <= width; j++)
				if (token === "**" || path.charCodeAt(lo + j - 1) === slash) reachable[j] = 1;
		}
	}
	return reachable[width] === 1;
}

/** Test just this entry. The walk has already admitted every ancestor. */
export function gitignoreEntryIgnored(
	rules: readonly GitignoreRule[],
	rel: readonly string[],
	isDir: boolean,
): boolean {
	const budget = { left: 2_000_000 };
	const paths: string[] = [];
	for (let i = rules.length - 1; i >= 0; i--) {
		const rule = rules[i]!;
		if (rule.dirOnly && !isDir) continue;
		if (rule.base.length >= rel.length || rule.base.some((part, j) => part !== rel[j])) continue;
		const start = rule.anchored ? rule.base.length : rel.length - 1;
		paths[start] ??= bytes(rel.slice(start).join("/"));
		if (matches(rule, paths[start], budget)) return !rule.negated;
	}
	return false;
}

/** A negation cannot rescue an entry underneath an excluded directory. */
export function gitignoreIgnored(rules: readonly GitignoreRule[], rel: readonly string[], isDir: boolean): boolean {
	return rel.some((_, i) => gitignoreEntryIgnored(rules, rel.slice(0, i + 1), i + 1 < rel.length || isDir));
}
