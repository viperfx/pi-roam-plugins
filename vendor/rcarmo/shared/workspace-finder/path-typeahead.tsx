import { Button, Search, Stack } from "@earendil-works/elanor-react";
import {
	BACKGROUND_CONTEXT,
	type Context,
	isFullPath,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { DescriptionIcon, FolderIcon } from "@earendil-works/pi-roam/v1/web";
import { type FormEvent, type KeyboardEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { keepDraft } from "../draft-keys/draft-keys.ts";
import styles from "./path-typeahead.module.css";
import type { FindFilesInput, FindFilesResult } from "./schema.ts";
import {
	LruQueryCache,
	narrowCachedCandidates,
	splitHighlightedLabel,
	TYPEAHEAD_DEBOUNCE_MS,
	TYPEAHEAD_LIMIT_DEFAULT,
	type TypeaheadCandidate,
} from "./typeahead.ts";

interface SearchResults {
	readonly query: string;
	readonly items: readonly TypeaheadCandidate[];
	readonly machine: MachineId;
}

interface WorkspacePathFinderProps {
	/** Resolve a typed path before opening it. Omit for consumers that open folders themselves. */
	readonly resolvePath?: (
		path: string,
		context: Context,
	) => Promise<(Pick<TypeaheadCandidate, "path" | "kind"> & { machine: MachineId }) | undefined>;
	readonly findFiles?: ((args: FindFilesInput, context: Context) => Promise<FindFilesResult>) | undefined;
	readonly workspace: WorkspaceId;
	readonly machine: MachineId | undefined;
	readonly folder: string | undefined;
	readonly value: string;
	readonly placeholder: string;
	readonly openLabel: string;
	readonly noMatchesLabel: string;
	readonly folderLabel: string;
	readonly onChange: (next: string) => void;
	readonly onOpenFile: (path: string, resolvedMachine?: MachineId) => void;
	/** Pick a directory into the draft on click or Enter; Tab still descends to complete a child. */
	readonly pickDirectory?: boolean;
	readonly inputLabel?: string;
	readonly suggestOnFocus?: boolean;
	readonly readOnly?: boolean;
	readonly submitPending?: boolean;
	readonly onEscape?: (event: KeyboardEvent<HTMLInputElement>) => void;
}

/** Debounced, cached workspace file combobox. The consumer supplies its own authorised search and open actions. */
export function WorkspacePathFinder(props: WorkspacePathFinderProps) {
	const { workspace, machine, folder } = props;
	// Never display or reuse results after the workspace or machine changes.
	return <ScopedPathFinder key={`${workspace}\0${machine ?? ""}\0${folder ?? ""}`} {...props} />;
}

function ScopedPathFinder({
	resolvePath,
	findFiles,
	workspace,
	machine,
	folder,
	value,
	placeholder,
	openLabel,
	noMatchesLabel,
	folderLabel,
	onChange,
	onOpenFile,
	pickDirectory,
	inputLabel,
	suggestOnFocus = true,
	readOnly,
	submitPending,
	onEscape,
}: WorkspacePathFinderProps) {
	const listboxId = useId();
	const inputId = `${listboxId}-path`;
	const [open, setOpen] = useState(false);
	const [items, setItems] = useState<readonly TypeaheadCandidate[]>([]);
	const [activeIndex, setActiveIndex] = useState(0);
	const [resolvedMachine, setResolvedMachine] = useState<MachineId | undefined>(machine);
	const [cache] = useState(() => new LruQueryCache<SearchResults>());
	const latestResultsRef = useRef<SearchResults | undefined>(undefined);
	const abortRef = useRef<AbortController | null>(null);
	const timerRef = useRef<number | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const containerRef = useRef<HTMLDivElement>(null);
	const draftRef = useRef(value);
	const showList = !readOnly && open && (items.length > 0 || value.trim().length > 0);

	const activeId = showList && items[activeIndex] ? `${listboxId}-opt-${activeIndex}` : undefined;
	useEffect(() => {
		if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
	}, [activeId]);

	const showResults = useCallback((results: SearchResults | undefined) => {
		setResolvedMachine(results?.machine);
		setItems(results?.items ?? []);
		setActiveIndex(0);
	}, []);

	const cancelPending = useCallback(() => {
		if (timerRef.current !== null) {
			window.clearTimeout(timerRef.current);
			timerRef.current = null;
		}
		if (abortRef.current !== null) {
			abortRef.current.abort();
			abortRef.current = null;
		}
	}, []);

	const executeSearch = useCallback(
		(query: string, immediate: boolean) => {
			cancelPending();
			const normalizedQuery = pickDirectory ? query.trimStart() : query.trim();
			// Direct paths can be longer than a finder query.
			if (!findFiles || normalizedQuery.length > 512) {
				showResults(undefined);
				return;
			}
			const cached = cache.get(normalizedQuery);
			if (cached !== undefined) {
				latestResultsRef.current = cached;
				showResults(cached);
				return;
			}

			const latest = latestResultsRef.current;
			const narrowed =
				!immediate && latest && normalizedQuery && normalizedQuery.startsWith(latest.query)
					? narrowCachedCandidates(latest.items, normalizedQuery)
					: [];
			showResults(latest && narrowed.length > 0 ? { ...latest, items: narrowed } : undefined);
			const runRpc = async () => {
				timerRef.current = null;
				const controller = new AbortController();
				abortRef.current = controller;
				try {
					const ctx = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
					const res = await findFiles(
						{
							workspace,
							...(machine !== undefined ? { machine } : {}),
							...(folder !== undefined ? { folder } : {}),
							query: normalizedQuery,
							limit: TYPEAHEAD_LIMIT_DEFAULT,
						},
						ctx,
					);
					if (controller.signal.aborted) return;
					const results = {
						query: normalizedQuery,
						machine: res.machine,
						items: pickDirectory ? res.items.filter((item) => item.kind === "directory") : res.items,
					};
					cache.set(normalizedQuery, results);
					latestResultsRef.current = results;
					showResults(results);
				} catch {
					if (!controller.signal.aborted) showResults(undefined);
				} finally {
					if (abortRef.current === controller) abortRef.current = null;
				}
			};

			if (immediate) {
				void runRpc();
			} else {
				timerRef.current = window.setTimeout(() => {
					void runRpc();
				}, TYPEAHEAD_DEBOUNCE_MS);
			}
		},
		[cache, cancelPending, findFiles, folder, machine, pickDirectory, showResults, workspace],
	);

	useEffect(() => () => cancelPending(), [cancelPending]);
	useEffect(() => {
		if (!readOnly) return;
		cancelPending();
		setOpen(false);
	}, [readOnly, cancelPending]);
	useEffect(() => {
		if (draftRef.current === value) return;
		// A route or slot replaced the value rather than the person typing it.
		draftRef.current = value;
		cancelPending();
		setOpen(false);
	}, [value, cancelPending]);

	const changeDraft = (next: string) => {
		draftRef.current = next;
		onChange(next);
	};

	const browse = (directory: string) => {
		const windowsPath = !directory.startsWith("/") && isFullPath(directory);
		const path =
			directory.endsWith("/") || (windowsPath && directory.endsWith("\\"))
				? directory
				: `${directory}${windowsPath ? "\\" : "/"}`;
		changeDraft(path);
		setOpen(true);
		executeSearch(path, true);
	};

	const chooseCandidate = (candidate: TypeaheadCandidate) => {
		if (candidate.kind === "directory") {
			if (pickDirectory) {
				changeDraft(candidate.path);
				setOpen(false);
				cancelPending();
			} else browse(candidate.displayPath);
			return;
		}
		changeDraft(candidate.displayPath);
		setOpen(false);
		cancelPending();
		onOpenFile(candidate.path, resolvedMachine);
	};

	const handleInputChange = (nextVal: string) => {
		if (readOnly) return;
		changeDraft(nextVal);
		setOpen(true);
		executeSearch(nextVal, nextVal.endsWith("/"));
	};

	const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (keepDraft(e.nativeEvent)) return;
		if (e.key === "Escape") {
			if (open || abortRef.current) {
				e.preventDefault();
				setOpen(false);
				cancelPending();
				if (onEscape) e.stopPropagation();
			} else onEscape?.(e);
			return;
		}
		if (readOnly) return;
		if (e.key === "ArrowDown") {
			e.preventDefault();
			if (!open) {
				setOpen(true);
				executeSearch(value, true);
				return;
			}
			if (items.length > 0) {
				setActiveIndex((idx) => (idx + 1) % items.length);
			}
			return;
		}
		if (e.key === "ArrowUp") {
			e.preventDefault();
			if (open && items.length > 0) {
				setActiveIndex((idx) => (idx - 1 + items.length) % items.length);
			}
			return;
		}
		if (e.key === "Tab" && open && items.length > 0) {
			const picked = items[activeIndex];
			if (picked) {
				e.preventDefault();
				if (picked.kind === "directory") browse(picked.displayPath);
				else changeDraft(picked.displayPath);
			}
			return;
		}
		if (e.key === "Enter" && open && items.length > 0) {
			const picked = items[activeIndex];
			if (picked && (picked.displayPath === value.trim() || value.trim() !== picked.path)) {
				e.preventDefault();
				chooseCandidate(picked);
			}
		}
	};

	const handleSubmit = async (e: FormEvent) => {
		e.preventDefault();
		const trimmed = pickDirectory ? value : value.trim();
		if (!trimmed.trim() || readOnly || submitPending) return;
		setOpen(false);
		cancelPending();
		// A direct open uses the current target machine, independent of any previous query.
		if (!resolvePath) return onOpenFile(trimmed, machine);
		const controller = new AbortController();
		abortRef.current = controller;
		try {
			const target = await resolvePath(trimmed, withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
			if (!target || controller.signal.aborted) return;
			if (target.kind === "file") return onOpenFile(target.path, target.machine);
			browse(target.path);
			if (containerRef.current?.contains(document.activeElement)) inputRef.current?.focus();
		} finally {
			if (abortRef.current === controller) abortRef.current = null;
		}
	};

	return (
		<div className={styles.typeaheadWrap} ref={containerRef}>
			<form className={styles.pathBar} onSubmit={handleSubmit}>
				{inputLabel ? (
					<label className={styles.inputLabel} htmlFor={inputId}>
						{inputLabel}
					</label>
				) : null}
				<Stack direction="row" gap="xSmall" align="center">
					<Search
						ref={inputRef}
						density="compact"
						type="text"
						rootClassName={styles.inputShell}
						aria-activedescendant={activeId}
						aria-autocomplete="list"
						aria-controls={showList ? listboxId : undefined}
						aria-expanded={showList}
						aria-label={inputLabel ? undefined : placeholder}
						id={inputLabel ? inputId : undefined}
						autoComplete="off"
						className={styles.pathInput}
						data-workspace-finder-input=""
						onBlur={(e) => {
							if (!containerRef.current?.contains(e.relatedTarget as Node | null)) {
								setOpen(false);
								cancelPending();
							}
						}}
						onValueChange={handleInputChange}
						onFocus={() => {
							if (!suggestOnFocus || readOnly || draftRef.current !== value) return;
							setOpen(true);
							executeSearch(value, true);
						}}
						onKeyDown={handleKeyDown}
						placeholder={placeholder}
						readOnly={readOnly ?? false}
						role="combobox"
						spellCheck={false}
						value={value}
					/>
					<span data-workspace-finder-open="" style={{ display: "contents" }}>
						<Button
							className={styles.openButton}
							density="compact"
							disabled={readOnly || !value.trim()}
							pending={submitPending}
							hierarchy="secondary"
							type="submit"
						>
							{openLabel}
						</Button>
					</span>
				</Stack>
			</form>

			{showList ? (
				<div
					className={styles.dropdown}
					data-workspace-finder-list=""
					id={listboxId}
					role="listbox"
					aria-label={inputLabel ?? placeholder}
					tabIndex={-1}
				>
					{items.length === 0 ? (
						<div className={styles.dropdownEmpty}>{noMatchesLabel}</div>
					) : (
						items.map((item, idx) => {
							const active = idx === activeIndex;
							const segments = splitHighlightedLabel(item.displayPath, item.marks);
							return (
								<Stack
									direction="row"
									gap="xSmall"
									align="center"
									aria-selected={active}
									className={active ? `${styles.option} ${styles.optionActive}` : styles.option}
									data-workspace-finder-option={item.displayPath}
									id={`${listboxId}-opt-${idx}`}
									key={item.path}
									onMouseDown={(e) => {
										e.preventDefault();
										chooseCandidate(item);
									}}
									onMouseEnter={() => setActiveIndex(idx)}
									role="option"
									tabIndex={-1}
								>
									<span
										aria-hidden="true"
										className={
											item.kind === "directory"
												? `${styles.optionIcon} ${styles.optionFolderIcon}`
												: styles.optionIcon
										}
									>
										{item.kind === "directory" ? <FolderIcon /> : <DescriptionIcon />}
									</span>
									<span className={styles.optionLabel}>
										{segments.map((seg) =>
											seg.highlighted ? (
												<mark className={styles.matchMark} key={seg.start}>
													{seg.text}
												</mark>
											) : (
												<span key={seg.start}>{seg.text}</span>
											),
										)}
									</span>
									{item.kind === "directory" ? <span className={styles.optionMeta}>{folderLabel}</span> : null}
								</Stack>
							);
						})
					)}
				</div>
			) : null}
		</div>
	);
}
