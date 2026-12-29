import { KeyboardArrowDownIcon } from "@earendil-works/elanor-icons-react/keyboard-arrow-down";
import { renderToStaticMarkup } from "react-dom/server";

// Elanor Dropdown needs a mounted Base UI portal. Use the native menu in static examples.
export function choice(label: string, options: string[]) {
	return renderToStaticMarkup(
		<span className="demo-choice">
			<select aria-label={label}>
				{options.map((option) => (
					<option key={option}>{option}</option>
				))}
			</select>
			<KeyboardArrowDownIcon size={16} />
		</span>,
	);
}
