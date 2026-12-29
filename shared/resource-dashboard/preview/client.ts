export default function mount(root: HTMLElement) {
	const field = root.querySelector("input")!;
	const toggle = root.querySelector("button")!;
	const rows = root.querySelectorAll("li");
	const clear = root.querySelector<HTMLButtonElement>("[data-search] button")!;
	function filter() {
		clear.hidden = !field.value;
		const terms = field.value.trim().toLowerCase().split(/\s+/);
		let count = 0;
		for (const row of rows) {
			row.hidden = !terms.every((term) => row.textContent.toLowerCase().includes(term));
			if (!row.hidden) count++;
		}
		root.querySelector("output")!.value = `${count} of ${rows.length}`;
		root.querySelector<HTMLElement>("ul + small")!.hidden = count > 0;
	}
	field.oninput = filter;
	clear.onclick = () => {
		field.value = "";
		filter();
		field.focus();
	};
	toggle.onclick = () => {
		const collapse = toggle.getAttribute("aria-expanded") === "true";
		toggle.setAttribute("aria-expanded", String(!collapse));
		toggle.setAttribute("aria-label", collapse ? "Expand nodes" : "Collapse nodes");
		root.querySelector<HTMLElement>("[data-search]")!.hidden = collapse;
		root.querySelector<HTMLElement>("#node-cards")!.hidden = collapse;
	};
}
