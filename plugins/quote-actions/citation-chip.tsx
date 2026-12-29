// The citation pill (design 03): a quote-marks mark, the comment (or the quoted passage), and — in the composer — a
// pencil that re-opens the comment to edit. One pill per citation. In the composer the pencil replaces the chip in
// place with the edited comment; in the transcript the pill is static. Backspace reverts a mention chip to its
// `@<label>` text (the composer's built-in behaviour), then a second Backspace deletes that text.

import { Chip, Composer } from "@earendil-works/elanor-react";
import { EditIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import type { ChipProps, MentionChip } from "@earendil-works/pi-roam/v1/web/mentions";
import { type CSSProperties, type MouseEvent, useState } from "react";
import { citationChip, offsetOfCitation } from "./citation.ts";
import { type Anchor, CommentPopover } from "./comment-popover.tsx";
import { type CitationSubject, LABEL_CHARACTERS, oneLine } from "./contract.ts";
import { QuoteMarksIcon } from "./icons.tsx";
import { messages } from "./messages.ts";

/** The pill's visible words: the comment, else the quoted passage's start, else the chip's label. */
function pillText(subject: CitationSubject, label: string): string {
	const comment = subject.comment.trim();
	return comment !== "" ? comment : oneLine(subject.quote, LABEL_CHARACTERS) || label;
}

/** The tooltip: the comment over the full quoted passage (cut for a very long one). */
function tooltipText(subject: CitationSubject): string {
	const quote = oneLine(subject.quote, 300);
	const comment = subject.comment.trim();
	return comment === "" ? quote : `${comment}\n\n“${quote}”`;
}

const pencil: CSSProperties = {
	display: "inline-flex",
	alignItems: "center",
	border: 0,
	padding: 0,
	margin: 0,
	background: "transparent",
	color: "inherit",
	cursor: "pointer",
	font: "inherit",
};

export function CitationChip(props: ChipProps<CitationSubject>) {
	return props.place === "composer" ? <ComposerCitationChip {...props} /> : <StaticCitationChip {...props} />;
}

/** The pill in the transcript (a sent citation): static, no pencil. */
function StaticCitationChip({ subject, label, WithTooltip }: ChipProps<CitationSubject>) {
	return (
		<WithTooltip
			render={<Chip.Root data-chip-kind="citation" data-cid={subject.cid} density="compact" variant="soft" />}
			tooltip={tooltipText(subject)}
		>
			<Chip.Icon>
				<QuoteMarksIcon />
			</Chip.Icon>
			<Chip.Label>{pillText(subject, label)}</Chip.Label>
		</WithTooltip>
	);
}

/** The pill in the composer: the pencil re-opens the comment and replaces the chip in place on save. */
function ComposerCitationChip({ subject, label, WithTooltip }: ChipProps<CitationSubject>) {
	const { t } = useMessages(messages);
	const actions = Composer.useActions<MentionChip>();
	const [anchor, setAnchor] = useState<Anchor | null>(null);

	const openEdit = (event: MouseEvent<HTMLButtonElement>) => {
		event.preventDefault();
		event.stopPropagation();
		setAnchor(event.currentTarget.getBoundingClientRect());
	};

	const save = (comment: string) => {
		setAnchor(null);
		const offset = offsetOfCitation(actions.getValue(), subject.cid);
		if (offset < 0) return;
		actions.insert(citationChip({ ...subject, comment }), { at: { start: offset, end: offset + 1 } });
		actions.focus({ at: "caret" });
	};

	return (
		<>
			<WithTooltip
				render={<Chip.Root data-chip-kind="citation" data-cid={subject.cid} density="compact" variant="soft" />}
				tooltip={tooltipText(subject)}
			>
				<Chip.Icon>
					<QuoteMarksIcon />
				</Chip.Icon>
				<Chip.Label>{pillText(subject, label)}</Chip.Label>
				<button
					aria-label={t("edit")}
					contentEditable={false}
					onClick={openEdit}
					onMouseDown={(event) => event.preventDefault()}
					style={pencil}
					type="button"
				>
					<EditIcon />
				</button>
			</WithTooltip>
			{anchor === null ? null : (
				<CommentPopover
					anchor={anchor}
					initialComment={subject.comment}
					onCancel={() => setAnchor(null)}
					onSave={save}
					withSend={false}
				/>
			)}
		</>
	);
}
