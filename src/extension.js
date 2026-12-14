"use strict";
/**
 * DeepSeek Harness Sidebar — VS Code extension entry point.
 *
 * Wiring layer only:
 *  - reads the dsh.* configuration (host/port/autoStart/closePolicy/runtime)
 *  - resolves the managed runtime before every autoStart, then ensures one
 *    window-owned local DSH web server exists (or, when autoStart is disabled,
 *    reuses a user-managed configured endpoint)
 *  - renders the DSH web UI inside the auxiliary-bar webview via an iframe
 *  - provides the openInBrowser / restartServer / stopServer / focusSidebar commands
 *  - starts the server at VS Code startup (onStartupFinished) when autoStart
 *    is on, even if the sidebar view is never opened
 *  - honors a configurable close policy (onVscodeExit / onViewClose / never)
 *    and a single serialized reconciler for config/workspace changes
 *
 * Zero npm dependencies. CommonJS.
 */
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { execFileSync, spawn } = require("node:child_process");
const {
  ServerManager,
  CLOSE_POLICIES,
  killProcessTree,
  normalizeClosePolicy,
  shouldStopOnViewClose,
  reconcileConfigChange,
} = require("./serverManager");
const { ensureManagedRuntime } = require("./runtimeProvisioner");
const { resolveLocalDshRuntime } = require("./localRuntimeResolver");
const { normalizeLaunchMethod, resolveCommandRuntime } = require("./launchMethodResolver");
const { discoverDshWebPorts: defaultDiscoverDshWebPorts } = require("./processDiscovery");
const { detectRuntimeEnvironment, resolveSharedEndpointPort, SHARE_MODES } = require("./runtimeEnvironment");
const { isRetryableStartupError, renderStartupError } = require("./startupErrors");
const { deriveVscodeCapabilities } = require("./vscodeCapabilities");
const { deriveFeatureFlags, deriveRuntimeIssues } = require("./dshCompat");
const { framePage, statusPage, safeHttpUrl } = require("./webviewHtml");
const {
  listSessions,
  createSession,
  renameSession,
  ensureWorkspaceSession,
  rootSessionItems,
  reuseBlankSession,
  buildQuickPickItems,
  showSessionQuickPick,
  sessionIdFromValue,
  DshSessionError,
} = require("./sessionNavigation");
const { startTextDocumentBridge } = require("./textDocumentBridge");
const { createNotifier } = require("./ch1/notifier");
const { VersionedBridgeServer } = require("./versionedBridgeServer");
const { createBridgeWorkspaceIdentity } = require("./bridgeWorkspace");
const { DEFAULT_HOST, DEFAULT_PORT, VIEW_ID, CONTAINER_ID, HEARTBEAT_WRITE_MS, WATCHDOG_ENV } = require("./types");
const { createVscodeFacade } = require("./vscodeFacade");
const { createWebviewMessageHandler, DSH_THEME_CHANGED } = require("./webviewMessages");
const {
  handleInteractionRequest,
  parseInteractionRequest,
} = require('./interactionBridge');
const { installDshIntegration } = require('./dshIntegration');
const { ensureHmrDisabled } = require('./hmrGuard');
const { ensureResolvableBundles } = require('./profileBundleGuard');
const { createAuthedFetch } = require('./dshWebAuth');
const {
  ThreadAttachmentCoordinator,
  formatFileAttachment,
  formatFolderAttachment,
  formatSelectionAttachment,
} = require('./threadAttachment');
const { createCommandShell, NullAdapter } = require('./commands/shell');
const {
  createAddFileToThreadCommand,
  createAddFolderToThreadCommand,
} = require('./commands/addFileToThread');
const { createCleanupOrphansCommand } = require('./commands/cleanupOrphans');
const { createCtrlIEditCommand } = require('./commands/ctrlIEdit');
const { createCtrlKEditCommand } = require('./commands/ctrlKEdit');
const { createDshChatClient } = require('./dshChatClient');
const { createChatParticipantModule } = require('./chatParticipant');
const { createSessionTitler } = require('./sessionTitler');
const { buildDiagnoseReport, showDiagnoseQuickPick } = require('./diagnose/report');
const { createInlineCompletionProvider } = require('./inlineCompletion');
const { createExportsFace } = require('./exportsFace');
const { createWorkspaceContext } = require("./workspaceContext");
const { createWorkspaceBinding, BINDING_STATES } = require("./context/workspaceBinding");
const { createEditorContext } = require("./editorContext");
const { createV3Handlers } = require("./bridge/v3");
const { createChangeTracker, normalizeToolEditPath } = require("./changeTracker");
const { createEditEventProjector } = require("./editEventProjector");
const { createChangeWatcher } = require("./changeWatcher");
const callExportJournal = require("./callExportJournal");
const { createChangeTree, shouldSurfaceEntry } = require("./changeTree");
const { createLmRoute } = require("./lmRoute");
const { createMcpManager } = require("./mcp/manager");
const { createConsentGate } = require("./mcp/consent");
const { dedupeAgainstFileSources, readRegisteredMcpServers } = require("./mcp/vscodeRegistry");
const {
  createExtensionBridgeHandlers,
  detectProviderStates,
  diagnosticSnapshot,
} = require("./providerDetector");
const { renderEmbedOverlay, writeCleanOverlay, writeEmbedOverlay } = require("./embedOverlay");
const { startEmbedProxy } = require("./embedProxy");
const {
  HOME_MODES,
  bindRuntimeHome,
  migrateLegacyHomeMode,
  resolveDshHome,
} = require('./dshHome');
const { LifecycleQueue } = require("./lifecycle");
const { createFeatureRegistry } = require("./featureRegistry");
const { maybeOnboard, runOnboardingWizard } = require("./onboarding");

// Startup/connect retry semantics are centralized in src/startupErrors.js:
// classified codes decide Retry enablement, unknown codes stay retryable.

let vscode = null; // injected during activation; avoids loading vscode in node:test
let hostContext = null; // workspace/config facade bound during activation
let manager = null; // ServerManager instance (created in activate)
let currentServer = null; // RunningServer | null
// True while the sidebar shows the watchdog "connection lost" page. The
// manager keeps probing after a loss and emits 'recovered' when the service
// answers again; this flag makes that recovery restore the live iframe in
// place (once) without overriding any newer page the user navigated to.
let connectionLost = false;
// Active-editor runtime context (dsh.context.activeEditor, 2026-12-14 user
// request): the focused editor's path + selection is pushed to the running DSH
// plugin over the configure route, where it becomes one system-prompt runtime
// context line. Only the path (and, in "selection" mode, the selected text)
// leaves VS Code — never the whole buffer. The push is debounced and skips
// background windows so the most recently focused window wins on a shared
// instance.
const ACTIVE_EDITOR_PUSH_DEBOUNCE_MS = 400;
const ACTIVE_EDITOR_SELECTION_MAX_CHARS = 8000;
let activeEditorPushTimer = null;
let activeEditorPushInFlight = false;
let activeEditorPushQueued = false;
let activeEditorPushBlockedFor = null; // server URL whose plugin predates activeEditor
let lastActiveEditorPushedSignature = null;
// Last real file snapshot: keeps the context alive when focus moves into the
// DSH sidebar (window.activeTextEditor becomes undefined) while a tab is open.
let lastActiveEditorSnapshot = null;
// Live bridge feature config for the plugin's POST /api/vscode/configure
// push (dsh-vscode-integration 0.8.0, known-issue #1 fix): spawn env is a
// SPAWN-TIME snapshot, so a feature enabled later — or a window adopting an
// instance another window spawned — could never reach the running plugin and
// its bridge endpoints answered the /api fetch bridge's bare 404. Each
// feature setup records its endpoint/token here; the values ride
// pushBridgeConfigure() to the running instance (Bearer configureToken).
let fimBridgeConfig = null; // { token, baseUrl, apiKey } | null (tab completion)
let lmBridgeToken = null; // string | null (model routing)
let editorLinksBridgeEnv = null; // { DSH_VSCODE_OPEN_URL, DSH_VSCODE_OPEN_TOKEN } | null
// Shared auth-aware fetch for every DSH /api consumer (session create/list/
// rename, chat prompt + SSE, workspace binding, LM route). On dsh 0.1.2+
// the server's auth fence requires a Cookie minted from the launch token;
// on older runtimes tokenProvider yields null and this is a pass-through.
const dshApiFetch = createAuthedFetch({
  tokenProvider: () => (currentServer && typeof currentServer.authToken === 'string' ? currentServer.authToken : null),
});
let currentExternalUrl = null; // client-reachable URL (forwarded in remote workspaces)
let currentBrowserUrl = null; // direct client-reachable DSH URL (token intact) for "open in browser"
let currentSessionId = null; // DSH session id to pass to the iframe (dsh_session)
let currentDshTheme = null; // active VS Code theme ('dark'|'light') for dsh_theme / dshThemeChanged
let currentView = null; // vscode.WebviewView | null
let statusBar = null; // vscode.StatusBarItem | null
let boundCwd = null; // workspace root the current server is bound to (null = none)
let lastConfig = null; // last config snapshot used for change detection (reconciler)
let restartPromptTimer = null; // A2/U2: debounced "Restart now?" prompt for injection-class settings
let lifecycle = null; // the one queue for every lifecycle transition
let viewGeneration = 0; // invalidates delayed connects for disposed/replaced views

/**
 * C2.5 anchor: every currentSessionId transition re-points the edit-event
 * projector at the now-current session (or stops following on null).
 * Best-effort only — a projector failure must never disturb session flow.
 */
function followEditProjection(sessionId) {
  try {
    if (sessionId) {
      editEventProjector?.followSession(sessionId);
    } else {
      editEventProjector?.unfollow();
    }
  } catch (_) {
    /* projection is advisory attribution, never load-bearing */
  }
}
/**
 * In-iframe conversation switch (dshSessionChanged relay): the user clicked
 * another session inside the DSH web UI. Follow it WITHOUT reloading the
 * iframe — re-point the changes tree, the workspace binding and the edit
 * projector at the now-current session (live bug 2026-09-04: "switching
 * conversations did not switch the changes view").
 */
function handleSessionChangedFromWeb(sessionId) {
  const next = sessionIdFromValue(sessionId);
  if (!next || next === currentSessionId) return;
  currentSessionId = next;
  try { changeTree?.setActiveSession?.(currentSessionId); } catch { /* advisory */ }
  try { workspaceBinding?.setActiveSession?.(next); } catch { /* advisory */ }
  followEditProjection(next);
}

let textDocumentBridge = null; // per-window authenticated DSH -> vscode.window bridge
let versionedBridge = null; // per-window versioned JSON-RPC bridge
let notificationNotifier = null; // CH1 v2 metadata notification coalescer
let notificationSubscriptions = []; // selection/diagnostics event disposables
let editorContext = null; // per-window approved editor attachments backing vscode/editor methods
let changeTracker = null; // R14S1 journal for applied changes (created in L0, no UI)
let changeWatcher = null; // C1 L3 FileSystemWatcher fallback for source:'external' changes
let editEventProjector = null; // C2.5 projects edit/write tool calls from the session event stream into the journal
let changeTree = null; // R14S1 TreeView/command surface (created in L2 changes-review)
let lmRoute = null; // R23 model-route provider (created in L2 lm-route)
let mcpManager = null; // S2b MCP consume aggregator (created in L0, no side effects)
let mcpConsentGate = null; // S2b per-server consent gate (created in L0)
let mcpOverlayRefreshTimer = null; // S3 mcp-bridge: debounced registry-change overlay refresh
let lastMcpOverlayText = null; // S3 mcp-bridge: embed overlay text as last written (change detection)
let lastMcpBridgeServers = null; // S3 mcp-bridge: servers last written to the overlay / pushed to DSH
let mcpBridgeChangeSubscription = null; // S3 mcp-bridge: definition-change feed (installed once, independent of feature gating)
let callExportJournalInstance = null; // E-T2b callExport journal (created in L0, wired into v3)
let embedPatchPath = null; // generated --patch overlay applied to extension-owned DSH children
let runtimeStorageRoot = null; // managed runtime storage under VS Code global storage
let activeDshHome = null; // effective shared/isolated DSH user-data home
let activeDshHomeInfo = null; // effective mode/path/source for diagnostics
let ensureRuntime = null; // resolves/verifies (and optionally provisions) the managed runtime
let discoverRunningDshWebPorts = null; // process-scan fallback for silent ports (injectable)
let ensureWorkspaceSessionFn = null; // retained injection seam; defaults to workspaceBinding.resolve
let workspaceBinding = null; // SM-2 workspace registry binding (created in activate)
let sessionTitleFn = null; // B2 shared one-shot session titler (chat participant + exports face)
let runtimeAbort = new AbortController(); // cancels in-flight runtime provisioning on deactivate
let threadAttachmentCoordinator = null; // owning-window request/ack bridge into the DSH composer
let injectedDependencies = {}; // activation seams shared with the feature setups (deps stays { context, services })
let registry = null; // R25 feature registry (created in activateWithDependencies)
let featureFailures = []; // R25 [{ id, error, at }] folded into dsh.diagnose
let exportsFaceInstance = null; // E-asm-1 activate() return face (always shaped; feature off => methods throw)
const instancePanels = new Map(); // R16: instanceId -> { panel, server } (shared child, per-panel session)
let instanceSeq = 0; // R16: monotonically increasing instance counter
let lastFocusedInstanceId = null; // R16: most recently focused DSH surface (null = sidebar)
let interactionHandlers = []; // webview interaction routers registered by L1/L2 features
let cleanMode = false; // D1 clean-restart mode: spawns with vscode-clean.overlay.yml
let embedProxyState = null; // SM-3 { key, proxy } authenticating proxy for fenced embedded UIs
let cleanPatchPath = null; // absolute clean overlay currently in effect
let pendingCleanRestart = false; // status-page Retry maps to Restart-Clean on HEALTH_TIMEOUT/SPAWN_EXITED_EARLY
let selfHealEvents = []; // Diagnose records successful patch-drop self-heal retries here
// C1 watchdog / diagnostics:
let outputChannel = null; // vscode.window.createOutputChannel("DSH"); last link of the §3 degradation chain
let ownerWindowId = null; // stable window identity (vscode.env.windowId or derived)
let heartbeatFilePath = null; // per-window heartbeat path injected via DSH_VSCODE_HEARTBEAT_PATH
let heartbeatTimer = null; // 10s heartbeat writer
let ownerStartTs = null; // extension-host process start timestamp (PID-reuse guard)
let runtimeEnvironment = null; // OS environment of this extension host: windows / wsl / linux / other

async function waitForResolvedView(timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!currentView && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return currentView;
}

/**
 * R16: composer webview for thread attachments — the most recently focused
 * DSH surface wins: an active instance panel, else the sidebar view. A panel
 * that was disposed is never returned (it is removed from the map on dispose).
 */
function focusedComposerWebview() {
  const inst = lastFocusedInstanceId === null ? null : instancePanels.get(lastFocusedInstanceId);
  if (inst && inst.panel) return inst.panel.webview;
  return currentView ? currentView.webview : null;
}

/**
 * R16 (D7, revised): open one extra DSH surface as an editor-area
 * WebviewPanel. Architecture: ONE DSH child process per VS Code window serves
 * every surface (sidebar + panels); each panel gets its own DSH session via
 * dsh_session, mirroring how the sidebar itself is served. No second process
 * is spawned and nothing is stopped when a panel closes — closing a panel
 * releases its session handle only.
 *
 * @param {object} deps
 * @param {object} deps.server - RunningServer handle of the shared child.
 * @param {Function} [deps.createSessionFn] - injectable session creator (tests).
 * @param {object} [deps.vscode] - injectable VS Code facade (tests).
 * @returns {Promise<void>}
 */
async function openInstancePanel({
  server = currentServer,
  createSessionFn = (baseUrl, opts = {}) => createSession(baseUrl, { fetchImpl: dshApiFetch, ...opts }),
  vscode: facade = vscode,
} = {}) {
  if (server === null) {
    facade.window.showInformationMessage(loc("Connect the DSH sidebar before opening extra instances."));
    return;
  }
  const id = ++instanceSeq;
  const title = "DSH #" + id;
  const panel = facade.window.createWebviewPanel("dsh.instance", title, facade.ViewColumn.Active, {
    enableScripts: true,
  });
  panel.webview.html = statusPage({ title: loc("Connecting to DeepSeek Harness…"), detail: "", lang: facade.env.language });
  // Session API calls use the raw loopback URL, never the externalized one
  // (same rule as the sidebar session commands).
  const baseUrl = server.url;
  let sessionId = null;
  try {
    sessionId = await createSessionFn(baseUrl, { cwd: boundCwd });
  } catch (error) {
    panel.dispose();
    throw error;
  }
  const externalUrl = await externalize(await embeddedUrlFor(server));
  const browserUrl = await externalize(server.authUrl || server.url);
  const sessionValue = sessionIdFromValue(sessionId);
  const paint = () => {
    panel.webview.html = framePage({
      url: externalUrl,
      browserUrl,
      lang: facade.env.language,
      failText: loc("Failed to load: DSH service unreachable"),
      openBrowserLabel: loc("Open in browser"),
      retryLabel: loc("Retry"),
      sessionId: sessionValue,
      theme: currentDshTheme,
    });
  };
  paint();
  panel.webview.onDidReceiveMessage(createWebviewMessageHandler({
    openBrowser: () => {
      // Prefer the tokened authUrl (dsh 0.1.2+ auth fence); plain URL on
      // older servers.
      const candidate = safeHttpUrl(server.authUrl || server.url);
      if (candidate && candidate !== "about:blank") {
        facade.env.openExternal(vscode.Uri.parse(candidate));
      }
    },
    retry: () => paint(),
    interaction: (message) => {
      handleWebviewInteraction(message, panel.webview);
    },
    threadResult: (message) => threadAttachmentCoordinator?.handleResult(message),
    sessionChanged: (sessionId) => handleSessionChangedFromWeb(sessionId),
    handshakeError: (message) => {
      const detail = message && message.error ? message.error : loc("Webview 桥版本不匹配");
      setStatusBar("$(error) " + loc("Webview 桥版本不匹配"), detail);
    },
    frameLoadError: (message) => {
      appendDiagnostic(`[frame] iframe ${message && message.reason ? message.reason : "load failed"}; the shell keeps the iframe and auto-heals if a late load lands`);
    },
  }));
  panel.onDidChangeViewState((event) => {
    if (event.webviewPanel.active) lastFocusedInstanceId = id;
  });
  panel.onDidDispose(() => {
    instancePanels.delete(id);
    if (lastFocusedInstanceId === id) lastFocusedInstanceId = null;
    // The shared child keeps serving the sidebar; nothing to stop here.
    appendDiagnostic("[instance] " + title + " closed (session " + (sessionValue || "none") + " released)");
  });
  instancePanels.set(id, { panel, server });
  lastFocusedInstanceId = id;
}

/** Best-effort URI string used in metadata-only v2 notifications. */
function describeUri(uri) {
  if (!uri) return null;
  if (typeof uri.toString === 'function') {
    try {
      return uri.toString();
    } catch (_) {
      return String(uri);
    }
  }
  return String(uri);
}

/** Approved attachment ids currently associated with a URI string. */
function attachmentIdsForUri(uriString) {
  if (!editorContext || typeof uriString !== 'string') return [];
  const snapshot = editorContext.attachmentSnapshot ? editorContext.attachmentSnapshot() : [];
  return snapshot
    .filter((attachment) => attachment && attachment.document && attachment.document.uri === uriString)
    .map((attachment) => attachment.id)
    .filter((id) => typeof id === 'string');
}

/** True when a v2 CH1 client has completed initialize on the live bridge. */
function hasV2Bridge() {
  if (!versionedBridge) return false;
  if (typeof versionedBridge.hasProtocolVersion === 'function' && versionedBridge.hasProtocolVersion(2)) return true;
  if (typeof versionedBridge.hasV2Clients === 'function' && versionedBridge.hasV2Clients()) return true;
  return false;
}

/**
 * Push one v2 metadata notification through the coalescer. When no v2 client
 * is currently connected the event is dropped immediately so no pending queue
 * can leak across connections/workspaces.
 */
function pushV2Notification(method, params) {
  if (!hasV2Bridge()) return;
  notificationNotifier?.push(method, params);
}

/** vscode/editor/selectionChanged metadata-only notification. */
function notifySelectionChanged(event) {
  const editor = event && event.textEditor;
  const document = editor && editor.document;
  const uriString = document && describeUri(document.uri);
  if (!uriString) return;
  const attachmentIds = attachmentIdsForUri(uriString);
  if (attachmentIds.length === 0) return;
  pushV2Notification('vscode/editor/selectionChanged', {
    uri: uriString,
    version: document.version,
    attachmentIds,
  });
}

/** vscode/editor/activeEditorChanged metadata-only notification. */
function notifyActiveEditorChanged(editor) {
  const document = editor && editor.document;
  const uriString = document && describeUri(document.uri);
  if (!uriString) return;
  if (attachmentIdsForUri(uriString).length === 0) return;
  pushV2Notification('vscode/editor/activeEditorChanged', {
    uri: uriString,
  });
}

/** vscode/diagnosticsChanged metadata-only notification for approved URIs. */
function notifyDiagnosticsChanged(event) {
  const uris = event && event.uris;
  if (!Array.isArray(uris)) return;
  for (const uri of uris) {
    const uriString = describeUri(uri);
    if (!uriString) continue;
    const attachmentIds = attachmentIdsForUri(uriString);
    if (attachmentIds.length === 0) continue;
    pushV2Notification('vscode/diagnosticsChanged', {
      uri: uriString,
      attachmentIds,
    });
  }
}

/**
 * S3 mcp-bridge: collect the normalized VS Code-registered MCP servers that
 * should ride the embed overlay into the DSH native MCP client
 * (`dsh.features.mcp-bridge`). Duplicates of explicitly configured servers
 * (settings / `.vscode/mcp.json`) are dropped — those already reach DSH
 * through the user's own DSH configuration and always win. Fail-soft: any
 * discovery error degrades to an embed-only overlay.
 * @param {object} config - hostContext.config() snapshot (unused today, kept
 *   for signature symmetry with the other prepare-time readers).
 * @returns {object[]} Normalized server records for the overlay renderer.
 */
function computeMcpBridgeServers(config) {
  try {
    const enabled = vscode.workspace.getConfiguration('dsh').get('features.mcp-bridge', false) === true;
    if (!enabled) {
      lastMcpBridgeServers = [];
      return [];
    }
    const fileSources = readMcpSources(vscode);
    const registered = readRegisteredMcpServers(vscode.lm);
    if (!registered.available) {
      for (const diagnostic of registered.diagnostics) {
        appendDiagnostic(`[mcp-bridge] ${diagnostic.server}: ${diagnostic.message}`);
      }
      lastMcpBridgeServers = [];
      return [];
    }
    for (const diagnostic of registered.diagnostics) {
      appendDiagnostic(`[mcp-bridge] ${diagnostic.server}: ${diagnostic.message}`);
    }
    const deduped = dedupeAgainstFileSources(registered.servers, fileSources);
    for (const dropped of deduped.dropped) {
      appendDiagnostic(`[mcp-bridge] ${dropped.server}: skipped — ${dropped.reason}`);
    }
    lastMcpBridgeServers = deduped.servers;
    return deduped.servers;
  } catch (error) {
    appendDiagnostic(`[mcp-bridge] discovery failed: ${error && error.message ? error.message : String(error)}`);
    // Discovery failure is not the same as an empty registry: keep the last
    // good snapshot so a transient read error can neither remove every
    // running MCP client nor rewrite the overlay with an empty server set.
    return Array.isArray(lastMcpBridgeServers) ? lastMcpBridgeServers : [];
  }
}

/**
 * S3 mcp-bridge: `vscode.lm.onDidChangeMcpServerDefinitions` fired — other
 * extensions registered/changed MCP servers. Rewrite the embed overlay (so the
 * next boot is current) and hot-apply the new set to the running DSH instance
 * over POST /api/vscode/mcp. Only when that push is unavailable (an instance
 * running an older integration plugin, no configure token, network failure) is
 * the debounced restart prompt used as the fallback.
 * @param {object} context - VS Code extension context (for the restart prompt).
 */
function scheduleMcpOverlayRefresh(context) {
  if (mcpOverlayRefreshTimer) clearTimeout(mcpOverlayRefreshTimer);
  mcpOverlayRefreshTimer = setTimeout(() => {
    mcpOverlayRefreshTimer = null;
    try {
      if (!activeDshHome) return;
      const servers = computeMcpBridgeServers(hostContext.config());
      const text = renderEmbedOverlay(servers, ownerWindowId);
      if (lastMcpOverlayText === null || text !== lastMcpOverlayText) {
        lastMcpOverlayText = text;
        embedPatchPath = writeEmbedOverlay(activeDshHome, { mcpServers: servers, windowId: ownerWindowId });
        appendDiagnostic('[mcp-bridge] VS Code MCP server set changed; embed overlay updated');
      }
      // Push even when the rendered snapshot is unchanged: the previous push
      // may have failed transiently, and reconciliation is a cheap no-op for
      // identical configs.
      void pushMcpServers(null).then((status) => {
        if (status === 'applied' || status === 'skipped') return;
        if (manager && typeof manager.hasOwnedChild === 'function' && manager.hasOwnedChild()) {
          scheduleRestartPrompt(context);
        }
      });
    } catch (error) {
      appendDiagnostic(`[mcp-bridge] overlay refresh failed: ${error && error.message ? error.message : String(error)}`);
    }
  }, 300);
  if (mcpOverlayRefreshTimer && typeof mcpOverlayRefreshTimer.unref === 'function') mcpOverlayRefreshTimer.unref();
}

function prepareDshHome(config, context) {
  const resolved = resolveDshHome({
    mode: config.homeMode,
    configuredPath: config.homePath,
    globalStoragePath: context.globalStorageUri.fsPath,
  });
  activeDshHome = resolved.path;
  const integration = installDshIntegration(
    activeDshHome,
    context.extensionPath || path.resolve(__dirname, '..'),
    { profileName: config.profile }
  );
  if (integration.versionChanged || (Array.isArray(integration.foreignRemoved) && integration.foreignRemoved.length > 0)) {
    // Multi-version coexistence: another extension version (installed release
    // or a different dev build) owned the shared package directory. The sync
    // swept its foreign files; surface that for Diagnose because a mixed
    // byte set was the root cause of the 2026-09-04 tool-channel outage.
    appendDiagnostic(`[integration] package directory re-owned by this extension version; swept ${integration.foreignRemoved.length} foreign file(s)`);
  }
  const info = {
    ...resolved,
    integrationNodeModulesPath: integration.nodeModulesPath,
  };
  activeDshHomeInfo = info;
  // S3 mcp-bridge: the embed overlay carries the VS Code-registered MCP
  // servers as the integration row's `config.mcpServers` when the feature is
  // on, so every (re)connect picks up the current registry snapshot and the
  // plugin mounts them with ctx.plugin.
  const mcpServers = computeMcpBridgeServers(config);
  embedPatchPath = writeEmbedOverlay(activeDshHome, { mcpServers, windowId: ownerWindowId });
  lastMcpOverlayText = renderEmbedOverlay(mcpServers, ownerWindowId);
  manager?.setEmbedPatchPath?.(embedPatchPath);
  return info;
}

/**
 * Localize a template with params. Templates are English by default and are
 * translated through the l10n bundle (l10n/bundle.l10n.*.json) according to
 * the VS Code display language — one source of truth, no mixed languages.
 */
function loc(template, params) {
  return vscode.l10n.t(template, params || {});
}

/** Apply the D1 clean-restart mode to the module state and the ServerManager. */
function applyCleanMode(enabled, patchPath) {
  cleanMode = Boolean(enabled);
  cleanPatchPath = enabled ? patchPath : null;
  try {
    manager?.setCleanMode?.({ enabled: cleanMode, patchPath: cleanPatchPath });
  } catch (_) { /* non-fatal: a clean-mode mismatch only affects spawn flags */ }
  return cleanMode;
}

/** Leave clean-restart mode; the next restart uses the normal embed overlay. */
function clearCleanMode() {
  return applyCleanMode(false, null);
}

/** True when a failed startup should offer the Restart-Clean entry. */
function isCleanRestartEligible(err) {
  const code = err && err.code;
  return code === "HEALTH_TIMEOUT" || code === "SPAWN_EXITED_EARLY";
}

// ---------------------------------------------------------------------------
// C1 watchdog + OutputChannel「DSH」(contract §3/§6 + D6 quad).
// ---------------------------------------------------------------------------

/**
 * D2: read the platform-default integrated terminal profile name for the
 * WSL detector (README compatibility promise: Diagnose warns when the
 * default terminal is a WSL shell). Null-safe on hosts without the
 * terminal configuration surface.
 * @returns {string|null} Default profile name, or null.
 */
function readDefaultTerminalProfile() {
  try {
    const platformKey = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';
    const value = vscode.workspace.getConfiguration('terminal.integrated.defaultProfile').get(platformKey);
    return typeof value === 'string' && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/**
 * Stable identity for this VS Code window used by the C1 watchdog protocol.
 * Prefers `vscode.env.windowId` (the real, window-lifetime-stable id VS Code
 * provides); when the host does not expose it (older/typed API surface), falls
 * back to a per-process id derived from process.pid + the extension-host start
 * time — unique to this ext-host process, stable for its whole lifetime, and
 * different after a Reload (which is exactly what a derived fallback wants:
 * the old orphan's heartbeat path then goes stale and the watchdog reclaims it).
 * @param {object} vscodeObj - VS Code facade.
 * @returns {string}
 */
function deriveWindowId(vscodeObj) {
  const native = vscodeObj && vscodeObj.env ? vscodeObj.env.windowId : undefined;
  if (typeof native === 'number' && Number.isInteger(native)) return String(native);
  const startMs = Math.floor(Date.now() - process.uptime() * 1000);
  return `w-${process.pid}-${startMs}`;
}

/**
 * Absolute heartbeat file path for one window. Lives under the extension's
 * global storage so it is writable in every profile; the path is handed to the
 * owned DSH child through DSH_VSCODE_HEARTBEAT_PATH.
 * @param {object} context - Active ExtensionContext.
 * @param {string} windowId - ownerWindowId.
 * @returns {string}
 */
function heartbeatPathFor(context, windowId) {
  return path.join(context.globalStorageUri.fsPath, 'heartbeat', `dsh-${windowId}.json`);
}

/**
 * Best-effort process start timestamp (owner side). Cross-process comparable
 * with the DSH host's `osProcessStartMs` (mirrored in
 * runtime-integration/dsh-vscode-integration/lib/index.js):
 *  - POSIX: /proc/<pid>/stat field 22 (`starttime` ticks, same boot base for
 *    both sides → directly comparable);
 *  - win32: PowerShell Get-Process StartTime → epoch milliseconds (same method
 *    on both sides).
 * Returns null when unavailable (the watchdog then degrades to conservative
 * "wait" — it never exits on an unknown start time).
 * @param {number} pid
 * @returns {number|null}
 */
function osProcessStartMs(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const command = '[int64]((Get-Process -Id ' + pid
        + ' -ErrorAction Stop).StartTime.ToUniversalTime() - [datetime]\'1970-01-01 00:00:00Z\').TotalMilliseconds';
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const ms = Number(String(out).trim());
      return Number.isFinite(ms) ? Math.round(ms) : null;
    }
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm (field 2) may contain spaces/parentheses — parse after the last ')'.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
    const starttime = Number(fields[19]); // field 22 → index 22 - 3
    return Number.isFinite(starttime) ? starttime : null;
  } catch {
    return null;
  }
}

/** Write one heartbeat payload (best-effort; a failed write never throws). */
function writeHeartbeat() {
  if (!heartbeatFilePath || !ownerWindowId) return;
  if (ownerStartTs === null) {
    const startFn = injectedDependencies.extensionHostStartMs || osProcessStartMs;
    try {
      ownerStartTs = startFn(process.pid);
    } catch {
      ownerStartTs = null;
    }
  }
  try {
    fs.mkdirSync(path.dirname(heartbeatFilePath), { recursive: true });
    const payload = JSON.stringify({
      ownerPid: process.pid,
      windowId: ownerWindowId,
      ownerStartTs,
      at: Date.now(),
    });
    fs.writeFileSync(heartbeatFilePath, payload, 'utf8');
  } catch {
    // heartbeat is best-effort bookkeeping; a read-only global storage never
    // breaks the extension — the DSH child then sees an absent/expired file
    // and the dual-condition watchdog keeps it conservative (ppid still alive).
  }
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

/** Start the 10s heartbeat writer. Safe to call repeatedly (restarts it). */
function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(writeHeartbeat, HEARTBEAT_WRITE_MS);
  if (heartbeatTimer && typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
  writeHeartbeat(); // write immediately so the DSH child sees a fresh file from t0
}

/**
 * Last link of the §3 degradation chain: append one diagnostic line to the
 * `DSH` OutputChannel. Null-safe — the channel may be absent in tests or on a
 * host without the API, and diagnostics must never throw.
 *
 * F-h: variadic with real serialization. A bare (line) signature silently
 * dropped every extra argument — status codes, Error objects, response
 * payloads — which repeatedly slowed down live debugging (gate-session F-h).
 * Errors render their stack; objects render as JSON; strings join with a
 * single space.
 * @param {...unknown} parts
 */
function appendDiagnostic(...parts) {
  try {
    if (outputChannel && typeof outputChannel.appendLine === 'function') {
      const line = parts.map((part) => {
        if (typeof part === 'string') return part;
        if (part instanceof Error) return part.stack || `${part.name}: ${part.message}`;
        if (part === undefined) return 'undefined';
        try { return JSON.stringify(part); } catch { return String(part); }
      }).join(' ');
      outputChannel.appendLine(line);
    }
  } catch {
    // never break the extension on a diagnostic sink
  }
}

/**
 * C1 activation scan (runs early, before L0). Reads the instance registry and
 * tree-kills entries whose owner extension-host pid is dead (owner-marked
 * orphan sweep); living owners and legacy entries are never touched. Reuses
 * the cleanupOrphans tree-kill via ServerManager.sweepDeadOwnerEntries.
 * @returns {Promise<void>}
 */
async function sweepOrphansBeforeL0() {
  const sweep = injectedDependencies.sweepDeadOwnerEntries
    || ((file, options) => ServerManager.sweepDeadOwnerEntries(file, options));
  const swept = await sweep(hostContext.registryFilePath(), {
    terminate: killProcessTree,
    onSkip: ({ pid }) => appendDiagnostic(loc(
      "Orphan sweep skipped pid {pid}: the live process postdates its registry entry (recycled pid) — not terminated.",
      { pid: String(pid) }
    )),
    currentVscodePid: process.pid,
  });
  if (Array.isArray(swept) && swept.length > 0) {
    appendDiagnostic(loc(
      "Orphan sweep: terminated {count} DSH process(es) from dead VS Code windows ({pids})",
      {
        count: String(swept.length),
        pids: swept.map((entry) => entry.pid).join(', '),
      }
    ));
    console.warn(`dsh-vs-sidebar: orphan sweep terminated ${swept.length} DSH process(es) from dead VS Code windows.`);
  }
}

/**
 * Map a VS Code active color theme kind to the DSH theme marker (`dark` or
 * `light`). Dark and HighContrast resolve to `dark`, Light and
 * HighContrastLight to `light`; unknown kinds resolve to undefined so no
 * `dsh_theme` URL parameter is emitted.
 *
 * @param {{kind?: number}|undefined} theme - `vscode.window.activeColorTheme`.
 * @returns {'dark'|'light'|undefined}
 */
function themeFromColorThemeKind(theme) {
  const kind = theme && theme.kind;
  if (kind === undefined || kind === null) return undefined;
  if (kind === vscode?.ColorThemeKind?.Dark || kind === 2) return 'dark';
  if (kind === vscode?.ColorThemeKind?.HighContrast || kind === 3) return 'dark';
  if (kind === vscode?.ColorThemeKind?.Light || kind === 1) return 'light';
  if (kind === vscode?.ColorThemeKind?.HighContrastLight || kind === 4) return 'light';
  return undefined;
}

/**
 * The directory the DSH server should treat as its workspace root.
 * Defaults to the current VS Code workspace: in multi-root setups the
 * workspace of the active editor wins, otherwise the first folder.
 * Returns null when no workspace is open — the spawned process then
 * inherits the extension host's cwd (no forced fallback to a home dir).
 */
/**
 * In remote scenarios (WSL / Remote-SSH) the server runs on the remote side
 * while the webview renders on the local client; asExternalUri sets up VS
 * Code port forwarding and returns the client-reachable URI.
 */
async function externalize(url) {
  try {
    const uri = await vscode.env.asExternalUri(vscode.Uri.parse(url));
    return uri.toString(true);
  } catch (_) {
    return url; // local scenario or forwarding unavailable: keep the raw loopback URL
  }
}

/**
 * Resolve the URL an embedded DSH surface (sidebar iframe, instance panels)
 * should load for one server handle.
 *
 * Fenced runtimes (dsh 0.1.2+, i.e. handles carrying a launch token) cannot be
 * embedded directly: their browser credential is a `SameSite=Strict` cookie,
 * which a `vscode-webview://` cross-site iframe can never send, and the
 * tokened URL variant only redirects to a clean `/` (dropping `dsh_session` /
 * `dsh_embed` / `dsh_theme`). Such servers are embedded through the extension
 * host's authenticating loopback proxy instead — see src/embedProxy.js. The
 * proxy is reused while the server URL and token are unchanged and replaced
 * when either moves (restart, port-conflict fallback, re-adoption).
 *
 * Unfenced runtimes keep the historical direct URL, so older dsh builds are
 * untouched.
 *
 * @param {object} server - RunningServer handle.
 * @returns {Promise<string>} URL to embed (not yet externalized).
 */
async function embeddedUrlFor(server) {
  const token = server && typeof server.authToken === 'string' ? server.authToken : '';
  if (!server || token.length === 0) {
    return (server && server.url) || '';
  }
  const key = `${server.url}#${token}`;
  if (embedProxyState && embedProxyState.key === key) {
    return embedProxyState.proxy.url;
  }
  closeEmbedProxy();
  try {
    const startProxy = injectedDependencies.startEmbedProxy || startEmbedProxy;
    const proxy = await startProxy({
      upstreamUrl: server.url,
      token,
      fetchImpl: dshApiFetch,
      log: (message) => appendDiagnostic(`[embed-proxy] ${message}`),
    });
    embedProxyState = { key, proxy };
    return proxy.url;
  } catch (err) {
    // No proxy means no embedded UI on a fenced runtime; the direct URL at
    // least surfaces dsh's own message instead of hiding the failure.
    appendDiagnostic(`[embed-proxy] ${err && err.message ? err.message : String(err)}`);
    return server.authUrl || server.url;
  }
}

/** Stop the embedded-UI proxy, if one is running. */
function closeEmbedProxy() {
  if (!embedProxyState) return;
  try {
    embedProxyState.proxy.close();
  } catch (_) { /* already closed */ }
  embedProxyState = null;
}

/**
 * Drop the cached embedded URLs and stop the embed proxy. Called wherever the
 * current server handle stops being usable (restart, explicit stop, server
 * loss, view close, deactivate) so no loopback listener survives the server it
 * proxies to.
 */
function resetEmbeddedServerUrls() {
  currentExternalUrl = null;
  currentBrowserUrl = null;
  closeEmbedProxy();
}

function setStatusBar(text, tooltip) {
  if (!statusBar) {
    // The indicator is normally created by the L1 statusbar-basic feature.
    // When that feature is disabled or failed, L0 still surfaces its state
    // through a fallback item so the $(error) lifeline always has a seat.
    statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  }
  // A1/U1: the indicator is a button, not a label — clicking toggles the
  // DSH sidebar; the tooltip lists the other lifeline commands.
  statusBar.command = 'dsh.focusSidebar';
  statusBar.text = text;
  statusBar.tooltip = (tooltip || text)
    + "\n\n" + loc("Click to open the DSH sidebar")
    + "\n" + loc("More: Restart / Stop / Diagnose DSH Server, New DSH Instance (Ctrl+Alt+N)");
  statusBar.show();
}

/** Push an HTML page into the sidebar webview, if one is open. */
function render(page) {
  if (currentView) {
    currentView.webview.html = page;
  }
}

/**
 * Render the DSH iframe for the current external URL, carrying the active
 * session id when one was created or selected. Used after session navigation
 * so the embedded DSH web UI reloads against the requested session.
 */
function renderFrame(context) {
  if (!currentExternalUrl) return;
  // Session-following change tree: every frame render follows a session
  // change (bind / new / switch), so this is the single setActiveSession
  // anchor; the tree tolerates being absent (L0) via optional chaining.
  try { changeTree?.setActiveSession?.(currentSessionId); } catch (_) { /* advisory */ }
  render(framePage({
    url: currentExternalUrl,
    browserUrl: currentBrowserUrl || currentExternalUrl,
    lang: vscode.env.language,
    failText: loc("Failed to load: DSH service unreachable"),
    openBrowserLabel: loc("Open in browser"),
    retryLabel: loc("Retry"),
    sessionId: currentSessionId,
    theme: currentDshTheme,
  }));
}

/**
 * Paint the status bar for a ready endpoint. Shared by the regular `ready`
 * stage and the watchdog's `recovered` event so an in-place recovery reports
 * exactly the same port/mode as a fresh connect.
 * @param {object|null} server - RunningServer handle (or null when unknown).
 */
function paintReadyStatus(server) {
  const mode = loc(server && server.owned ? "managed" : "reused");
  const readyPort = server ? server.port : null;
  const cfgPort = hostContext.config().port;
  const readyTooltip = Number.isInteger(cfgPort) && Number.isInteger(readyPort) && readyPort !== cfgPort
    ? loc("DSH server ready") + " | " + loc("actual port {actual} (configured {configured})", {
      actual: String(readyPort),
      configured: String(cfgPort),
    })
    : loc("DSH server ready");
  setStatusBar(
    "$(radio-tower) " + loc("DSH: {port} ({mode})", { port: String(readyPort === null ? "?" : readyPort), mode }),
    readyTooltip
  );
}

/**
 * Ask the active ServerManager watchdog to probe the endpoint right now.
 * Called when the user comes back (window focus, sidebar re-shown), when the
 * regular 30s tick is the last thing we want to wait for. Advisory only: an
 * old/mock manager without the method, or a manager with no armed watch,
 * simply keeps the regular tick.
 */
function kickHealthCheck() {
  try {
    manager?.kickHealthCheck?.();
  } catch (_) { /* advisory: the regular tick still runs */ }
}

/**
 * Resolve the effective DSH endpoint port for this window's environment.
 *
 * Shared-instance mode (`dsh.share.mode = "environment"`, the default)
 * converges every window of one OS environment onto one instance: a WSL
 * extension host that has not explicitly pinned `dsh.port` uses its own
 * default port (3081) so WSL2 localhost forwarding can never make a Windows
 * window adopt the WSL instance (or vice versa). Everything else — an
 * explicit port, window mode, user-managed mode, non-WSL environments —
 * keeps the configured port verbatim.
 */
function resolveEndpointPort(cfg) {
  return resolveSharedEndpointPort({
    port: cfg.port,
    portExplicit: cfg.portExplicitlySet,
    shareMode: cfg.shareMode,
    autoStart: cfg.autoStart,
    environment: runtimeEnvironment,
  });
}

/**
 * Detail line for a failed workspace binding.
 *
 * `workspace/invalid-path` on a non-Windows host is the signature of a DSH
 * running in the OTHER OS environment: a Windows-hosted instance rejects
 * every POSIX path with "Workspace path is not fully qualified". The server's
 * own sentence is already part of the message (the session layer surfaces it);
 * what the raw text lacks is the way out, so the hint names the action that
 * resolves it — a restarted instance for THIS environment.
 *
 * @param {{error?: string|null, errorCode?: string|null}|null} bindingState
 * @returns {string} Localized detail text.
 */
function bindingFailureDetail(bindingState) {
  const base = (bindingState && bindingState.error) || loc("Unknown workspace binding error");
  if (!bindingState || bindingState.errorCode !== 'workspace/invalid-path' || !runtimeEnvironment) {
    return base;
  }
  if (runtimeEnvironment.id === 'windows') return base;
  return base + ' — ' + loc('The DSH instance runs in another OS environment and cannot serve this window\'s paths. Run "Restart DSH Server" to start an instance for this environment.');
}

/**
 * True when the owned child is currently adopted by another live window.
 * Advisory: injected/fake managers without the method (older seams) and any
 * registry error resolve to false so the legacy stop behavior stands.
 */
async function ownedChildKeptForAdopters() {
  try {
    if (!manager || typeof manager.ownedChildHasLiveAdopters !== 'function') return false;
    return await manager.ownedChildHasLiveAdopters(hostContext.registryFilePath());
  } catch {
    return false;
  }
}

/**
 * Stop the owned DSH child. In shared-instance mode other windows may have
 * adopted this instance; unless `force` is set (explicit user command, or a
 * restart that must replace the child), the stop is skipped while any
 * adopting window's extension host is still alive — the activation sweep
 * reclaims the instance once the owner AND every attacher are gone.
 * Safe no-op when there is nothing owned.
 * @param {{force?: boolean}} [options] - force bypasses adopter protection.
 * @returns {Promise<boolean>} true when an owned server was stopped.
 */
async function stopOwnedServer({ force = false } = {}) {
  if (!manager || !manager.hasOwnedChild()) return false;
  if (!force && await ownedChildKeptForAdopters()) {
    appendDiagnostic(loc(
      "Shared DSH instance left running: other window(s) still attached."
    ));
    return false;
  }
  await manager.stop();
  return true;
}

/**
 * Append one operation to the single lifecycle queue. Every caller re-reads
 * workspace/config state inside its operation, so rapid changes are latest-wins.
 * The queue stays usable after a failed operation while the caller still sees
 * the original rejection.
 */
/**
 * Main flow: make sure a DSH web server exists, then show it in the sidebar.
 * Must be called from LifecycleQueue.enqueue(); the cwd the server ends up bound to
 * is recorded in boundCwd.
 *
 * Null-safe: when no WebviewView has been resolved yet (e.g. activated via
 * onStartupFinished), the server is still ensured; render() simply has nothing
 * to paint and the view — resolved later — schedules another ensure to show it.
 */
/**
 * Build the current bridge-configure patch from the live feature state.
 * Token arrays are UPSERT semantics on the plugin side (per-window bearer
 * tokens accumulate on a shared instance until restart); scalar fields
 * replace. An empty patch (no feature produced config) pushes nothing.
 */
function currentBridgeConfigurePatch() {
  const patch = {};
  if (fimBridgeConfig && typeof fimBridgeConfig.token === 'string' && fimBridgeConfig.token.length > 0) {
    patch.fim = {
      addTokens: [fimBridgeConfig.token],
      baseUrl: typeof fimBridgeConfig.baseUrl === 'string' ? fimBridgeConfig.baseUrl : '',
      apiKey: typeof fimBridgeConfig.apiKey === 'string' ? fimBridgeConfig.apiKey : '',
    };
  }
  if (typeof lmBridgeToken === 'string' && lmBridgeToken.length > 0) {
    patch.lm = { addTokens: [lmBridgeToken] };
  }
  if (editorLinksBridgeEnv
    && typeof editorLinksBridgeEnv.DSH_VSCODE_OPEN_URL === 'string' && editorLinksBridgeEnv.DSH_VSCODE_OPEN_URL.length > 0
    && typeof editorLinksBridgeEnv.DSH_VSCODE_OPEN_TOKEN === 'string' && editorLinksBridgeEnv.DSH_VSCODE_OPEN_TOKEN.length > 0) {
    patch.editorLinks = {
      openUrl: editorLinksBridgeEnv.DSH_VSCODE_OPEN_URL,
      openToken: editorLinksBridgeEnv.DSH_VSCODE_OPEN_TOKEN,
    };
  }
  return patch;
}

/**
 * POST one patch to a running instance's /api/vscode/configure route
 * (dsh-vscode-integration ≥ 0.8.0). Best-effort by design: every failure is
 * diagnostic-only, never lifecycle-breaking. The returned status lets callers
 * react to the forward-compatibility cases:
 *   - 'missing'      → 404: the plugin predates the route (restart required);
 *   - 'unauthorized' → 401: this window holds no configure token;
 *   - 'rejected'     → 400: the plugin rejected a field (older plugin).
 * @returns {Promise<'applied'|'missing'|'unauthorized'|'rejected'|'failed'|'skipped'>}
 */
async function postConfigurePatch(target, patch, label = 'bridgeConfigure') {
  if (!target || typeof target.url !== 'string' || target.url.length === 0) return 'skipped';
  const configureToken = (typeof target.configureToken === 'string' && target.configureToken.length > 0)
    ? target.configureToken
    : (manager && typeof manager.configureToken === 'function' ? manager.configureToken() : null);
  if (!configureToken) {
    appendDiagnostic(`[${label}] no configure token for ${target.url} (instance not extension-managed); skip`);
    return 'unauthorized';
  }
  try {
    const response = await fetch(target.url + '/api/vscode/configure', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + configureToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(patch),
      signal: AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined,
    });
    if (response.ok) {
      appendDiagnostic(`[${label}] applied to ${target.url}: ${JSON.stringify(patch).slice(0, 200)}`);
      return 'applied';
    }
    if (response.status === 404) {
      appendDiagnostic(`[${label}] ${target.url} has no /api/vscode/configure (older plugin); run DSH: Restart Server to pick up live bridge config`);
      return 'missing';
    }
    if (response.status === 401) {
      appendDiagnostic(`[${label}] ${target.url} rejected the configure token; run DSH: Restart Server so this window can configure the instance`);
      return 'unauthorized';
    }
    if (response.status === 400) {
      let detail = '';
      try { detail = (await response.text()).slice(0, 200); } catch (_) { /* best-effort detail */ }
      appendDiagnostic(`[${label}] ${target.url} rejected the patch: ${detail || 'HTTP 400'}`);
      return 'rejected';
    }
    appendDiagnostic(`[${label}] ${target.url} answered HTTP ${response.status}`);
    return 'failed';
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    appendDiagnostic(`[${label}] push to ${target.url} failed: ${message}`);
    return 'failed';
  }
}

/**
 * Push the current bridge feature config to a running DSH instance. 404 means
 * the instance's plugin predates the route (an older extension spawned it):
 * a restart (dsh.restartServer) brings it up; a network failure is retried by
 * the next ensure/adopt cycle.
 */
async function pushBridgeConfigure(server) {
  const target = server || currentServer;
  const patch = currentBridgeConfigurePatch();
  if (Object.keys(patch).length === 0) return;
  await postConfigurePatch(target, patch, 'bridgeConfigure');
}

/**
 * Normalized dsh.context.activeEditor mode ('off' | 'metadata' | 'selection').
 * hostContext may be unset during very early activation; default to the
 * documented setting default.
 * @returns {'off'|'metadata'|'selection'}
 */
function activeEditorContextMode() {
  if (!hostContext || typeof hostContext.config !== 'function') return 'selection';
  const mode = hostContext.config().contextActiveEditor;
  return mode === 'off' || mode === 'metadata' ? mode : 'selection';
}

/**
 * Cap selected text and mark it when it was cut, so the model knows the
 * excerpt is incomplete.
 * @param {string} text
 * @returns {string}
 */
function capSelectedText(text) {
  if (typeof text !== 'string') return '';
  if (text.length <= ACTIVE_EDITOR_SELECTION_MAX_CHARS) return text;
  const suffix = '\n… (truncated)';
  return text.slice(0, ACTIVE_EDITOR_SELECTION_MAX_CHARS - suffix.length) + suffix;
}

/**
 * Read at most the cap from a selection. `document.getText(selection)` on a
 * very large selection would copy megabytes on every debounce tick, so a range
 * larger than the cap is read via positionAt as "first cap characters" only.
 * @param {object} document - vscode.TextDocument.
 * @param {object} selection - vscode.Selection.
 * @returns {string}
 */
function selectedTextBounded(document, selection) {
  try {
    if (typeof document.getText !== 'function') return '';
    if (typeof document.offsetAt === 'function' && typeof document.positionAt === 'function') {
      const startOffset = document.offsetAt(selection.start);
      const endOffset = document.offsetAt(selection.end);
      if (Number.isInteger(startOffset) && Number.isInteger(endOffset)
        && endOffset - startOffset > ACTIVE_EDITOR_SELECTION_MAX_CHARS) {
        const end = document.positionAt(startOffset + ACTIVE_EDITOR_SELECTION_MAX_CHARS);
        const range = typeof vscode.Range === 'function'
          ? new vscode.Range(selection.start.line, selection.start.character, end.line, end.character)
          : { start: selection.start, end };
        return capSelectedText(document.getText(range));
      }
    }
    return capSelectedText(document.getText(selection));
  } catch {
    return '';
  }
}

/**
 * Build one snapshot from an explicit editor.
 *
 * Only real files (`file:` scheme) are shared: virtual documents (output,
 * git diffs, debug sessions) have no stable path the agent could read, and
 * `untitled:` buffers cannot be opened by path. The full buffer is never
 * included; the model reads it with its own tools (or vscode_editor_read when
 * dsh.bridge.editorRead is on and `readable` is true).
 * @param {object} editor - vscode.TextEditor.
 * @returns {object|null}
 */
function editorReadEnabled() {
  try {
    return vscode.workspace.getConfiguration('dsh').get('bridge.editorRead', false) === true;
  } catch {
    return false;
  }
}

function buildActiveEditorSnapshot(editor) {
  const document = editor && editor.document;
  const uri = document && document.uri;
  if (!uri || uri.scheme !== 'file') return null;
  const snapshot = {
    uri: String(uri),
    languageId: typeof document.languageId === 'string' ? document.languageId : '',
    dirty: Boolean(document.isDirty),
    // Whether the bridge's editor/read method is enabled in THIS window; the
    // plugin uses it to phrase the model instruction without advertising a
    // tool that would answer 404/forbidden.
    readable: editorReadEnabled(),
    windowId: ownerWindowId || '',
  };
  const selection = editor.selection;
  if (selection && selection.isEmpty === false) {
    snapshot.selection = {
      start: { line: selection.start.line, character: selection.start.character },
      end: { line: selection.end.line, character: selection.end.character },
    };
    if (activeEditorContextMode() === 'selection') {
      const text = selectedTextBounded(document, selection);
      if (text.length > 0) snapshot.selectedText = text;
    }
  }
  return snapshot;
}

/**
 * True while `uriString` is still shown in a visible editor. Used to decide
 * whether an undefined `activeTextEditor` means "the user clicked into the DSH
 * sidebar" (keep the file) or "the tab was closed" (clear). Without a
 * visibleTextEditors API (test facades) the state is kept rather than lost.
 * @param {string} uriString
 * @returns {boolean}
 */
function isDocumentStillVisible(uriString) {
  const editors = vscode && vscode.window ? vscode.window.visibleTextEditors : undefined;
  if (!Array.isArray(editors)) return true;
  return editors.some((entry) => entry && entry.document
    && String(entry.document.uri) === uriString);
}

/**
 * Snapshot the editor the user is working on for the DSH-side runtime context.
 *
 * `window.activeTextEditor` goes undefined when focus moves to a non-editor
 * surface — including THIS extension's sidebar. Treating that as "no editor"
 * would clear the context exactly when the user starts typing a prompt, so the
 * last real file is kept while it is still visible. A non-file active editor
 * (git diff, output, untitled) deliberately maps to null instead: the user is
 * looking at something the agent cannot open by path.
 * @returns {object|null}
 */
function activeEditorSnapshot() {
  if (!vscode || !vscode.window || !vscode.workspace) return null;
  if (activeEditorContextMode() === 'off') {
    lastActiveEditorSnapshot = null;
    return null;
  }
  const editor = vscode.window.activeTextEditor;
  if (!editor || !editor.document) {
    const sticky = lastActiveEditorSnapshot;
    if (sticky && isDocumentStillVisible(sticky.uri)) {
      // The active editor is gone because focus moved into the sidebar (or a
      // terminal), not because the file was closed: keep it, but refresh the
      // settings-derived flag so toggling dsh.bridge.editorRead is reflected
      // without waiting for the next editor focus.
      const readable = editorReadEnabled();
      if (sticky.readable !== readable) {
        lastActiveEditorSnapshot = { ...sticky, readable };
        return lastActiveEditorSnapshot;
      }
      return sticky;
    }
    lastActiveEditorSnapshot = null;
    return null;
  }
  const snapshot = buildActiveEditorSnapshot(editor);
  lastActiveEditorSnapshot = snapshot;
  return snapshot;
}

/** Stable identity of a snapshot (no `at`): a no-op change pushes nothing. */
function activeEditorSignature(snapshot) {
  return snapshot === null ? 'null' : JSON.stringify(snapshot);
}

/** True unless VS Code reports the window as unfocused (unknown = focused). */
function isWindowFocused() {
  const state = vscode && vscode.window ? vscode.window.state : undefined;
  return !state || state.focused !== false;
}

/**
 * Debounced active-editor push. Background windows are skipped by the callers
 * so a shared instance reflects the window the user is actually working in;
 * `force` re-sends an unchanged snapshot (window focus, binding, config
 * change) and is also the way to CLEAR the plugin state (null snapshot).
 * @param {{immediate?: boolean, force?: boolean}} [options]
 */
function scheduleActiveEditorPush({ immediate = false, force = false } = {}) {
  if (!currentServer || typeof currentServer.url !== 'string' || currentServer.url.length === 0) return;
  if (activeEditorPushTimer !== null) {
    clearTimeout(activeEditorPushTimer);
    activeEditorPushTimer = null;
  }
  const delay = immediate ? 0 : ACTIVE_EDITOR_PUSH_DEBOUNCE_MS;
  activeEditorPushTimer = setTimeout(() => {
    activeEditorPushTimer = null;
    void flushActiveEditorPush({ force });
  }, delay);
  if (typeof activeEditorPushTimer.unref === 'function') activeEditorPushTimer.unref();
}

/** Drop a pending active-editor push (restart/stop/deactivate). */
function cancelActiveEditorPush() {
  if (activeEditorPushTimer !== null) {
    clearTimeout(activeEditorPushTimer);
    activeEditorPushTimer = null;
  }
}

/**
 * Send the current snapshot to the running instance. Best-effort: a network
 * failure retries on the next editor event; a 400/404 means the running plugin
 * predates the field, so further pushes for that instance are skipped until the
 * next bind (a DSH restart re-binds).
 */
async function flushActiveEditorPush({ force = false } = {}) {
  if (activeEditorPushInFlight) {
    activeEditorPushQueued = true;
    return;
  }
  const target = currentServer;
  if (!target || typeof target.url !== 'string' || target.url.length === 0) return;
  if (activeEditorPushBlockedFor === target.url) return;
  const snapshot = activeEditorSnapshot();
  const signature = activeEditorSignature(snapshot);
  // A fresh window with no editor must not POST on bind (and older plugins
  // must not see noise), but a FORCED push must always go through: on a shared
  // instance, focusing an editor-less window has to clear whatever file the
  // previously focused window pushed.
  if (!force && signature === lastActiveEditorPushedSignature) return;
  if (!force && snapshot === null && lastActiveEditorPushedSignature === null) return;
  activeEditorPushInFlight = true;
  try {
    const payload = snapshot === null ? null : { ...snapshot, at: Date.now() };
    const status = await postConfigurePatch(target, { activeEditor: payload }, 'activeEditor');
    if (status === 'applied') {
      lastActiveEditorPushedSignature = signature;
    } else if (status === 'rejected' || status === 'missing') {
      activeEditorPushBlockedFor = target.url;
      appendDiagnostic('[activeEditor] the running DSH plugin predates active-editor context; run DSH: Restart Server to enable it');
    } else {
      // unauthorized/failed: retry with the next editor event.
      lastActiveEditorPushedSignature = null;
    }
  } finally {
    activeEditorPushInFlight = false;
    if (activeEditorPushQueued) {
      activeEditorPushQueued = false;
      scheduleActiveEditorPush({ immediate: true });
    }
  }
}

/**
 * S3 mcp-bridge: push the current VS Code MCP server snapshot into a RUNNING
 * DSH instance over POST /api/vscode/mcp (dsh-vscode-integration ≥ 0.9.0).
 * The plugin mounts one mcp-client child per server with `ctx.plugin` and
 * reconciles incrementally, so newly registered servers (and refreshed
 * tokens) become `mcp__<server>__<tool>` tools without a restart.
 *
 * Best-effort by design, like pushBridgeConfigure: every failure is
 * diagnostic-only. 404 means the instance's plugin predates the route (only a
 * restart can load it); 401 means this window has no configure authority.
 *
 * @param {object|null} [server] - Target handle (defaults to currentServer).
 * @returns {Promise<'applied'|'missing'|'unauthorized'|'failed'|'skipped'>}
 */
async function pushMcpServers(server) {
  const target = server || currentServer;
  if (!target || typeof target.url !== 'string' || target.url.length === 0) return 'skipped';
  const enabled = vscode.workspace.getConfiguration('dsh').get('features.mcp-bridge', false) === true;
  // An enabled window must have a discovered snapshot; a disabled one still
  // pushes an empty source so its previously mounted servers are released
  // without touching other windows' contributions on a shared instance.
  if (enabled && !Array.isArray(lastMcpBridgeServers)) return 'skipped';
  const servers = Array.isArray(lastMcpBridgeServers) ? lastMcpBridgeServers : [];
  const configureToken = (typeof target.configureToken === 'string' && target.configureToken.length > 0)
    ? target.configureToken
    : (manager && typeof manager.configureToken === 'function' ? manager.configureToken() : null);
  if (!configureToken) {
    appendDiagnostic('[mcp-bridge] no configure token for ' + target.url + ' (instance not extension-managed); skip hot apply');
    return 'unauthorized';
  }
  try {
    const response = await fetch(target.url + '/api/vscode/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + configureToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        windowId: ownerWindowId || 'default',
        enabled,
        servers,
      }),
      signal: AbortSignal.timeout ? AbortSignal.timeout(30000) : undefined,
    });
    if (response.ok) {
      appendDiagnostic('[mcp-bridge] hot-applied ' + servers.length + ' server(s) from this window to ' + target.url);
      return 'applied';
    }
    if (response.status === 404) {
      appendDiagnostic('[mcp-bridge] ' + target.url + ' has no /api/vscode/mcp (older plugin); run DSH: Restart Server to pick up hot MCP mounting');
      return 'missing';
    }
    if (response.status === 401) {
      appendDiagnostic('[mcp-bridge] ' + target.url + ' rejected the configure token; run DSH: Restart Server so this window can hot-apply MCP servers');
      return 'unauthorized';
    }
    appendDiagnostic('[mcp-bridge] ' + target.url + ' answered HTTP ' + response.status + ' for the MCP push');
    return 'failed';
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    appendDiagnostic('[mcp-bridge] push to ' + target.url + ' failed: ' + message);
    return 'failed';
  }
}

/**
 * Bind the sidebar to one ready RunningServer handle: record it, optionally
 * auto-bind an owned instance to the current workspace session, externalize
 * its URL for the webview and update the status bar / iframe.
 */
async function bindServer(context, server, cwd) {
  currentServer = server;
  // Known-issue #1 fix: whatever handle just became current (freshly spawned,
  // reused, or adopted from another window), sync THIS window's live bridge
  // feature config into the running plugin. Fire-and-forget: a slow or
  // failing push must never delay the sidebar bind.
  void pushBridgeConfigure(server);
  // Active-editor context: a new/reused/adopted handle may belong to a
  // restarted plugin that now understands the field, so clear any
  // "predates activeEditor" block and send the current editor once. With no
  // editor open the flush is a no-op (nothing to clear on a fresh handle).
  activeEditorPushBlockedFor = null;
  lastActiveEditorPushedSignature = null;
  // Bind-time push only when there is really an editor: a forced null push on
  // every bind would POST noise for a window that never had a file open.
  scheduleActiveEditorPush({ immediate: true, force: activeEditorSnapshot() !== null });
  // S3 mcp-bridge: the overlay already carried this window's snapshot into a
  // fresh boot; push it again so adopted/reused instances and servers that
  // registered between prepareDshHome and readiness converge here.
  void pushMcpServers(server);
  // SM-3: fenced runtimes (dsh 0.1.2+) embed through the extension's
  // authenticating loopback proxy — a webview iframe cannot carry dsh's
  // SameSite=Strict cookie; older servers embed their plain URL directly.
  const url = await externalize(await embeddedUrlFor(server));
  currentExternalUrl = url;
  // "Open in browser" always targets the DSH server itself (its launch token
  // is what a real browser needs; the proxy URL is for the sandboxed iframe).
  currentBrowserUrl = await externalize(server.authUrl || server.url);
  const mode = loc(server.owned ? "managed" : "reused");
  // A6/U9: when the port-conflict fallback moved the server off the
  // configured port, the tooltip says which port is actually in use.
  const configuredPort = hostContext.config().port;
  let bindTooltip = loc("DSH server: {url}", { url: server.url })
    + (cwd ? " | " + loc("workspace: {cwd}", { cwd }) : "");
  if (Number.isInteger(configuredPort) && server.port !== configuredPort) {
    bindTooltip += " | " + loc("actual port {actual} (configured {configured})", {
      actual: String(server.port),
      configured: String(configuredPort),
    });
  }
  setStatusBar(
      "$(radio-tower) " + loc("DSH: {port} ({mode})", { port: String(server.port), mode }),
      bindTooltip
  );

  let sessionId = null;
  if (cwd) {
    // SM-2: bind through the DSH workspace registry. This works for both
    // owned and reused servers and never stops an owned child on workspace
    // switches; consent is requested before creating a workspace on reused
    // instances.
    sessionId = await workspaceBinding.resolve(server, cwd);
    currentSessionId = sessionId ? sessionIdFromValue(sessionId) : null;
    followEditProjection(currentSessionId);
    const bindingState = workspaceBinding.state();
    // The controller-wide state can be overwritten by a newer pass (latest
    // workspace wins), so only treat THIS resolve as failed when it returned
    // no session and the latest state is the ERROR state.
    if (sessionId === null && bindingState.state === BINDING_STATES.ERROR) {
      // A failed bind must NOT claim the cwd: boundCwd gates scheduleRebind()
      // and a later active-editor change would otherwise early-return and
      // leave the sidebar permanently unbound.
      boundCwd = null;
      appendDiagnostic(`[workspace] binding failed for ${cwd}: ${bindingState.error || 'unknown error'}`);
      render(statusPage({
        title: loc("DSH workspace binding failed"),
        detail: bindingFailureDetail(bindingState),
        showRetry: true,
        retryLabel: loc("Retry"),
        lang: vscode.env.language,
      }));
      return;
    }
  } else {
    currentSessionId = null;
    followEditProjection(null);
  }
  // Consent-declined (UNBOUND) still counts as "handled for this root": the
  // user must not be re-prompted on every active-editor change. Only a real
  // ERROR leaves boundCwd null so a later rebind retries.
  boundCwd = cwd || null;
  renderFrame(context);
}

async function connectNow(context) {
  try {
    // The Restart-Clean entry only applies to the next failed startup.
    pendingCleanRestart = false;
    // A connect owns the sidebar from here: a late watchdog 'recovered' event
    // for the previous connection must never paint over this attempt.
    connectionLost = false;

    const cfg = hostContext.config();
    prepareDshHome(cfg, context);
    if (typeof manager.setExtraArgs === 'function') {
      try {
        manager.setExtraArgs(cfg.extraArgs);
      } catch (argsError) {
        appendDiagnostic(`[config] invalid dsh.extraArgs ignored: ${argsError.message}`);
        manager.setExtraArgs([]);
      }
    }
    setStatusBar("$(radio-tower) " + loc("DSH: connecting…"));
    render(statusPage({ title: loc("Connecting to DeepSeek Harness…"), detail: "", lang: vscode.env.language }));

    let server = null;
    // autoStart uses the locally installed official DSH package by default and
    // an explicitly configured verified release manifest as an opt-in path.
    // Both launch with the independently selected shared/isolated home and the configured dsh.profile.
    // One exception: when no managed runtime can be provided but a DSH
    // instance is already serving the configured endpoint, adopt that
    // instance as a reused external server instead of stranding the sidebar.
    if (cfg.autoStart) {
      render(statusPage({
        title: loc("Connecting to DeepSeek Harness…"),
        detail: loc("Resolving official DSH runtime…"),
        lang: vscode.env.language,
      }));
      // dsh.launch.method selects how DSH is launched: 'managed' resolves the
      // installed official package (default), 'command' runs the dsh CLI from
      // PATH via dsh.launch.command, and 'auto' tries managed first and falls
      // back to command mode when no local package can be resolved. The
      // fallback keeps GUI-launched VS Code working on exotic Windows setups
      // (pnpm/yarn/scoop/custom npm prefixes) where static layout probing may
      // still miss the install.
      const launchMethod = normalizeLaunchMethod(cfg.launchMethod);
      const hasExplicitRuntimeConfig = Boolean(cfg.localPackageRoot || cfg.localNodePath || cfg.executablePath);
      let resolvedRuntime;
      try {
        if (launchMethod === 'command') {
          resolvedRuntime = await resolveCommandRuntime({
            command: cfg.launchCommand,
            dshHome: activeDshHome,
            profileName: cfg.profile,
          });
          if (!resolvedRuntime) {
            const error = new Error(`dsh.launch.method is "command" but "${cfg.launchCommand}" was not found on PATH`);
            error.code = 'RUNTIME_NOT_INSTALLED';
            throw error;
          }
        } else {
          try {
            resolvedRuntime = await ensureRuntime({
              storageRoot: runtimeStorageRoot,
              platform: process.platform,
              arch: process.arch,
              manifestUrl: cfg.runtimeManifestUrl,
              version: cfg.runtimeVersion,
              dshHome: activeDshHome,
              packageRoot: cfg.localPackageRoot,
              nodePath: cfg.localNodePath,
              executablePath: cfg.executablePath,
              signal: runtimeAbort.signal,
            });
          } catch (managedError) {
            const fallbackEligible = launchMethod === 'auto'
              && !hasExplicitRuntimeConfig
              && managedError
              && (managedError.code === 'RUNTIME_NOT_INSTALLED' || managedError.code === 'RUNTIME_NODE_MISSING');
            if (!fallbackEligible) throw managedError;
            resolvedRuntime = await resolveCommandRuntime({
              command: cfg.launchCommand,
              dshHome: activeDshHome,
              profileName: cfg.profile,
            });
            if (!resolvedRuntime) throw managedError;
            console.warn(
              'dsh-vs-sidebar: managed runtime not found; falling back to the dsh command from PATH:',
              managedError && managedError.message ? managedError.message : managedError
            );
          }
        }
      } catch (runtimeError) {
        const endpointPort = resolveEndpointPort(cfg);
        const adoptOptions = { registryFile: hostContext.registryFilePath() };
        let adopted = typeof manager.adoptRunningDsh === 'function'
          ? await manager.adoptRunningDsh(cfg.host, endpointPort, adoptOptions).catch(() => null)
          : null;
        if (!adopted) {
          // Process-discovery fallback (credited to DM010727/dsh-cline): the
          // configured port is silent but a `dsh web` may be running on a
          // different port of this environment (leftover instance, a port
          // override in another window, a manual terminal session). Scan
          // process command lines, then probe each discovered port before
          // giving up. WSL interop means this side's process table DOES show
          // the other environment's processes, so the scan itself drops
          // Windows-shaped command lines (see processDiscovery) and every
          // adoption is refused by the registry environment gate.
          try {
            const ports = await discoverRunningDshWebPorts({ platform: process.platform });
            for (const port of ports) {
              if (port === endpointPort) continue;
              adopted = await manager.adoptRunningDsh(cfg.host, port, adoptOptions);
              if (adopted) break;
            }
          } catch {
            // best-effort only: the original runtime error still stands
          }
        }
        if (!adopted) throw runtimeError;
        manager.setResolvedRuntime(null);
        console.warn(
          'dsh-vs-sidebar: configured runtime unavailable; reusing running DSH instance:',
          runtimeError && runtimeError.message ? runtimeError.message : runtimeError
        );
        server = adopted;
      }
      if (server === null) {
        resolvedRuntime = bindRuntimeHome(resolvedRuntime, activeDshHome, cfg.profile);
        manager.setResolvedRuntime(resolvedRuntime);
      }
    }

    if (server === null) {
      server = await manager.ensureServer({
        host: cfg.host,
        port: resolveEndpointPort(cfg),
        autoStart: cfg.autoStart,
        // Read the workspace root as late as possible: runtime provisioning
        // and a cold DSH boot can take long enough for the user to switch
        // folders, and the child must spawn in the folder that is current at
        // spawn time, not the one that was current when Retry was pressed.
        cwd: hostContext.workspaceCwd(),
        registryFile: hostContext.registryFilePath(),
        shareMode: cfg.shareMode,
        discoverDshWebPorts: discoverRunningDshWebPorts,
      });
    }
    // Bind to the root that is current AFTER the wait for the server. The
    // pre-ensure cwd can be a folder the user already left (cold start can
    // take a minute), which left the sidebar showing the old workspace's
    // session until an unrelated rebind event arrived.
    await bindServer(context, server, hostContext.workspaceCwd());
    // Folders can also become available without an onDidChangeWorkspaceFolders
    // event (activation ordering), or change again during the bind. Reconcile
    // once here so the sidebar cannot stay on a stale root.
    if (!hostContext.sameRoot(hostContext.workspaceCwd(), boundCwd)) {
      scheduleRebind(context);
    }
  } catch (err) {
    currentServer = null;
    boundCwd = null;
    if (lifecycle.stopped) return;
    setStatusBar("$(error) " + loc("DSH: unavailable"));
    const cfg = hostContext.config();
    const url = "http://" + cfg.host + ":" + resolveEndpointPort(cfg);
    currentExternalUrl = safeHttpUrl(url) === "about:blank" ? null : await externalize(url);
    currentBrowserUrl = null; // no bound server: the endpoint above IS the browser target
    const cleanEligible = isCleanRestartEligible(err);
    pendingCleanRestart = cleanEligible;
    appendDiagnostic(`[startup] ${renderStartupError(err, loc)}`);
    try {
      render(statusPage({
        title: loc("DeepSeek Harness unavailable"),
        detail: renderStartupError(err, loc),
        url,
        showOpenBrowser: Boolean(currentExternalUrl),
        showRetry: isRetryableStartupError(err),
        openBrowserLabel: loc("Open in browser"),
        retryLabel: cleanEligible ? loc("Restart-Clean") : loc("Retry"),
        lang: vscode.env.language,
      }));
    } catch (_) { /* never throw out of connect() */ }
  }
}

/** Queue an ensure operation, optionally tied to one resolved view instance. */
function scheduleConnect(context, expectedViewGeneration = null) {
  return lifecycle.enqueue("connect", async () => {
    if (
      expectedViewGeneration !== null
      && (expectedViewGeneration !== viewGeneration || !currentView)
    ) {
      return;
    }
    await connectNow(context);
  });
}

/** Re-connect: stops only servers this extension spawned, never a reused one. */
async function reconnectNow(context) {
  const cfg = hostContext.config();
  // Validate before stopping a working instance. ensureServer performs the
  // authoritative validation; these checks preserve it on invalid settings.
  if (cfg.host !== DEFAULT_HOST || !Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    await manager.ensureServer({
      host: cfg.host,
      port: cfg.port,
      autoStart: false,
      cwd: hostContext.workspaceCwd(),
      registryFile: hostContext.registryFilePath(),
    });
    return;
  }
  await stopOwnedServer({ force: true }); // restart must replace the child even when other windows adopted it
  currentServer = null;
  resetEmbeddedServerUrls();
  currentSessionId = null;
  followEditProjection(null);
  await connectNow(context);
}

/** D1 clean restart: write the clean overlay, enter clean mode and restart. */
async function restartCleanNow(context) {
  if (currentServer && currentServer.owned !== true && !manager.hasOwnedChild()) {
    vscode.window.showInformationMessage(loc("The running DSH server is reused and cannot be restarted by this extension"));
    return false;
  }
  pendingCleanRestart = false;
  const cfg = hostContext.config();
  let overlayPath;
  try {
    overlayPath = writeCleanOverlay(activeDshHome, cfg.profile || "web");
  } catch (err) {
    vscode.window.showErrorMessage(loc("Clean restart failed: {message}", {
      message: err && err.message ? err.message : String(err),
    }));
    return false;
  }
  applyCleanMode(true, overlayPath);
  // Clean-mode status page banner with the Restart-normal entry (existing
  // status-page message protocol: the Retry button is reused).
  render(statusPage({
    title: loc("DeepSeek Harness (clean mode)"),
    detail: loc("Non-core DSH plugins are disabled until Restart-normal."),
    showRetry: true,
    retryLabel: loc("Restart-normal"),
    lang: vscode.env.language,
  }));
  await reconnectNow(context);
  return true;
}

/** Restart-normal: reuses the normal restart path and clears the clean flag. */
async function restartNormalNow(context) {
  if (currentServer && currentServer.owned !== true && !manager.hasOwnedChild()) {
    vscode.window.showInformationMessage(loc("The running DSH server is reused and cannot be restarted by this extension"));
    return false;
  }
  clearCleanMode();
  await reconnectNow(context);
  return true;
}

/**
 * True when two cwd values denote the same root. Null-safe: both null means
 * "no workspace" on both sides; samePath handles Windows case/trailing-slash
 * differences.
 */
/**
 * Re-bind the sidebar to the current workspace root. Called whenever the
 * workspace changed — folders added/removed, or the active editor moved to
 * another folder in a multi-root workspace — so the embedded DSH instance
 * always matches the workspace the user is looking at.
 *
 * Stops a server this extension spawned for the OLD root (reused instances
 * are never touched), resets the view to a "connecting" state and re-runs
 * the whole probe/reuse/spawn flow for the new cwd. No-ops when the root did
 * not effectively change.
 */
async function rebindToWorkspace(context) {
  const cwd = hostContext.workspaceCwd();
  if (hostContext.sameRoot(cwd, boundCwd)) return; // no effective workspace change

  // Approved editor attachments are workspace-scoped; a root change must
  // never leak the previous workspace's content into the new DSH instance.
  editorContext?.clearAttachments();
  // The rebind page replaces any lost page: a watchdog recovery for the old
  // root must not paint a stale iframe over it.
  connectionLost = false;
  render(statusPage({
    title: loc("Connecting to DeepSeek Harness…"),
    detail: loc("Workspace changed — rebinding to the new workspace…"),
    lang: vscode.env.language,
  }));

  // Recovery path: if there is no server handle at all, or the owned child
  // process no longer exists, fall back to the full connect/ensure flow.
  if (!currentServer || (currentServer.owned && !manager.hasOwnedChild())) {
    currentServer = null;
    resetEmbeddedServerUrls();
    currentSessionId = null;
    followEditProjection(null);
    await connectNow(context);
    return;
  }

  // Workspace switch must not kill the DSH child: rebind the existing server
  // to the new workspace through the workspace registry.
  const sessionId = await workspaceBinding.resolve(currentServer, cwd);
  currentSessionId = sessionId ? sessionIdFromValue(sessionId) : null;
  followEditProjection(currentSessionId);
  const bindingState = workspaceBinding.state();
  // Only treat THIS resolve as failed (see bindServer): the controller-wide
  // state may already belong to a newer pass.
  if (sessionId === null && bindingState.state === BINDING_STATES.ERROR) {
    // Keep the root unclaimed so the next editor/folder change retries instead
    // of early-returning on a cwd that never actually bound.
    boundCwd = null;
    appendDiagnostic(`[workspace] rebind failed for ${cwd}: ${bindingState.error || 'unknown error'}`);
    render(statusPage({
      title: loc("DSH workspace binding failed"),
      detail: bindingFailureDetail(bindingState),
      showRetry: true,
      retryLabel: loc("Retry"),
      lang: vscode.env.language,
    }));
    return;
  }
  // Consent-declined (UNBOUND) is a handled state for this root; only ERROR
  // stays unclaimed.
  boundCwd = cwd || null;
  renderFrame(context);
}

/**
 * Queue a workspace-driven rebind. Chained so rapid workspace switches are
 * processed one after another instead of racing each other.
 */
function scheduleRebind(context) {
  return lifecycle.enqueue("workspace rebind", () => rebindToWorkspace(context));
}

/**
 * React to a `dsh.*` configuration change (host / port / autoStart /
 * closePolicy / runtime manifest and version).
 *
 * All reactions are funneled through one LifecycleQueue so burst setting
 * changes coalesce: a config change arriving during
 * an in-flight restart is queued behind it, never spawning parallel servers,
 * and the queued reconcile re-reads the LATEST config when it runs — so the
 * final state always matches the current settings.
 *
 * The decision of whether to restart is delegated to the pure, self-tested
 * `reconcileConfigChange()` in serverManager.js. A closePolicy-only change
 * does NOT restart (it only affects the dispose handler). Runtime manifest /
 * version changes restart an owned autoStart server so the new provisioning
 * inputs take effect; they never touch a reused external instance.
 */
function scheduleConfigReconcile(context) {
  return lifecycle.enqueue("config reconcile", async () => {
    const prev = lastConfig || hostContext.config();
    const next = hostContext.config();
      // Record the incoming snapshot regardless, so rapid toggles coalesce
      // onto the latest value before the next queued reconcile runs.
    lastConfig = next;

    const decision = reconcileConfigChange(
        prev,
        next,
        Boolean(currentServer),
        Boolean(manager && manager.hasOwnedChild())
    );

    const runtimeChanged = next.autoStart && (
      String(prev.runtimeManifestUrl || '') !== String(next.runtimeManifestUrl || '')
      || String(prev.runtimeVersion || '') !== String(next.runtimeVersion || '')
      || String(prev.localPackageRoot || '') !== String(next.localPackageRoot || '')
      || String(prev.localNodePath || '') !== String(next.localNodePath || '')
      || String(prev.executablePath || '') !== String(next.executablePath || '')
      || String(prev.launchMethod || '') !== String(next.launchMethod || '')
      || String(prev.launchCommand || '') !== String(next.launchCommand || '')
      || JSON.stringify(prev.extraArgs || []) !== JSON.stringify(next.extraArgs || [])
      || String(prev.homeMode || '') !== String(next.homeMode || '')
      || String(prev.homePath || '') !== String(next.homePath || '')
      || String(prev.profile || '') !== String(next.profile || '')
    );

    if (decision.shouldReconnect || runtimeChanged) {
      await reconnectNow(context);
    }
  });
}

/**
 * Ensure the dsh CLI is findable when VS Code was launched with a trimmed
 * PATH:
 *  - Windows: launched from the Start menu/Explorer, the npm global bin dir
 *    (%APPDATA%\npm, where dsh.cmd lives) may be missing from PATH.
 *  - macOS: launched from Finder/Dock, the launchd PATH (/usr/bin:/bin:
 *    /usr/sbin:/sbin) lacks the npm global bin (~/.npm-global/bin,
 *    /usr/local/bin, /opt/homebrew/bin).
 *  - Linux: desktop-launched sessions often lack the user npm prefix
 *    (~/.local/bin, ~/.npm-global/bin).
 * Only directories that actually exist are appended (POSIX), so a terminal
 * launch with a full PATH is never polluted.
 */

/**
 * R25 feature catalog — the single registration source for every feature.
 * Layer L0 is the lifeline (never configurable, executed first, zero
 * dependency on L1/L2 output); L1 features default to enabled and can be
 * turned off through `dsh.features.<id>`. The catalog is exported so
 * test/contracts.test.js can assert bidirectional agreement with
 * contributes.configuration.
 * @type {Array<{id: string, label: string, layer: 'L0'|'L1'|'L2', defaultEnabled: boolean, core: boolean, setup: (deps: object) => Promise<unknown>|unknown}>}
 */
const FEATURE_CATALOG = [
  { id: 'core-server', label: 'DSH server core', layer: 'L0', defaultEnabled: true, core: true, setup: setupCoreServer },
  { id: 'core-sidebar', label: 'DSH sidebar core', layer: 'L0', defaultEnabled: true, core: true, setup: setupCoreSidebar },
  { id: 'clipboard-bridge', label: 'Clipboard bridge', layer: 'L1', defaultEnabled: true, core: false, setup: setupClipboardBridge },
  { id: 'thread-attachment', label: 'Add to DSH thread', layer: 'L1', defaultEnabled: true, core: false, setup: setupThreadAttachment },
  { id: 'editor-links', label: 'Editor links (Read…)', layer: 'L1', defaultEnabled: true, core: false, setup: setupEditorLinks },
  { id: 'statusbar-basic', label: 'Status bar indicator', layer: 'L1', defaultEnabled: true, core: false, setup: setupStatusbarBasic },
  { id: 'theme-follow', label: 'Theme follow (dark/light)', layer: 'L1', defaultEnabled: true, core: false, setup: setupThemeFollow },
  { id: 'changes-review', label: 'Changes review (DSH workspace edits)', layer: 'L2', defaultEnabled: true, core: false, setup: setupChangesReview },
  { id: 'ctrl-k', label: 'Edit with DSH (Ctrl+K)', layer: 'L2', defaultEnabled: false, core: false, setup: setupCtrlK },
  { id: 'lm-route', label: 'DSH model routing', layer: 'L2', defaultEnabled: false, core: false, setup: setupLmRoute },
  { id: 'mcp-consume', label: 'MCP servers', layer: 'L2', defaultEnabled: false, core: false, setup: setupMcpConsume },
  { id: 'mcp-bridge', label: 'MCP bridge (VS Code servers → DSH MCP client)', layer: 'L2', defaultEnabled: false, core: false, setup: setupMcpBridge },
  { id: 'call-export', label: 'Call extension exports (vscode/extensions/callExport)', layer: 'L2', defaultEnabled: false, core: false, setup: setupCallExport },
  { id: 'ctrl-i', label: 'Edit with DSH files (Ctrl+I, keybinding not bound)', layer: 'L2', defaultEnabled: false, core: false, setup: setupCtrlI },
  { id: 'exports', label: 'Programmatic exports API (activate() return face)', layer: 'L2', defaultEnabled: false, core: false, setup: setupExports },
  { id: 'chat-participant', label: 'Chat participant @dsh', layer: 'L2', defaultEnabled: true, core: false, setup: setupChatParticipant },
  { id: 'tab-completion', label: 'Tab completion (FIM POC)', layer: 'L2', defaultEnabled: false, core: false, setup: setupTabCompletion },
];

/**
 * C2 onboarding: the implemented feature switches the wizard can toggle.
 * L0 features are never configurable; every L1/L2 `dsh.features.*` switch is
 * offered, pre-picked from the catalog's defaultEnabled (the recommended
 * preset: changes-review and chat-participant default to on).
 */
const ONBOARDING_FEATURE_SWITCHES = FEATURE_CATALOG
  .filter((feature) => feature.layer !== 'L0')
  .map((feature) => ({ id: feature.id, label: feature.label, defaultEnabled: feature.defaultEnabled }));

/**
 * C2 onboarding: the workspace adapter passed to runOnboardingWizard. It
 * injects the VS Code facade, the localization function, the dsh.* read/write
 * seams, and the implemented feature switch list so src/onboarding.js stays a
 * pure module (no top-level require('vscode')).
 */
function createOnboardingWorkspace(vscode, loc, context) {
  return {
    vscode,
    loc,
    featureSwitches: ONBOARDING_FEATURE_SWITCHES,
    getSetting(key, fallback) {
      return vscode.workspace.getConfiguration('dsh').get(key, fallback);
    },
    async updateSetting(key, value) {
      // Global target: the wizard's choices apply to the user, not one folder.
      return vscode.workspace.getConfiguration('dsh').update(key, value, true);
    },
    // D3: existing-profile detection (zero typing) + the FIM secret seam.
    // Both degrade silently when the DSH home or secretStorage is absent.
    listProfiles() {
      try {
        const homePath = activeDshHomeInfo && typeof activeDshHomeInfo.path === 'string' ? activeDshHomeInfo.path : '';
        if (!homePath) return [];
        const profilesRoot = path.join(homePath, 'profiles');
        return fs.readdirSync(profilesRoot, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .filter((name) => fs.existsSync(path.join(profilesRoot, name, 'package.json')));
      } catch {
        return [];
      }
    },
    async storeFimKey(key) {
      if (!context || !context.secrets || typeof context.secrets.store !== 'function') return;
      await context.secrets.store('dsh.fim.apiKey', key);
    },
  };
}

function normalizeServersValue(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    return Object.entries(value).map(([name, record]) => ({ name, ...(record || {}) }));
  }
  return [];
}

/**
 * Read MCP server sources in merge order: user settings -> workspace settings
 * -> workspace-folder settings -> `.vscode/mcp.json`. VS Code's inspect()
 * exposes the user/workspace/folder scopes; remote is folded into the
 * user/workspace scopes by the host (recorded as a scope-resolution
 * deviation in the final report).
 */
function readMcpSources(vscode, fsApi = fs) {
  const sources = [];
  const config = vscode.workspace.getConfiguration('mcp');
  const inspected = typeof config.inspect === 'function' ? config.inspect('servers') : null;
  if (inspected) {
    if (inspected.globalValue !== undefined && inspected.globalValue !== null) {
      sources.push({ source: 'user', servers: normalizeServersValue(inspected.globalValue) });
    }
    if (inspected.remoteValue !== undefined && inspected.remoteValue !== null) {
        sources.push({ source: 'remote', servers: normalizeServersValue(inspected.remoteValue) });
      }
      if (inspected.workspaceValue !== undefined && inspected.workspaceValue !== null) {
      sources.push({ source: 'workspace', servers: normalizeServersValue(inspected.workspaceValue) });
    }
    if (inspected.workspaceFolderValue !== undefined && inspected.workspaceFolderValue !== null) {
      sources.push({ source: 'workspace-folder', servers: normalizeServersValue(inspected.workspaceFolderValue) });
    }
  } else {
    const value = config.get('servers');
    if (value !== undefined && value !== null) {
      sources.push({ source: 'settings', servers: normalizeServersValue(value) });
    }
  }
  const folders = vscode.workspace.workspaceFolders;
  if (Array.isArray(folders)) {
    for (const folder of folders) {
      try {
        const filePath = path.join(folder.uri.fsPath, '.vscode', 'mcp.json');
        if (!fsApi.existsSync(filePath)) continue;
        const parsed = JSON.parse(fsApi.readFileSync(filePath, 'utf8'));
        if (parsed && parsed.servers !== undefined) {
          sources.push({ source: '.vscode/mcp.json', servers: normalizeServersValue(parsed.servers) });
        }
      } catch {
        // an unreadable/malformed mcp.json is diagnosed by the manager later
      }
    }
  }
  return sources;
}

/**
 * R25: L0 core-server. ServerManager startup/health/restart/stop lifecycle,
 * dsh.restartServer / dsh.stopServer commands and closePolicy/deactivate
 * tree-kill paths. Publishes the ServerManager handle and the shared bridge
 * env bag into services for L1/L2 consumers. Never reads anything an L1/L2
 * feature produced (its own setup failures degrade to a recorded failure).
 */
async function setupCoreServer({ context, services }) {
  lifecycle = new LifecycleQueue();
  workspaceBinding = (injectedDependencies.createWorkspaceBinding || createWorkspaceBinding)({
    vscode,
    baseUrlProvider: () => currentServer && currentServer.url,
    fetchImpl: dshApiFetch,
  });
  notificationSubscriptions = [];
  notificationNotifier = null;
  try {
    runtimeAbort?.abort?.();
  } catch {
    // ignore stale controller abort errors during repeated activation
  }
  runtimeAbort = new AbortController();
  runtimeStorageRoot = path.join(context.globalStorageUri.fsPath, 'runtime');
  const initialConfig = hostContext.config();
  const initialSharedHome = resolveDshHome({
    mode: HOME_MODES.SHARED,
    configuredPath: initialConfig.homePath,
    globalStoragePath: context.globalStorageUri.fsPath,
  }).path;
  const migration = await migrateLegacyHomeMode({
    vscode,
    context,
    sharedHome: initialSharedHome,
    isolatedHome: path.join(context.globalStorageUri.fsPath, '.dsh'),
  });
  if (migration.changed) {
    vscode.window.showWarningMessage(loc(
      'DSH kept your existing isolated DSH home to protect its modules and sessions. Set dsh.home.mode to shared when you are ready to use the official shared DSH home.'
    ));
  }
  ensureRuntime = injectedDependencies.ensureRuntime
    || injectedDependencies.ensureManagedRuntime
    || ((options) => options.manifestUrl
      ? ensureManagedRuntime(options)
      : resolveLocalDshRuntime(options));
  // Process-discovery seam: tests inject a no-op so the fail-closed contract
  // is asserted without racing a real `ps`/`powershell` scan of this machine.
  discoverRunningDshWebPorts = injectedDependencies.discoverDshWebPorts
    || ((options) => defaultDiscoverDshWebPorts(options));
  ensureWorkspaceSessionFn = injectedDependencies.ensureWorkspaceSession || ((baseUrl, cwd, options) => {
    const server = currentServer || { url: baseUrl, owned: true };
    return workspaceBinding.resolve(server, cwd);
  });
  // B2: shared one-shot session titler. Both the @dsh participant and the
  // exports face derive a readable session title from the first prompt
  // (sessions created through the API otherwise keep bare-UUID titles);
  // createSessionTitler memoizes per session id so at most one
  // session.rename is issued per session per extension lifetime.
  sessionTitleFn = (injectedDependencies.createSessionTitler || createSessionTitler)((sessionId, title) => renameSession(
    currentServer && typeof currentServer.url === 'string' ? currentServer.url : null,
    { sessionId, title, fetchImpl: dshApiFetch }
  ));
  try {
    prepareDshHome(hostContext.config(), context);
  } catch (err) {
    console.error('dsh-vs-sidebar: could not write embed overlay; starting without --patch:', err);
    embedPatchPath = null;
  }
  // S3 mcp-bridge: install the definition-change feed for the extension
  // lifetime (not only while the L2 feature is enabled), so enabling the
  // feature at runtime starts receiving later registrations immediately.
  try {
    await setupMcpBridge({ context });
  } catch (err) {
    appendDiagnostic(`[mcp-bridge] change feed setup failed: ${err && err.message ? err.message : String(err)}`);
  }
  services.bridgeEnv = {};
  const createServerManager = injectedDependencies.createServerManager
    || ((options) => new ServerManager(options));
  manager = createServerManager({
    spawnEnv: services.bridgeEnv, // live shared bag: L0 publishes it, L1/L2 bridge features merge into it
    embedPatchPath,
    // 2026-09-04 incident follow-up: before every owned spawn, make sure the
    // target profile disables server module HMR (older runtimes break every
    // in-flight tool call during a module reload; upstream fixed the default
    // in 0.1.2-alpha.1 — fd814589fb). Idempotent, best-effort in ServerManager.
    runtimeProfileGuard: (runtime) => ensureHmrDisabled({
      dshHome: runtime.dshHome,
      profileName: runtime.profileName,
      dshVersion: runtime.dshVersion,
    }),
    // 2026-09-04 incident follow-up #2: a plugin-manager operation can leave
    // orphan entries in dsh.profile.bundles; resolveBundleDir kills the boot
    // on the first orphan (exit 1 before any probe). Strip them pre-spawn
    // with a one-time manifest backup, mirroring the HMR guard contract.
    profileBundleGuard: (runtime) => ensureResolvableBundles({
      dshHome: runtime.dshHome,
      profileName: runtime.profileName,
      executablePath: runtime.executablePath,
    }),
    onStatus: (s) => {
      if (s.state === "lost") {
        // Post-ready health watchdog confirmed the service stopped answering
        // (killed from outside, a real port hijack — a single missed probe,
        // e.g. after sleep/resume, is retried by the manager first). Surface
        // it so the sidebar does not silently show a dead iframe. The page is
        // self-healing: the manager keeps probing and emits 'recovered' when
        // the service answers again, which restores the live iframe in place.
        connectionLost = true;
        setStatusBar("$(plug) " + loc("DSH: connection lost"));
        appendDiagnostic(`[watchdog] ${s.message ? loc(s.message, s.params) : 'DSH service lost'}`);
        render(statusPage({
          title: loc("DeepSeek Harness connection lost"),
          detail: loc("The DSH service stopped answering. Reconnecting automatically — Retry checks now."),
          showRetry: true,
          retryLabel: loc("Retry"),
          lang: vscode.env.language,
        }));
        return;
      }
      if (s.state === "stopping") {
        // A deliberate stop/restart owns the UI from here: a late watchdog
        // recovery must never repaint the page while the child is going away.
        connectionLost = false;
        return;
      }
      if (s.state === "recovered") {
        // The watchdog saw the endpoint answer as DSH again. Restore the live
        // iframe without a manual Retry — but only when this window is still
        // showing the lost page (a newer page/connect always wins).
        if (!connectionLost) return;
        connectionLost = false;
        appendDiagnostic(`[watchdog] ${loc("DSH service answered again; restoring the sidebar")}`);
        if (currentServer) {
          paintReadyStatus(currentServer);
        } else {
          setStatusBar("$(radio-tower) " + loc("DSH server ready"));
        }
        if (currentView && currentServer && currentExternalUrl) {
          try {
            renderFrame(context);
          } catch (_) { /* non-fatal: Retry remains available */ }
        } else {
          // No reusable handle/frame target (e.g. the child was replaced):
          // run the full ensure flow instead of restoring a stale iframe.
          scheduleConnect(context).catch(() => {});
        }
        return;
      }
      if (s.state === "selfheal") {
        // Successful patch-drop self-heal: transparent for the user, kept
        // for Diagnose and appended to the OutputChannel.
        selfHealEvents.push(s);
        appendDiagnostic(`[selfheal] ${s.message ? loc(s.message, s.params) : 'DSH self-healed'}`);
        return;
      }

      // Surface each lifecycle stage inside the sidebar so the user can see
      // whether we reused an instance or started a new one (multi-instance
      // transparency).
      const stage = {
        probing: loc("Probing DSH service…"),
        reusing: loc("Reusing a running instance…"),
        starting: loc("Starting dsh web…"),
      }[s.state];
      if (stage) {
        try {
          const detail = stage + (s.message ? " — " + loc(s.message, s.params) : "");
          render(statusPage({ title: loc("Connecting to DeepSeek Harness…"), detail, lang: vscode.env.language }));
        } catch (_) { /* non-fatal */ }
      }
      if (s.state === "error") {
        connectionLost = false;
        cancelActiveEditorPush();
        setStatusBar("$(error) " + (s.message ? loc(s.message, s.params) : loc("DSH: unavailable")));
        currentServer = null;
        resetEmbeddedServerUrls();
        currentSessionId = null;
        followEditProjection(null);
        boundCwd = null;
        pendingCleanRestart = false;
        appendDiagnostic(`[server] ${s.message ? loc(s.message, s.params) : loc("DSH: unavailable")}`);
        try {
          render(statusPage({
            title: loc("DeepSeek Harness unavailable"),
            detail: s.message ? loc(s.message, s.params) : "",
            showRetry: true,
            retryLabel: loc("Retry"),
            lang: vscode.env.language,
          }));
        } catch (_) { /* non-fatal */ }
      } else if (s.state === "stopped") {
        // Command-visible result of dsh.stopServer (and of a close-policy
        // stop): update the status bar and, when the view is still open,
        // show a stopped page with a Retry action.
        connectionLost = false;
        cancelActiveEditorPush();
        lastActiveEditorPushedSignature = null;
        setStatusBar("$(circle-slash) " + loc("DSH: stopped"));
        render(statusPage({
          title: loc("DeepSeek Harness stopped"),
          detail: "",
          showRetry: true,
          retryLabel: loc("Retry"),
          lang: vscode.env.language,
        }));
      } else if (s.state === "ready") {
        connectionLost = false;
        paintReadyStatus(s.server);
      }
    },
  });
  services.manager = manager;
  // C1 watchdog: hand the owned DSH child the keys it needs — the heartbeat
  // path, this window's identity, and the D6 switch-off when closePolicy is
  // `never` — so the DSH-host check loop keeps this window's server alive and
  // knows how to reclaim an orphan without touching other windows.
  if (ownerWindowId && heartbeatFilePath) {
    const watchdogEnv = {
      [WATCHDOG_ENV.WINDOW_ID]: ownerWindowId,
      [WATCHDOG_ENV.HEARTBEAT_PATH]: heartbeatFilePath,
    };
    // Watchdog off when the instance is meant to outlive its spawning window:
    // `never` close policy (explicit user-managed operation) and shared-
    // instance mode, where the owner window exiting must not kill the child
    // other windows adopted. The registry sweep (owner dead AND no live
    // attachers) reclaims such instances instead.
    if (
      hostContext.config().closePolicy === CLOSE_POLICIES.NEVER
      || hostContext.config().shareMode === SHARE_MODES.ENVIRONMENT
    ) {
      watchdogEnv[WATCHDOG_ENV.WATCHDOG] = 'off';
    }
    services.manager?.setSpawnEnv?.(watchdogEnv);
  }
  // Stamp this window's owner identity so every ready registry entry carries
  // vscodePid + windowId (the activation scan tree-kills only dead owners),
  // plus the OS environment this window IS — the value adoption compares a
  // running instance's environment against.
  services.manager?.setOwnerIdentity?.({
    vscodePid: process.pid,
    windowId: ownerWindowId,
    environment: runtimeEnvironment ? runtimeEnvironment.id : null,
  });
  // Prune dead registry entries (best effort). NEVER kills live instances —
  // they may belong to another VS Code window with its own workspace.
  try {
    ServerManager.cleanupStaleRegistry(hostContext.registryFilePath());
  } catch (_) { /* best effort */ }
  if (typeof vscode.window.onDidChangeWindowState === "function") {
    context.subscriptions.push(
      vscode.window.onDidChangeWindowState((state) => {
        if (state && state.focused) {
          kickHealthCheck();
          // Focus makes THIS window's editor the one a shared DSH instance
          // should describe; force re-sends an unchanged snapshot.
          scheduleActiveEditorPush({ immediate: true, force: true });
        }
      })
    );
  }
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => scheduleRebind(context)),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      notifyActiveEditorChanged(editor);
      scheduleRebind(context);
      if (isWindowFocused()) scheduleActiveEditorPush();
    })
  );
  // Selection / typing / save all change what the agent should know about the
  // active file. The push is deduplicated by snapshot signature, so a
  // keystroke run costs one debounced POST at most; a background window never
  // overwrites the focused window's state. Optional APIs (older hosts, test
  // facades) are skipped instead of being pushed as undefined.
  context.subscriptions.push(
    ...[
      vscode.window.onDidChangeTextEditorSelection?.(() => {
        if (isWindowFocused()) scheduleActiveEditorPush();
      }),
      vscode.workspace.onDidChangeTextDocument?.((event) => {
        if (!isWindowFocused()) return;
        const editor = vscode.window.activeTextEditor;
        if (editor && event && event.document === editor.document) scheduleActiveEditorPush();
      }),
      vscode.workspace.onDidSaveTextDocument?.(() => {
        if (isWindowFocused()) scheduleActiveEditorPush();
      }),
    ].filter(Boolean)
  );
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      // Active-editor context: apply the new mode (or the editorRead
      // readability flag) immediately — turning it off must CLEAR the state
      // the plugin already holds, not merely stop updating it.
      if (e.affectsConfiguration("dsh.context.activeEditor") || e.affectsConfiguration("dsh.bridge.editorRead")) {
        activeEditorPushBlockedFor = null;
        lastActiveEditorPushedSignature = null;
        scheduleActiveEditorPush({ immediate: true, force: true });
      }
      // S3 mcp-bridge: the server set is a runtime snapshot, so toggling the
      // feature can be applied in place. Rewrite the overlay for the next
      // boot, then push (empty set removes the running clients).
      if (e.affectsConfiguration("dsh.features.mcp-bridge")) {
        try {
          const servers = computeMcpBridgeServers(hostContext.config());
          if (activeDshHome) {
            embedPatchPath = writeEmbedOverlay(activeDshHome, { mcpServers: servers, windowId: ownerWindowId });
            lastMcpOverlayText = renderEmbedOverlay(servers, ownerWindowId);
            manager?.setEmbedPatchPath?.(embedPatchPath);
          }
        } catch (error) {
          appendDiagnostic(`[mcp-bridge] overlay rewrite failed: ${error && error.message ? error.message : String(error)}`);
        }
        void pushMcpServers(null).then((status) => {
          if (status === 'applied' || status === 'skipped') return;
          scheduleRestartPrompt(context);
        });
        return;
      }
      // A2/U2: injection-class settings only take effect after the DSH
      // service restarts — surface that with an explicit Restart prompt
      // instead of silently keeping the old behavior.
      if (RESTART_PROMPT_SETTINGS.some((key) => e.affectsConfiguration(key))) {
        scheduleRestartPrompt(context);
        return;
      }
      if (
        e.affectsConfiguration("dsh.host") ||
        e.affectsConfiguration("dsh.port") ||
        e.affectsConfiguration("dsh.autoStart") ||
        e.affectsConfiguration("dsh.closePolicy") ||
        e.affectsConfiguration("dsh.share.mode") ||
        e.affectsConfiguration("dsh.runtime.manifestUrl") ||
        e.affectsConfiguration("dsh.runtime.version") ||
        e.affectsConfiguration("dsh.local.packageRoot") ||
        e.affectsConfiguration("dsh.local.nodePath") ||
        e.affectsConfiguration("dsh.executablePath") ||
        e.affectsConfiguration("dsh.launch.method") ||
        e.affectsConfiguration("dsh.launch.command") ||
        e.affectsConfiguration("dsh.extraArgs")
        || e.affectsConfiguration("dsh.home.mode")
        || e.affectsConfiguration("dsh.home.path")
        || e.affectsConfiguration("dsh.profile")
      ) {
        scheduleConfigReconcile(context);
      }
    })
  );
  return () => {
    // deactivate: workspace binding is disposed last (reverse of setup order).
    workspaceBinding?.dispose?.();
    workspaceBinding = null;
  };
}

/**
 * A2/U2: settings that only apply to a freshly started DSH service (the
 * server-side FIM plugin config and the bridge consent gates negotiated at
 * bridge initialization). Changing any of them triggers a debounced
 * "Restart now?" prompt; confirming runs dsh.restartServer.
 */
const RESTART_PROMPT_SETTINGS = Object.freeze([
  'dsh.fim.baseUrl',
  'dsh.fim.model',
  'dsh.features.tab-completion',
  'dsh.bridge.terminal',
  'dsh.bridge.editorRead',
  'dsh.bridge.ui',
]);

/**
 * Debounced prompt so a settings-editor burst (toggling several keys at
 * once) coalesces into one question. Confirming restarts the DSH service
 * through the normal command (which politely declines for reused external
 * instances).
 */
function scheduleRestartPrompt(context) {
  if (restartPromptTimer) return;
  restartPromptTimer = setTimeout(() => {
    restartPromptTimer = null;
    const restartLabel = loc("Restart now");
    vscode.window.showInformationMessage(
      loc("The changed DSH settings take effect after the DSH service restarts. Restart now?"),
      restartLabel
    ).then((choice) => {
      if (choice === restartLabel) {
        vscode.commands.executeCommand("dsh.restartServer").catch(() => {});
      }
    });
  }, 300);
  if (restartPromptTimer && typeof restartPromptTimer.unref === 'function') restartPromptTimer.unref();
}

/**
 * R25: L0 core-sidebar. WebviewViewProvider registration (VIEW_ID is a
 * persistent contract), webviewHtml/webviewMessages, status/error pages,
 * versioned bridge + CH1 notifier, and the
 * dsh.focusSidebar/newSession/switchSession/openInBrowser/capabilities/
 * diagnose/cleanupOrphans commands (commands themselves register in
 * registerFeatureCommands to keep the legacy physical order).
 */
async function setupCoreSidebar({ context, services }) {
  interactionHandlers = [];
  editorContext = createEditorContext({
    vscode,
    onChange: (payload) => {
      // versionedBridge is assigned later in activation; command-triggered
      // changes always arrive after it exists. A missing bridge is a no-op.
      try {
        versionedBridge?.notify('vscode/contextChanged', payload);
      } catch (_) { /* notification is advisory; requests stay authoritative */ }
    },
  });
  services.editorContext = editorContext;
  // R14S1 guard: `dsh.changes` is declared unconditionally in package.json
  // (gated by a `when` visibility clause), but the real provider is only
  // mounted by the L2 changes-review feature. Always register an empty
  // fallback provider at L0 so a partially failed activation — or a window
  // where the when-clause lags behind the config — never renders VS Code's
  // "no registered data provider" placeholder. When changes-review is on,
  // createChangeTree re-registers the real provider for the same view id and
  // this fallback is superseded (re-registration replaces).
  try {
    const fallbackChangesProvider = vscode.window.registerTreeDataProvider('dsh.changes', {
      getChildren: () => [],
      getTreeItem: () => null,
    });
    context.subscriptions.push(fallbackChangesProvider);
  } catch {
    // older facades without registerTreeDataProvider simply skip the guard
  }
  const rawChangeTracker = injectedDependencies.changeTracker
    || createChangeTracker({ storageUri: context.globalStorageUri, vscode });
  // Wrap record so a later L2 change tree can reveal newly arrived entries
  // without the L0 handler depending on L2 UI. The wrapper reuses the frozen
  // tracker's methods, which close over the journal state, so no bind is needed.
  changeTracker = {
    ...rawChangeTracker,
    async record(options) {
      const entry = await rawChangeTracker.record(options);
      try {
        services.changesReview?.onEntry?.(entry);
      } catch (_) {
        // reveal is best-effort; the journal record already succeeded
      }
      return entry;
    },
    async recordToolEdit(payload) {
      // DSH tool arguments carry session-cwd-relative paths; the journal,
      // watcher dedup, openDiff and undo key on absolute host paths. Resolve
      // against the bound cwd plus every workspace-folder root (existence
      // preferred) before the payload enters the journal.
      let roots = [];
      try {
        const folders = vscode.workspace && Array.isArray(vscode.workspace.workspaceFolders)
          ? vscode.workspace.workspaceFolders
          : [];
        roots = folders.map((folder) => (folder && folder.uri && typeof folder.uri.fsPath === 'string'
          ? folder.uri.fsPath : null)).filter(Boolean);
      } catch { roots = []; }
      if (typeof boundCwd === 'string' && boundCwd.length > 0) roots.unshift(boundCwd);
      const entry = await rawChangeTracker.recordToolEdit(normalizeToolEditPath(payload, roots));
      if (entry && entry.merged !== true) {
        // True before snapshot (2026-09-04): the pre-execute observer now
        // sends the before TEXT; persist it exactly like watcher snapshots so
        // openDiff shows a real before/after diff and undo restores the true
        // pre-change state.
        if (typeof payload.beforeText === 'string'
          && Buffer.byteLength(payload.beforeText, 'utf8') <= 1024 * 1024) {
          try {
            const snapshotDir = path.join(context.globalStorageUri.fsPath, 'changes', 'snapshots');
            fs.mkdirSync(snapshotDir, { recursive: true });
            const snapshotPath = path.join(snapshotDir, entry.id);
            fs.writeFileSync(snapshotPath, payload.beforeText, 'utf8');
            await rawChangeTracker.updateEntry(entry.id, { beforeSnapshotPath: snapshotPath });
          } catch {
            // snapshot persistence is best-effort; attribution stands alone
          }
        }
        try {
          services.changesReview?.onEntry?.(entry);
        } catch (_) {
          // reveal is best-effort; the journal record already succeeded
        }
      }
      return entry;
    },
  };
  services.changeTracker = changeTracker;
  // C2.5 event-flow attribution: project edit/write tool calls from the DSH
  // session event stream (follow snapshot `records` backfill + live
  // /api/remote.mux subscription) into the change journal. Zero interception:
  // the journal's
  // (path, sessionId, ±2s) idempotent merge folds duplicates with C2 bridge
  // notifications. Every projector failure only logs via appendDiagnostic.
  try {
    editEventProjector = createEditEventProjector({
      recordToolEdit: (payload) => changeTracker?.recordToolEdit?.(payload),
      log: (line) => appendDiagnostic(line),
      baseUrl: () => (currentServer && typeof currentServer.url === 'string' ? currentServer.url : null),
    });
    services.editEventProjector = editEventProjector;
  } catch (err) {
    appendDiagnostic('edit-event projector degraded: ' + (err && err.message ? err.message : String(err)));
  }
  mcpConsentGate = createConsentGate({
    globalState: context.globalState || { get: () => [], update: () => {} },
    vscode,
    loc,
  });
  // L0 lifeline hardening (plan §1 component isolation): the MCP aggregator
  // is an L2 support; a facade that cannot host it (e.g. no showInputBox)
  // must degrade to null instead of killing the sidebar. v3 mcp/* handlers
  // resolve the manager lazily and report VSCODE_MCP_UNAVAILABLE when null.
  mcpManager = null;
  if (injectedDependencies.mcpManager) {
    mcpManager = injectedDependencies.mcpManager;
  } else {
    try {
      mcpManager = createMcpManager({
        vscode,
        env: process.env,
        // Sources in merge order (later wins): VS Code-registered servers
        // (lowest priority, deduped against explicit config) -> user settings
        // -> remote -> workspace -> folder settings -> `.vscode/mcp.json`.
        getSources: () => {
          const fileSources = readMcpSources(vscode);
          const registered = readRegisteredMcpServers(vscode.lm);
          if (!registered.available) {
            for (const diagnostic of registered.diagnostics) {
              appendDiagnostic(`[mcp] ${diagnostic.server}: ${diagnostic.message}`);
            }
            return fileSources;
          }
          for (const diagnostic of registered.diagnostics) {
            appendDiagnostic(`[mcp] ${diagnostic.server}: ${diagnostic.message}`);
          }
          const deduped = dedupeAgainstFileSources(registered.servers, fileSources);
          for (const dropped of deduped.dropped) {
            appendDiagnostic(`[mcp] ${dropped.server}: skipped — ${dropped.reason}`);
          }
          return deduped.servers.length > 0
            ? [{ source: 'vscode-registered', servers: deduped.servers }, ...fileSources]
            : fileSources;
        },
        consentGate: mcpConsentGate,
        spawn,
        logger: (line) => appendDiagnostic(line),
        // C3 zero-typing: same-name env keys resolve from the extension host
        // secret storage before any prompt (facade-less tests pass undefined).
        secretStorage: (context && context.secrets) || null,
      });
    } catch (error) {
      appendDiagnostic(`mcp-consume support degraded: ${error && error.message ? error.message : String(error)}`);
    }
  }
  services.mcpManager = mcpManager;
  services.mcpConsentGate = mcpConsentGate;
  callExportJournalInstance = injectedDependencies.callExportJournal
    || callExportJournal.createCallExportJournal({
      storageDirProvider: () => context.globalStorageUri || null,
    });
  services.callExportJournal = callExportJournalInstance;
  const extensionBridgeHandlers = injectedDependencies.extensionBridgeHandlers === undefined
    ? createExtensionBridgeHandlers({ vscode })
    : injectedDependencies.extensionBridgeHandlers;
  const versionedBridgeStarter = injectedDependencies.startVersionedBridge
    || (async (options) => new VersionedBridgeServer(options).start());
  const v3Handlers = injectedDependencies.v3Handlers === undefined
    ? createV3Handlers({
      vscode,
      getFlag: (key) => vscode.workspace.getConfiguration("dsh").get(key, false),
      appendOutputLine: appendDiagnostic,
      changeTracker,
      getMcpManager: () => mcpManager,
      callExportJournal: callExportJournalInstance,
    })
    : injectedDependencies.v3Handlers;
  versionedBridge = await versionedBridgeStarter({
    // C1/C2 contract: route vscode/dshEditObserved notifications into the journal.
    onDshEditObserved: (payload) => changeTracker?.recordToolEdit?.(payload),
    handlers: injectedDependencies.vscodeBridgeHandlers === undefined
      ? { ...editorContext.handlers, ...extensionBridgeHandlers, ...v3Handlers }
      : injectedDependencies.vscodeBridgeHandlers,
    workspace: createBridgeWorkspaceIdentity(vscode, context),
    serverVersion: require('../package.json').version,
  });
  if (versionedBridge.env) {
    Object.assign(services.bridgeEnv, versionedBridge.env);
  }
  services.manager?.setSpawnEnv?.(versionedBridge.env || {});
  notificationNotifier = createNotifier({
    send: (method, params) => {
      versionedBridge?.notify?.(method, params);
    },
  });
  context.subscriptions.push({
    dispose() {
      for (const disposable of notificationSubscriptions) {
        disposable?.dispose?.();
      }
      notificationSubscriptions = [];
      notificationNotifier?.dispose();
      notificationNotifier = null;
      versionedBridge?.close().catch(() => {});
    },
  });
  const provider = {
    resolveWebviewView(view) {
      // VS Code shows "Error restoring view: <id>" whenever this function
      // throws or rejects, so it must never propagate an exception.
      try {
        const resolvedViewGeneration = ++viewGeneration;
        currentView = view;
        view.webview.options = { enableScripts: true };
        // Synchronous first paint: the webview always has content, even if
        // the async connect below fails later.
        view.webview.html = statusPage({ title: loc("Connecting to DeepSeek Harness…"), detail: "", lang: vscode.env.language });
        // NOTE: onDidReceiveMessage lives on the Webview, not the WebviewView.
        view.webview.onDidReceiveMessage(createWebviewMessageHandler({
          openBrowser: () => {
            // The status page also renders after a failed connect; in that
            // state currentServer is null but currentExternalUrl points at
            // the configured endpoint, so keep this handler usable there.
            // Prefer the direct DSH URL: the embed proxy is for the sandboxed
            // iframe, while a real browser can hold dsh's auth cookie itself.
            const candidate = (currentBrowserUrl || currentExternalUrl)
              && safeHttpUrl(currentBrowserUrl || currentExternalUrl);
            if (candidate && candidate !== "about:blank") {
              vscode.env.openExternal(vscode.Uri.parse(candidate));
            }
          },
          retry: () => {
            if (pendingCleanRestart) {
              pendingCleanRestart = false;
              return lifecycle.enqueue("restart clean", () => restartCleanNow(context)).catch(() => {});
            }
            if (cleanMode && manager?.isCleanMode?.()) {
              return lifecycle.enqueue("restart server", () => restartNormalNow(context)).catch(() => {});
            }
            return scheduleConnect(context, resolvedViewGeneration).catch(() => {});
          },
          interaction: (message) => {
            // Route to the feature-registered interaction handlers
            // (clipboard-bridge, editor-links); a disabled feature simply
            // has no handler and its messages are ignored.
            handleWebviewInteraction(message, view.webview);
          },
          threadResult: (message) => threadAttachmentCoordinator?.handleResult(message),
          sessionChanged: (sessionId) => handleSessionChangedFromWeb(sessionId),
          handshakeError: (message) => {
            const detail = message && message.error ? message.error : loc("Webview 桥版本不匹配");
            setStatusBar("$(error) " + loc("Webview 桥版本不匹配"), detail);
          },
          frameLoadError: (message) => {
            appendDiagnostic(`[frame] iframe ${message && message.reason ? message.reason : "load failed"}; the shell keeps the iframe and auto-heals if a late load lands`);
          },
        }));
        view.onDidDispose(() => {
          if (currentView !== view) return;
          currentView = null;
          viewGeneration += 1; // cancel a delayed connect tied to this view
          lifecycle.enqueue("view-close policy", async () => {
              if (currentView) return; // view re-resolved: never stop under the reopened view
              if (!shouldStopOnViewClose(hostContext.config().closePolicy)) return;
              if (await stopOwnedServer()) {
                currentServer = null;
                resetEmbeddedServerUrls();
                boundCwd = null;
              }
            }).catch(() => {});
        });
        // Re-showing the sidebar is a "user is back" signal exactly like a
        // window focus: check the endpoint immediately so a missed watchdog
        // tick after sleep/resume heals as soon as the view is visible.
        if (typeof view.onDidChangeVisibility === "function") {
          view.onDidChangeVisibility(() => {
            if (view.visible) kickHealthCheck();
          });
        }
        // Run the asynchronous ensure outside the synchronous resolve call.
        // its own errors and only mutates view.webview.html via render().
        setImmediate(() => {
          scheduleConnect(context, resolvedViewGeneration).catch(() => {});
        });
      } catch (err) {
        console.error("dsh-vs-sidebar: resolveWebviewView failed:", err);
      }
    },
  };
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );
  context.subscriptions.push(
    vscode.extensions.onDidChange(() => {
      // Provider install/enable/disable changes refresh the bridge and the
      // DSH capability registry. The bridge is assigned above; a missing
      // bridge is a no-op because the notification is advisory.
      try {
        versionedBridge?.notify('vscode/providerStatesChanged', {
          providers: detectProviderStates({ vscode }),
        });
      } catch (_) { /* notification is advisory; requests stay authoritative */ }
    }),
  );

  // CH1 v2 metadata notifications: selection and diagnostics are advisory and
  // only relevant for URIs that already have approved attachments. Disposables
  // are kept out of context.subscriptions only to preserve the existing public
  // subscription count; the feature teardown always cleans them up.
  notificationSubscriptions = [
    vscode.window.onDidChangeTextEditorSelection?.(notifySelectionChanged),
    vscode.languages?.onDidChangeDiagnostics?.(notifyDiagnosticsChanged),
  ].filter(Boolean);
  return async () => {
    for (const disposable of notificationSubscriptions) {
      disposable?.dispose?.();
    }
    notificationSubscriptions = [];
    notificationNotifier?.dispose();
    notificationNotifier = null;
    await versionedBridge?.close().catch(() => {});
    versionedBridge = null;
    editorContext = null;
  };
}

/**
 * R25: L1 clipboard-bridge (dsh.features.clipboard-bridge). Embedded copy/
 * paste patching: the iframe clipboard path handled by the interaction bridge
 * (clipboard/writeText) is registered only when this feature is enabled.
 */
async function setupClipboardBridge() {
  const handler = async (message, webview) => {
    const request = parseInteractionRequest(message);
    if (!request || (request.method !== 'clipboard/writeText' && request.method !== 'clipboard/readText')) return false;
    return handleInteractionRequest({ vscode, webview, message });
  };
  interactionHandlers.push(handler);
  return () => {
    interactionHandlers = interactionHandlers.filter((h) => h !== handler);
  };
}

/**
 * R25: L1 thread-attachment (dsh.features.thread-attachment). The owning-
 * window request/ack coordinator backing dsh.addActiveFile/addActiveSelection/
 * addSelectionToThread/addFileToThread/addProblems (command registration is
 * gated in registerFeatureCommands).
 */
async function setupThreadAttachment({ context }) {
  threadAttachmentCoordinator = new ThreadAttachmentCoordinator();
  context.subscriptions.push({ dispose() { threadAttachmentCoordinator?.dispose(); } });
  return () => {
    threadAttachmentCoordinator?.dispose();
    threadAttachmentCoordinator = null;
  };
}

/**
 * R25: L1 editor-links (dsh.features.editor-links). textDocumentBridge
 * (Read… opens in this window) plus draft-link handling: link/open and
 * attachment/open interaction methods through editorContext.openAttachment.
 * Publishes its bridge env into the shared bag so the L0 ServerManager spawns
 * its child with the token (the child is only spawned later by connectNow).
 */
async function setupEditorLinks({ context, services }) {
  const bridgeStarter = injectedDependencies.startTextDocumentBridge || startTextDocumentBridge;
  textDocumentBridge = await bridgeStarter({
    openTextDocument: async (absolutePath) => {
      if (typeof absolutePath !== "string" || !path.isAbsolute(absolutePath)) {
        throw new Error("Text document bridge requires an absolute path");
      }
      if (vscode.workspace.isTrusted === false) {
        throw new Error("Text document bridge requires a trusted workspace");
      }
      // Shared DSH homes intentionally expose older sessions whose cwd may be
      // outside the folder currently open in this VS Code window. The bridge
      // is loopback-only and authenticated with a per-process bearer token
      // known only to this extension-owned DSH child, so retain the absolute
      // path and workspace-trust gates without rejecting shared-session files.
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(absolutePath));
      await vscode.window.showTextDocument(document, { preview: false, preserveFocus: false });
    },
  });
  context.subscriptions.push({
    dispose() {
      textDocumentBridge?.close().catch(() => {});
    },
  });
  if (textDocumentBridge.env) {
    Object.assign(services.bridgeEnv, textDocumentBridge.env);
  }
  services.manager?.setSpawnEnv?.(textDocumentBridge.env || {});
  // Known-issue #1 fix: record for the configure push (running instance).
  editorLinksBridgeEnv = textDocumentBridge.env || null;
  void pushBridgeConfigure(null);
  const handler = async (message, webview) => {
    const request = parseInteractionRequest(message);
    if (!request || request.method === 'clipboard/writeText') return false;
    return handleInteractionRequest({
      vscode,
      webview,
      message,
      openAttachment: (attachmentId) => services.editorContext?.openAttachment(attachmentId),
      // E-CLEANUP: surface a notice when a paste read fails and the
      // dsh.bridge.ui gate is on; silent otherwise (same gate as v3 UI).
      onReadError: (error) => {
        if (!getFlag('bridge.ui')) return undefined;
        const detail = error && error.message ? error.message : String(error);
        return vscode.window.showWarningMessage(loc('DSH: clipboard read failed: {message}', { message: detail }));
      },
    });
  };
  interactionHandlers.push(handler);
  return async () => {
    interactionHandlers = interactionHandlers.filter((h) => h !== handler);
    await textDocumentBridge?.close().catch(() => {});
    textDocumentBridge = null;
    editorLinksBridgeEnv = null;
  };
}

/**
 * R25/R12: L1 theme-follow (dsh.features.theme-follow). Follows the VS Code
 * active color theme: the initial theme is stamped on the iframe URL via
 * `dsh_theme`, and every onDidChangeActiveColorTheme event is pushed through
 * the existing webview message channel (`dshThemeChanged`) so the shell can
 * forward it to the DSH iframe without reloading. When the API is unavailable
 * (test/legacy hosts) the setup degrades to a no-op subscription so the
 * feature lifecycle still participates in context.subscriptions.
 */
async function setupThemeFollow({ context }) {
  const initialTheme = themeFromColorThemeKind(vscode.window.activeColorTheme);
  if (initialTheme) {
    currentDshTheme = initialTheme;
  }
  let themeListener = null;
  if (typeof vscode.window.onDidChangeActiveColorTheme === 'function') {
    themeListener = vscode.window.onDidChangeActiveColorTheme((theme) => {
      const nextTheme = themeFromColorThemeKind(theme);
      if (!nextTheme) return;
      currentDshTheme = nextTheme;
      try {
        currentView?.webview?.postMessage?.({ type: DSH_THEME_CHANGED, theme: nextTheme });
      } catch (_) { /* theme notification is advisory */ }
    });
  }
  const subscription = { dispose() { themeListener?.dispose?.(); } };
  context.subscriptions.push(subscription);
  return () => {
    themeListener?.dispose?.();
    currentDshTheme = null;
  };
}

/**
 * D8: L2 ctrl-k (dsh.features.ctrl-k). The command itself is registered in
 * registerFeatureCommands; this setup only marks the feature as healthy.
 */
async function setupCtrlK() {
  return () => {};
}

/**
 * E-asm-1: L2 ctrl-i (dsh.features.ctrl-i). The command itself is registered
 * in registerFeatureCommands; this setup only marks the feature as healthy.
 */
async function setupCtrlI() {
  return () => {};
}

/**
 * E-asm-1: L2 exports (dsh.features.exports). Build the frozen activate()
 * return face from the real chatClient + workspace-session seams and store it
 * in exportsFaceInstance. The face always exists after activation: with the
 * feature off every method exists and throws DSH_EXPORT_DISABLED at call time.
 */
function buildExportsFace(context) {
  const ensureConnected = async () => {
    if (!currentServer) await scheduleConnect(context);
    return Boolean(currentServer);
  };
  return createExportsFace({
    isEnabled: () => vscode.workspace.getConfiguration('dsh').get('features.exports', false),
    titleSession: sessionTitleFn || undefined,
    chatClient: createDshChatClient({
      baseUrlProvider: () => (currentServer && typeof currentServer.url === 'string' ? currentServer.url : null),
      ensureConnected,
      fetchImpl: dshApiFetch,
    }),
    resolveSessionId: async () => {
      if (typeof ensureWorkspaceSessionFn !== 'function') {
        throw new Error('DSH workspace session seam is unavailable');
      }
      return ensureWorkspaceSessionFn(
        currentServer && typeof currentServer.url === 'string' ? currentServer.url : null,
        hostContext.workspaceCwd()
      );
    },
    listSessionsFn: ({ signal }) => listSessions(
      currentServer && typeof currentServer.url === 'string' ? currentServer.url : null,
      { signal, fetchImpl: dshApiFetch }
    ),
    getBaseUrl: () => (currentServer && typeof currentServer.url === 'string' ? currentServer.url : null),
    editorContext,
    loc,
    vscode: { Uri: vscode.Uri },
  });
}

function setupExports({ context, services }) {
  exportsFaceInstance = buildExportsFace(context);
  if (services) services.exportsFace = exportsFaceInstance;
  return () => {
    if (services) services.exportsFace = undefined;
    exportsFaceInstance = null;
  };
}

/**
 * E-asm-2: L2 chat-participant (dsh.features.chat-participant). Registers the
 * `dsh` chat participant with the asm-1 chatClient + workspace-session seams
 * (same factory shape as buildExportsFace; asm-1 did not publish a
 * services.chatClient handle, so a same-factory instance is created here).
 * Missing vscode.chat API degrades to a diagnostic — an L2 feature never
 * breaks the L0 lifeline.
 */
async function setupChatParticipant({ context, services }) {
  if (!services.vscode || typeof services.vscode.chat?.createChatParticipant !== 'function') {
    appendDiagnostic('chat-participant support degraded: vscode.chat.createChatParticipant is unavailable');
    return () => {};
  }
  const ensureConnected = async () => {
    if (!currentServer) await scheduleConnect(context);
    return Boolean(currentServer);
  };
  const chatClient = createDshChatClient({
    baseUrlProvider: () => (currentServer && typeof currentServer.url === 'string' ? currentServer.url : null),
    ensureConnected,
    fetchImpl: dshApiFetch,
  });
  const participantModule = createChatParticipantModule({
    chatClient,
    titleSession: sessionTitleFn || undefined,
    resolveSessionId: async () => {
      if (typeof ensureWorkspaceSessionFn !== 'function') {
        throw new Error('DSH workspace session seam is unavailable');
      }
      return ensureWorkspaceSessionFn(
        currentServer && typeof currentServer.url === 'string' ? currentServer.url : null,
        hostContext.workspaceCwd()
      );
    },
    isEnabled: () => vscode.workspace.getConfiguration('dsh').get('features.chat-participant', false),
    listSessionsFn: ({ signal }) => listSessions(
      currentServer && typeof currentServer.url === 'string' ? currentServer.url : null,
      { signal, fetchImpl: dshApiFetch }
    ),
    loc,
  });
  const participant = services.vscode.chat.createChatParticipant('dsh', participantModule.handleRequest);
  participant.followupProvider = { provideFollowups: participantModule.provideFollowups };
  const dispose = () => {
    try {
      participant.dispose();
    } catch (_) {
      /* participant disposal is best-effort */
    }
  };
  context.subscriptions.push({ dispose });
  return dispose;
}

/**
 * E-asm-2: L2 tab-completion (dsh.features.tab-completion). Generates a
 * per-window FIM bridge token, injects it through the R23 setSpawnEnv shape
 * (object merge, cleared with an empty string on teardown), and registers the
 * inline completion provider for file documents.
 */
async function setupTabCompletion({ context, services }) {
  const token = crypto.randomBytes(32).toString('hex');
  // Upstream FIM endpoint + key: baseUrl from settings (machine scope), key
  // from VS Code secretStorage. The DSH-side /api/fim route needs both;
  // missing values simply leave the route unconfigured (503 with guidance).
  // F-i: the values are RE-READ and re-injected on every fim config/secret
  // change, because ServerManager snapshots spawnEnv at setSpawnEnv time — a
  // one-shot activation read meant "dsh.restartServer" kept spawning with
  // stale values until a full window reload. Writing each key on every
  // refresh (empty string when unset) also overwrites stale merges.
  async function readFimSpawnEnv() {
    // Both keys are always written (empty string = unconfigured on the DSH
    // side) so a refresh overwrites stale merged values after a change or
    // deletion instead of leaving the previous value in place.
    const env = { DSH_FIM_BRIDGE_TOKEN: token, DSH_FIM_BASE_URL: '', DSH_FIM_API_KEY: '' };
    try {
      const baseUrl = vscode.workspace.getConfiguration('dsh').get('fim.baseUrl', '');
      if (typeof baseUrl === 'string') env.DSH_FIM_BASE_URL = baseUrl;
      const apiKey = await context.secrets.get('dsh.fim.apiKey');
      if (typeof apiKey === 'string') env.DSH_FIM_API_KEY = apiKey;
    } catch {
      // secrets unavailable in stripped hosts: the route reports its own 503
    }
    return env;
  }
  const refreshFimSpawnEnv = async () => {
    const env = await readFimSpawnEnv();
    services.manager?.setSpawnEnv?.(env);
    // Known-issue #1 fix: also record the config for the configure push so a
    // RUNNING instance (adopted or started before the toggle) learns it.
    fimBridgeConfig = { token, baseUrl: env.DSH_FIM_BASE_URL || '', apiKey: env.DSH_FIM_API_KEY || '' };
    void pushBridgeConfigure(null);
  };
  await refreshFimSpawnEnv();
  if (typeof vscode.workspace.onDidChangeConfiguration === 'function') {
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
      if (typeof event?.affectsConfiguration !== 'function') return;
      if (event.affectsConfiguration('dsh.fim.baseUrl')) void refreshFimSpawnEnv();
    }));
  }
  if (context.secrets && typeof context.secrets.onDidChangeSecrets === 'function') {
    context.subscriptions.push(context.secrets.onDidChangeSecrets((event) => {
      if (!event || event.key !== 'dsh.fim.apiKey') return;
      void refreshFimSpawnEnv();
    }));
  }
  const provider = createInlineCompletionProvider({
    getServerUrl: () => (currentServer && typeof currentServer.url === 'string' ? currentServer.url : null),
    tokenProvider: () => token,
    getModel: () => vscode.workspace.getConfiguration('dsh').get('fim.model', ''),
    fetchImpl: globalThis.fetch,
    log: (line) => appendDiagnostic(line),
    // F-e: inlineCompletion dedupes to once per session; surface the 503
    // guidance as a visible warning plus a full diagnostic entry.
    onFimUnavailable: (guidance) => {
      appendDiagnostic(`[inlineCompletion] FIM service unavailable: ${guidance}`);
      try {
        vscode.window.showWarningMessage(loc('DSH tab completion is unavailable: {guidance}', { guidance }));
      } catch {
        // stripped hosts without window.showWarningMessage: diagnostic only
      }
    },
  });
  const registration = vscode.languages.registerInlineCompletionItemProvider({ scheme: 'file' }, provider.provider);
  context.subscriptions.push(registration);
  return () => {
    try {
      registration?.dispose?.();
    } catch (_) {
      /* registration disposal is best-effort */
    }
    provider.dispose();
    services.manager?.setSpawnEnv?.({ DSH_FIM_BRIDGE_TOKEN: '', DSH_FIM_BASE_URL: '', DSH_FIM_API_KEY: '' });
    // Stop advertising this window's FIM config in future configure pushes
    // (tokens already applied on a shared instance persist until restart).
    fimBridgeConfig = null;
  };
}

/**
 * R23: L2 lm-route (dsh.features.lm-route + dsh.lm.route). Registers the
 * `dsh` language-model chat provider and injects a per-window bridge token so
 * the DSH-side `/api/lm/*` routes only answer this extension host.
 */
/**
 * S2b-3: L2 mcp-consume (dsh.features.mcp-consume). The aggregator is created
 * in L0 without side effects; this setup only marks the feature healthy and
 * lets registerFeatureCommands add dsh.mcp.refresh / dsh.mcp.forgetConsent.
 */
async function setupMcpConsume() {
  return () => {};
}

/**
 * S3: L2 mcp-bridge (dsh.features.mcp-bridge). VS Code MCP servers registered
 * by other extensions (`vscode.lm.mcpServerDefinitions`, proposed API
 * `mcpServerDefinitions`) are rendered into the embed overlay as
 * `@deepseek-ai/dsh-mcp-client` rows so DSH's own MCP client connects to them
 * natively and exposes their tools as `mcp__<server>__<tool>`.
 *
 * The overlay itself is written by prepareDshHome on every connect; this setup
 * only subscribes to the registry change feed, refreshes the overlay when the
 * server set actually changed and offers the debounced restart. Both API
 * accesses are proposal-gated — VS Code *throws* when the proposal is not
 * enabled, so every access degrades to a diagnostic instead of a feature
 * failure warning.
 */
async function setupMcpBridge({ context }) {
  // Installed once and unconditionally (setupCoreServer calls it too): the
  // change feed must survive a feature toggle, otherwise enabling
  // dsh.features.mcp-bridge at runtime would hot-apply the current snapshot
  // but never see the next registration until the window reloaded. The
  // callback itself is a no-op while the feature is off.
  if (mcpBridgeChangeSubscription) return () => {};
  const lm = vscode.lm;
  if (!lm || typeof lm.onDidChangeMcpServerDefinitions !== 'function') {
    appendDiagnostic('[mcp-bridge] vscode.lm MCP server-definition API unavailable; the overlay only refreshes on reconnect');
    return () => {};
  }
  let subscription = null;
  try {
    subscription = lm.onDidChangeMcpServerDefinitions(() => scheduleMcpOverlayRefresh(context));
  } catch (error) {
    appendDiagnostic(`[mcp-bridge] definition change feed unavailable: ${error && error.message ? error.message : String(error)}`);
    return () => {};
  }
  mcpBridgeChangeSubscription = subscription;
  const teardown = () => {
    if (mcpBridgeChangeSubscription === subscription) mcpBridgeChangeSubscription = null;
    try {
      subscription?.dispose?.();
    } catch {
      // best-effort teardown
    }
    if (mcpOverlayRefreshTimer) {
      clearTimeout(mcpOverlayRefreshTimer);
      mcpOverlayRefreshTimer = null;
    }
  };
  // The feed is lifetime-scoped, not feature-scoped; VS Code disposes it on
  // deactivate even when the L2 feature never ran.
  if (context && Array.isArray(context.subscriptions)) {
    context.subscriptions.push({ dispose: teardown });
  }
  return teardown;
}

/**
 * E-T2b: L2 call-export (dsh.features.call-export). The journal is created
 * and injected on the L0 path (setupCoreSidebar) so the v3 handler assembly
 * always receives it; this L2 setup is a synchronous idempotent marker that
 * publishes the same instance into services. It registers no commands —
 * callExport is a passive bridge method.
 */
function setupCallExport({ context, services }) {
  callExportJournalInstance = injectedDependencies.callExportJournal
    || callExportJournal.createCallExportJournal({
      storageDirProvider: () => context.globalStorageUri || null,
    });
  services.callExportJournal = callExportJournalInstance;
}

async function setupLmRoute({ context, services }) {
  const featureEnabled = vscode.workspace.getConfiguration('dsh').get('features.lm-route', false);
  const mode = vscode.workspace.getConfiguration('dsh').get('lm.route', 'off');
  if (!featureEnabled || mode === 'off') return () => {};
  if (!vscode.lm || typeof vscode.lm.registerLanguageModelChatProvider !== 'function') {
    throw new Error('vscode.lm.registerLanguageModelChatProvider is unavailable');
  }
  const token = crypto.randomBytes(32).toString('hex');
  lmRoute = createLmRoute({
    vscode,
    baseUrlProvider: () => (currentServer && typeof currentServer.url === 'string' ? currentServer.url : ''),
    token,
    mode,
    fetchImpl: dshApiFetch,
  });
  services.manager?.setSpawnEnv?.({ DSH_LM_BRIDGE_TOKEN: token });
  // Known-issue #1 fix: record for the configure push (running instance).
  lmBridgeToken = token;
  void pushBridgeConfigure(null);
  context.subscriptions.push(lmRoute.disposable);
  return () => {
    lmRoute?.disposable?.dispose?.();
    lmRoute = null;
    services.manager?.setSpawnEnv?.({ DSH_LM_BRIDGE_TOKEN: '' });
    lmBridgeToken = null;
  };
}

/**
 * R25: L1 statusbar-basic (dsh.features.statusbar-basic). The status bar
 * indicator item is created here and eagerly, so setStatusBar() merely
 * updates it; when the feature is off/failed, setStatusBar falls back to a
 * bare L0 item (the $(error) lifeline survives).
 */
async function setupStatusbarBasic() {
  if (typeof vscode.window.createStatusBarItem === 'function') {
    statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBar.command = 'dsh.focusSidebar'; // A1/U1: clickable from the first paint on
  }
  return () => {
    try {
      statusBar?.dispose?.();
    } catch (_) {
      // status bar disposal is best-effort during extension shutdown
    }
    statusBar = null;
  };
}

/**
 * R14S1: L2 changes-review (dsh.features.changes-review). Registers the
 * dsh.changes TreeView and publishes the command actions into services for
 * registerFeatureCommands. When disabled, neither the view nor the
 * vscode/changes/push handler is mounted.
 */
async function setupChangesReview({ context, services }) {
  changeTree = createChangeTree({
    vscode,
    tracker: changeTracker,
    storageUri: context.globalStorageUri,
    loc,
    // Session-following default: the tree shows only the sidebar's active
    // session; dsh.changes.toggleScope flips to the global 'all' view.
    scope: "session",
    // Cross-window resolution base for session-cwd-relative entry paths
    // (bug 2026-09-04: openDiff misreported existing files as deleted when
    // the workspace folders did not contain the DSH instance cwd).
    additionalRoots: () => (typeof boundCwd === 'string' && boundCwd.length > 0 ? [boundCwd] : []),
  });
  changeTree.setActiveSession(currentSessionId);
  services.changesTree = changeTree;
  // Wire the L0 tracker wrapper to the L2 tree: only approval-pending
  // bridge entries surface in place (selected row, never focus-stealing —
  // the pending badge on the view carries the reminder); tool-attributed
  // and external edits (every on-disk save) refresh silently. Surfacing
  // all of them stole editor focus mid-typing (2026-09-04 user report).
  services.changesReview = {
    onEntry: (entry) => {
      try {
        if (shouldSurfaceEntry(entry)) {
          void changeTree?.reveal(entry);
        } else {
          void changeTree?.refresh?.();
        }
      } catch (_) {
        // reveal is advisory; the view still refreshes on next expansion
      }
    },
  };
  context.subscriptions.push({ dispose() { changeTree?.dispose(); } });
  // C1 L3: the FileSystemWatcher fallback rides the changes-review feature —
  // same tracker, same storage, disposed together (startWatcher/stopWatcher).
  startChangeWatcher(context);
  return () => {
    services.changesReview = undefined;
    services.changesTree = undefined;
    stopChangeWatcher();
    changeTree?.dispose();
    changeTree = null;
  };
}

/** C1 L3: start the changes watcher fallback (idempotent, best-effort). */
function startChangeWatcher(context) {
  if (changeWatcher) return;
  try {
    changeWatcher = createChangeWatcher({
      vscode,
      tracker: changeTracker,
      storageUri: context.globalStorageUri,
      loc,
      onDiagnostic: (line) => appendDiagnostic(line),
    });
    context.subscriptions.push({ dispose() { stopChangeWatcher(); } });
  } catch (error) {
    changeWatcher = null;
    appendDiagnostic(`changes watcher unavailable: ${error && error.message ? error.message : error}`);
  }
}

/** C1 L3: stop the changes watcher fallback (idempotent). */
function stopChangeWatcher() {
  try {
    changeWatcher?.dispose?.();
  } catch {
    // best-effort
  }
  changeWatcher = null;
}

/**
 * Route one webview interaction message to the feature-registered interaction
 * handlers. Each handler inspects the message and returns true when it took
 * the request; unknown messages stay ignored (same as the pre-R25 router,
 * where handleInteractionRequest returned false for unmatched methods).
 */
async function handleWebviewInteraction(message, webview) {
  for (const handler of interactionHandlers) {
    try {
      if (await handler(message, webview)) return;
    } catch (error) {
      console.error('dsh-vs-sidebar: Webview interaction bridge failed:', error);
    }
  }
}

/**
 * Register the dsh.* command surface.
 *
 * The registration ORDER below is a frozen legacy contract:
 * test/extension.test.js asserts `[...commands.keys()]` deep-equals the
 * pre-R25 single-push physical order (openInBrowser → restart/stop → add* →
 * newSession…cleanupOrphans). The R25 layer model executes each feature's
 * setup contiguously and cannot reproduce that interleave, so commands stay
 * in this one orchestrator block, gated per owning feature by its setup
 * status — a disabled/failed feature simply skips its commands.
 *
 * @param {object} context - ExtensionContext.
 * @param {Set<string>} featureOk - ids whose setup reported status 'ok'.
 */
function registerFeatureCommands(context, featureOk) {
  /** Run one user-triggered editor attachment and surface its outcome. */
  function runEditorAttachment(attach, successTemplate) {
    try {
      const attachment = attach();
      vscode.window.showInformationMessage(loc(successTemplate, { kind: attachment.kind }));
    } catch (err) {
      vscode.window.showErrorMessage(loc("Editor context attach failed: {message}", {
        message: err && err.message ? err.message : String(err),
      }));
    }
  }

  const registered = [];

  function registerFimSetApiKeyCommand() {
    return vscode.commands.registerCommand("dsh.fim.setApiKey", async () => {
      const value = await vscode.window.showInputBox({
        password: true,
        prompt: loc('dsh.fim.setApiKey.prompt'),
      });
      if (typeof value === 'string' && value.length > 0) {
        await context.secrets.store('dsh.fim.apiKey', value);
        vscode.window.showInformationMessage(loc("DSH FIM API key stored"));
      } else {
        await context.secrets.delete('dsh.fim.apiKey');
        vscode.window.showInformationMessage(loc("DSH FIM API key deleted"));
      }
    });
  }

  if (featureOk.has('core-sidebar')) {
    registered.push(
    vscode.commands.registerCommand("dsh.openInBrowser", async () => {
      return lifecycle.enqueue("open in browser", async () => {
        if (!currentServer) await connectNow(context);
        if (!currentServer) {
          vscode.window.showErrorMessage(loc("DSH: unavailable"));
          return;
        }
        // A real browser holds dsh's auth cookie itself, so it opens the
        // direct (token-carrying) DSH URL; the proxy URL is for the sandboxed
        // iframe only.
        const target = currentBrowserUrl || currentExternalUrl;
        if (target) {
          await vscode.env.openExternal(vscode.Uri.parse(target));
        }
      });
    }),
    );
  }

  if (featureOk.has('core-server')) {
    registered.push(
    vscode.commands.registerCommand("dsh.restartServer", () => lifecycle.enqueue("restart server", async () => {
      if (currentServer && currentServer.owned !== true && !manager.hasOwnedChild()) {
        vscode.window.showInformationMessage(loc("The running DSH server is reused and cannot be restarted by this extension"));
        return;
      }
      clearCleanMode(); // Restart-normal clears any clean-restart flag
      await reconnectNow(context);
    })),
    vscode.commands.registerCommand("dsh.stopServer", () => lifecycle.enqueue("stop server", async () => {
      // Stops ONLY a process this extension instance spawned and owns. A
      // reused external server (found already running and adopted) is never
      // killed — the pure decision function is self-tested in serverManager.js.
      // The explicit command is forced: the user asked for this process to
      // stop even when other windows adopted it in shared mode.
        if (!manager.hasOwnedChild()) {
          vscode.window.showInformationMessage(loc("No DSH server is owned by this extension"));
          return;
        }
        await stopOwnedServer({ force: true });
        currentServer = null;
        resetEmbeddedServerUrls();
        currentSessionId = null;
        followEditProjection(null);
        boundCwd = null;
        vscode.window.showInformationMessage(loc("DSH server stopped"));
      })),
    );
  }

  if (featureOk.has('thread-attachment')) {
  // 0.6 command shell: this batch wires only dsh.addFileToThread through the
  // router gate. Existing commands stay direct until the later migration batch.
  const commandShell = createCommandShell({
    router: {
      get(capabilityId) {
        return capabilityId === 'dsh.addFileToThread' ? { id: 'dsh.addFileToThread' } : NullAdapter;
      },
    },
  });
    registered.push(
    vscode.commands.registerCommand("dsh.addActiveFile", () => {
      runEditorAttachment(() => editorContext.attachActiveFile(), "Editor context attached ({kind})");
    }),
    vscode.commands.registerCommand("dsh.addActiveSelection", () => {
      runEditorAttachment(() => editorContext.attachActiveSelection(), "Editor context attached ({kind})");
    }),
    vscode.commands.registerCommand("dsh.addSelectionToThread", async () => {
      try {
        const attachment = editorContext.attachActiveSelection();
        // R16: thread attachments route to the most recently focused DSH
        // surface; only a missing instance target reveals the sidebar.
        let targetWebview = focusedComposerWebview();
        if (targetWebview === null) {
          await vscode.commands.executeCommand("workbench.view.extension." + CONTAINER_ID);
          await vscode.commands.executeCommand(VIEW_ID + ".focus");
          const view = await waitForResolvedView();
          if (!view) throw new Error(loc("DSH sidebar is unavailable"));
          targetWebview = view.webview;
        }
        if (!currentServer) await scheduleConnect(context);
        if (!currentServer) throw new Error(loc("DSH: unavailable"));
        const text = formatSelectionAttachment(attachment, attachment.document.uri);
        await threadAttachmentCoordinator.request(targetWebview, text);
        vscode.window.showInformationMessage(loc("Selection added to the DSH conversation"));
      } catch (err) {
        vscode.window.showErrorMessage(loc("Add to DSH conversation failed: {message}", {
          message: err && err.message ? err.message : String(err),
        }));
      }
    }),
    commandShell.register(
      vscode,
      "dsh.addFileToThread",
      "dsh.addFileToThread",
      createAddFileToThreadCommand({
        vscode,
        editorContext,
        coordinator: threadAttachmentCoordinator,
        formatFileAttachment,
        waitForResolvedView,
        ensureConnected: async () => {
          if (!currentServer) await scheduleConnect(context);
          return Boolean(currentServer);
        },
        loc,
      })
    ),
    vscode.commands.registerCommand("dsh.addFolderToThread", createAddFolderToThreadCommand({
      vscode,
      editorContext,
      coordinator: threadAttachmentCoordinator,
      formatFolderAttachment,
      waitForResolvedView,
      ensureConnected: async () => {
        if (!currentServer) await scheduleConnect(context);
        return Boolean(currentServer);
      },
      loc,
    })),
    vscode.commands.registerCommand("dsh.addProblems", () => {
      runEditorAttachment(() => editorContext.attachProblems(), "Editor context attached ({kind})");
    }),
    );
  }

  if (featureOk.has('core-sidebar')) {
    registered.push(
    vscode.commands.registerCommand("dsh.newSession", () => lifecycle.enqueue("new session", async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      try {
        if (!currentServer) await connectNow(context);
        if (!currentServer) {
          vscode.window.showErrorMessage(loc("Session command failed: {message}", {
            message: loc("DSH: unavailable"),
          }));
          return;
        }
        // Session API calls must use the raw loopback URL, never the
        // externalized (port-forwarded) client URL.
        const baseUrl = currentServer.url;
        const items = await listSessions(baseUrl, { signal: controller.signal, fetchImpl: dshApiFetch });
        const reused = reuseBlankSession(items, boundCwd);
        const sessionId = reused || await createSession(baseUrl, {
          cwd: boundCwd,
          signal: controller.signal,
          fetchImpl: dshApiFetch,
        });
        currentSessionId = sessionIdFromValue(sessionId);
        // B2: an explicit New Session must move the cached binding too,
        // otherwise @dsh prompts keep targeting the previous session.
        workspaceBinding?.setActiveSession?.(sessionId);
        followEditProjection(currentSessionId);
        renderFrame(context);
        // A4/U5: a successful session switch must also reveal the sidebar —
        // it may still be collapsed, and the toast alone hides the result.
        vscode.commands.executeCommand("dsh.focusSidebar").catch(() => {});
        vscode.window.showInformationMessage(loc("Session created: {sessionId}", { sessionId }));
      } catch (err) {
        vscode.window.showErrorMessage(loc("Session command failed: {message}", {
          message: err && err.message ? err.message : String(err),
        }));
      } finally {
        clearTimeout(timer);
      }
    })),
    vscode.commands.registerCommand("dsh.switchSession", () => lifecycle.enqueue("switch session", async () => {
      try {
        if (!currentServer) await connectNow(context);
        if (!currentServer) {
          vscode.window.showErrorMessage(loc("Session command failed: {message}", {
            message: loc("DSH: unavailable"),
          }));
          return;
        }
        const baseUrl = currentServer.url;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 6000);
        let items;
        try {
          // The authed fetch is mandatory: dsh 0.1.2+ answers a tokenless
          // /api call with 401, so the picker came up empty on every fenced
          // instance (the sibling command below had it right).
          items = await listSessions(baseUrl, { signal: controller.signal, fetchImpl: dshApiFetch });
        } finally {
          clearTimeout(timer);
        }
        const rows = rootSessionItems(items);
        if (rows.length === 0) {
          vscode.window.showInformationMessage(loc("No sessions available"));
          return;
        }
        const selected = await showSessionQuickPick(vscode, rows, {
          placeholder: loc("Switch Session"),
        });
        if (selected && selected.sessionId) {
          currentSessionId = sessionIdFromValue(selected.sessionId);
          // B2: the sidebar switch must move the cached binding so @dsh
          // prompts follow the session the user is looking at.
          workspaceBinding?.setActiveSession?.(selected.sessionId);
          followEditProjection(currentSessionId);
          renderFrame(context);
          vscode.commands.executeCommand("dsh.focusSidebar").catch(() => {});
          vscode.window.showInformationMessage(loc("Session switched: {sessionId}", {
            sessionId: selected.sessionId,
          }));
        }
      } catch (err) {
        vscode.window.showErrorMessage(loc("Session command failed: {message}", {
          message: err && err.message ? err.message : String(err),
        }));
      }
    })),
    ...(featureOk.has('chat-participant')
      ? [vscode.commands.registerCommand("dsh.openSessionHistory", () => lifecycle.enqueue("open session history", async () => {
          try {
            if (!currentServer) await connectNow(context);
            if (!currentServer) {
              vscode.window.showWarningMessage(loc("DSH: unavailable"));
              return;
            }
            const baseUrl = currentServer.url;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 6000);
            let items;
            try {
              items = await listSessions(baseUrl, { signal: controller.signal, fetchImpl: dshApiFetch });
            } finally {
              clearTimeout(timer);
            }
            const rows = rootSessionItems(items);
            if (rows.length === 0) {
              vscode.window.showWarningMessage(loc("No sessions available"));
              return;
            }
            const selected = await showSessionQuickPick(vscode, rows, {
              placeholder: loc("Open Session History"),
            });
            if (selected && selected.sessionId) {
              currentSessionId = sessionIdFromValue(selected.sessionId);
              renderFrame(context);
              vscode.window.showInformationMessage(loc("Session switched: {sessionId}", {
                sessionId: selected.sessionId,
              }));
            }
          } catch (err) {
            vscode.window.showErrorMessage(loc("Session command failed: {message}", {
              message: err && err.message ? err.message : String(err),
            }));
          }
        }))]
      : []),
    vscode.commands.registerCommand("dsh.focusSidebar", async () => {
      await vscode.commands.executeCommand("workbench.view.extension." + CONTAINER_ID);
      await vscode.commands.executeCommand(VIEW_ID + ".focus");
    }),
    vscode.commands.registerCommand("dsh.capabilities", async () => {
      // The capability center itself is rendered by the DSH web UI in the
      // sidebar; this command only reveals the sidebar and points the user
      // at it. No fake UI is rendered from the extension host.
      await vscode.commands.executeCommand("workbench.view.extension." + CONTAINER_ID);
      await vscode.commands.executeCommand(VIEW_ID + ".focus");
      vscode.window.showInformationMessage(loc("Open the Capabilities center in the DSH sidebar"));
    }),
    vscode.commands.registerCommand("dsh.diagnose", async () => {
      try {
        const snapshot = diagnosticSnapshot({
          vscode,
          config: hostContext.config(),
          server: currentServer,
          bridge: versionedBridge,
          home: activeDshHomeInfo,
          binding: workspaceBinding && workspaceBinding.state() || null,
        });
        snapshot.featureFailures = featureFailures.slice();
        const hostCapabilities = deriveVscodeCapabilities(vscode.version);
        const hostVersion = typeof vscode.version === 'string' && vscode.version.length > 0
          ? vscode.version
          : 'unknown';
        const resolvedRuntime = currentServer && typeof currentServer.resolvedRuntime === 'object' ? currentServer.resolvedRuntime : null;
        const compatFlags = deriveFeatureFlags(resolvedRuntime ? resolvedRuntime.dshVersion : null);
        const runtimeIssues = deriveRuntimeIssues(resolvedRuntime ? resolvedRuntime.dshVersion : null);
        // D2: sectioned report (service/bridge/compat/plugins/alerts) with
        // humanized startup-error text + suggested actions and a WSL
        // default-terminal detector. The toast keeps only the one-line
        // summary; the full JSON stays in the DSH OutputChannel.
        const report = buildDiagnoseReport({
          snapshot,
          hostVersion,
          hostCapabilities,
          compat: {
            dshVersion: compatFlags.known && resolvedRuntime && resolvedRuntime.dshVersion ? resolvedRuntime.dshVersion : 'unknown',
            patchOverlay: compatFlags.patchOverlay,
            themeParam: compatFlags.themeParam,
            toolsV3: compatFlags.toolsV3,
          },
          runtimeIssues,
          featureFailures: featureFailures.slice(),
          selfHealCount: selfHealEvents.length,
          defaultTerminalProfile: readDefaultTerminalProfile(),
          platform: process.platform,
          loc,
        });
        appendDiagnostic('[diagnose] ' + JSON.stringify(report.json, null, 2));
        vscode.window.showInformationMessage(loc('DSH diagnose: {summary}', { summary: report.summary }));
        // Fire-and-forget picker: hosts (and test fakes) without picker
        // events must never hang the command.
        void showDiagnoseQuickPick(vscode, report, { loc }).then((picked) => {
          const action = picked && picked.action;
          if (!action || typeof action.command !== 'string') return;
          const args = Array.isArray(action.args) ? action.args : [];
          vscode.commands.executeCommand(action.command, ...args).catch(() => {});
        }).catch(() => {});
      } catch (err) {
        vscode.window.showErrorMessage(loc("DSH diagnose failed: {message}", {
          message: err && err.message ? err.message : String(err),
        }));
      }
    }),
    vscode.commands.registerCommand("dsh.cleanupOrphans", createCleanupOrphansCommand({
      vscode,
      registryFilePath: () => hostContext.registryFilePath(),
      listAliveEntries: (file) => ServerManager.aliveRegistryEntries(file),
      probeEntry: (host, port) => manager.probeWithRetry(host, port, { attempts: 2, delayMs: 300 }),
      terminate: (pid) => killProcessTree(pid),
      removeEntries: (file, pids) => ServerManager.removeRegistryEntries(file, pids),
      ownedPid: () => manager.currentChildPid(),
      loc,
    }))
    );
  }

  if (featureOk.has('core-server')) {
    registered.push(
    vscode.commands.registerCommand("dsh.restartClean", () => lifecycle.enqueue("restart clean", async () => {
      if (currentServer && currentServer.owned !== true && !manager.hasOwnedChild()) {
        vscode.window.showInformationMessage(loc("The running DSH server is reused and cannot be restarted by this extension"));
        return;
      }
      await restartCleanNow(context);
    }))
    );
  }

  if (featureOk.has('changes-review') && changeTree) {
    registered.push(
      vscode.commands.registerCommand("dsh.changes.openDiff", async (entry) => {
        try {
          await changeTree.openDiff(entry || {});
        } catch (error) {
          vscode.window.showErrorMessage(loc("Change diff failed: {message}", {
            message: error && error.message ? error.message : String(error),
          }));
        }
      }),
      // B1: Accept applies the edits (only disk-writing path); Undo discards
      // pending entries or snapshot-restores accepted ones. Both surface
      // applyEdit failures instead of failing silently.
      vscode.commands.registerCommand("dsh.changes.accept", async (entry) => {
        try {
          return await changeTree.accept(entry || {});
        } catch (error) {
          vscode.window.showErrorMessage(loc("Change accept failed: {message}", {
            message: error && error.message ? error.message : String(error),
          }));
        }
      }),
      vscode.commands.registerCommand("dsh.changes.undo", async (entry) => {
        try {
          return await changeTree.undo(entry || {});
        } catch (error) {
          vscode.window.showErrorMessage(loc("Change undo failed: {message}", {
            message: error && error.message ? error.message : String(error),
          }));
        }
      }),
      vscode.commands.registerCommand("dsh.changes.refresh", () => changeTree.refresh()),
      vscode.commands.registerCommand("dsh.changes.toggleScope", () => changeTree.toggleScope())
    );
  }

  if (featureOk.has('ctrl-i')) {
    registered.push(
      vscode.commands.registerCommand("dsh.ctrlIEdit", createCtrlIEditCommand({
        vscode,
        editorContext,
        coordinator: threadAttachmentCoordinator,
        formatFileAttachment,
        waitForResolvedView,
        ensureConnected: async () => {
          if (!currentServer) await scheduleConnect(context);
          return Boolean(currentServer);
        },
        loc,
        focusedComposerWebview,
      }))
    );
  }

  if (featureOk.has('ctrl-k')) {
    registered.push(
      vscode.commands.registerCommand("dsh.ctrlKEdit", createCtrlKEditCommand({
        vscode,
        editorContext,
        coordinator: threadAttachmentCoordinator,
        formatSelectionAttachment,
        waitForResolvedView,
        ensureConnected: async () => {
          if (!currentServer) await scheduleConnect(context);
          return Boolean(currentServer);
        },
        loc,
        focusedComposerWebview,
      }))
    );
  }

  if (featureOk.has('mcp-consume') && mcpManager) {
    registered.push(
      vscode.commands.registerCommand("dsh.mcp.refresh", () => {
        mcpManager.refresh();
        vscode.window.showInformationMessage(loc("MCP servers refreshed"));
      })
    );
    if (featureOk.has('tab-completion')) {
      registered.push(registerFimSetApiKeyCommand());
    }
    registered.push(
      vscode.commands.registerCommand("dsh.mcp.forgetConsent", async () => {
        // A3/U4: pick from the remembered consents instead of hand-typing
        // the server name — a typed name that did not match a stored one
        // made forget() a silent no-op, so re-invoking the tool never
        // re-asked for consent (the acceptance-found bug).
        const consented = mcpConsentGate ? mcpConsentGate.list() : [];
        if (consented.length === 0) {
          vscode.window.showInformationMessage(loc("No remembered MCP server consent"));
          return;
        }
        const picked = await vscode.window.showQuickPick(
          consented.map((name) => ({ label: name, name })),
          { placeHolder: loc("MCP server name to forget") }
        );
        if (picked && picked.name) {
          mcpConsentGate?.forget(picked.name);
          mcpManager.refresh();
          vscode.window.showInformationMessage(loc("MCP server consent forgotten: {name}", { name: picked.name }));
        }
      })
    );
  } else if (featureOk.has('tab-completion')) {
    registered.push(registerFimSetApiKeyCommand());
  }

  context.subscriptions.push(...registered);
}

async function activateWithDependencies(context, dependencies = {}) {
  vscode = createVscodeFacade(dependencies.vscode || require("vscode"));
  hostContext = createWorkspaceContext(vscode, context);
  injectedDependencies = dependencies || {};

  // C1 watchdog + OutputChannel「DSH」state. Reset on every activation so a
  // re-activation (tests / Reload in-process) never leaks a stale heartbeat
  // timer, owner identity or channel.
  stopHeartbeat();
  ownerWindowId = null;
  runtimeEnvironment = null;
  heartbeatFilePath = null;
  ownerStartTs = null;
  outputChannel = null;
  outputChannel = typeof vscode.window.createOutputChannel === 'function'
    ? vscode.window.createOutputChannel('DSH')
    : null;
  if (outputChannel) context.subscriptions.push(outputChannel); // §3 degradation chain last link
  ownerWindowId = deriveWindowId(vscode);
  heartbeatFilePath = heartbeatPathFor(context, ownerWindowId);
  startHeartbeat();
  // Shared-instance mode: classify this extension host's OS environment once
  // per activation (Windows window vs Remote-WSL window). Every connect pass
  // resolves its effective endpoint from this value.
  runtimeEnvironment = detectRuntimeEnvironment();

  // C1 activation scan (early, before L0): sweep registry entries left by
  // dead owner Windows. Never kills a live owner's child; a sweep failure
  // must never block activation.
  try {
    await sweepOrphansBeforeL0();
  } catch (err) {
    console.error('dsh-vs-sidebar: owner-marked orphan sweep failed:', err && err.message ? err.message : err);
  }

  // Display-only host capability matrix. This warning is intentionally not a
  // behavior gate: the extension keeps its engines floor and does not use
  // these booleans to enable/disable any API path.
  const hostCapabilities = deriveVscodeCapabilities(vscode.version);
  if (typeof vscode.version === 'string' && vscode.version.length > 0) {
    const missing = [];
    if (!hostCapabilities.chatParticipant) missing.push('chatParticipant');
    if (!hostCapabilities.lmProvider) missing.push('lmProvider');
    if (!hostCapabilities.mcpServerDefinitions) missing.push('mcpServerDefinitions');
    if (missing.length > 0) {
      console.warn(
        `dsh-vs-sidebar: VS Code ${vscode.version} does not expose optional DSH integration APIs (${missing.join(', ')}); upgrade to VS Code 1.105+ for the full capability set.`
      );
    }
  }

  const services = {};
  services.vscode = vscode;
  featureFailures = [];
  selfHealEvents = [];
  exportsFaceInstance = null;
  cleanMode = false;
  cleanPatchPath = null;
  pendingCleanRestart = false;
  // Re-activation in the same process (tests, F5 reload) must not inherit a
  // lost-page flag from the previous session.
  connectionLost = false;

  registry = null;
  try {
    registry = createFeatureRegistry({
      getFeatureSetting: (id) => {
        try {
          return vscode.workspace.getConfiguration('dsh').get('features.' + id);
        } catch (_) {
          return undefined; // an inert workspace config falls back to defaultEnabled
        }
      },
      onFeatureFailure: (record) => {
        const label = (FEATURE_CATALOG.find((feature) => feature.id === record.id) || {}).label || record.id;
        vscode.window.showWarningMessage(loc("Feature {label} failed: {error}", {
          label,
          error: record.error,
        }));
        appendDiagnostic(`[feature] ${loc("Feature {label} failed: {error}", {
          label,
          error: record.error,
        })}`);
      },
    });
    for (const feature of FEATURE_CATALOG) {
      registry.register(feature);
    }
    const setupResults = await registry.setupAll({ context, services });
    featureFailures = Array.isArray(registry.failures) ? registry.failures.slice() : [];
    const featureOk = new Set(setupResults.filter((record) => record.status === 'ok').map((record) => record.id));
    registerFeatureCommands(context, featureOk);
  } catch (err) {
    // The registry isolates per-feature failures; this catch is only for
    // assembly-level bugs. The extension must never throw out of activate.
    console.error('dsh-vs-sidebar: feature assembly failed:', err);
    featureFailures = Array.isArray(registry?.failures) ? registry.failures.slice() : featureFailures;
  }

  // E-asm-1: the activate() return face exists even when dsh.features.exports
  // is off (the face methods then throw DSH_EXPORT_DISABLED at call time).
  // setupExports already built it when the feature is enabled.
  if (!exportsFaceInstance) {
    try {
      exportsFaceInstance = buildExportsFace(context);
    } catch (err) {
      console.error('dsh-vs-sidebar: exports face assembly failed:', err);
      exportsFaceInstance = null;
    }
  }
  services.exportsFace = exportsFaceInstance || undefined;

  // autoStart at VS Code startup: activate even when the sidebar view is never
  // opened. connectNow() is null-safe — no WebviewView resolved yet is fine, the
  // server is still ensured and the view (resolved later) shows it via a fresh
  // queued ensure. Default autoStart gives this extension host its own child;
  // reuse is available only when autoStart is explicitly disabled.
  lastConfig = hostContext.config();
  if (lastConfig.autoStart) {
    setImmediate(() => {
      scheduleConnect(context).catch(() => {});
    });
  }

  // C2 post-install onboarding command — registered outside the feature
  // subscription batches: it must be available even when a feature setup
  // failed, and the QuickPick/InputBox wizard self-manages (contract: no new
  // context.subscriptions entry).
  vscode.commands.registerCommand("dsh.onboarding", () =>
    runOnboardingWizard({ context, workspace: createOnboardingWorkspace(vscode, loc, context) })
  );

  // R16 multi-instance: demand-driven editor-area panels, each with its own
  // DSH child. Registered outside the feature batches like onboarding (no
  // activation-time subscription; panels and their managers are per-instance).
  vscode.commands.registerCommand("dsh.newInstance", () => {
    openInstancePanel().catch((error) => {
      vscode.window.showErrorMessage(loc("New DSH instance failed: {message}", {
        message: error && error.message ? error.message : String(error),
      }));
    });
  });

  // C2 first-activation prompt: after L0 setup completed successfully, ask once
  // (globalState gate) whether to run the wizard. Deliberately not awaited —
  // the wizard must never block activation (contract: dangling promise).
  maybeOnboard({
    vscode,
    context,
    loc,
    workspace: createOnboardingWorkspace(vscode, loc, context),
  }).catch((error) => {
    console.error("dsh-vs-sidebar: onboarding prompt failed:", error);
  });
}

async function activate(context, dependencies) {
  await activateWithDependencies(context, dependencies);
  return exportsFaceInstance;
}

async function deactivate() {
  // R16 (shared-server architecture): panels ride the main child; dispose
  // their webviews only — the registry teardown stops the one shared process.
  for (const inst of instancePanels.values()) {
    inst.panel?.dispose?.();
  }
  instancePanels.clear();
  // On VS Code exit, stop only an owned process — and honor the close policy:
  // `never` intentionally leaves even an owned process running for explicit
  // user-managed operation. Other policies stop our child.
  lifecycle?.stopAccepting?.();
  runtimeAbort?.abort?.(); // cancel only in-flight provisioning; never touches a ready owned child
  viewGeneration += 1;
  // Shared-instance bookkeeping: drop this window's attacher record first so
  // our own exit never counts as a live adopter of someone else's instance.
  try {
    ServerManager.removeAdopterFromRegistry(hostContext.registryFilePath(), {
      vscodePid: process.pid,
      windowId: ownerWindowId,
    });
  } catch { /* best-effort bookkeeping */ }
  try {
    if (!manager) return undefined;
    if (normalizeClosePolicy(hostContext.config().closePolicy) === CLOSE_POLICIES.NEVER) {
      await lifecycle.wait();
      return undefined;
    }

    // Prevent probe/port-scan work from spawning after shutdown begins. If a
    // child already exists, stopping it also makes an in-flight health wait
    // settle promptly instead of delaying deactivation for the full timeout.
    // Shared-instance exception: when other windows adopted our child, leave
    // it running for them — the activation sweep reclaims it once the owner
    // AND every attacher extension host is gone.
    manager.cancelPending();
    if (manager.hasOwnedChild()) {
      if (await ownedChildKeptForAdopters()) {
        appendDiagnostic(loc("Shared DSH instance left running: other window(s) still attached."));
      } else {
        await manager.stop();
      }
    }
    await lifecycle.wait();
    if (manager.hasOwnedChild()) {
      if (!(await ownedChildKeptForAdopters())) {
        await manager.stop();
      }
    }
    return undefined;
  } finally {
    // R25: feature teardowns run in reverse setup order; per-teardown
    // failures are contained inside the registry (dispose never throws).
    if (registry) {
      try {
        await registry.dispose();
      } catch (err) {
        console.error('dsh-vs-sidebar: feature registry dispose failed:', err);
      }
    }
    currentView = null;
    currentServer = null;
    connectionLost = false;
    cancelActiveEditorPush();
    activeEditorPushBlockedFor = null;
    lastActiveEditorPushedSignature = null;
    lastActiveEditorSnapshot = null;
    // A shared instance may intentionally outlive this window; the watchdog
    // must not keep probing (and emitting status) after the extension is gone.
    try {
      manager?.clearHealthWatch?.();
    } catch (_) { /* best-effort teardown */ }
    resetEmbeddedServerUrls();
    currentSessionId = null;
    mcpBridgeChangeSubscription = null;
    // C2.5: stop the edit-event projection subscription (if any).
    try {
      editEventProjector?.dispose?.();
    } catch (_) {
      /* projection teardown is best-effort */
    }
    editEventProjector = null;
    currentDshTheme = null;
    boundCwd = null;
    exportsFaceInstance = null;
    stopHeartbeat();
    outputChannel = null;
  }
}

module.exports = { activate, deactivate, activateWithDependencies, isRetryableStartupError, themeFromColorThemeKind, openInstancePanel, focusedComposerWebview, FEATURE_CATALOG, callExportJournal, readMcpSources };
