export const MACHINE_SOURCE_PROBLEMS = [
	"machineSourceConnection",
	"machineSourceVault",
	"machineSourceReadOnly",
	"machineSourceDestructive",
	"machineSourceTls",
] as const;
export type MachineSourceProblem = (typeof MACHINE_SOURCE_PROBLEMS)[number];

export function machineSourceProblems(
	source:
		| { keyConfigured: boolean; readOnly: boolean; allowDestructive: boolean; allowInsecureTls: boolean }
		| undefined,
): MachineSourceProblem[] {
	if (!source) return ["machineSourceConnection"];
	const problems: MachineSourceProblem[] = [];
	if (!source.keyConfigured) problems.push("machineSourceConnection");
	if (source.readOnly) problems.push("machineSourceReadOnly");
	if (!source.allowDestructive) problems.push("machineSourceDestructive");
	if (source.allowInsecureTls) problems.push("machineSourceTls");
	return problems;
}
