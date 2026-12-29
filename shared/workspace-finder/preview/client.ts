import { matchFuzzyPath, splitHighlightedLabel } from "../typeahead.ts";
export default function mount(root: HTMLElement) {
	const field = root.querySelector("input")!;
	const options = root.querySelectorAll("button");
	function update() {
		let count = 0;
		for (const button of options) {
			const label = button.querySelector("span")!;
			const match = matchFuzzyPath(field.value, label.textContent);
			button.hidden = !match;
			if (!match) continue;
			count++;
			const parts = splitHighlightedLabel(label.textContent, match.marks);
			label.replaceChildren(
				...parts.map((part) => {
					if (!part.highlighted) return part.text;
					const mark = document.createElement("mark");
					mark.textContent = part.text;
					return mark;
				}),
			);
		}
		root.querySelector<HTMLElement>(".path-list")!.hidden = !count;
		root.querySelector("output")!.value = `${count} ${count === 1 ? "match" : "matches"}`;
	}
	field.oninput = update;
	field.onkeydown = (event) => {
		if (event.key === "Enter" && !event.isComposing)
			root.querySelector<HTMLButtonElement>("button:not([hidden])")?.click();
	};
	for (const button of options)
		button.onclick = () => {
			field.value = button.textContent;
			update();
			field.focus();
		};
}
