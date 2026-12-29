// A group's heading in the threads list.

import { ChevronRightIcon, ExpandMoreIcon } from "@earendil-works/pi-roam/v1/web";
import styles from "../shared/projects.module.css";

/** A group's heading, which folds it. */
export function Heading({
	folded,
	onFold,
	children,
}: {
	readonly folded: boolean;
	readonly onFold: () => void;
	readonly children: string;
}) {
	return (
		<h3 className={styles.groupTitle}>
			<button aria-expanded={!folded} className={styles.fold} onClick={onFold} type="button">
				{children}
				{folded ? <ChevronRightIcon /> : <ExpandMoreIcon />}
			</button>
		</h3>
	);
}
