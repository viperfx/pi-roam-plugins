import {
	type CodeColors,
	CodeLines,
	codeLanguage,
	type ShownLines,
	useCodeColors,
} from "@earendil-works/pi-roam/v1/web";
import { Fragment, type ReactNode, useCallback, useMemo, useState } from "react";
import { type DiffLine, type DiffPart, diffParts } from "./diff.ts";
import styles from "./tracker.module.css";

function DiffRow({ line, children }: { line: DiffLine; children?: ReactNode }) {
	return (
		<>
			<span className={styles.diffLine} data-diff-kind={line.kind}>
				{children ?? line.text}
			</span>
			{line.newline ? "\n" : null}
		</>
	);
}

function source(lines: readonly DiffLine[], side: "remove" | "add") {
	const indices: number[] = [];
	const code: string[] = [];
	for (const line of lines) {
		const include = line.kind === side || line.kind === "context";
		indices.push(include ? code.length : -1);
		if (include) code.push(line.text.slice(1));
	}
	return { indices, code: code.join("\n") };
}

function sourceWindow(indices: readonly number[], shown: ShownLines | undefined): ShownLines | undefined {
	if (!shown) return undefined;
	let from = Infinity;
	let to = 0;
	for (let i = shown.from; i < Math.min(shown.to, indices.length); i++) {
		const index = indices[i]!;
		if (index < 0) continue;
		from = Math.min(from, index);
		to = index + 1;
	}
	return to ? { from, to } : undefined;
}

const tokensAt = ({ from, lines }: CodeColors, at: number) => (at >= 0 ? lines[at - from] : undefined);

function HunkText({ part }: { part: DiffPart }) {
	const [shown, setShown] = useState<ShownLines>();
	const { lines, oldPath, newPath } = part;
	const old = useMemo(() => source(lines, "remove"), [lines]);
	const next = useMemo(() => source(lines, "add"), [lines]);
	const oldWindow = sourceWindow(old.indices, shown);
	const newWindow = sourceWindow(next.indices, shown);
	// The two versions have separate grammar state, restarted at each hunk because
	// the intervening source is absent. Only ask for spans in the native visible window.
	const oldColors = useCodeColors(old.code, oldWindow && oldPath ? codeLanguage(oldPath) : undefined, oldWindow);
	const newColors = useCodeColors(next.code, newWindow && newPath ? codeLanguage(newPath) : undefined, newWindow);
	const raw = useMemo(() => lines.map(({ text }) => text), [lines]);
	const colors = useMemo(() => {
		if (!shown || (!oldColors.lines.length && !newColors.lines.length)) return { from: 0, lines: [] };
		const { from, to } = shown;
		return {
			from,
			lines: lines.slice(from, to).map((line, i) => {
				const index = from + i;
				const tokens =
					line.kind === "remove"
						? tokensAt(oldColors, old.indices[index]!)
						: (tokensAt(newColors, next.indices[index]!) ??
							(line.kind === "context" ? tokensAt(oldColors, old.indices[index]!) : undefined));
				return tokens ? [{ content: line.text.slice(0, 1) }, ...tokens] : [{ content: line.text }];
			}),
		};
	}, [shown, lines, oldColors, newColors, old, next]);
	const renderLine = useCallback(
		(i: number, content: ReactNode) => <DiffRow line={lines[i]!}>{content}</DiffRow>,
		[lines],
	);
	return <CodeLines lines={raw} colors={colors} onShown={setShown} line={renderLine} />;
}

export function DiffText({ raw }: { raw: string }) {
	const parts = useMemo(() => diffParts(raw), [raw]);
	return (
		<pre>
			<code dir="ltr">
				{parts.map((part, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: each part uses its immutable position in this patch.
					<Fragment key={i}>
						{part.oldPath || part.newPath ? (
							<HunkText part={part} />
						) : (
							part.lines.map((line, j) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: lines stay in patch order.
								<DiffRow key={j} line={line} />
							))
						)}
					</Fragment>
				))}
			</code>
		</pre>
	);
}
