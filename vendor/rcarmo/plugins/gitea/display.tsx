import type { Preference } from "@earendil-works/pi-roam/v1";
import { CheckRow, ErrorLine, RowList, RowNote, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import { useMemo } from "react";
import {
	GiteaCommitChartPreference,
	GiteaCommitsPreference,
	GiteaIssuesPreference,
	GiteaPullsPreference,
	GiteaStarsPreference,
} from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./tracker.module.css";

export type ActivityDisplay = {
	stars: boolean;
	issues: boolean;
	pulls: boolean;
	commitChart: boolean;
	commits: boolean;
};

export function useActivityDisplay(): ActivityDisplay {
	const [stars] = usePreference(GiteaStarsPreference);
	const [issues] = usePreference(GiteaIssuesPreference);
	const [pulls] = usePreference(GiteaPullsPreference);
	const [commitChart] = usePreference(GiteaCommitChartPreference);
	const [commits] = usePreference(GiteaCommitsPreference);
	return useMemo(() => ({ stars, issues, pulls, commitChart, commits }), [stars, issues, pulls, commitChart, commits]);
}

function DisplayCheck({ preference, label }: { preference: Preference<boolean>; label: string }) {
	const [checked, save] = usePreference(preference);
	const action = useAction();
	return (
		<>
			<CheckRow
				label={label}
				checked={checked}
				disabled={action.pending}
				onChange={(next) => void action.run((ctx) => save(next, ctx))}
			/>
			<ErrorLine text={action.error} />
		</>
	);
}

export function DisplayPreferences() {
	const { t } = useMessages(messages);
	return (
		<section className={styles.form} aria-label={t("display")}>
			<h3>{t("display")}</h3>
			<RowNote>{t("displayNote")}</RowNote>
			<RowList>
				<DisplayCheck preference={GiteaStarsPreference} label={t("stars")} />
				<DisplayCheck preference={GiteaIssuesPreference} label={t("showIssues")} />
				<DisplayCheck preference={GiteaPullsPreference} label={t("showPulls")} />
				<DisplayCheck preference={GiteaCommitChartPreference} label={t("commitChart")} />
				<DisplayCheck preference={GiteaCommitsPreference} label={t("showCommits")} />
			</RowList>
		</section>
	);
}
