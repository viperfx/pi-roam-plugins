import { sampleCursorArc } from "../motion.ts";
export default function mount(presence: HTMLElement) {
	const pointer = presence.querySelector<HTMLElement>("[data-presence-cursor]")!;
	const move = presence.querySelector("button")!;
	let right = false;
	move.onclick = () => {
		const [from, to] = right ? [75, 25] : [25, 75];
		const arc = sampleCursorArc({ x: from, y: 0 }, { x: to, y: 0 }, 30);
		for (const animation of pointer.getAnimations()) animation.cancel();
		if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
			pointer.animate(
				arc.map((p) => ({ left: `${p.x}%`, transform: `translate(-4px, ${p.y - 4}px)` })),
				{ duration: 540 },
			);
		}
		pointer.style.left = `${to}%`;
		pointer.querySelector("span")!.dataset.left = String(!right);
		right = !right;
		move.textContent = right ? "Point to Browser" : "Point to Gateway";
	};
}
