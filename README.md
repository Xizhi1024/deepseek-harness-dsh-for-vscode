# DeepSeek Harness (DSH) for VS Code

[English](README.md) · [简体中文](README.zh-CN.md)

Map the DSH web frontend into the VS Code auxiliary sidebar, attach editor context, edit selections inline, and running against your locally installed DSH runtime.

## 2.0.0 — the IDE-core subtraction

This release is a deliberate reduction: the extension now does exactly three things and nothing else.

1. **Frontend mapping** — the DSH web UI runs inside the VS Code sidebar (and extra editor-area panels), backed by an owned local `dsh web` child.
2. **DSH 0.2.2 and 0.3.0 lines.** the extension resolves the local CLI and checks session and workspace capabilities on startup.
3. **A few IDE features** — add file/folder/selection/Problems to the conversation, open chat file links in the editor, and Ctrl+K / Ctrl+I inline edit.

Cut in 2.0.0: VS Code chat participant `@dsh`, LM model routing, FIM tab completion, MCP consumption, the extension exports API, the Changes review subsystem, diagnostics/catalog/detection surfaces, onboarding, the legacy CH1/CH2 bridge lines, and every planning/evidence document.

## Compatibility

| Item | Requirement |
|---|---|
| VS Code | ≥ 1.106, desktop; remote, virtual and untrusted workspaces are unsupported |
| Target DSH | `0.2.2` or `0.3.0` (including `-rc.N`) CLI. Install with `npm i -g @deepseek-ai/dsh@0.3.0-rc.2`. |
| Node.js for the child | `^22.19.0 \|\| >=24.0.0`; the selected executable is checked independently of VS Code's Node |
| Integration | `dsh-vscode-integration@0.12.0`, bundled and synced into the target profile |

Any other DSH version is unverified and rejected before spawn. An already-running external instance without a verified integration handshake is displayed browser-only and never receives session mutations.

## Usage

1. Press `Ctrl+Alt+B` to connect the sidebar.
2. **Add to DSH Thread** appends compact file/selection/folder/Problems links to the **main Conversation** draft without leaving the editor (`Ctrl+L` for the active selection when enabled).
3. File references inside the chat open directly in the editor through the authenticated document bridge.
4. **Ctrl+K** (selection) and **Ctrl+I** (file) send an edit instruction into the conversation draft (enable via `dsh.features.ctrl-k` / `dsh.features.ctrl-i`).
6. `Ctrl+Alt+N` opens an extra DSH surface as an editor-area panel riding the same child process.

## Installation

Existing published builds are available from the [Marketplace](https://marketplace.visualstudio.com/items?itemName=Xizhi1024.dsh-vs-sidebar). For development: `npm run check:w0` (lint + unit tests + packaging gate + secrets gate).

## Configuration

| Key | Default | Description |
|---|---|
| `dsh.port` | 3080 | Configured DSH web port |
| `dsh.autoStart` | true | Start an owned service when VS Code opens |
| `dsh.home.mode` | shared | `shared`: official `~/.dsh`; `isolated`: extension-private home |
| `dsh.profile` | vscode | Base profile; the target adds `-dsh022rc1` |
| `dsh.launch.method` | auto | `auto`: resolve the local install, fall back to the `dsh` CLI; `command`: CLI only |
| `dsh.runtime.version` | empty | Optional exact version pin within the `0.2.2` or `0.3.0` line |
| `dsh.closePolicy` | onVscodeExit | Owned-service lifecycle policy |
| `dsh.features.thread-attachment` | true | Add-to-thread commands |
| `dsh.features.editor-links` | true | Open chat file links in the editor |
| `dsh.features.ctrl-k` / `ctrl-i` | false | Inline edit commands |
| `dsh.keybindings.ctrlL` | false | Attach selection with Ctrl+L |
| `dsh.multiInstance.entry` | true | Show the New Instance entry in the view title |

See `package.json` for the complete list.
