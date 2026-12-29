// Generated theme-adaptive Pi Mosaic & Wire icon component for `crm` (see DESIGN.md).
import type { SVGProps } from "react";

export interface CrmIconProps extends SVGProps<SVGSVGElement> {
	readonly size?: number | string;
}

export function CrmIcon({ size = 20, ...props }: CrmIconProps) {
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
			data-crm-icon=""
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
				<rect x="15" y="16" width="34" height="32" rx="4" />
				<circle cx="25" cy="26" r="4" />
				<path d="M19 36C19 31 22 29 25 29C28 29 31 31 31 36" />
				<path d="M36 25H44M36 32H44M36 39H44" />
			</g>
			<rect x="23.5" y="44" width="4" height="4" rx="0.8" fill="var(--pmw-coral, #E26B63)" />
			<rect x="28.5" y="44" width="4" height="4" rx="0.8" fill="var(--pmw-blue, #3683AA)" />
			<rect x="33.5" y="44" width="4" height="4" rx="0.8" fill="var(--pmw-yellow, #DC9D26)" />
			<rect x="38.5" y="44" width="4" height="4" rx="0.8" fill="var(--pmw-cyan, #45A3AE)" />
		</svg>
	);
}
