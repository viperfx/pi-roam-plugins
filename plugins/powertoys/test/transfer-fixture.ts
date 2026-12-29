/** Chromium's DragEvent and ClipboardEvent require a real DataTransfer. */
export function fileTransfer(...files: File[]): DataTransfer {
	const transfer = new DataTransfer();
	for (const file of files) transfer.items.add(file);
	return transfer;
}

// Testing Library's jsdom fallback copies only own properties and would lose native DataTransfer items.
const eventInit = { bubbles: true, cancelable: true, composed: true };

export function dispatchDrag(target: Element, type: "dragover" | "drop", dataTransfer: DataTransfer): boolean {
	return target.dispatchEvent(new DragEvent(type, { ...eventInit, dataTransfer }));
}

export function dispatchPaste(target: Element, clipboardData: DataTransfer): boolean {
	return target.dispatchEvent(new ClipboardEvent("paste", { ...eventInit, clipboardData }));
}
