// Generated theme-adaptive Pi Mosaic & Wire icon component for `daisy` (see DESIGN.md).
import type { SVGProps } from "react";

export interface DaisyIconProps extends SVGProps<SVGSVGElement> {
	readonly size?: number | string;
}

export function DaisyIcon({ size = 20, ...props }: DaisyIconProps) {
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
			data-daisy-icon=""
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
				<circle cx="32" cy="32" r="20" />
				<circle cx="32" cy="32" r="13" />
				<circle cx="32" cy="32" r="6" />
				<path d="M32 12V26M52 32H39M22 49L25 44M15 22L20 25" />
			</g>
			<polygon
				points="32,12 42,15 49,22 52,32 49,42 44,39 46,32 44,25 39,20 32,18"
				fill="var(--pmw-coral, #E26B63)"
			/>
			<polygon points="49,42 42,49 32,52 22,49 25,44 32,46 39,44 44,39" fill="var(--pmw-yellow, #DC9D26)" />
			<polygon points="22,49 15,42 12,32 15,22 20,25 18,32 20,39 25,44" fill="var(--pmw-green, #469B6E)" />
			<polygon points="15,22 22,15 32,12 32,18 25,20 20,25" fill="var(--pmw-blue, #3683AA)" />
			<polygon points="32,19 38,21 43,26 45,32 39,32 38,28 36,26 32,25" fill="var(--pmw-cyan, #45A3AE)" />
			<polygon
				points="45,32 43,38 38,43 32,45 26,43 28,38 32,39 36,38 38,36 39,32"
				fill="var(--pmw-violet, #8471BE)"
			/>
			<polygon
				points="26,43 21,38 19,32 21,26 25,21 32,19 32,25 28,26 26,28 25,32 26,36 28,38"
				fill="var(--pmw-coral, #E26B63)"
			/>
		</svg>
	);
}
