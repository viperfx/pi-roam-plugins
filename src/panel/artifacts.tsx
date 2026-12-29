// What the project published (documents, widgets, boards: the things living in the session that people open), as cards:
// each the artifact's own view shrunk to a picture, drawn once its card comes into sight, its name and its age.

import type { SessionId, ThingId } from "@earendil-works/pi-roam/v1";
import { HostedView, useKindIcon, useMessages } from "@earendil-works/pi-roam/v1/web";
import { TimeAgo } from "@earendil-works/pi-roam/v1/web/sessions";
import { useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ComponentType, useEffect, useRef, useState } from "react";
import { messages } from "../../messages.ts";
import styles from "../shared/projects.module.css";
import { Heading } from "./heading.tsx";
import { useSeenItems } from "./seen.ts";
import { useArtifacts } from "./use-artifacts.ts";

/** How many draw their own view, the newest: each is a live view. */
const DRAWN = 8;

const NO_PIECE: readonly string[] = [];
const STAY = () => {};

export function Artifacts({
	session,
	folded,
	onFold,
}: {
	readonly session: SessionId;
	readonly folded: boolean;
	readonly onFold: () => void;
}) {
	const { t } = useMessages(messages);
	const items = useArtifacts(session);
	const iconOf = useKindIcon();
	const side = useSessionSide();
	const [seen, see] = useSeenItems(session);
	if (items.kind !== "ready" || side === undefined) return null;
	const { rows } = items;
	if (rows.length === 0) return null;
	return (
		<section aria-label={t("artifacts")} className={styles.group} data-projects-artifacts="">
			<Heading folded={folded} onFold={onFold}>
				{t("artifacts")}
			</Heading>
			{folded ? null : (
				<div className={styles.artifacts}>
					{rows.map((row, at) => {
						// Every row of this list has a thing's page, so it is a thing.
						const thing = row.row as ThingId;
						return (
							<button
								className={styles.artifact}
								data-projects-artifact=""
								key={thing}
								onClick={() => {
									see(thing, row.touchedAt);
									side.open(thing);
								}}
								title={row.name}
								type="button"
							>
								<Preview drawn={at < DRAWN} Icon={iconOf(row.kind)} session={session} thing={thing} />
								{row.touchedAt > (seen[thing] ?? 0) ? (
									<span className={styles.artifactNew}>{t("new")}</span>
								) : null}
								<span className={styles.artifactFoot}>
									<span className={styles.artifactName}>{row.name}</span>
									<TimeAgo at={row.touchedAt} className={styles.threadTime} />
								</span>
							</button>
						);
					})}
				</div>
			)}
		</section>
	);
}

/** An artifact's view as a picture: nothing in it takes a press, the keyboard or a screen reader's attention. */
function Preview({
	session,
	thing,
	drawn,
	Icon,
}: {
	readonly session: SessionId;
	readonly thing: ThingId;
	readonly drawn: boolean;
	readonly Icon: ComponentType;
}) {
	const box = useRef<HTMLSpanElement>(null);
	const [inSight, setInSight] = useState(false);
	useEffect(() => {
		if (box.current === null) return;
		const observer = new IntersectionObserver((entries) => {
			if (entries.some(({ isIntersecting }) => isIntersecting)) setInSight(true);
		});
		observer.observe(box.current);
		return () => observer.disconnect();
	}, []);
	return (
		<span aria-hidden className={styles.artifactView} ref={box}>
			<Icon />
			{drawn && inSight ? (
				<span className={styles.artifactPage} inert>
					<HostedView onPiece={STAY} piece={NO_PIECE} target={{ kind: "thing", workspace: session, thing }} />
				</span>
			) : null}
		</span>
	);
}
