// Generated theme-adaptive Pi Mosaic & Wire icon component for `turnstile` (see DESIGN.md).
import type { SVGProps } from "react";

export interface TurnstileIconProps extends SVGProps<SVGSVGElement> {
	readonly size?: number | string;
}

export function TurnstileIcon({ size = 20, ...props }: TurnstileIconProps) {
	const named = props["aria-label"] != null || props["aria-labelledby"] != null;
	const rawSize = props.width ?? size;
	const numericSize = typeof rawSize === "number" ? rawSize : Number.parseFloat(String(rawSize));
	const compact = Number.isFinite(numericSize) && numericSize <= 24;
	return (
		<svg
			{...props}
			xmlns="http://www.w3.org/2000/svg"
			viewBox={compact ? "0 0 24 24" : "0 0 64 64"}
			width={rawSize}
			height={props.height ?? size}
			fill="none"
			role={props.role ?? (named ? "img" : undefined)}
			aria-hidden={props["aria-hidden"] ?? (named ? undefined : true)}
			focusable={props.focusable ?? "false"}
			data-turnstile-icon=""
		>
			{compact ? null : (
				<>
					<rect
						x="2"
						y="2"
						width="60"
						height="60"
						rx="14"
						fill="var(--pmw-bg, var(--semantic-color-background-surface, light-dark(#F7F7F5, #16181F)))"
						stroke="var(--pmw-frame, var(--semantic-color-border-secondary, light-dark(#D4D7DF, #2B3240)))"
						strokeWidth="1.5"
					/>
					<path
						d="M10 13V10H13M54 13V10H51M10 51V54H13M54 51V54H51"
						stroke="var(--pmw-frame, var(--semantic-color-border-secondary, light-dark(#D4D7DF, #2B3240)))"
						strokeWidth="1.2"
						strokeLinecap="round"
					/>
				</>
			)}
			<g transform={compact ? "translate(-4 -4) scale(0.5)" : undefined}>
				<g
					stroke={
						compact
							? "currentColor"
							: "var(--pmw-wire, var(--semantic-color-text-primary, light-dark(#1D2330, #B8C4D6)))"
					}
					strokeWidth={compact ? "3.5" : "1.8"}
					strokeLinecap="round"
					strokeLinejoin="round"
					fill="none"
				>
					<path d="M22 28V22a6 6 0 0 1 6-6h8a6 6 0 0 1 6 6v6" />
					<rect x="14" y="28" width="36" height="20" rx="4" />
				</g>
				<rect
					x="23.5"
					y="35.5"
					width="5"
					height="5"
					rx="0.8"
					fill={compact ? "currentColor" : "var(--pmw-green, light-dark(#469B6E, #6AB98E))"}
				/>
				<rect
					x="35.5"
					y="35.5"
					width="5"
					height="5"
					rx="0.8"
					fill={compact ? "currentColor" : "var(--pmw-cyan, light-dark(#45A3AE, #83CCD2))"}
				/>
			</g>
		</svg>
	);
}
