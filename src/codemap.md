# src/

## Responsibility

The CommonJS extension host for 2.0.0 (IDE-core subtraction): `extension.js` assembles exact runtime selection, the webview surface, the kept IDE features and the lifecycle infrastructure. No npm runtime dependencies. Target DSH is exactly `0.2.2-rc.1` (descriptor table in `runtime/compatibility.js`); everything else is rejected before spawn.

## Runtime modules

| Module | Responsibility |
|---|---|
| `runtime/identity.js` | Verify package manifest and construct immutable identity: version, adapter, executable/entrypoint/package root, home/profile, integration version |
| `runtime/compatibility.js` | Exact adapter policy (`0.2.2-rc.1` only); verify the selected child Node satisfies `^22.19.0 \|\| >=24.0.0`; check capability identity |
| `runtime/supervisor.js` | Serialize ensure/stop/restart, prepare before spawn, hold private credentials, authenticate readiness, respect ownership and close policy (`verifyNode` injectable for sandboxed hosts) |
| `runtime/client.js` | Authenticated facade RPC and bounded SSE with startup-cookie transport |
| `localRuntimeResolver.js` | Resolve the locally installed official package (Windows shim discovery absorbed here); exports `packageRootsFromShim` |
| `launchMethodResolver.js` | `auto` (local, CLI fallback) / `command` (CLI only); `managed` folds into `auto` |
| `serverManager.js` | Low-level process, port, health, ownership and registry operations |
| `dshHome.js`, `profileScaffold.js`, `embedOverlay.js`, `dshIntegration.js`, `hmrGuard.js` | Home/profile selection, donor scaffolding, overlay, content-aware integration sync and HMR guard |

## Session and surface modules

| Module | Responsibility |
|---|---|
| `session/feedHub.js` | Share one transport per runtime/session, seed subscribers atomically, bound state/retries and release on the last consumer (requires `session/transcript.js`) |
| `session/transcript.js` | Reduce snapshots, durable records and temporary assistant attempts |
| `session/coordinator.js` | Bound operations by deadline, verify workspace membership, reject stale navigation and bind attachment capture/prepare/commit to the selected target |
| `session/browserProxy.js` | Host end of the versioned browser protocol; handshake, result validation, visible-target mirror and pending request disposal |
| `sessionNavigation.js` | Public session wrappers over the injected RuntimeApi; fails closed `DSH_SESSION_API_UNAVAILABLE` without one |
| `dshChatClient.js` | Target prompt/cancel through RuntimeApi and stream observation through the shared FeedHub (consumed by `editEventProjector`) |
| `protocol/runtime.js` | Re-export integration `contracts/validate.cjs`; no second host schema definition |
| `protocol/webview.js` / `webviewMessages.js` / `webviewHtml.js` | Webview shell, message router and frame/status pages |
| `loopbackAuth.js`, `webEmbedProxy.js` | Owned startup-cookie exchange and HTTP/SSE/WebSocket embedding |
| `workspaceContext.js` | Config/workspace/registry host context and default-port isolation |

## IDE feature modules (the kept "few")

| Module | Responsibility |
|---|---|
| `threadAttachment.js`, `commands/addFileToThread.js` | Owning-window attachment coordinator and the add-file/folder/selection/active/problems commands |
| `editorContext.js` | Approved editor attachments; handlers trimmed to exactly `vscode/editor/open` (spread into the versioned bridge for the editor-link opener) |
| `interactionBridge.js` | Webview interaction requests (clipboard bridge, link/attachment open) |
| `textDocumentBridge.js` | The `DSH_VSCODE_OPEN_URL` authenticated document-open path |
| `versionedBridgeServer.js`, `protocol/ch1.js` | Authenticated CH1 server; v1/v2/v3 method table frozen to `vscode/editor/open`, v3 notification `vscode/dshEditObserved` |
| `commands/ctrlIEdit.js`, `commands/ctrlKEdit.js` | Inline edit commands into the conversation draft |
| `changeTracker.js`, `changeTree.js`, `changeWatcher.js`, `editEventProjector.js` | Persistent change journal, diff/accept/undo tree, watcher fallback and session-stream attribution |
| `commands/cleanupOrphans.js`, `commands/shell.js` | Orphan cleanup and the command shell used by `dsh.addFileToThread` |

## Infrastructure

`lifecycle.js`, `startupGate.js`, `startupErrors.js`, `featureRegistry.js`, `vscodeFacade.js`, `vscodeCapabilities.js`, `types.js` keep their 1.x responsibilities, trimmed to the remaining feature set (the feature catalog now lists ten entries: core-server, core-sidebar, clipboard-bridge, thread-attachment, editor-links, statusbar-basic, theme-follow, changes-review, ctrl-k, ctrl-i).

## Wire boundaries and verification

Target: `/api/vscode/v1/capabilities`, `/api/vscode/v1/rpc`, session-follow SSE; shared schemas live in the integration package's `contracts/`. The browser protocol keeps its own channel identity. Use `node:test` with injected facade/fetch/timers and `npm run check:w0`.
