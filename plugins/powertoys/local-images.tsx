// Use Pi's conversation path resolver and the reader's own Files permissions. Never
// guess a machine from a path, search for a similar file, or expose a download URL.
import { BACKGROUND_CONTEXT, type JsonValue, type SessionId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { Files } from "@earendil-works/pi-roam/v1/files";
import { type ConversationKey, inputMentions } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation, type ChatData, ChatEntry } from "@earendil-works/pi-roam/v1/sessions";
import { type EntryRecord, useHeld, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { MentionTypes, type PathReaderProps, type PathReading } from "@earendil-works/pi-roam/v1/web/mentions";
import { useEffect, useState } from "react";
import type { PreviewImageMetadata } from "./contract.ts";
import styles from "./link-previews.module.css";
import { rasterInfo, rasterMetadata } from "./preview-raster.ts";
import { PreviewTooltip } from "./preview-tooltip.tsx";

const MAX = 5 * 1024 * 1024;
const EMPTY = [] as const;
function label(button: HTMLButtonElement) {
	return button.querySelector('[data-file-chip="name"]')?.textContent?.trim() ?? "";
}
const FILE_BUTTON = 'button[data-mention-open="pi.files.file"]';
const CHECK_WINDOW_MS = 30_000;

export type LocalPath = { readonly button: HTMLButtonElement; readonly name: string; readonly written: string };

type PathNames = Pick<LocalPath, "name" | "written">;

function namesMatch(a: PathNames, b: PathNames) {
	return a.name === b.name && a.written === b.written;
}

export function sameLocalPath(a: LocalPath, b: LocalPath | undefined) {
	return b !== undefined && a.button === b.button && namesMatch(a, b);
}

function pathOf(button: HTMLButtonElement): LocalPath {
	return { button, name: label(button), written: said(button) };
}

// A checked answer path swaps its button for a native quick-look button. A known mention also has
// quick look, but its label need not name that file in the working folder. Only carry eligibility
// across the exact slot of a previously accepted path chip after a press, never by name alone.
export function localPathChecks() {
	const checked = new WeakMap<HTMLButtonElement, { row: Element; path: PathNames }>();
	const replacements = new WeakMap<HTMLButtonElement, HTMLButtonElement>();
	let pressed:
		| {
				path: LocalPath;
				row: Element;
				parent: Element;
				before: ChildNode | null;
				after: ChildNode | null;
		  }
		| undefined;
	let expiry: ReturnType<typeof setTimeout> | undefined;
	function clear() {
		clearTimeout(expiry);
		expiry = undefined;
		pressed = undefined;
	}
	return {
		clear,
		press(row: Element, path: LocalPath) {
			clear();
			const { button } = path;
			const parent = button.parentElement;
			if (!parent || button.hasAttribute("data-mention-look") || !namesMatch(path, pathOf(button))) return;
			pressed = {
				path,
				row,
				parent,
				before: button.previousSibling,
				after: button.nextSibling,
			};
			expiry = setTimeout(clear, CHECK_WINDOW_MS);
		},
		refresh() {
			if (!pressed) return;
			const { path, row, parent, before, after } = pressed;
			const { button } = path;
			if (
				!row.isConnected ||
				row.hasAttribute("data-pending") ||
				button.querySelector("[data-mention-unavailable]")
			) {
				clear();
				return;
			}
			if (button.isConnected && !button.hasAttribute("data-mention-look")) {
				if (button.parentElement !== parent || !namesMatch(path, pathOf(button))) clear();
				return;
			}
			clear();
			const next = before === null ? parent.firstChild : before.nextSibling;
			if (
				(!before || before.parentNode === parent) &&
				next instanceof HTMLButtonElement &&
				next.parentNode === parent &&
				next.nextSibling === after &&
				next.closest("[data-transcript-answer]") === row &&
				next.matches(`${FILE_BUTTON}[data-mention-look]`) &&
				namesMatch(path, pathOf(next))
			) {
				checked.set(next, { row, path: { name: path.name, written: path.written } });
				replacements.set(button, next);
			}
		},
		allows(row: Element, path: LocalPath) {
			const previous = checked.get(path.button);
			return previous?.row === row && namesMatch(previous.path, path);
		},
		continues(previous: LocalPath, current: LocalPath) {
			return (
				namesMatch(previous, current) &&
				(previous.button === current.button || replacements.get(previous.button) === current.button)
			);
		},
	};
}

export function localPaths(row: Element, checks: ReturnType<typeof localPathChecks>) {
	const answer = row.hasAttribute("data-transcript-answer");
	if (row.hasAttribute("data-pending") || (answer && !row.querySelector("[data-transcript-answer-foot]"))) return [];
	const files = new Map<string, LocalPath>();
	const selector = `${answer ? "[data-transcript-markdown]" : "p"} ${FILE_BUTTON}`;
	for (const button of row.querySelectorAll<HTMLButtonElement>(selector)) {
		const path = pathOf(button);
		if (
			(!answer || !button.hasAttribute("data-mention-look") || checks.allows(row, path)) &&
			!button.closest(
				"blockquote,pre,[data-transcript-quoted],[data-transcript-drawn],[data-transcript-agent-output]",
			) &&
			!button.querySelector("[data-mention-unavailable]") &&
			/\.(png|jpe?g|webp)$/i.test(path.name)
		)
			files.set(path.written, path);
		if (files.size === 3) break;
	}
	return [...files.values()];
}
function said(button: HTMLButtonElement) {
	return button.querySelector('[data-file-chip="said"]')?.textContent?.slice(1) ?? label(button);
}

export function LocalFiles({ row, files }: { row: Element; files: LocalPath[] }) {
	const reader = useRegistry(MentionTypes)?.get("pi.files.file")?.value.page.pathReader;
	const session = row.closest<HTMLElement>("[data-coding-session],[data-transcript-session]");
	const id = session?.dataset.codingSession ?? session?.dataset.transcriptSession;
	const conversation = row.closest<HTMLElement>("[data-transcript]")?.dataset.transcript;
	if (!id || conversation === undefined) return null;
	if (row.hasAttribute("data-transcript-user")) {
		const key = row.closest("[data-row-key]")?.getAttribute("data-row-key");
		if (!key || !/^e:[1-9]\d*$/.test(key)) return null;
		return (
			<SentFiles
				key={`${id}:${conversation}:${key}`}
				session={id as SessionId}
				conversation={conversation as ConversationKey}
				entry={Number(key.slice(2)) as EntryRecord["id"]}
				files={files}
			/>
		);
	}
	if (!reader) return null;
	return (
		<ResolvedFiles
			key={`${id}:${conversation}`}
			Reader={reader}
			session={id as SessionId}
			conversation={conversation as ConversationKey}
			files={files}
		/>
	);
}
type RowFiles = { session: SessionId; conversation: ConversationKey; files: LocalPath[] };
// An upload can be on a different machine. Read just this committed message as
// the reader, and use its stored subjects, never a guess based on a short label.
function SentFiles({ session, conversation, entry, files }: RowFiles & { entry: EntryRecord["id"] }) {
	const hold = useHeld(AgentConversation, { session, conversation }, EMPTY);
	const reader = hold.kind === "ready" ? hold.held.can.read : undefined;
	const [subjects, setSubjects] = useState<Map<string, unknown>>();
	useEffect(() => {
		if (!reader) return;
		const controller = new AbortController();
		const ctx = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
		void reader
			.entries({ minEntry: entry, maxEntry: entry, limit: 1 }, ctx)
			.then(({ items }) => {
				const saved = items[0] as EntryRecord | undefined;
				if (controller.signal.aborted || saved?.id !== entry) return;
				const mentions = saved.kind === ChatEntry.kind ? (saved.data as ChatData).mentions : inputMentions(saved);
				const found = new Map<string, unknown>();
				for (const { type, label, subject } of mentions) {
					if (type === "pi.files.file") found.set(label, found.has(label) ? null : subject);
				}
				setSubjects(found);
			})
			.catch(() => {});
		return () => controller.abort();
	}, [entry, reader]);
	return reader && subjects ? (
		<FileList session={session} files={files} resolve={(chip) => subjects.get(chip.written)} />
	) : null;
}
function ResolvedFiles({
	Reader,
	session,
	conversation,
	files,
}: RowFiles & { Reader: React.ComponentType<PathReaderProps<JsonValue>> }) {
	const [reading, report] = useState<PathReading<JsonValue>>();
	return (
		<>
			<Reader where={{ workspace: session, session, conversation }} report={report} />
			<FileList session={session} files={files} resolve={(chip) => reading?.place(chip.name)?.subject} />
		</>
	);
}
function FileList({
	session,
	files,
	resolve,
}: {
	session: SessionId;
	files: LocalPath[];
	resolve: (chip: LocalPath) => unknown;
}) {
	return (
		<>
			{files.map((chip) => {
				const file = resolve(chip);
				if (
					!file ||
					typeof file !== "object" ||
					!("path" in file) ||
					typeof file.path !== "string" ||
					!/\.(png|jpe?g|webp)$/i.test(file.path) ||
					!("machine" in file) ||
					typeof file.machine !== "string"
				)
					return null;
				return (
					<LocalImage
						key={JSON.stringify([file.machine, file.path, chip.written])}
						session={session}
						machine={file.machine as MachineId}
						path={file.path}
						chip={chip}
					/>
				);
			})}
		</>
	);
}

function LocalImage({
	session,
	machine,
	path,
	chip,
}: {
	session: SessionId;
	machine: MachineId;
	path: string;
	chip: LocalPath;
}) {
	const hold = useHeld(Files, { workspace: session, machine }, EMPTY);
	const files = hold.kind === "ready" ? hold.held.plain : undefined;
	const [preview, setPreview] = useState<{ src: string; metadata: PreviewImageMetadata }>();
	useEffect(() => {
		if (!files) return;
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
		const ctx = withAbortSignal(signal, BACKGROUND_CONTEXT);
		let objectUrl: string | undefined;
		async function load() {
			if (!files) return;
			const info = await files.info({ path }, ctx);
			if (info.kind !== "file" || !info.size || info.size > MAX) return;
			const { url } = await files.download({ path, lasts: "once" }, ctx);
			const target = new URL(url, window.location.origin);
			if (target.origin !== window.location.origin) return;
			const response = await fetch(target, {
				signal,
				mode: "same-origin",
				credentials: "omit",
				cache: "no-store",
				redirect: "error",
				referrerPolicy: "no-referrer",
			});
			if (!response.ok || !response.body) return;
			const reader = response.body.getReader();
			const bytes = new Uint8Array(info.size);
			let offset = 0;
			try {
				while (true) {
					const { value, done } = await reader.read();
					if (done) break;
					if (offset + value.length > bytes.length) return;
					bytes.set(value, offset);
					offset += value.length;
				}
			} finally {
				void reader.cancel().catch(() => {});
			}
			if (signal.aborted || offset !== bytes.length) return;
			const raster = rasterInfo(bytes);
			if (!raster) return;
			objectUrl = URL.createObjectURL(new Blob([bytes], { type: raster.mime }));
			setPreview({ src: objectUrl, metadata: rasterMetadata(raster, bytes.length) });
		}
		void load().catch(() => {});
		return () => {
			controller.abort();
			if (objectUrl) URL.revokeObjectURL(objectUrl);
			setPreview(undefined);
		};
	}, [files, path]);
	return preview && files ? (
		<PreviewTooltip
			image={preview.metadata}
			title={path.split(/[\\/]/).at(-1) || chip.name}
			trigger={
				<button
					type="button"
					className={styles.local}
					onClick={() => {
						const { button } = chip;
						if (
							button.isConnected &&
							button.matches(FILE_BUTTON) &&
							!button.querySelector("[data-mention-unavailable]") &&
							namesMatch(chip, pathOf(button))
						)
							button.click();
					}}
				>
					<img src={preview.src} alt={chip.name} onError={() => setPreview(undefined)} />
				</button>
			}
		/>
	) : null;
}
