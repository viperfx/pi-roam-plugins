// Wires the preview's move buttons and handle arrow keys to the same swap the
// real component reports through onChange, keeping rank and end chips honest.
export default function mount(order: HTMLElement) {
	const list = order.querySelector("ol")!;
	const announcer = order.querySelector<HTMLElement>("[data-announcer]")!;

	function refresh(moved: HTMLElement) {
		const rows = [...list.querySelectorAll<HTMLElement>(":scope > li")];
		rows.forEach((row, index) => {
			row.querySelector(".rank, [class*='rank']")!.textContent = String(index + 1);
			if (index === 0) row.dataset.first = "true";
			else delete row.dataset.first;
			for (const chip of row.querySelectorAll<HTMLElement>("[data-chip]")) {
				chip.hidden = chip.dataset.chip === "most" ? index !== rows.length - 1 || rows.length < 2 : index !== 0;
			}
			const up = row.querySelector<HTMLButtonElement>('[data-move="up"]')!;
			const down = row.querySelector<HTMLButtonElement>('[data-move="down"]')!;
			up.disabled = index === 0;
			down.disabled = index === rows.length - 1;
		});
		const label = moved.querySelector("[class*='label']")?.textContent ?? "Model";
		announcer.textContent = `${label} is now ${rows.indexOf(moved) + 1} of ${rows.length}, least to most powerful.`;
	}

	function move(row: HTMLElement, delta: number) {
		const sibling = delta < 0 ? row.previousElementSibling : row.nextElementSibling;
		if (!sibling) return;
		if (delta < 0) list.insertBefore(row, sibling);
		else list.insertBefore(sibling, row);
		refresh(row);
	}

	order.addEventListener("click", (event) => {
		const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-move]");
		const row = button?.closest<HTMLElement>("li");
		if (button && row && !button.disabled) move(row, button.dataset.move === "up" ? -1 : 1);
	});
	order.addEventListener("keydown", (event) => {
		const handle = (event.target as HTMLElement).closest<HTMLElement>("[data-handle]");
		const row = handle?.closest<HTMLElement>("li");
		if (!handle || !row) return;
		if (event.key === "ArrowUp" || event.key === "ArrowDown") {
			event.preventDefault();
			move(row, event.key === "ArrowUp" ? -1 : 1);
		}
	});
}
