import { pointTop } from "./scale.ts";

export default function mount(history: HTMLElement) {
	const slider = history.querySelector("input")!;
	const series = JSON.parse(slider.dataset.series!) as (number | null)[];
	function inspect() {
		const index = slider.valueAsNumber;
		const reading = series[index];
		const label = `12:${String(index).padStart(2, "0")} · ${reading == null ? "No sample" : `${reading}%`}`;
		history.querySelector("output")!.value = label;
		slider.setAttribute("aria-valuetext", label);
		const cursor = history.querySelector<HTMLElement>("[data-crosshair]")!;
		cursor.style.left = `${(index * 100) / (series.length - 1)}%`;
		const point = cursor.querySelector("span")!;
		point.hidden = reading == null;
		if (reading != null) point.style.top = pointTop(reading);
	}
	slider.oninput = inspect;
	slider.onpointermove = (event) => {
		if (event.pointerType === "touch") return;
		const { left, width } = slider.getBoundingClientRect();
		slider.valueAsNumber = Math.round(((event.clientX - left) / width) * (series.length - 1));
		inspect();
	};
}
