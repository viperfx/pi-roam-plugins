import { type ReactNode, useId } from "react";
import styles from "./checklist-preview.module.css";

export type ChecklistStatus = "pending" | "in_progress" | "completed";
type ChecklistId = string | number;

type ChecklistSection = {
	readonly id: ChecklistId;
	readonly heading?: string | undefined;
	readonly steps: readonly { readonly id: ChecklistId; readonly label: string; readonly status: ChecklistStatus }[];
};

export type ChecklistPreviewProps = {
	readonly title: string;
	readonly progress: string;
	readonly sections: readonly ChecklistSection[];
	readonly statusLabels: Readonly<Record<ChecklistStatus, string>>;
	readonly omittedBefore?: string | undefined;
	readonly omittedAfter?: string | undefined;
	readonly action?: ReactNode;
};

/** A read-only checklist. The caller supplies the labels, progress, visible steps and optional action. */
export function ChecklistPreview({
	title,
	progress,
	sections,
	statusLabels,
	omittedBefore,
	omittedAfter,
	action,
}: ChecklistPreviewProps) {
	const titleId = useId();
	return (
		<section aria-labelledby={titleId} className={styles.card} data-checklist-preview="">
			<header className={styles.header}>
				<h3 className={styles.title} id={titleId}>
					{title}
				</h3>
				<span className={styles.count}>{progress}</span>
				{action ? <div className={styles.action}>{action}</div> : null}
			</header>
			{omittedBefore ? <p className={styles.count}>{omittedBefore}</p> : null}
			{sections.map(({ id, heading, steps }) => (
				<div key={id}>
					{heading ? <h4 className={styles.heading}>{heading}</h4> : null}
					{/* biome-ignore lint/a11y/noRedundantRoles: Safari drops a list role without markers. */}
					{/* biome-ignore lint/a11y/useSemanticElements: this is already a native list. */}
					<ul className={styles.list} role="list">
						{steps.map(({ id, label, status }) => (
							<li
								aria-current={status === "in_progress" ? "step" : undefined}
								className={styles.item}
								data-checklist-status={status}
								key={id}
							>
								<span className={styles.glyph}>
									<ChecklistStatusGlyph status={status} />
								</span>
								<span className={styles.visuallyHidden}>{statusLabels[status]} </span>
								<span className={styles.label}>{label}</span>
							</li>
						))}
					</ul>
				</div>
			))}
			{omittedAfter ? <p className={styles.count}>{omittedAfter}</p> : null}
		</section>
	);
}

export function ChecklistStatusGlyph({ status }: { readonly status: ChecklistStatus }) {
	if (status === "completed") {
		return (
			<svg aria-hidden="true" focusable="false" viewBox="0 0 16 16">
				<path
					d="M3.5 8.5l3 3 6-7"
					fill="none"
					stroke="currentColor"
					strokeLinecap="round"
					strokeLinejoin="round"
					strokeWidth={1.8}
				/>
			</svg>
		);
	}
	if (status === "in_progress") {
		return (
			<svg aria-hidden="true" focusable="false" viewBox="0 0 16 16">
				<circle cx={8} cy={8} fill="none" r={5.5} stroke="currentColor" strokeWidth={1.5} />
				<path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" />
			</svg>
		);
	}
	return (
		<svg aria-hidden="true" focusable="false" viewBox="0 0 16 16">
			<circle cx={8} cy={8} fill="none" r={5.5} stroke="currentColor" strokeWidth={1.5} />
		</svg>
	);
}
