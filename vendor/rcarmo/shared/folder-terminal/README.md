# Folder terminal action

Daisy renders the optional `FolderTerminalAction` with its session, selected machine and full folder. Webterm supplies the action and checks access before opening a shell in that folder. A missing provider renders nothing.

## Adopt the contract

Import from [`folder-terminal.web.ts`](../folder-terminal.web.ts). Pass the selected folder, not a path inferred from the conversation. This token neither runs a command nor falls back to another machine.

## Test the integration

Run the Daisy and Webterm pane tests to check the missing provider, target identity and machine admission.
