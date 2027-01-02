import { type InlineNode, parse } from "@earendil-works/elanor-markdown/core";
import { Fragment, type ReactNode } from "react";

// Unlike a document, a radio label can contain only phrasing content. Never mount links,
// images, task controls, raw elements or engines, even when the source is untrusted.
function inline(nodes: readonly InlineNode[]): ReactNode {
	// Parsed spans have no state or intrinsic IDs. Scope positions to this one immutable line.
	return nodes.map((node, at) => <Fragment key={`${node.type}:${at}`}>{renderNode(node)}</Fragment>);
}

function renderNode(node: InlineNode): ReactNode {
	switch (node.type) {
		case "text":
			return node.value;
		case "strong":
			return <strong>{inline(node.children)}</strong>;
		case "emphasis":
			return <em>{inline(node.children)}</em>;
		case "strikethrough":
			return <s>{inline(node.children)}</s>;
		case "inlineCode":
			return <code>{node.code}</code>;
		case "link":
			return inline(node.children);
		case "image":
			return node.alt;
		case "break":
			return " ";
		default:
			throw new Error("Not inline label formatting");
	}
}

/** Bounded, single-paragraph display only. Unsupported syntax stays literal. */
export function InlineLabel({ text }: { readonly text: string }) {
	if (text.length > 160) return text;
	try {
		const blocks = parse(text);
		if (blocks.length === 1 && blocks[0]?.type === "paragraph") return inline(blocks[0].children);
	} catch {
		// Treat malformed or unsupported Markdown as plain text.
	}
	return text;
}
