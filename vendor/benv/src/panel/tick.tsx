// A checkbox with its name, one line of the project's machines or settings.

import { Checkbox } from "@earendil-works/elanor-react";
import styles from "../shared/projects.module.css";

export function Tick({
	checked,
	disabled,
	label,
	onChange,
}: {
	readonly checked: boolean;
	readonly disabled: boolean;
	readonly label: string;
	readonly onChange: (checked: boolean) => void;
}) {
	return (
		// biome-ignore lint/a11y/noLabelWithoutControl: Elanor's checkbox is the control.
		<label className={styles.tick}>
			<Checkbox.Root checked={checked} disabled={disabled} onCheckedChange={(on) => onChange(on === true)}>
				<Checkbox.Indicator />
			</Checkbox.Root>
			<span className={styles.itemName}>{label}</span>
		</label>
	);
}
