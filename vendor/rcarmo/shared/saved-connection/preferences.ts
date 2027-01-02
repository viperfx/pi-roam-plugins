import { nul, obj, type Static, str, union, WorkspaceId } from "@earendil-works/pi-roam/v1";

// null represents an unchanged legacy record, never its digest or vault reference.
export const ConnectionStamp = union([str({ min: 36, max: 36 }), nul()]);
export const ConnectionMatch = obj({ scope: WorkspaceId, stamp: ConnectionStamp });
export type ConnectionMatch = Static<typeof ConnectionMatch>;

export const trustedLocalNetworks = "Use only on trusted local networks.";
export const connectionPreferenceLabels = {
	connections: "Connections",
	connectionPreferences: "Connection preferences",
	connectionDestination: "Saved API destination",
	connectionSharedChanges: "Changes apply to everyone using this saved connection.",
	connectionChoose: "Choose a saved connection",
	connectionUnavailable: "This saved connection is unavailable here. Choose a connection to continue.",
	connectionNeedsEdit: "Edit access in the connection’s home workspace is required.",
	connectionNone: "No saved connections are available on this workspace path.",
	connectionSkipVerification: "Skip certificate verification",
	connectionLocalNetworks: trustedLocalNetworks,
	connectionHttp: "HTTP sends credentials without encryption.",
	connectionThisPi: "This Pi",
} as const;
