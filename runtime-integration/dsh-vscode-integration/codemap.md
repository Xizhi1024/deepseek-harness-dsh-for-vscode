# dsh-vscode-integration

## Responsibility

Integration **0.12.0** supplies the DSH host plugin and embedded browser client. Host files are plain ESM with no npm dependencies. Browser files register flat chunks with the upstream module loader. Exact target: DSH `0.2.2-rc.1` (adapter factory shared in `adapters/dsh020.js`, per-version entry point `dsh022rc1.js`). The subtraction removed the legacy line, the agent-tool bridge, and the optional LM/FIM routes.

Package entries remain `lib/index.js` and `lib/client.js`. The client descriptor injects the public session controller, session UI, layout, workspace and Conversation packages. `src/dshIntegration.js` synchronizes all declared files into the selected runtime profile before startup.

## Target host path

1. `lib/index.js` selects the target branch from the owned launch environment (`DSH_VSCODE_RUNTIME_VERSION`) and injects public `sessionController`, `workspaceController` and `webServer`. An unknown version mounts nothing (fail closed); the legacy REST translation and private openPath patching were removed.
2. `lib/adapters/dsh020.js` (with the `dsh022rc1.js` entry point) maps exact upstream public operations into workspace/session/prompt/cancel/follow capabilities. Source revision/index continuity is checked before text normalization; snapshots reconcile a newly opened stream.
3. `lib/runtimeFacade.js` mounts authenticated `/api/vscode/v1/capabilities`, `/api/vscode/v1/rpc` and session-follow SSE. It validates payloads, bounds bodies/queues, and disposes iterators on disconnect. Long feeds are not terminated by the short RPC deadline.
4. `contracts/runtime-v1.json`, `session-bridge-v1.json` and `validate.cjs` define and validate the normalized boundary (adapter identity `dsh-0.2.2-rc.1` only). The extension host reuses this validator through `src/protocol/runtime.js`.
5. `lib/bridgeNotify.js` is the minimal CH1 loopback transport: it authenticates with the extension's bridge server (the initialize handshake is required — notifications from uninitialized connections are dropped) and carries outbound `vscode/dshEditObserved` notifications only. The agent-tool registration that shared the connection was cut.
6. `lib/editObserver.js` captures pre-execution edit/write metadata and before-text when available; it always delegates through `next()`. Confirmed attribution comes from durable tool evidence. The observer alone cannot certify completion.

Text prompt queue/steer semantics and session cancellation are explicit. Non-text file/image upload is not implemented as a guessed URI mapping.

## Browser chunks

| File | Responsibility |
|---|---|
| `lib/client.js` | Entry, embedded-mode gate, clipboard/link/theme behavior and the target session-bridge setup |
| `lib/client.dsh020.js` | Exact public DSH browser-service adapter (target-line shared; identity injected by the loader): observe/navigate target and capture/commit insertion into the main Conversation |
| `lib/client.sessionBridge.js` | Versioned browser request handling, target publication, cancellation, ticket bounds and disposal |

The two helper chunks are flat siblings loaded with `require.async` through `window.__ModuleLoader__`. They are packaging/synchronization allowlist members; they are not nested browser ESM imports.

The shell supplies surface identity and checks message origin. Surface epoch and selection generation protect navigation and asynchronous attachment work. Expanded internal rightbar explicitly refuses insertion; collapse it to use the main Conversation. A07 remains partial because no reliable public source identifies every composer.

Target initialization leaves React-owned search/composer/message DOM intact and does not install any DOM observer. Native DSH rendering and streaming remain authoritative.

## Other host responsibilities

- `lib/index.js`: heartbeat watchdog, owned-window liveness, effect-scoped route/bridge cleanup. `closePolicy=never` disables the owner watchdog.
- `lib/linkRoutes.js`: authenticated editor-open bridge with link payload validation and a custom-header browser guard.

Removed with the subtraction: `lib/tools.js` (agent bridge tools), `lib/lmRoute.js`, `lib/fimRoutes.js`, `lib/compatSessionRoutes.js` (legacy REST translation) and the per-version wrappers for 0.2.0-rc.1/rc.2.

## Environment and data scope

Target private launch values include `DSH_VSCODE_API_TOKEN`, `DSH_VSCODE_RUNTIME_INSTANCE_ID` and `DSH_VSCODE_RUNTIME_VERSION`. Existing CH1, textDocumentBridge and watchdog variables remain separate. Tokens are transport-private and absent from public runtime identities.

The target profile adds `-dsh022rc1`, separating plugin/patch configuration. Home-level sessions and credentials are still shared when processes use the same home. Only the extension-owned child is stopped by its lifecycle.

## Validation

- Host `node:test` (run with `--test-isolation=none` where the sandbox forbids spawned test children), integration tests, schema fixtures and packaging/sync allowlist checks.
- Runtime surface verified against the installed DSH 0.2.2-rc.1 controllers (session list/follow/prompt/cancel/rename/create, workspace baseline/sessionIds/create, assistantStream and durable event vocabulary).
- A07 partial, non-text upload unverified. No Marketplace publication or daily installation is implied.
