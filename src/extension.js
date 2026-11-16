"use strict";
/**
 * DeepSeek Harness Sidebar — VS Code extension entry point.
 *
 * Wiring layer only:
 *  - reads the dsh.* configuration (host/port/autoStart/closePolicy/runtime)
 *  - resolves the locally installed DSH runtime (exact target 0.2.2-rc.1)
 *    before every autoStart, then ensures one window-owned local DSH web
 *    server exists (or, when autoStart is disabled, reuses a user-managed
 *    configured endpoint)
 *  - renders the DSH web UI inside the auxiliary-bar webview via an iframe
 *  - provides the openInBrowser / restartServer / stopServer / focusSidebar
 *    commands plus the IDE feature surface (add-to-thread, editor links,
 *    Ctrl+K / Ctrl+I inline edit, changes review)
 *  - honors a configurable close policy (onVscodeExit / onViewClose / never)
 *    and a single serialized reconciler for config/workspace changes
 *
 * Zero npm dependencies. CommonJS.
 */
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const {
  ServerManager,
  CLOSE_POLICIES,
  killProcessTree,
  normalizeClosePolicy,
  shouldStopOnViewClose,
  reconcileConfigChange,
} = require("./serverManager");
const { resolveLocalDshRuntime } = require("./localRuntimeResolver");
const { normalizeLaunchMethod, resolveCommandRuntime } = require("./launchMethodResolver");
const { discoverDshWebPorts: defaultDiscoverDshWebPorts } = require("./processDiscovery");
const { isRetryableStartupError, renderStartupError } = require("./startupErrors");
const { framePage, statusPage, safeHttpUrl } = require("./webviewHtml");
const {
  listSessions,
  createSession,
  rootSessionItems,
  showSessionQuickPick,
  sessionIdFromValue,
} = require("./sessionNavigation");
const { startTextDocumentBridge } = require("./textDocumentBridge");
const { VersionedBridgeServer } = require("./versionedBridgeServer");
const { DEFAULT_HOST, DEFAULT_PORT, VIEW_ID, CONTAINER_ID, HEARTBEAT_WRITE_MS, WATCHDOG_ENV } = require("./types");
const { createVscodeFacade } = require("./vscodeFacade");
const { createWebviewMessageHandler, DSH_THEME_CHANGED } = require("./webviewMessages");
const {
  handleInteractionRequest,
  parseInteractionRequest,
} = require('./interactionBridge');
const { installDshIntegration } = require('./dshIntegration');
const { ensureHmrDisabled } = require('./hmrGuard');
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
const { createWorkspaceContext, resolveDefaultPort } = require("./workspaceContext");
const { createWebEmbedProxy, needsEmbedProxy } = require("./webEmbedProxy");
const { createEditorContext } = require("./editorContext");
const { createChangeTracker, normalizeToolEditPath } = require("./changeTracker");
const { createEditEventProjector } = require("./editEventProjector");
const { createChangeWatcher } = require("./changeWatcher");
const { createChangeTree } = require("./changeTree");
const { writeCleanOverlay, writeEmbedOverlay } = require("./embedOverlay");
const { ensureProfileScaffold, deriveRuntimeProfileName } = require("./profileScaffold");
const { createRuntimeIdentityFromResolved, identityToResolvedRuntime } = require('./runtime/identity');
const { createRuntimeSupervisor } = require('./runtime/supervisor');
const { createDshRuntimeClient } = require('./runtime/client');
const { createSessionFeedHub } = require('./session/feedHub');
const { createSessionCoordinator } = require('./session/coordinator');
const { createBrowserSessionProxy } = require('./session/browserProxy');
const { validateSessionMessage, createPortError } = require('./protocol/runtime');
const { runtimeDescriptor, SUPPORTED_VERSIONS } = require('./runtime/compatibility');
const {
  HOME_MODES,
  bindRuntimeHome,
  migrateLegacyHomeMode,
  resolveDshHome,
} = require('./dshHome');
const { LifecycleQueue } = require("./lifecycle");
const { StartupGate } = require("./startupGate");
const { createFeatureRegistry } = require("./featureRegistry");

// Startup/connect retry semantics are centralized in src/startupErrors.js:
// classified codes decide Retry enablement, unknown codes stay retryable.

let vscode = null; // injected during activation; avoids loading vscode in node:test
let hostContext = null; // workspace/config facade bound during activation
let manager = null; // ServerManager instance (created in activate)
let currentServer = null; // RunningServer | null
let currentExternalUrl = null; // client-reachable URL (forwarded in remote workspaces)
let currentBrowserUrl = null; // child launch URL for open-in-browser (proxy URL never leaves the window)
let embedProxy = null; // loopback forwarder for authenticated children (SameSite wall in webviews)
let currentSessionId = null; // DSH session id to pass to the iframe (dsh_session)
let currentDshTheme = null; // active VS Code theme ('dark'|'light') for dsh_theme / dshThemeChanged
let currentView = null; // vscode.WebviewView | null
let statusBar = null; // vscode.StatusBarItem | null
let boundCwd = null; // workspace root the current server is bound to (null = none)
let lastConfig = null; // last config snapshot used for change detection (reconciler)
let lifecycle = null; // the one queue for every lifecycle transition
let startupGate = new StartupGate();
let viewGeneration = 0; // invalidates delayed connects for disposed/replaced views

/**
 * C2.5 anchor: every currentSessionId transition re-points the edit-event
 * projector at the now-current session (or stops following on null).
 * Best-effort only — a projector failure must never disturb session flow.
 */
function followEditProjection(sessionId) {
  try {
    if (browserOnly) { editEventProjector?.unfollow(); return; }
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
 * iframe — re-point the changes tree and the edit projector at the
 * now-current session.
 */
function handleSessionChangedFromWeb(sessionId) {
  const next = sessionIdFromValue(sessionId);
  if (!next || next === currentSessionId) return;
  currentSessionId = next;
  try { changeTree?.setActiveSession?.(currentSessionId); } catch { /* advisory */ }
  followEditProjection(next);
}

let textDocumentBridge = null; // per-window authenticated DSH -> vscode.window bridge
let versionedBridge = null; // per-window versioned JSON-RPC bridge
let editorContext = null; // per-window approved editor attachments backing vscode/editor methods
let changeTracker = null; // R14S1 journal for applied changes (created in L0, no UI)
let changeWatcher = null; // C1 L3 FileSystemWatcher fallback for source:'external' changes
let editEventProjector = null; // C2.5 projects edit/write tool calls from the session event stream into the journal
let changeTree = null; // R14S1 TreeView/command surface (created in L2 changes-review)
let embedPatchPath = null; // generated --patch overlay applied to extension-owned DSH children
let runtimeStorageRoot = null; // managed runtime storage under VS Code global storage
let activeGlobalStorageUri = null; // F5 may redirect extension-owned state away from the installed extension
let activeDefaultPort = null; // F5 may pin a dedicated default port (DSH_VSCODE_PORT) away from the installed one
let activeDshHome = null; // effective shared/isolated DSH user-data home
let activeDshHomeInfo = null; // effective mode/path/source for diagnostics
let ensureRuntime = null; // resolves/verifies the locally installed managed runtime
let discoverRunningDshWebPorts = null; // process-scan fallback for silent ports (injectable)
let runtimeAbort = new AbortController(); // cancels in-flight runtime resolution on deactivate
let threadAttachmentCoordinator = null; // owning-window request/ack bridge into the DSH composer
let injectedDependencies = {}; // activation seams shared with the feature setups (deps stays { context, services })
let registry = null; // R25 feature registry (created in activateWithDependencies)
let featureFailures = []; // R25 [{ id, error, at }] surfaced through the OutputChannel
const instancePanels = new Map(); // R16: instanceId -> { panel, server } (shared child, per-panel session)
let instanceSeq = 0; // R16: monotonically increasing instance counter
let lastFocusedInstanceId = null; // R16: most recently focused DSH surface (null = sidebar)
let interactionHandlers = []; // webview interaction routers registered by L1/L2 features
let cleanMode = false; // D1 clean-restart mode: spawns with vscode-clean.overlay.yml
let cleanPatchPath = null; // absolute clean overlay currently in effect
let pendingCleanRestart = false; // status-page Retry maps to Restart-Clean on HEALTH_TIMEOUT/SPAWN_EXITED_EARLY
let selfHealEvents = []; // records successful patch-drop self-heal retries here
// C1 watchdog / diagnostics:
let outputChannel = null; // vscode.window.createOutputChannel("DSH"); last link of the degradation chain
let ownerWindowId = null; // stable window identity (vscode.env.windowId or derived)
let heartbeatFilePath = null; // per-window heartbeat path injected via DSH_VSCODE_HEARTBEAT_PATH
let heartbeatTimer = null; // 10s heartbeat writer
let ownerStartTs = null; // extension-host process start timestamp (PID-reuse guard)
let targetSelected = false;
let browserOnly = false;
let targetSupervisor = null;
let targetLease = null;
let targetRunningServer = null;
let targetFeedHub = null;
let targetCoordinator = null;
let targetWorkspace = null;
const targetSurfaces = new Map(); // webview -> shell-owned identity + host proxy
let targetSurfaceEpoch = 0;

function targetOperation(signal) {
  return { requestId: crypto.randomUUID(), signal: signal || runtimeAbort.signal };
}

function runtimeApiProvider() {
  if (browserOnly) throw createPortError('CAPABILITY_UNAVAILABLE', 'The external runtime has no verified integration handshake');
  if (targetSelected && !targetLease) throw createPortError('NOT_READY', 'DSH integration is not ready');
  return targetLease?.api || null;
}

function releaseTargetSurface(webview) {
  const entry = targetSurfaces.get(webview);
  if (!entry) return;
  targetSurfaces.delete(webview);
  entry.unobserve?.();
  entry.unregister?.();
  entry.listeners?.clear();
}

function targetFrameOptions(webview, surfaceId) {
  if (!targetLease || !webview) return {};
  releaseTargetSurface(webview);
  const surfaceIdentity = { surfaceId, surfaceEpoch: ++targetSurfaceEpoch };
  targetSurfaces.set(webview, { ...surfaceIdentity, minimumEpoch: surfaceIdentity.surfaceEpoch,
    instanceId: targetLease.instanceId, listeners: new Set() });
  return { runtimeVersion: targetLease.identity.runtimeVersion, surfaceIdentity };
}

function handleTargetSessionMessage(message, webview) {
  const entry = targetSurfaces.get(webview);
  if (!entry || !targetLease || entry.instanceId !== targetLease.instanceId
    || message.surfaceId !== entry.surfaceId) return;
  if (message.type === 'hello-init') {
    if (!validateSessionMessage(message) || message.surfaceEpoch < entry.minimumEpoch
      || (entry.proxy && message.surfaceEpoch <= entry.surfaceEpoch)) return;
    entry.unobserve?.(); entry.unregister?.(); entry.listeners.clear();
    entry.surfaceEpoch = message.surfaceEpoch;
    targetSurfaceEpoch = Math.max(targetSurfaceEpoch, message.surfaceEpoch);
    entry.proxy = createBrowserSessionProxy({ surfaceIdentity: message,
      expectedIdentity: { runtimeVersion: targetLease.identity.runtimeVersion, adapterId: targetLease.identity.adapterId },
      postMessage: (value) => webview.postMessage(value),
      subscribeMessages: (listener) => { entry.listeners.add(listener); return () => entry.listeners.delete(listener); } });
    entry.unregister = targetCoordinator.registerSurface({ surfaceId: entry.surfaceId, surfaceEpoch: entry.surfaceEpoch,
      lease: targetLease, browser: entry.proxy });
    entry.unobserve = entry.proxy.observeTarget((target) => {
      if (entry.surfaceId !== 'sidebar') {
        const instance = instancePanels.get(Number(entry.surfaceId.replace('panel-', '')));
        if (instance && target.state === 'known') instance.sessionId = target.sessionId;
        return;
      }
      currentSessionId = target.state === 'known' ? target.sessionId : null;
      changeTree?.setActiveSession?.(currentSessionId);
      followEditProjection(currentSessionId);
    });
    if (boundCwd) targetCoordinator.bindWorkspace(entry.surfaceId, boundCwd, targetOperation()).catch((error) => {
      appendDiagnostic(`[session] workspace binding: ${error.code || 'INTERNAL'}`);
    });
    return;
  }
  if (message.surfaceEpoch !== entry.surfaceEpoch) return;
  // The proxy validates response values using their outstanding method; do not
  // validate successful results without that method-specific context here.
  for (const listener of entry.listeners) listener(message);
}

async function insertTargetAttachment(prepare) {
  let webview = focusedComposerWebview();
  if (!webview) {
    await vscode.commands.executeCommand('workbench.view.extension.' + CONTAINER_ID);
    await vscode.commands.executeCommand(VIEW_ID + '.focus');
    webview = (await waitForResolvedView())?.webview;
  }
  const entry = targetSurfaces.get(webview);
  if (!entry?.proxy || !targetCoordinator) throw createPortError('NOT_READY', 'The DSH conversation is not ready');
  return targetCoordinator.insertAttachment(entry.surfaceId, prepare, targetOperation());
}

async function releaseTargetSessionServices() {
  editEventProjector?.unfollow();
  for (const webview of Array.from(targetSurfaces.keys())) releaseTargetSurface(webview);
  await targetCoordinator?.dispose();
  await targetFeedHub?.dispose();
  targetCoordinator = null; targetFeedHub = null; targetWorkspace = null;
  targetLease = null; targetRunningServer = null;
}

function installTargetSessionServices(lease) {
  targetLease = lease;
  targetFeedHub = createSessionFeedHub({
    createRequestId: () => crypto.randomUUID(),
    openFeed: (key, op) => {
      if (!targetLease || key.instanceId !== targetLease.instanceId) throw createPortError('NOT_READY', 'Runtime instance changed');
      return targetLease.api.openFeed(key.sessionId, op);
    },
  });
  targetCoordinator = createSessionCoordinator({ createRequestId: () => crypto.randomUUID(),
    logger: (event) => appendDiagnostic(`[session] ${event.code}`) });
}

async function navigateSidebarSession(context, sessionId) {
  if (targetSelected) {
    await vscode.commands.executeCommand('workbench.view.extension.' + CONTAINER_ID);
    await vscode.commands.executeCommand(VIEW_ID + '.focus');
    const deadline = Date.now() + 5000;
    let entry;
    while (targetLease && Date.now() < deadline) {
      entry = currentView && targetSurfaces.get(currentView.webview);
      if (entry?.proxy) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!entry?.proxy || !targetCoordinator) throw createPortError('NOT_READY', 'The DSH conversation is not ready');
    if (!boundCwd) throw createPortError('NOT_READY', 'Open a workspace before navigating');
    await targetCoordinator.bindWorkspace(entry.surfaceId, boundCwd, targetOperation());
    await targetCoordinator.navigate(entry.surfaceId, sessionId, targetOperation());
    return;
  }
  currentSessionId = sessionId;
  followEditProjection(currentSessionId);
  renderFrame(context);
}

function storageUriFor(context) {
  return activeGlobalStorageUri || context.globalStorageUri;
}

function resolveActiveGlobalStorageUri(context, env = process.env) {
  const configured = String(env.DSH_VSCODE_STORAGE_ROOT || '').trim();
  if (!configured) return context.globalStorageUri;
  if (!path.isAbsolute(configured) || configured.includes('\0')) {
    throw new Error('DSH_VSCODE_STORAGE_ROOT must be an absolute path without NUL');
  }
  return vscode.Uri.file(path.resolve(configured));
}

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
  createSessionFn = createSession,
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
    sessionId = await createSessionFn(baseUrl, { cwd: boundCwd, runtimeApi: runtimeApiProvider() });
  } catch (error) {
    panel.dispose();
    throw error;
  }
  // Panels share the sidebar's child and its embed proxy; the direct URL is
  // the fallback for tokenless/reused servers and before the first bind.
  const sessionValue = sessionIdFromValue(sessionId);
  const instance = { panel, server, sessionId: sessionValue, disposed: false, paint: null };
  const paint = async (nextServer = currentServer || instance.server) => {
    if (instance.disposed || !nextServer) return;
    instance.server = nextServer;
    const externalUrl = nextServer === currentServer && currentExternalUrl
      ? currentExternalUrl : await externalize(nextServer.url);
    if (instance.disposed) return;
    panel.webview.html = framePage({
      ...targetFrameOptions(panel.webview, `panel-${id}`),
      url: externalUrl,
      browserUrl: safeHttpUrl(nextServer.url),
      lang: facade.env.language,
      failText: loc("Failed to load: DSH service unreachable"),
      openBrowserLabel: loc("Open in browser"),
      retryLabel: loc("Retry"),
      sessionId: instance.sessionId,
      theme: currentDshTheme,
    });
  };
  instance.paint = paint;
  await paint(server);
  panel.webview.onDidReceiveMessage(createWebviewMessageHandler({
    openBrowser: () => {
      const candidate = safeHttpUrl(instance.server.url);
      if (candidate && candidate !== "about:blank") {
        facade.env.openExternal(vscode.Uri.parse(candidate));
      }
    },
    retry: () => paint().catch((error) => appendDiagnostic(`[instance] repaint: ${error.code || 'INTERNAL'}`)),
    interaction: (message) => {
      handleWebviewInteraction(message, panel.webview);
    },
    threadResult: (message) => threadAttachmentCoordinator?.handleResult(message),
    sessionBridge: (message) => handleTargetSessionMessage(message, panel.webview),
    sessionChanged: (sessionId) => { if (!targetSelected) handleSessionChangedFromWeb(sessionId); },
    handshakeError: (message) => {
      const detail = message && message.error ? message.error : loc("Webview bridge version mismatch");
      setStatusBar("$(error) " + loc("Webview bridge version mismatch"), detail);
    },
  }));
  panel.onDidChangeViewState((event) => {
    if (event.webviewPanel.active) lastFocusedInstanceId = id;
  });
  panel.onDidDispose(() => {
    instance.disposed = true;
    releaseTargetSurface(panel.webview);
    instancePanels.delete(id);
    if (lastFocusedInstanceId === id) lastFocusedInstanceId = null;
    // The shared child keeps serving the sidebar; nothing to stop here.
    appendDiagnostic("[instance] " + title + " closed (session " + (sessionValue || "none") + " released)");
  });
  instancePanels.set(id, instance);
  lastFocusedInstanceId = id;
}

function prepareDshHome(config, context, { effectiveProfile = config.profile, donorProfileName, home } = {}) {
  const resolved = resolveDshHome({
    mode: config.homeMode,
    configuredPath: config.homePath,
    globalStoragePath: storageUriFor(context).fsPath,
  });
  activeDshHome = home || resolved.path;
  const integration = installDshIntegration(
    activeDshHome,
    context.extensionPath || path.resolve(__dirname, '..'),
    { profileName: effectiveProfile }
  );
  if (integration.versionChanged || (Array.isArray(integration.foreignRemoved) && integration.foreignRemoved.length > 0)) {
    // Multi-version coexistence: another extension version (installed release
    // or a different dev build) owned the shared package directory. The sync
    // swept its foreign files; surface that because a mixed byte set was the
    // root cause of the 2026-09-04 tool-channel outage.
    appendDiagnostic(`[integration] package directory re-owned by this extension version; swept ${integration.foreignRemoved.length} foreign file(s)`);
  }
  try {
    const scaffold = ensureProfileScaffold({ dshHome: activeDshHome, profileName: effectiveProfile, donorProfileName });
    if (scaffold.created.length > 0) {
      appendDiagnostic(`[profile] scaffolded "${config.profile}" (${scaffold.created.join(', ')})`);
    }
  } catch (scaffoldError) {
    // Non-fatal: a missing profile surfaces at spawn with dsh's own
    // "profile does not exist" error naming the profile.
    console.error('dsh-vs-sidebar: profile scaffold failed:', scaffoldError && scaffoldError.message ? scaffoldError.message : scaffoldError);
  }
  const info = {
    ...resolved, path: activeDshHome, effectiveProfile,
    integrationNodeModulesPath: integration.nodeModulesPath,
  };
  activeDshHomeInfo = info;
  embedPatchPath = writeEmbedOverlay(activeDshHome);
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
  } catch { /* non-fatal: a clean-mode mismatch only affects spawn flags */ }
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
// C1 watchdog + OutputChannel (contract §3/§6 + D6 quad).
// ---------------------------------------------------------------------------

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
  return path.join(storageUriFor(context).fsPath, 'heartbeat', `dsh-${windowId}.json`);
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
 * Last link of the degradation chain: append one diagnostic line to the
 * `DSH` OutputChannel. Null-safe — the channel may be absent in tests or on a
 * host without the API, and diagnostics must never throw.
 *
 * Variadic with real serialization: errors render their stack, objects render
 * as JSON, strings join with a single space.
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

function setStatusBar(text, tooltip) {
  if (!statusBar) {
    // The indicator is normally created by the L1 statusbar-basic feature.
    // When that feature is disabled or failed, L0 still surfaces its state
    // through a fallback item so the $(error) lifeline always has a seat.
    statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  }
  // The indicator is a button, not a label — clicking toggles the
  // DSH sidebar; the tooltip lists the other lifeline commands.
  statusBar.command = 'dsh.focusSidebar';
  statusBar.text = text;
  statusBar.tooltip = (tooltip || text)
    + "\n\n" + loc("Click to open the DSH sidebar")
    + "\n" + loc("More: Restart / Stop DSH Server, New DSH Instance (Ctrl+Alt+N)");
  statusBar.show();
}

/** Push an HTML page into the sidebar webview, if one is open. */
function render(page, { preserveSurface = false } = {}) {
  if (currentView) {
    if (!preserveSurface) releaseTargetSurface(currentView.webview);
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
  try { changeTree?.setActiveSession?.(currentSessionId); } catch { /* advisory */ }
  if (targetLease && currentView && targetSurfaces.has(currentView.webview)) return;
  render(framePage({
    ...targetFrameOptions(currentView?.webview, 'sidebar'),
    url: currentExternalUrl,
    browserUrl: currentBrowserUrl || currentExternalUrl,
    lang: vscode.env.language,
    failText: loc("Failed to load: DSH service unreachable"),
    openBrowserLabel: loc("Open in browser"),
    retryLabel: loc("Retry"),
    sessionId: currentSessionId,
    theme: currentDshTheme,
  }), { preserveSurface: true });
}

/**
 * Stop the manager-owned child, if any, so a reused external instance is
 * NEVER killed — mirroring the exact rule the
 * `dsh.stopServer` command and the close policy rely on. Safe no-op when there
 * is nothing owned.
 * @returns {Promise<boolean>} true when an owned server was stopped.
 */
async function stopOwnedServer() {
  if (!manager || !manager.hasOwnedChild()) return false;
  if (targetSelected) {
    await releaseTargetSessionServices();
    await targetSupervisor.stop(targetOperation());
  } else await manager.stop();
  return true;
}

/**
 * Bind the sidebar to one ready RunningServer handle: record it, optionally
 * auto-bind an owned instance to the current workspace session, externalize
 * its URL for the webview and update the status bar / iframe.
 */
async function bindServer(context, server, cwd) {
  browserOnly = !server.owned && !targetLease;
  if (targetLease && currentServer === server && currentExternalUrl && currentView
    && targetSurfaces.has(currentView.webview)) {
    if (!hostContext.sameRoot(cwd, boundCwd)) await rebindToWorkspace(context);
    return;
  }
  currentServer = server;
  boundCwd = cwd;
  const url = await externalize(server.url);
  currentExternalUrl = url;
  currentBrowserUrl = url;
  // Authenticated children cannot hold their SameSite=Strict cookie inside a
  // webview iframe; serve the embedded UI through a loopback forwarder that
  // carries the cookie host-side. Direct URL stays the fallback everywhere.
  if (needsEmbedProxy(server)) {
    try {
      if (embedProxy) embedProxy.close();
      embedProxy = createWebEmbedProxy({ log: (message) => appendDiagnostic(`[embed] ${message}`) });
      const proxyUrl = await embedProxy.start(server.url);
      currentExternalUrl = await externalize(proxyUrl);
      appendDiagnostic(`[embed] iframe served via loopback proxy ${proxyUrl} -> ${new URL(server.url).origin}`);
    } catch (error) {
      embedProxy = null;
      appendDiagnostic(`[embed] proxy unavailable (${error && error.message}); iframe uses the direct URL`);
    }
  }
  // Surviving panels share the newly bound server/proxy and receive fresh
  // surface epochs. Their observed session is preserved across restarts.
  for (const instance of instancePanels.values()) await instance.paint(server);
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

  if (browserOnly || (targetSelected && !targetLease)) {
    currentSessionId = null;
    followEditProjection(null);
    renderFrame(context);
    return;
  }
  if (targetLease) {
    targetWorkspace = cwd ? await targetLease.api.ensureWorkspace(cwd, targetOperation()) : null;
    renderFrame(context);
    return;
  }
  renderFrame(context);
}

function connectNow(context, options) {
  return startupGate.run(() => connectAttempt(context), options);
}

async function connectAttempt(context) {
  try {
    // The Restart-Clean entry only applies to the next failed startup.
    pendingCleanRestart = false;

    const cfg = hostContext.config();
    activeDshHomeInfo = resolveDshHome({ mode: cfg.homeMode, configuredPath: cfg.homePath,
      globalStoragePath: storageUriFor(context).fsPath });
    activeDshHome = activeDshHomeInfo.path;
    if (typeof manager.setExtraArgs === 'function') {
      try {
        manager.setExtraArgs(cfg.extraArgs);
      } catch (argsError) {
        appendDiagnostic(`[config] invalid dsh.extraArgs ignored: ${argsError.message}`);
        manager.setExtraArgs([]);
      }
    }
    const cwd = hostContext.workspaceCwd();
    const preserveLiveTarget = Boolean(targetLease && currentView
      && targetSurfaces.has(currentView.webview) && manager.hasOwnedChild());
    setStatusBar("$(radio-tower) " + loc("DSH: connecting…"));
    if (!preserveLiveTarget) render(statusPage({ title: loc("Connecting to DeepSeek Harness…"), detail: "", lang: vscode.env.language }));

    let server = null;
    // autoStart uses the locally installed official DSH package. The launch
    // runs with the independently selected shared/isolated home and the
    // configured dsh.profile. One exception: when no local runtime can be
    // resolved but a DSH instance is already serving the configured endpoint,
    // adopt that instance as a reused external server instead of stranding the
    // sidebar.
    if (cfg.autoStart) {
      if (!preserveLiveTarget) render(statusPage({
        title: loc("Connecting to DeepSeek Harness…"),
        detail: loc("Resolving official DSH runtime…"),
        lang: vscode.env.language,
      }));
      // dsh.launch.method selects how DSH is launched: 'auto' resolves the
      // installed official package and falls back to the dsh CLI from PATH
      // (dsh.launch.command) when no local package can be resolved — the
      // fallback keeps GUI-launched VS Code working on exotic Windows setups
      // (pnpm/yarn/scoop/custom npm prefixes) where static layout probing may
      // still miss the install. 'command' runs the CLI directly.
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
              version: cfg.runtimeVersion,
              dshHome: activeDshHome,
              packageRoot: cfg.localPackageRoot,
              nodePath: cfg.localNodePath,
              executablePath: cfg.executablePath,
              signal: runtimeAbort.signal,
            });
          } catch (localError) {
            const fallbackEligible = launchMethod === 'auto'
              && !hasExplicitRuntimeConfig
              && localError
              && (localError.code === 'RUNTIME_NOT_INSTALLED' || localError.code === 'RUNTIME_NODE_MISSING');
            if (!fallbackEligible) throw localError;
            resolvedRuntime = await resolveCommandRuntime({
              command: cfg.launchCommand,
              dshHome: activeDshHome,
              profileName: cfg.profile,
            });
            if (!resolvedRuntime) throw localError;
            console.warn(
              'dsh-vs-sidebar: local runtime not found; falling back to the dsh command from PATH:',
              localError && localError.message ? localError.message : localError
            );
          }
        }
      } catch (runtimeError) {
        if (cfg.runtimeVersion || hasExplicitRuntimeConfig || launchMethod === 'command') throw runtimeError;
        let adopted = typeof manager.adoptRunningDsh === 'function'
          ? await manager.adoptRunningDsh(cfg.host, cfg.port).catch(() => null)
          : null;
        if (!adopted) {
          // Process-discovery fallback: the configured port is silent but a
          // `dsh web` may be running on a different port of this machine
          // (leftover instance, a port override in another window, a manual
          // terminal session). Scan process command lines, then probe each
          // discovered port before giving up.
          try {
            const ports = await discoverRunningDshWebPorts({ platform: process.platform });
            for (const port of ports) {
              if (port === cfg.port) continue;
              adopted = await manager.adoptRunningDsh(cfg.host, port);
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
        // Validate selection before deriving a profile or changing the live adapter identity.
        const descriptor = runtimeDescriptor(resolvedRuntime?.dshVersion);
        if (!descriptor) {
          const actualVersion = resolvedRuntime?.dshVersion || 'unknown';
          const detail = `Select an exact supported DSH version (${SUPPORTED_VERSIONS.join(', ')}); the resolved version is unverified (${actualVersion}). Configure dsh.local.packageRoot to a supported installation.`;
          appendDiagnostic(`[runtime] ${detail}`);
          throw createPortError('UNSUPPORTED_RUNTIME', detail);
        }
        if (cfg.runtimeVersion && cfg.runtimeVersion !== resolvedRuntime.dshVersion) {
          throw createPortError('UNSUPPORTED_RUNTIME', 'Resolved DSH version differs from dsh.runtime.version');
        }
        const effectiveProfile = deriveRuntimeProfileName(cfg.profile, resolvedRuntime.dshVersion);
        resolvedRuntime = bindRuntimeHome(resolvedRuntime, activeDshHome, effectiveProfile);
        appendDiagnostic(
          `[runtime] DSH ${resolvedRuntime.dshVersion || 'unknown'}; adapter=${descriptor.adapterId}; exact version selected`
        );
        const identity = await createRuntimeIdentityFromResolved(resolvedRuntime, {
          integrationVersion: require('../runtime-integration/dsh-vscode-integration/package.json').version,
          source: launchMethod === 'command' ? 'command' : 'local' });
        const previousInstance = targetLease?.instanceId;
        const lease = await targetSupervisor.ensure(identity, targetOperation());
        targetSelected = true;
        if (previousInstance !== lease.instanceId) {
          const running = targetRunningServer;
          await releaseTargetSessionServices();
          targetRunningServer = running;
          installTargetSessionServices(lease);
        }
        server = targetRunningServer;
      }
    }

    if (server === null) {
      server = await manager.ensureServer({
        host: cfg.host,
        port: cfg.port,
        autoStart: cfg.autoStart,
        cwd,
        registryFile: hostContext.registryFilePath(),
      });
    }
    await bindServer(context, server, cwd);
    return true;
  } catch (err) {
    currentServer = null;
    boundCwd = null;
    if (lifecycle.stopped) return;
    setStatusBar("$(error) " + loc("DSH: unavailable"));
    const cfg = hostContext.config();
    const url = "http://" + cfg.host + ":" + cfg.port;
    currentExternalUrl = safeHttpUrl(url) === "about:blank" ? null : await externalize(url);
    currentBrowserUrl = currentExternalUrl;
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
    } catch { /* never throw out of connect() */ }
    return false;
  }
}

/** Queue an ensure operation, optionally tied to one resolved view instance. */
function scheduleConnect(context, expectedViewGeneration = null, force = false) {
  return lifecycle.enqueueOnce(`connect:${viewGeneration}:${force}`, async () => {
    if (
      expectedViewGeneration !== null
      && (expectedViewGeneration !== viewGeneration || !currentView)
    ) {
      return;
    }
    await connectNow(context, { force });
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
  await stopOwnedServer();
  currentServer = null;
  currentExternalUrl = null;
  currentBrowserUrl = null;
  currentSessionId = null;
  followEditProjection(null);
  await connectNow(context, { force: true });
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
    overlayPath = writeCleanOverlay(activeDshHome, activeDshHomeInfo?.effectiveProfile || cfg.profile || "vscode");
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
 * Re-bind the sidebar to the current workspace root. Called whenever the
 * workspace changed — folders added/removed, or the active editor moved to
 * another folder in a multi-root workspace — so the embedded DSH instance
 * always matches the workspace the user is looking at.
 *
 * Reuses the current server and resolves a session for the new root. No-ops
 * when the root did not effectively change.
 */
async function rebindToWorkspace(context) {
  const cwd = hostContext.workspaceCwd();
  if (hostContext.sameRoot(cwd, boundCwd)) return; // no effective workspace change

  // Approved editor attachments are workspace-scoped; a root change must
  // never leak the previous workspace's content into the new DSH instance.
  editorContext?.clearAttachments();
  boundCwd = cwd;
  if (browserOnly || (targetSelected && !targetLease)) {
    currentSessionId = null;
    followEditProjection(null);
    return;
  }
  if (targetLease && currentServer && manager.hasOwnedChild()) {
    targetWorkspace = cwd ? await targetLease.api.ensureWorkspace(cwd, targetOperation()) : null;
    const entry = currentView && targetSurfaces.get(currentView.webview);
    if (entry?.proxy && cwd) await targetCoordinator.bindWorkspace(entry.surfaceId, cwd, targetOperation());
    return;
  }
  render(statusPage({
    title: loc("Connecting to DeepSeek Harness…"),
    detail: loc("Workspace changed — rebinding to the new workspace…"),
    lang: vscode.env.language,
  }));

  // Recovery path: if there is no server handle at all, or the owned child
  // process no longer exists, fall back to the full connect/ensure flow.
  if (!currentServer || (currentServer.owned && !manager.hasOwnedChild())) {
    currentServer = null;
    currentExternalUrl = null;
    currentBrowserUrl = null;
    currentSessionId = null;
    followEditProjection(null);
    await connectNow(context);
    return;
  }

  renderFrame(context);
}

/**
 * Coalesce workspace events while retaining one follow-up for changes that
 * arrive during a running rebind.
 */
function scheduleRebind(context) {
  return lifecycle.enqueueLatest("workspace rebind", () => rebindToWorkspace(context));
}

/**
 * React to a `dsh.*` configuration change (host / port / autoStart /
 * closePolicy / runtime resolution inputs).
 *
 * All reactions are funneled through one LifecycleQueue so burst setting
 * changes coalesce: a config change arriving during
 * an in-flight restart is queued behind it, never spawning parallel servers,
 * and the queued reconcile re-reads the LATEST config when it runs — so the
 * final state always matches the current settings.
 *
 * The decision of whether to restart is delegated to the pure, self-tested
 * `reconcileConfigChange()` in serverManager.js. A closePolicy-only change
 * does NOT restart (it only affects the dispose handler). Runtime resolution
 * changes restart an owned autoStart server so the new inputs take effect;
 * they never touch a reused external instance.
 */
function scheduleConfigReconcile(context) {
  return lifecycle.enqueueLatest("config reconcile", async () => {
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
        String(prev.runtimeVersion || '') !== String(next.runtimeVersion || '')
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
  { id: 'ctrl-i', label: 'Edit with DSH files (Ctrl+I, keybinding not bound)', layer: 'L2', defaultEnabled: false, core: false, setup: setupCtrlI },
];

async function setupCoreServer({ context, services }) {
  lifecycle = new LifecycleQueue();
  startupGate = new StartupGate();
  try {
    runtimeAbort?.abort?.();
  } catch {
    // ignore stale controller abort errors during repeated activation
  }
  runtimeAbort = new AbortController();
  runtimeStorageRoot = path.join(storageUriFor(context).fsPath, 'runtime');
  const initialConfig = hostContext.config();
  const initialSharedHome = resolveDshHome({
    mode: HOME_MODES.SHARED,
    configuredPath: initialConfig.homePath,
    globalStoragePath: storageUriFor(context).fsPath,
  }).path;
  const migration = await migrateLegacyHomeMode({
    vscode,
    context,
    sharedHome: initialSharedHome,
    isolatedHome: path.join(storageUriFor(context).fsPath, '.dsh'),
  });
  if (migration.changed) {
    vscode.window.showWarningMessage(loc(
      'DSH kept your existing isolated DSH home to protect its modules and sessions. Set dsh.home.mode to shared when you are ready to use the official shared DSH home.'
    ));
  }
  // Local runtime resolution seam: tests inject a fake; production always
  // resolves the locally installed official DSH package.
  ensureRuntime = injectedDependencies.ensureRuntime
    || ((options) => resolveLocalDshRuntime(options));
  // Process-discovery seam: tests inject a no-op so the fail-closed contract
  // is asserted without racing a real `ps`/`powershell` scan of this machine.
  discoverRunningDshWebPorts = injectedDependencies.discoverDshWebPorts
    || ((options) => defaultDiscoverDshWebPorts(options));
  // Do not sync an integration package before the exact runtime is selected.
  activeDshHomeInfo = resolveDshHome({ mode: initialConfig.homeMode, configuredPath: initialConfig.homePath,
    globalStoragePath: storageUriFor(context).fsPath });
  activeDshHome = activeDshHomeInfo.path;
  embedPatchPath = null;
  targetSelected = false;
  browserOnly = false;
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
    onStatus: (s) => {
      if (s.state === "lost") {
        // Post-ready health watchdog detected the service stopped answering
        // (killed from outside, sleep/resume, port hijack). Surface it so the
        // sidebar does not silently show a dead iframe; the user can Retry.
        setStatusBar("$(plug) " + loc("DSH: connection lost"));
        appendDiagnostic(`[watchdog] ${s.message ? loc(s.message, s.params) : 'DSH service lost'}`);
        render(statusPage({
          title: loc("DeepSeek Harness connection lost"),
          detail: loc("The DSH service stopped answering. Restart it with Retry."),
          showRetry: true,
          retryLabel: loc("Retry"),
          lang: vscode.env.language,
        }));
        return;
      }
      if (s.state === "selfheal") {
        // Successful patch-drop self-heal: transparent for the user, kept
        // for the OutputChannel.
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
        startupGate.recordFailure();
        setStatusBar("$(error) " + (s.message ? loc(s.message, s.params) : loc("DSH: unavailable")));
        currentServer = null;
        currentExternalUrl = null;
        currentBrowserUrl = null;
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
        setStatusBar("$(circle-slash) " + loc("DSH: stopped"));
        render(statusPage({
          title: loc("DeepSeek Harness stopped"),
          detail: "",
          showRetry: true,
          retryLabel: loc("Retry"),
          lang: vscode.env.language,
        }));
      } else if (s.state === "ready") {
        const mode = loc(s.server && s.server.owned ? "managed" : "reused");
        const readyPort = s.server ? s.server.port : null;
        const cfgPort = hostContext.config().port;
        const readyTooltip = Number.isInteger(cfgPort) && Number.isInteger(readyPort) && readyPort !== cfgPort
          ? loc("DSH server ready") + " | " + loc("actual port {actual} (configured {configured})", {
            actual: String(readyPort),
            configured: String(cfgPort),
          })
          : loc("DSH server ready");
        setStatusBar("$(radio-tower) " + loc("DSH: {port} ({mode})", { port: String(readyPort === null ? "?" : readyPort), mode }), readyTooltip);
      }
    },
  });
  services.manager = manager;
  const ownedManagerPort = {};
  for (const method of ['setResolvedRuntime', 'setEmbedPatchPath', 'setSpawnEnv', 'hasOwnedChild', 'stop', 'cancelPending', 'detach']) {
    ownedManagerPort[method] = (...args) => manager[method]?.(...args);
  }
  ownedManagerPort.ensureServer = async (options) => {
    targetRunningServer = await manager.ensureServer(options);
    return targetRunningServer;
  };
  targetSupervisor = createRuntimeSupervisor({
    serverManager: ownedManagerPort,
    // Test seam: node verification execs the runtime executable; hosts that
    // cannot spawn children inject a stub here.
    verifyNode: injectedDependencies.verifyNodeRuntime,
    resolver: async (identity) => {
      const cfg = hostContext.config();
      return { runtime: identityToResolvedRuntime(identity), closePolicy: cfg.closePolicy,
        serverOptions: { host: cfg.host, port: cfg.port, autoStart: cfg.autoStart,
          cwd: hostContext.workspaceCwd(), registryFile: hostContext.registryFilePath() } };
    },
    prepareIntegration: async (identity) => {
      const cfg = hostContext.config();
      prepareDshHome(cfg, context, { effectiveProfile: identity.profile, donorProfileName: cfg.profile, home: identity.home });
      return { embedPatchPath };
    },
    createClient: createDshRuntimeClient,
    getClosePolicy: () => hostContext.config().closePolicy,
    logger: (event) => appendDiagnostic(`[runtime] ${event.state}`),
  });
  // C1 watchdog: hand the owned DSH child the keys it needs — the heartbeat
  // path, this window's identity, and the D6 switch-off when closePolicy is
  // `never` — so the DSH-host check loop keeps this window's server alive and
  // knows how to reclaim an orphan without touching other windows.
  if (ownerWindowId && heartbeatFilePath) {
    const watchdogEnv = {
      [WATCHDOG_ENV.WINDOW_ID]: ownerWindowId,
      [WATCHDOG_ENV.HEARTBEAT_PATH]: heartbeatFilePath,
    };
    if (hostContext.config().closePolicy === CLOSE_POLICIES.NEVER) {
      watchdogEnv[WATCHDOG_ENV.WATCHDOG] = 'off';
    }
    services.manager?.setSpawnEnv?.(watchdogEnv);
  }
  // Stamp this window's owner identity so every ready registry entry carries
  // vscodePid + windowId (the activation scan tree-kills only dead owners).
  services.manager?.setOwnerIdentity?.({ vscodePid: process.pid, windowId: ownerWindowId });
  // Prune dead registry entries (best effort). NEVER kills live instances —
  // they may belong to another VS Code window with its own workspace.
  try {
    ServerManager.cleanupStaleRegistry(hostContext.registryFilePath());
  } catch { /* best effort */ }
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => scheduleRebind(context).catch(() => {})),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      // Capture the root before a queued lifecycle operation runs: focus may
      // already have moved from this editor into search or a webview by then.
      hostContext.workspaceCwd();
      scheduleRebind(context).catch(() => {});
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("dsh.host") ||
        e.affectsConfiguration("dsh.port") ||
        e.affectsConfiguration("dsh.autoStart") ||
        e.affectsConfiguration("dsh.closePolicy") ||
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
        scheduleConfigReconcile(context).catch(() => {});
      }
    })
  );
  return () => {};
}

/**
 * R25: L0 core-sidebar. WebviewViewProvider registration (VIEW_ID is a
 * persistent contract), webviewHtml/webviewMessages, status/error pages,
 * versioned bridge, and the dsh.focusSidebar/newSession/switchSession/
 * openSessionHistory/cleanupOrphans commands (commands themselves register in
 * registerFeatureCommands to keep the physical order).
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
    || createChangeTracker({ storageUri: storageUriFor(context), vscode });
  // Wrap record so a later L2 change tree can reveal newly arrived entries
  // without the L0 handler depending on L2 UI. The wrapper reuses the frozen
  // tracker's methods, which close over the journal state, so no bind is needed.
  changeTracker = {
    ...rawChangeTracker,
    async record(options) {
      const entry = await rawChangeTracker.record(options);
      try {
        services.changesReview?.onEntry?.(entry);
      } catch {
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
      if (entry) {
        // True before snapshot (2026-09-04): the pre-execute observer now
        // sends the before TEXT; persist it exactly like watcher snapshots so
        // openDiff shows a real before/after diff and undo restores the true
        // pre-change state.
        if (!entry.beforeSnapshotPath && typeof payload.beforeText === 'string'
          && Buffer.byteLength(payload.beforeText, 'utf8') <= 1024 * 1024) {
          try {
            const snapshotDir = path.join(storageUriFor(context).fsPath, 'changes', 'snapshots');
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
        } catch {
          // reveal is best-effort; the journal record already succeeded
        }
      }
      return entry;
    },
  };
  services.changeTracker = changeTracker;
  // C2.5 event-flow attribution: project edit/write tool calls from the DSH
  // session event stream into the change journal. Zero interception: the
  // journal's (path, sessionId, ±2s) idempotent merge folds duplicates with
  // bridge notifications. Every projector failure only logs via appendDiagnostic.
  try {
    editEventProjector = createEditEventProjector({
      feedHubProvider: () => targetFeedHub, runtimeInstanceIdProvider: () => targetLease?.instanceId,
      recordToolEdit: (payload) => changeTracker?.recordToolEdit?.(payload),
      log: (line) => appendDiagnostic(line),
      baseUrl: () => (currentServer && typeof currentServer.url === 'string' ? currentServer.url : null),
    });
    services.editEventProjector = editEventProjector;
  } catch (err) {
    appendDiagnostic('edit-event projector degraded: ' + (err && err.message ? err.message : String(err)));
  }
  const versionedBridgeStarter = injectedDependencies.startVersionedBridge
    || (async (options) => new VersionedBridgeServer(options).start());
  versionedBridge = await versionedBridgeStarter({
    // C1/C2 contract: route vscode/dshEditObserved notifications into the journal.
    onDshEditObserved: (payload) => {
      if (!targetSelected) return changeTracker?.recordToolEdit?.(payload);
      if (!targetLease) return;
      editEventProjector?.observe?.({ observationId: crypto.randomUUID(), runtimeInstanceId: targetLease.instanceId,
        sessionId: payload.sessionId || null, path: payload.path, tool: payload.tool,
        phase: 'pre-execute', origin: 'tool-observer', toolCallId: payload.toolCallId || null, sourceDurableSeq: null,
        beforeText: typeof payload.beforeText === 'string' ? payload.beforeText : null });
    },
    // editorContext.handlers carries the trimmed vscode/editor/open handler —
    // the DSH-side link opener (linkRoutes.editorOpenViaBridge) issues that
    // request after its initialize handshake.
    handlers: injectedDependencies.vscodeBridgeHandlers === undefined
      ? { ...editorContext.handlers }
      : injectedDependencies.vscodeBridgeHandlers,
    workspace: {
      windowId: ownerWindowId || 'unknown',
      trusted: vscode.workspace.isTrusted !== false,
      kind: 'local',
      folders: (() => {
        try {
          return (vscode.workspace.workspaceFolders || []).map((folder) => ({ uri: folder.uri.toString() }));
        } catch { return []; }
      })(),
    },
    serverVersion: require('../package.json').version,
  });
  if (versionedBridge.env) {
    Object.assign(services.bridgeEnv, versionedBridge.env);
  }
  services.manager?.setSpawnEnv?.(versionedBridge.env || {});
  context.subscriptions.push({
    dispose() {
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
            // state currentServer is null but the URLs point at the
            // configured endpoint, so keep this handler usable there. Prefer
            // the child launch URL — the embed proxy dies with the window.
            const candidate = safeHttpUrl(currentBrowserUrl || currentExternalUrl);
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
            return scheduleConnect(context, resolvedViewGeneration, true).catch(() => {});
          },
          interaction: (message) => {
            // Route to the feature-registered interaction handlers
            // (clipboard-bridge, editor-links); a disabled feature simply
            // has no handler and its messages are ignored.
            handleWebviewInteraction(message, view.webview);
          },
          threadResult: (message) => threadAttachmentCoordinator?.handleResult(message),
          sessionBridge: (message) => handleTargetSessionMessage(message, view.webview),
          sessionChanged: (sessionId) => { if (!targetSelected) handleSessionChangedFromWeb(sessionId); },
          handshakeError: (message) => {
            const detail = message && message.error ? message.error : loc("Webview bridge version mismatch");
            setStatusBar("$(error) " + loc("Webview bridge version mismatch"), detail);
          },
        }));
        view.onDidDispose(() => {
          releaseTargetSurface(view.webview);
          if (currentView !== view) return;
          currentView = null;
          viewGeneration += 1; // cancel a delayed connect tied to this view
          lifecycle.enqueue("view-close policy", async () => {
              if (currentView) return; // view re-resolved: never stop under the reopened view
              if (!shouldStopOnViewClose(hostContext.config().closePolicy)) return;
              if (await stopOwnedServer()) {
                currentServer = null;
                currentExternalUrl = null;
                currentBrowserUrl = null;
                boundCwd = null;
              }
            }).catch(() => {});
        });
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
  return async () => {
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
  const handler = async (message, webview) => {
    const request = parseInteractionRequest(message);
    if (!request || request.method === 'clipboard/writeText') return false;
    return handleInteractionRequest({
      vscode,
      webview,
      message,
      openAttachment: (attachmentId) => services.editorContext?.openAttachment(attachmentId),
      // Surface a notice when a paste read fails; silent otherwise.
      onReadError: (error) => {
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
 * L2 ctrl-i (dsh.features.ctrl-i). The command itself is registered
 * in registerFeatureCommands; this setup only marks the feature as healthy.
 */
async function setupCtrlI() {
  return () => {};
}

async function setupStatusbarBasic() {
  if (typeof vscode.window.createStatusBarItem === 'function') {
    statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBar.command = 'dsh.focusSidebar'; // clickable from the first paint on
  }
  return () => {
    try {
      statusBar?.dispose?.();
    } catch {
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
    storageUri: storageUriFor(context),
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
  // Wire the L0 tracker wrapper to the L2 tree so every newly recorded
  // change reveals itself in the view.
  services.changesReview = {
    onEntry: () => {
      // NO auto-reveal, ever: recording a change must never steal sidebar
      // focus. Active bridge pushes are per-window private, but passive
      // sources (FileSystemWatcher external edits, tool-intercept
      // attribution) fire in EVERY window sharing the workspace — one disk
      // change revealed the auxiliary sidebar in all of them at once. The
      // user opens the tree themselves; entries are visible on arrival via
      // the silent refresh.
      try {
        changeTree?.refresh?.();
      } catch {
        // refresh is best-effort; the view updates on next expansion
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
      storageUri: storageUriFor(context),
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
 * the request; unknown messages stay ignored.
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
 * single-push physical order (openInBrowser → restart/stop → add* →
 * newSession…cleanupOrphans). The layer model executes each feature's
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

  if (featureOk.has('core-sidebar')) {
    registered.push(
    vscode.commands.registerCommand("dsh.openInBrowser", async () => {
      return lifecycle.enqueue("open in browser", async () => {
        if (!currentServer) await connectNow(context);
        if (!currentServer) {
          vscode.window.showErrorMessage(loc("DSH: unavailable"));
          return;
        }
        if (currentBrowserUrl || currentExternalUrl) {
          await vscode.env.openExternal(vscode.Uri.parse(currentBrowserUrl || currentExternalUrl));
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
        if (!manager.hasOwnedChild()) {
          vscode.window.showInformationMessage(loc("No DSH server is owned by this extension"));
          return;
        }
        await stopOwnedServer();
        currentServer = null;
        currentExternalUrl = null;
        currentBrowserUrl = null;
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
        if (targetSelected || browserOnly) await insertTargetAttachment(async () => text);
        else await threadAttachmentCoordinator.request(targetWebview, text);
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
        useSessionBridge: () => targetSelected || browserOnly, insertTargetAttachment,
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
      useSessionBridge: () => targetSelected || browserOnly, insertTargetAttachment,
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
        const sessionId = await createSession(baseUrl, {
          cwd: boundCwd,
          runtimeApi: runtimeApiProvider(),
          signal: controller.signal,
        });
        await navigateSidebarSession(context, sessionIdFromValue(sessionId));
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
          items = await listSessions(baseUrl, { signal: controller.signal, runtimeApi: runtimeApiProvider() });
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
          await navigateSidebarSession(context, sessionIdFromValue(selected.sessionId));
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
    vscode.commands.registerCommand("dsh.openSessionHistory", () => lifecycle.enqueue("open session history", async () => {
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
          items = await listSessions(baseUrl, { signal: controller.signal, runtimeApi: runtimeApiProvider() });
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
          await navigateSidebarSession(context, sessionIdFromValue(selected.sessionId));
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
    vscode.commands.registerCommand("dsh.focusSidebar", async () => {
      await vscode.commands.executeCommand("workbench.view.extension." + CONTAINER_ID);
      await vscode.commands.executeCommand(VIEW_ID + ".focus");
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
        useSessionBridge: () => targetSelected || browserOnly, insertTargetAttachment,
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
        useSessionBridge: () => targetSelected || browserOnly, insertTargetAttachment,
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

  context.subscriptions.push(...registered);
}

async function activateWithDependencies(context, dependencies = {}) {
  vscode = createVscodeFacade(dependencies.vscode || require("vscode"));
  injectedDependencies = dependencies || {};
  activeGlobalStorageUri = resolveActiveGlobalStorageUri(context, dependencies.env || process.env);
  activeDefaultPort = resolveDefaultPort(dependencies.env || process.env);
  fs.mkdirSync(activeGlobalStorageUri.fsPath, { recursive: true });
  hostContext = createWorkspaceContext(vscode, context, activeGlobalStorageUri, activeDefaultPort);

  // C1 watchdog + OutputChannel state. Reset on every activation so a
  // re-activation (tests / Reload in-process) never leaks a stale heartbeat
  // timer, owner identity or channel.
  stopHeartbeat();
  ownerWindowId = null;
  heartbeatFilePath = null;
  ownerStartTs = null;
  outputChannel = null;
  outputChannel = typeof vscode.window.createOutputChannel === 'function'
    ? vscode.window.createOutputChannel('DSH')
    : null;
  if (outputChannel) context.subscriptions.push(outputChannel); // degradation chain last link
  ownerWindowId = deriveWindowId(vscode);
  heartbeatFilePath = heartbeatPathFor(context, ownerWindowId);
  startHeartbeat();

  // C1 activation scan (early, before L0): sweep registry entries left by
  // dead owner Windows. Never kills a live owner's child; a sweep failure
  // must never block activation.
  try {
    await sweepOrphansBeforeL0();
  } catch (err) {
    console.error('dsh-vs-sidebar: owner-marked orphan sweep failed:', err && err.message ? err.message : err);
  }

  const services = {};
  services.vscode = vscode;
  featureFailures = [];
  selfHealEvents = [];
  cleanMode = false;
  cleanPatchPath = null;
  pendingCleanRestart = false;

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

  // R16 multi-instance: demand-driven editor-area panels riding the shared
  // child. Registered outside the feature batches (no activation-time
  // subscription; panels and their managers are per-instance).
  vscode.commands.registerCommand("dsh.newInstance", () => {
    openInstancePanel().catch((error) => {
      vscode.window.showErrorMessage(loc("New DSH instance failed: {message}", {
        message: error && error.message ? error.message : String(error),
      }));
    });
  });
}

async function activate(context, dependencies) {
  await activateWithDependencies(context, dependencies);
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
  runtimeAbort?.abort?.(); // cancel only in-flight resolution; never touches a ready owned child
  viewGeneration += 1;
  try {
    if (!manager) return undefined;
    if (targetSelected) {
      await releaseTargetSessionServices();
      await targetSupervisor.dispose();
      await lifecycle.wait();
      return undefined;
    }
    if (normalizeClosePolicy(hostContext.config().closePolicy) === CLOSE_POLICIES.NEVER) {
      await lifecycle.wait();
      return undefined;
    }

    // Prevent probe/port-scan work from spawning after shutdown begins. If a
    // child already exists, stopping it also makes an in-flight health wait
    // settle promptly instead of delaying deactivation for the full timeout.
    manager.cancelPending();
    if (manager.hasOwnedChild()) {
      await manager.stop();
    }
    await lifecycle.wait();
    if (manager.hasOwnedChild()) {
      await manager.stop();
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
    await releaseTargetSessionServices();
    if (targetSelected) await targetSupervisor?.dispose();
    targetSupervisor = null; targetSelected = false; browserOnly = false;
    currentView = null;
    currentServer = null;
    currentExternalUrl = null;
    currentBrowserUrl = null;
    embedProxy?.close();
    embedProxy = null;
    currentSessionId = null;
    // C2.5: stop the edit-event projection subscription (if any).
    try {
      editEventProjector?.dispose?.();
    } catch {
      /* projection teardown is best-effort */
    }
    editEventProjector = null;
    currentDshTheme = null;
    boundCwd = null;
    stopHeartbeat();
    outputChannel = null;
    activeGlobalStorageUri = null;
    activeDefaultPort = null;
  }
}

module.exports = { activate, deactivate, activateWithDependencies, isRetryableStartupError, themeFromColorThemeKind, openInstancePanel, focusedComposerWebview, FEATURE_CATALOG };
