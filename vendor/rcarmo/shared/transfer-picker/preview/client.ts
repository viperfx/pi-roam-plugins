export default function mount(transfer: HTMLElement) {
	const lists = transfer.querySelectorAll("section");
	const actions = transfer.querySelectorAll("button");
	function update() {
		lists.forEach((list, i) => {
			const action = actions[i]!;
			action.disabled = !list.querySelector(":checked");
			action.toggleAttribute("data-disabled", action.disabled);
			const query = list.querySelector("input")!.value.trim().toLowerCase();
			const labels = list.querySelectorAll("label");
			for (const label of labels) label.hidden = !label.textContent.includes(query);
			list.querySelector("output")!.value = String(labels.length);
			const empty = list.querySelector<HTMLElement>("[data-empty]")!;
			empty.hidden = !!list.querySelector("label:not([hidden])");
			empty.textContent = labels.length ? "No matches" : "No repositories";
		});
	}
	transfer.oninput = update;
	actions.forEach((action, i) => {
		action.onclick = () => {
			const destination = lists[1 - i]!;
			const empty = destination.querySelector("[data-empty]")!;
			for (const input of lists[i]!.querySelectorAll<HTMLInputElement>(":checked")) {
				input.checked = false;
				empty.before(input.closest("label")!);
			}
			update();
			destination.querySelector("input")!.focus();
		};
	});
}
