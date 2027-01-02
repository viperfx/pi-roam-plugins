# Show Ghostty or work in a Webterm shell

When someone asks to see Ghostty, show the pane without starting a shell. Only use terminal tools when the request involves a running process or a new interactive session.

With Webterm enabled, Daisy’s person-only **Open in Ghostty** toolbar icon opens the inspected folder using the same machine and session admission as Webterm’s **New…**. It does not take a command.

## Show or hide the pane

Inspect `api("rcarmo__webterm")` in Code Mode. `rcarmo__webterm__pane__open({})` shows the session pane. `rcarmo__webterm__pane__close({})` requests that viewers hide it. Shells survive pane closure and browser reloads. A person can choose a target with **New…** in the pane or **New Ghostty terminal…** in the command palette without moving the conversation. Pi Roam’s built-in Terminals has a separate window list.

## Work in the intended window

Agent terminal operations require Work on the machine. If a window disappears or access changes, list the windows again and confirm the intended ID. Never substitute another shell by window number or recency.

A pane opened for an unavailable ID waits for a person to choose a window. Only a person can use **Resume here** or **Take over**. Read-only viewers leave the driver in control. A loss of session Read or the required machine access disconnects the viewer without ending the shell.

1. Call `rcarmo__webterm__terminal__list({})`. Match the machine, window number and working folder. Pass the window’s `id` as `terminal`. For a requested new shell, use `rcarmo__webterm__terminal__open({})` to start at the conversation’s location. Pass `machine` to choose another machine and optionally pass `cwd`; without `cwd` a different machine starts in its own home folder. The target must provide native kept terminals. An optional `command` runs immediately.
2. Get permission before capturing scrollback with `rcarmo__webterm__terminal__read({ terminal })`. Pass the returned byte `cursor` on the next read. Redact secrets before sharing.
3. Check the active program before sending input, and confirm before taking over a person’s shell. Use `rcarmo__webterm__terminal__send({ terminal, text })` or pass `keys` such as `["Enter"]`. Check output before retrying. `sent: true` cannot establish command success.

Confirm the exact window before `rcarmo__webterm__terminal__close({ terminal })`: this terminates the shell. If the machine cannot confirm the close, `close` refuses and the window stays listed. Retry only the same ID.

Each session admits up to 12 active windows, including pending opens and shells whose exit is unconfirmed. Ghostty keeps the 12 most recently ended windows and removes older ones after the machine confirms cleanup. A slow or oversized socket operation can disconnect the pane without stopping the shell. Chunk large input and check output before retrying.

## Upload files

File upload is a person-only Ghostty action. Use **Upload files to Ghostty…**, drop files or paste an image into a running terminal with Use on its machine. A batch can contain up to eight files, 16 MiB per file and 32 MiB in total. It saves files under that session’s uploads folder on the terminal’s machine. Only the same connected POSIX driver inserts quoted paths, without `Enter`. Disconnecting or switching windows cancels the pane’s upload request. On Windows the person can choose **Copy quoted paths** for PowerShell; Ghostty sends no input.
