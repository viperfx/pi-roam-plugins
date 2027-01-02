// Generated theme-adaptive Pi Mosaic & Wire icon component for `webhooks` (see DESIGN.md).
import type { SVGProps } from "react";

export interface WebhooksIconProps extends SVGProps<SVGSVGElement> {
	readonly size?: number | string;
}

export function WebhooksIcon({ size = 20, ...props }: WebhooksIconProps) {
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
			data-webhooks-icon=""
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
				<path d="M13 41C13 31 20 24 30 24H35" />
				<polyline points="31,19 36,24 31,29" />
				<circle cx="44" cy="24" r="5.5" />
				<path d="M44 29.5V39C44 44.5 40 48 35 48C30 48 27 45 27 41" />
			</g>
			<rect x="13" y="44" width="4.2" height="4.2" rx="0.8" fill="var(--pmw-violet, #8471BE)" />
			<rect x="18.2" y="44" width="4.2" height="4.2" rx="0.8" fill="var(--pmw-coral, #E26B63)" />
			<rect x="13" y="49.2" width="4.2" height="4.2" rx="0.8" fill="var(--pmw-yellow, #DC9D26)" />
		</svg>
	);
}
