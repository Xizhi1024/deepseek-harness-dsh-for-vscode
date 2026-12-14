# Repository Atlas: DeepSeek Harness for VS Code

## Scope and status

Plain CommonJS extension host, zero npm dependencies, VS Code desktop ≥ 1.106. Extension **2.0.3** bundles **dsh-vscode-integration 0.12.0**. Runtime selection admits the DSH 0.2.2 and 0.3.0 lines to capability negotiation. Verified: DSH `0.2.2-rc.1` and `0.2.2-rc.5` (descriptor in `src/runtime/compatibility.js`); `0.2.0-rc.x` and the legacy `0.1.2-rc.1` line are intentionally unsupported. The product is exactly three things: the DSH web frontend mapped into the VS Code sidebar, the locally resolved latest runtime underneath it, and a small IDE feature set (add-to-thread, editor links, Ctrl+K/I inline edit, changes review).

## Entry points

- `package.json` → `src/extension.js`: activation, feature assembly, commands, runtime and surface lifecycle.
- `runtime-integration/dsh-vscode-integration/package.json` → `lib/index.js`: DSH host plugin.
- Integration `lib/client.js`: browser entry; loads flat `client.dsh020.js` and `client.sessionBridge.js` through the upstream module loader.
- Integration `contracts/runtime-v1.json`, `session-bridge-v1.json`, `validate.cjs`: versioned wire contracts and validation; host re-export in `src/protocol/runtime.js`.

## Architecture and ownership

1. **Runtime**: `src/runtime/{identity,compatibility,supervisor,client}.js` own exact identity, child Node checks, preparation, authentication, lifecycle and facade transport. `src/localRuntimeResolver.js` (with the absorbed shim-discovery layer) and `src/launchMethodResolver.js` resolve the locally installed package or the `dsh` CLI; the provisioning/download pipeline was removed. `src/serverManager.js` keeps low-level process, port, health, ownership and registry operations. `src/{dshHome,profileScaffold,embedOverlay,dshIntegration,hmrGuard}.js` own home/profile selection, overlay, content-aware integration sync and the HMR guard. Profile suffixes are derived from the exact runtime version.
2. **Session**: `src/session/coordinator.js` and `src/session/browserProxy.js` own workspace membership, attachment capture and the host end of the versioned browser protocol. `src/sessionNavigation.js` wraps the public session controllers through the injected RuntimeApi (fails closed without one). The shared feed hub, transcript reducer and DSH chat client left with the Changes subsystem.
3. **Target host adapter**: integration `runtimeFacade.js` exposes authenticated `/api/vscode/v1`; the `adapters/dsh020.js` factory maps the public session/workspace controllers and the exact source events.
4. **Browser surface**: `webviewHtml.js` owns the iframe shell identity/origin checks; the flat client chunks adapt public DSH UI services and handle versioned messages. Navigation changes sessions without replacing the iframe. Attachments target only the main Conversation (A07 partial).
5. **Bridge**: the versioned CH1 bridge carries exactly one request method (`vscode/editor/open`, the editor-link opener from integration `linkRoutes.js`); all notification surfaces are gone with the Changes subsystem. The capability contract requires five feature keys; the session feed streams seven update kinds (no edit-observation).

DI factories, frozen values, bounded queues, fail-closed validation and explicit disposal remain the implementation conventions.

## Directory map

| Directory | Responsibility | Map |
|---|---|---|
| `src/` | Host composition and domain services | [Map](src/codemap.md) |
| `src/runtime/` | Exact runtime identity, supervisor and facade client | Host map |
| `src/session/` | Transcript/feed/coordinator/browser proxy | Host map |
| `src/protocol/` | Protocol contracts and shared validator boundary | Host map |
| `src/commands/` | Injected command implementations | Host map |
| `runtime-integration/` | Vendored package synchronization | [Map](runtime-integration/codemap.md) |
| Integration package | DSH host/browser adapters | [Map](runtime-integration/dsh-vscode-integration/codemap.md) |

## Verification and boundaries

- `npm run check:w0`: lint, unit tests, package and secrets gates; `scripts/probe-dsh020.js --target 0.2.2-rc.1` exercises an isolated real runtime (changes/lifecycle probes share the harness).
- Installed-state VSIX acceptance and browser-UI acceptance are not part of this round's evidence.
- Non-text file/image prompt upload is not certified; FIM, LM routing, MCP, the chat participant and the exports API were removed outright in 2.0.0.
