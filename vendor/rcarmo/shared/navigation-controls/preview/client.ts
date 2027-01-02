export default function wireOverview(root: HTMLElement) {
	const world = root.querySelector("[data-world] g");
	const map = root.querySelector<HTMLButtonElement>("[data-overview]");
	const window = root.querySelector("[data-window]");
	const output = root.querySelector("output");
	if (!world || !map || !window || !output) return;
	let zoom = 1;
	let x = 94;
	let y = 58;
	const paint = () => {
		world.setAttribute("transform", `translate(94 58) scale(${zoom}) translate(${-x} ${-y})`);
		window.setAttribute("x", String(x - 94 / zoom));
		window.setAttribute("y", String(y - 58 / zoom));
		window.setAttribute("width", String(188 / zoom));
		window.setAttribute("height", String(116 / zoom));
		output.value = `${Math.round(zoom * 100)}%`;
	};
	root.querySelectorAll<HTMLButtonElement>("[data-zoom]").forEach((button) => {
		button.addEventListener("click", () => {
			if (button.dataset.zoom === "fit") [x, y, zoom] = [94, 58, 1];
			else zoom = Math.min(4, Math.max(0.5, zoom * (button.dataset.zoom === "in" ? 1.25 : 0.8)));
			paint();
		});
	});
	map.addEventListener("click", (event) => {
		const r = map.querySelector("svg")!.getBoundingClientRect();
		x = event.detail === 0 ? 94 : (188 * (event.clientX - r.left)) / r.width;
		y = event.detail === 0 ? 58 : (116 * (event.clientY - r.top)) / r.height;
		paint();
	});
	map.addEventListener("keydown", (event) => {
		if (!event.key.startsWith("Arrow")) return;
		event.preventDefault();
		if (event.key === "ArrowLeft") x -= 47 / zoom;
		if (event.key === "ArrowRight") x += 47 / zoom;
		if (event.key === "ArrowUp") y -= 29 / zoom;
		if (event.key === "ArrowDown") y += 29 / zoom;
		paint();
	});
}
