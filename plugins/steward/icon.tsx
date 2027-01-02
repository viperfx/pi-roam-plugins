// Generated theme-adaptive Pi Mosaic & Wire icon component for `steward` (see DESIGN.md).
import type { SVGProps } from "react";

export interface StewardIconProps extends SVGProps<SVGSVGElement> {
	readonly size?: number | string;
}

export function StewardIcon({ size = 20, ...props }: StewardIconProps) {
	const named = props["aria-label"] != null || props["aria-labelledby"] != null;
	const rawSize = props.width ?? size;
	const numericSize = typeof rawSize === "number" ? rawSize : Number.parseFloat(String(rawSize));
	const compact = Number.isFinite(numericSize) && numericSize <= 24;
	return (
		<svg
			{...props}
			xmlns="http://www.w3.org/2000/svg"
			viewBox={compact ? "8 8 48 48" : "0 0 64 64"}
			width={rawSize}
			height={props.height ?? size}
			fill="none"
			role={props.role ?? (named ? "img" : undefined)}
			aria-hidden={props["aria-hidden"] ?? (named ? undefined : true)}
			focusable={props.focusable ?? "false"}
			data-steward-icon=""
		>
			{compact ? null : (
				<>
					<rect
						x="2"
						y="2"
						width="60"
						height="60"
						rx="14"
						fill="var(--pmw-bg, var(--semantic-color-background-surface, #F7F7F5))"
						stroke="var(--pmw-frame, var(--semantic-color-border-secondary, #D4D7DF))"
						strokeWidth="1.5"
					/>
					<path
						d="M10 13V10H13M54 13V10H51M10 51V54H13M54 51V54H51"
						stroke="var(--pmw-frame, var(--semantic-color-border-secondary, #D4D7DF))"
						strokeWidth="1.2"
						strokeLinecap="round"
					/>
				</>
			)}
			<g
				stroke={
					compact
						? "var(--pmw-wire, currentColor)"
						: "var(--pmw-wire, var(--semantic-color-text-primary, #1D2330))"
				}
				strokeWidth={compact ? "2.2" : "1.8"}
				strokeLinecap="round"
				strokeLinejoin="round"
				fill="none"
			>
				<path d="M14 32c5-8 11-12 18-12s13 4 18 12c-5 8-11 12-18 12S19 40 14 32Z" />
				<circle cx="32" cy="32" r="5" />
				<path d="M16 48L48 16" />
			</g>
			<rect x="27" y="27" width="4.5" height="4.5" rx="0.8" fill="var(--pmw-coral, #E26B63)" />
			<rect x="32.5" y="32.5" width="4.5" height="4.5" rx="0.8" fill="var(--pmw-blue, #3683AA)" />
		</svg>
	);
}
