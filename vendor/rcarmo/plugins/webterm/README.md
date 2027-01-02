# Webterm

Keep shells running beside the conversation and come back to them later, even after closing the pane. Webterm adds a pane named **Ghostty**, where programs that use the Kitty graphics protocol can display charts, images and animations alongside their text output.

[![Ghostty showing an inline chart of median and 95th-percentile latency during a one-minute load test, with three terminal windows listed on the right.](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/webterm-pane.png)](https://rcarmo.github.io/pi-roam-plugins/assets/screenshots/webterm-pane.png)

## Start a shell or return to one

Choose **Ghostty** from a session’s **+** menu to run a shell below the conversation. To open the pane from the command palette, choose **Open Ghostty pane**. In the pane, choose **New…** or run **New Ghostty terminal…** from the palette. Pick the conversation’s working folder or the home folder of a machine you can **Use** in this session. The choice applies to the new shell only; it leaves the conversation’s location and existing windows unchanged. An unavailable machine cannot be picked.

In Daisy, the terminal icon beside **Rescan** (**Open in Ghostty**) starts a Ghostty shell at the inspected folder on its machine. Daisy offers the action only while Webterm is enabled; the same session and machine admission checks apply. No command is typed.


Ghostty and Pi Roam’s built-in **Terminals** pane keep separate lists of shells. A session can have up to 12 active Ghostty windows, including windows still opening or whose shell has not been confirmed to exit. Select a window from the list. In narrow panes, use the dropdown to switch windows. If a link names a window that is no longer available, the pane waits for you to select another one. It sends no input or files to another shell. Turn on **Use horizontal terminal tabs** in **Your preferences → PowerToys** to put the list above the terminal.

Closing the pane or reloading the browser leaves the shells running. To stop the selected shell, choose **End Ghostty terminal**. If the machine cannot confirm the close, the window stays listed so you can retry it.

Ghostty keeps the output of the 12 most recently ended windows. Older windows may remain listed until their machine confirms cleanup. If the connection falls behind, the pane disconnects without stopping the shell; choose **Retry connection** to see the retained output. Paste up to 256 KiB of text at a time.

## Watch a terminal or take control

If you can read the session but have only **Read** access to the machine, the pane shows **Watching only**. You can search and export output without interrupting the person typing. You cannot type, resize the terminal, upload files or end the shell.

Webterm checks session and machine access throughout the connection. If you lose the required access or Webterm cannot check it, the pane disconnects. If you lose **Use** but still have **Read**, choose **Retry connection** to watch.

Only one browser tab at a time controls input and terminal size. If another tab on the same site has control, choose **Resume here** in the paused pane. **Take over** disconnects the active tab, even on another device.

## Find a command or check its progress

With focus in the pane, press `Mod+F` (`Cmd+F` or `Ctrl+F`) or choose **Find in Ghostty**. Search covers the screen and up to 5,000 lines of scrollback. Use **Aa** to match case, **Word** for whole words or `.*` for linear-time regular expressions. Press `Enter` (↑) or `Shift+Enter` (↓) to move between matches and `Esc` to close the search bar.

If your shell marks prompts with `OSC 133`, choose **Previous terminal prompt** or **Next terminal prompt** in the command palette. The window controls show progress when programs send `OSC 7501` or `OSC 9;4`.

A 🔔 beside a window marks an unread bell. Select the window to clear it. Webterm counts standalone `BEL` characters and ignores those that end an OSC sequence.

## Pass files to a command

Drop files onto a running terminal, paste an image or choose **Upload files to Ghostty…**. Each batch can contain up to eight files, 16 MiB per file and 32 MiB in total. Webterm checks the full batch before creating the session folder or writing any file under `<uploads>/<session>/` on the terminal’s machine.

On POSIX, the same connected driver inserts the quoted paths without pressing `Enter`. If that pane disconnects or changes windows during an upload, Webterm cancels it where possible and never pastes into a different shell. On Windows, choose **Copy quoted paths** and paste into a PowerShell command after reviewing it. Ghostty may be running another shell, so it leaves the terminal input untouched on Windows.

## Export terminal output

The command palette offers three ways to save the most recent 512 KiB of output. This limit applies even if you can scroll further back in the browser.

- **Export Ghostty as text** (`.txt`) strips terminal control sequences.
- **Export Ghostty as HTML** (`.html`) preserves colours and text styles in a self-contained file. Its Content Security Policy blocks scripts and external resources.
- **Export Ghostty as VT** (`.vt`) keeps terminal control sequences. Webterm decodes the stream as UTF-8, so invalid byte sequences become replacement characters.

## Adjust the display

Webterm sets `GHOSTTY_RESOURCES_DIR` and `PI_IMAGE_PROTOCOL=kitty` for new shells. Under **Your preferences → Ghostty**, choose a font size from 12 to 16 px or 18 px (default 14 px). **Canvas 2D** is the default renderer. **WebGPU** requires a compatible browser on HTTPS or localhost and falls back to Canvas if unavailable.

Turn on **Enable row-local RTL / BiDi ordering** to display right-to-left text within each row. Copied text keeps its logical order. This option is off by default.

## Work with an agent

An agent with **Work** access to the machine can use the `rcarmo__webterm__terminal__*` tools in Code Mode. It can `list` windows, `open` a shell with an optional command, `send` text or keys, `read` output from a byte offset and `capture` an export. `close` ends the shell.

Use `rcarmo__webterm__pane__open` to show the pane without starting a shell, or `rcarmo__webterm__pane__close` to close it without stopping any shells.

## Share a terminal reference

Choose **Send to Agent** in the window controls to preview the window number and terminal ID. You can also highlight text in the terminal before opening the preview. It includes the excerpt only when Ghostty can identify the selection as fully visible. Selections reaching the top or bottom row can extend into scrollback, so they are omitted. The preview does not fetch terminal output, include working directories or send commands. Check the preview for secrets before sending. You need permission to send to the session; sharing does not take control of the shell.

## Where terminal output goes

Ghostty uses Pi Roam’s native machine connections, including This device, SSH and Hydra. The selected machine must provide kept terminals; Ghostty reports an error if it cannot start the shell there. On that machine, `pi-env` keeps the shell’s pseudo-terminal (PTY) open through `KeptTerminals` (`scope: "rcarmo.webterm"`). On the Pi Roam server, `WebtermService` tracks progress and bells and buffers the latest output for replay and export. The browser connects over a WebSocket with a single-use ticket. The `ghostty-web` WebAssembly (WASM) renderer displays the replay, then live output.

```mermaid
---
config:
  flowchart:
    curve: step
---
flowchart LR
  Daemon["`**pi-env KeptTerminals**
Shell on selected machine`"] --> Svc["`**WebtermService**
512 KiB per terminal`"]
  Tools["`**Code Mode tools**
open · send · capture`"] --> Svc
  subgraph Browser["Browser"]
    Ghostty["`**Ghostty pane**
Display and search`"]
    Downloads["`**Downloads**
Text · HTML · VT`"]
  end
  Svc --> Ghostty
  Svc --> Downloads
```

## Installation

```sh
pi-roam plugin install git:github.com/rcarmo/pi-roam-plugins --yes
pi-roam plugin on rcarmo.webterm
```
