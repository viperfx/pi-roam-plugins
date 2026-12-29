import { Dropdown } from "@earendil-works/elanor-react";
import styles from "./target-picker.module.css";

export function TargetPicker<Value extends string>({
	disabled,
	items,
	label,
	onChange,
	value,
	placeholder,
}: {
	readonly disabled?: boolean;
	readonly items: readonly { readonly value: Value; readonly label: string }[];
	readonly label: string;
	readonly onChange: (value: Value) => void;
	readonly value: Value | null;
	readonly placeholder?: string;
}) {
	return (
		<Dropdown.Root<Value>
			disabled={disabled ?? false}
			items={items}
			onValueChange={(next) => next !== null && onChange(next)}
			value={value}
		>
			<Dropdown.Trigger aria-label={label} className={styles.targetPicker} density="compact">
				<Dropdown.Value placeholder={placeholder} />
				<Dropdown.Icon />
			</Dropdown.Trigger>
			<Dropdown.Portal>
				<Dropdown.Positioner>
					<Dropdown.Popup>
						<Dropdown.List>
							{items.map((item) => (
								<Dropdown.Item key={item.value} value={item.value}>
									<Dropdown.ItemText>{item.label}</Dropdown.ItemText>
									<Dropdown.ItemIndicator />
								</Dropdown.Item>
							))}
						</Dropdown.List>
					</Dropdown.Popup>
				</Dropdown.Positioner>
			</Dropdown.Portal>
		</Dropdown.Root>
	);
}
