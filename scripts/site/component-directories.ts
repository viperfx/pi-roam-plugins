/** Directory-name part of the component gallery's discovery rule. */
export function isComponentDirectory(name: string): boolean {
	return !name.startsWith(".") && name !== "node_modules" && name !== "test";
}
