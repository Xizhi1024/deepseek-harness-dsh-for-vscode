'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { activate, activateWithDependencies, deactivate, isRetryableStartupError, FEATURE_CATALOG } = require('../src/extension');
const { CONTAINER_ID, VIEW_ID } = require('../src/types');

const TARGET_VERSION = '0.2.2-rc.1';
const TARGET_ADAPTER_ID = 'dsh-0.2.2-rc.1';
const INTEGRATION_VERSION = require('../runtime-integration/dsh-vscode-integration/package.json').version;

function disposable() {
  return { dispose() {} };
}

function createFakeVscode(configOverrides = {}) {
  const commands = new Map();
  const registrations = {};
  const shownDocuments = [];
  const informationMessages = [];
  const errorMessages = [];
  const warningMessages = [];
  const outputChannels = new Map();
  const configuration = {
    host: '127.0.0.1',
    port: 3080,
    autoStart: false,
    closePolicy: 'onVscodeExit',
    'home.mode': 'isolated',
    ...configOverrides,
  };
  const api = {
    commands: {
      registerCommand(id, handler) {
        commands.set(id, handler);
        return disposable();
      },
      async executeCommand() {},
    },
    env: {
      language: 'en',
      async asExternalUri(uri) { return uri; },
      async openExternal() {},
    },
    extensions: {
      getExtension() { return undefined; },
      all: [],
      onDidChange() { return disposable(); },
    },
    languages: {
      getDiagnostics() { return []; },
    },
    l10n: {
      t(template, params = {}) {
        return String(template).replace(/\{(\w+)\}/g, (_, key) => String(params[key] ?? `{${key}}`));
      },
    },
    Position: class Position {
      constructor(line, character) {
        this.line = line;
        this.character = character;
      }
    },
    Range: class Range {
      constructor(startLine, startCharacter, endLine, endCharacter) {
        this.start = { line: startLine, character: endCharacter };
        this.end = { line: endLine, character: endCharacter };
      }
    },
    WorkspaceEdit: class WorkspaceEdit {
      insert() {}
      replace() {}
      delete() {}
      createFile() {}
      deleteFile() {}
    },
    TreeItem: class TreeItem {
      constructor(label, collapsibleState) {
        this.label = label;
        this.collapsibleState = collapsibleState;
      }
    },
    StatusBarAlignment: { Right: 2 },
    Uri: {
      file(fsPath) { return { fsPath }; },
      joinPath(base, child) { return { fsPath: path.join(base.fsPath, child) }; },
      parse(value) { return { value, toString: () => value }; },
      isUri(value) { return Boolean(value && typeof value === 'object' && typeof value.toString === 'function' && typeof value.scheme === 'string'); },
    },
    window: {
      activeTextEditor: null,
      createQuickPick() {
        return {
          onDidAccept: null,
          onDidHide: null,
          selectedItems: [],
          items: [],
          canPickMany: false,
          placeholder: '',
          dispose() {},
          show() {},
        };
      },
      createOutputChannel(name) {
        const lines = [];
        const channel = {
          name,
          lines,
          appendLine(text) {
            lines.push(text);
          },
          show() {},
          dispose() {},
        };
        outputChannels.set(name, channel);
        return channel;
      },
      createStatusBarItem() {
        return { show() {}, text: '', tooltip: '' };
      },
      onDidChangeActiveTextEditor() { return disposable(); },
      registerTreeDataProvider(id, provider) {
        registrations.tree = { id, provider };
        return disposable();
      },
      createTreeView(id, options) {
        registrations.treeView = { id, options };
        return { reveal() {}, dispose() {} };
      },
      registerWebviewViewProvider(id, provider, options) {
        registrations.webview = { id, provider, options };
        return disposable();
      },
      async showErrorMessage(message) {
        errorMessages.push(message);
      },
      async showInformationMessage(message) {
        informationMessages.push(message);
      },
      async showInputBox() {
        return undefined;
      },
      async showTextDocument(document, options) {
        shownDocuments.push({ document, options });
      },
      async showWarningMessage(message) {
        warningMessages.push(message);
      },
    },
    workspace: {
      workspaceFolders: [],
      isTrusted: true,
      async findFiles() { return []; },
      getConfiguration() {
        return { get: (key, fallback) => configuration[key] ?? fallback };
      },
      getWorkspaceFolder() { return undefined; },
      onDidChangeConfiguration() { return disposable(); },
      onDidChangeWorkspaceFolders() { return disposable(); },
      async openTextDocument(uri) { return { uri }; },
      async applyEdit() { return true; },
    },
  };
  return { api, commands, registrations, shownDocuments, informationMessages, errorMessages, warningMessages, outputChannels };
}

function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline) {
        return reject(new Error('waitFor condition was not met before timeout'));
      }
      setTimeout(poll, 10);
    };
    poll();
  });
}

test('activation registers the public host surface through injected dependencies', async () => {
  const fake = createFakeVscode({ 'features.changes-review': false });
  const context = {
    globalStorageUri: { fsPath: path.join(os.tmpdir(), `dsh-extension-test-${process.pid}`) },
    subscriptions: [],
  };
  let bridgeOptions = null;
  let bridgeCloseCalls = 0;
  let versionedBridgeCloseCalls = 0;
  let versionedBridgeOptions = null;
  let managerOptions = null;
  let cancelCalls = 0;
  let ensureRuntimeCalls = 0;
  const manager = {
    cancelPending() { cancelCalls += 1; },
    hasOwnedChild() { return false; },
    async stop() {},
  };

  await activateWithDependencies(context, {
    vscode: fake.api,
    realpath: async (value) => value,
    async startTextDocumentBridge(options) {
      bridgeOptions = options;
      return {
        env: { DSH_VSCODE_OPEN_TOKEN: 'test-only' }, // allow-secret-scan
        async close() { bridgeCloseCalls += 1; },
      };
    },
    async startVersionedBridge(options) {
      versionedBridgeOptions = options;
      return {
        env: { DSH_VSCODE_BRIDGE_TOKEN: 'versioned-test' }, // allow-secret-scan
        async close() { versionedBridgeCloseCalls += 1; },
      };
    },
    createServerManager(options) {
      managerOptions = options;
      return manager;
    },
    async ensureRuntime() {
      ensureRuntimeCalls += 1;
      throw new Error('autoStart=false must not resolve the runtime');
    },
  });

  assert.deepStrictEqual([...fake.commands.keys()], [
    'dsh.openInBrowser',
    'dsh.restartServer',
    'dsh.stopServer',
    'dsh.addActiveFile',
    'dsh.addActiveSelection',
    'dsh.addSelectionToThread',
    'dsh.addFileToThread',
    'dsh.addFolderToThread',
    'dsh.addProblems',
    'dsh.newSession',
    'dsh.switchSession',
    'dsh.openSessionHistory',
    'dsh.focusSidebar',
    'dsh.cleanupOrphans',
    'dsh.restartClean',
    'dsh.newInstance',
  ]);
  assert.strictEqual(fake.registrations.webview.id, VIEW_ID);
  assert.deepStrictEqual(
    fake.registrations.webview.options,
    { webviewOptions: { retainContextWhenHidden: true } }
  );
  assert.strictEqual(typeof fake.registrations.webview.provider.resolveWebviewView, 'function');
  assert.strictEqual(typeof managerOptions.onStatus, 'function');
  assert.deepStrictEqual(managerOptions.spawnEnv, {
    DSH_VSCODE_OPEN_TOKEN: 'test-only', // allow-secret-scan
    DSH_VSCODE_BRIDGE_TOKEN: 'versioned-test', // allow-secret-scan
  });
  assert.strictEqual(managerOptions.embedPatchPath, null,
    'activation without runtime selection must not sync or overwrite a profile');
  // Subtraction contract: the versioned bridge carries exactly the trimmed
  // editor-open handler (the DSH-side link opener issues that request).
  assert.deepStrictEqual(Object.keys(versionedBridgeOptions.handlers).sort(), ['vscode/editor/open']);
  assert.strictEqual(typeof versionedBridgeOptions.handlers['vscode/editor/open'], 'function');
  assert.strictEqual(versionedBridgeOptions.workspace.windowId.length > 0, true,
    'the bridge workspace identity is inlined (bridgeWorkspace module was cut)');
  assert.strictEqual(ensureRuntimeCalls, 0, 'autoStart=false must not resolve the runtime');

  // Windows drive paths are not absolute on POSIX; build platform-neutral
  // absolute paths so the bridge gate (path.isAbsolute) is exercised the
  // same way on every development platform.
  const workspaceRoot = path.join(os.tmpdir(), 'dsh-extension-test-ws-' + process.pid);
  const workspaceFile = path.join(workspaceRoot, 'file.js');
  fake.api.workspace.workspaceFolders = [
    { uri: { fsPath: workspaceRoot }, name: 'workspace', index: 0 },
  ];

  await bridgeOptions.openTextDocument(workspaceFile);
  assert.deepStrictEqual(fake.shownDocuments, [{
    document: { uri: { fsPath: workspaceFile } },
    options: { preview: false, preserveFocus: false },
  }]);

  await bridgeOptions.openTextDocument(path.join(os.tmpdir(), 'dsh-shared-session-' + process.pid + '.txt'));
  assert.strictEqual(fake.shownDocuments.length, 2, 'shared-session paths outside the current workspace must open');

  await fake.commands.get('dsh.focusSidebar')();
  assert.strictEqual(CONTAINER_ID, 'dsh-sidebar');

  await deactivate();
  assert.strictEqual(cancelCalls, 1);
  assert.strictEqual(bridgeCloseCalls, 1);
  assert.strictEqual(versionedBridgeCloseCalls, 1);
});

test('activate() returns undefined (the exports face was cut)', async () => {
  const fake = createFakeVscode();
  const context = {
    globalStorageUri: { fsPath: path.join(os.tmpdir(), `dsh-extension-no-exports-${process.pid}`) },
    subscriptions: [],
  };
  await activate(context, { vscode: fake.api });
  assert.strictEqual(await activate(context, { vscode: fake.api }), undefined);
  await deactivate();
});

test('crash after ready clears stale state and restart reconnects', async () => {
  const fake = createFakeVscode();
  const context = {
    globalStorageUri: { fsPath: path.join(os.tmpdir(), `dsh-extension-test-crash-${process.pid}`) },
    subscriptions: [],
  };
  let statusCallback = null;
  let ensureServerCalls = 0;
  const manager = {
    setResolvedRuntime() {},
    ensureServer(options) {
      ensureServerCalls += 1;
      return Promise.resolve({
        url: `http://${options.host}:${options.port}`,
        host: options.host,
        port: options.port,
        pid: 4242,
        owned: true,
      });
    },
    hasOwnedChild() { return false; },
    cancelPending() {},
    async stop() {},
  };

  await activateWithDependencies(context, {
    vscode: fake.api,
    async startTextDocumentBridge() {
      return { env: {}, async close() {} };
    },
    async startVersionedBridge() {
      return { env: {}, async close() {} };
    },
    createServerManager(options) {
      statusCallback = options.onStatus;
      return manager;
    },
  });

  let viewHtml = '';
  const view = {
    webview: {
      options: null,
      onDidReceiveMessage() { return disposable(); },
      set html(value) { viewHtml = value; },
      get html() { return viewHtml; },
    },
    onDidDispose() { return disposable(); },
  };
  fake.registrations.webview.provider.resolveWebviewView(view);
  await waitFor(() => viewHtml.includes('iframe'));

  statusCallback({
    state: 'error',
    message: 'DSH process exited unexpectedly (pid=4242, code=1, signal=null)',
  });
  await waitFor(() => !viewHtml.includes('iframe') && viewHtml.includes('btn-retry'));

  assert.ok(viewHtml.includes('DeepSeek Harness unavailable'), 'error page should be rendered');
  assert.ok(viewHtml.includes('btn-retry'), 'error page should offer Retry');

  const before = ensureServerCalls;
  await fake.commands.get('dsh.restartServer')();
  assert.ok(ensureServerCalls > before, 'restart should re-ensure the server after a crash');
  assert.ok(
    !fake.informationMessages.some((message) => message.includes('reused')),
    'restart after crash must not report a reused server'
  );

  await deactivate();
});

for (const version of [undefined, null, 'unknown', '0.3.0-rc.1']) {
  test(`autoStart rejects unverified version ${String(version)} before profile preparation or spawn`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-unverified-owned-'));
    t.after(async () => { await deactivate(); fs.rmSync(root, { recursive: true, force: true }); });
    const fake = createFakeVscode({ autoStart: true, 'features.changes-review': false });
    const context = { globalStorageUri: { fsPath: root }, subscriptions: [] };
    let resolvedAssignments = 0;
    let ensureCalls = 0;
    let preparationCalls = 0;
    let ensureRuntimeOptions = null;
    await activateWithDependencies(context, {
      vscode: fake.api,
      async startTextDocumentBridge() { return { env: {}, async close() {} }; },
      async startVersionedBridge() { return { env: {}, async close() {} }; },
      createServerManager() {
        return { cancelPending() {}, hasOwnedChild() { return false; }, async stop() {},
          setResolvedRuntime() { resolvedAssignments++; }, setEmbedPatchPath() { preparationCalls++; },
          async ensureServer() { ensureCalls++; throw new Error('Unverified runtime must not start'); } };
      },
      async ensureRuntime(options) {
        ensureRuntimeOptions = options;
        return version === undefined ? {} : { dshVersion: version };
      },
      async discoverDshWebPorts() { return []; },
    });
    const view = { webview: { html: '', onDidReceiveMessage() { return disposable(); } }, onDidDispose() { return disposable(); } };
    fake.registrations.webview.provider.resolveWebviewView(view);
    await waitFor(() => view.webview.html.includes('resolved version is unverified'));
    assert.ok(view.webview.html.includes(`(${version || 'unknown'})`), 'show the detected version in the failure page');
    assert.ok(view.webview.html.includes('dsh.local.packageRoot'), 'show the runtime selection setting');
    assert.equal(ensureCalls, 0);
    assert.equal(resolvedAssignments, 0, 'the manager identity is not changed');
    assert.equal(preparationCalls, 0, 'no integration overlay is prepared');
    assert.equal(fs.existsSync(path.join(root, '.dsh', 'profiles')), false, 'no profile/integration files are written');
    // The local-resolution seam receives the full selection inputs and no
    // provisioning manifest (the downloader pipeline was cut).
    assert.ok(ensureRuntimeOptions);
    assert.strictEqual(ensureRuntimeOptions.manifestUrl, undefined);
    assert.strictEqual(ensureRuntimeOptions.version, '');
    assert.strictEqual(ensureRuntimeOptions.platform, process.platform);
    assert.strictEqual(ensureRuntimeOptions.arch, process.arch);
    assert.strictEqual(ensureRuntimeOptions.dshHome, path.join(root, '.dsh'));
    assert.strictEqual(ensureRuntimeOptions.packageRoot, '');
    assert.strictEqual(ensureRuntimeOptions.nodePath, '');
    assert.strictEqual(ensureRuntimeOptions.storageRoot, path.join(root, 'runtime'));
    assert.ok(ensureRuntimeOptions.signal, 'runtime resolution must receive an abort signal');
  });
}

test(`repeated target connection preserves the existing iframe and surface epoch (${TARGET_VERSION})`, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-target-reconnect-'));
  t.after(async () => { await deactivate(); fs.rmSync(root, { recursive: true, force: true }); });
  const packageRoot = path.join(root, 'runtime');
  fs.mkdirSync(packageRoot);
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: TARGET_VERSION }));
  const fake = createFakeVscode({ autoStart: true, 'features.changes-review': false });
  const workspaceRoot = path.join(root, 'workspace');
  fake.api.workspace.workspaceFolders = [{ uri: { fsPath: workspaceRoot }, name: 'workspace', index: 0 }];
  const context = { globalStorageUri: { fsPath: path.join(root, 'storage') }, subscriptions: [] };
  const spawnEnv = {};
  let owned = false;
  let resolvedVersion = TARGET_VERSION;
  let stopCalls = 0;
  let ensureCalls = 0;
  let capabilityCalls = 0;
  const manager = {
    cancelPending() {}, setResolvedRuntime() {}, setEmbedPatchPath() {},
    setSpawnEnv(value) { Object.assign(spawnEnv, value); },
    hasOwnedChild() { return owned; }, async stop() { owned = false; stopCalls++; },
    async ensureServer() {
      ensureCalls++; owned = true;
      return { url: 'http://127.0.0.1:3080', host: '127.0.0.1', port: 3080, pid: 4242, owned: true };
    },
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.headers.Authorization, `Bearer ${spawnEnv.DSH_VSCODE_API_TOKEN}`);
    if (new URL(url).pathname === '/api/vscode/v1/capabilities') {
      capabilityCalls++;
      return Response.json({ protocolVersion: 1, runtimeInstanceId: spawnEnv.DSH_VSCODE_RUNTIME_INSTANCE_ID,
        runtimeVersion: TARGET_VERSION, integrationVersion: INTEGRATION_VERSION,
        adapterId: TARGET_ADAPTER_ID, reconnectMode: 'snapshot-reconcile',
        features: Object.fromEntries(['workspaces', 'sessions', 'prompt', 'follow', 'cancelSession', 'toolObservation']
          .map((name) => [name, { state: 'available' }])) });
    }
    assert.equal(new URL(url).pathname, '/api/vscode/v1/rpc');
    const request = JSON.parse(init.body);
    assert.equal(request.method, 'workspace.ensure', 'connecting must not create a session');
    return Response.json({ protocolVersion: 1, requestId: request.requestId, ok: true,
      value: { id: 'workspace-1', rootPath: request.params.rootPath, name: null } });
  });
  await activateWithDependencies(context, {
    vscode: fake.api,
    verifyNodeRuntime: async () => process.version,
    async startTextDocumentBridge() { return { env: {}, async close() {} }; },
    async startVersionedBridge() { return { env: {}, async close() {} }; },
    createServerManager() { return manager; },
    async ensureRuntime() {
      return { executablePath: process.execPath, entrypointArgs: [path.join(packageRoot, 'bin.js')], packageRoot, dshVersion: resolvedVersion };
    },
  });
  let receive;
  const writes = [];
  const view = { webview: {
    onDidReceiveMessage(handler) { receive = handler; return disposable(); },
    get html() { return writes.at(-1); }, set html(value) { writes.push(value); },
  }, onDidDispose() { return disposable(); } };
  fake.registrations.webview.provider.resolveWebviewView(view);
  await waitFor(() => view.webview.html.includes('<iframe'));
  await new Promise((resolve) => setImmediate(resolve));
  const readyHtml = view.webview.html;
  const readyWrites = writes.length;
  const priorCapabilities = capabilityCalls;
  assert.ok(readyHtml.includes('dsh-vscode-session'), 'the target session bridge is enabled');
  receive({ type: 'retry' });
  await waitFor(() => capabilityCalls > priorCapabilities);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ensureCalls, 1, 'a ready target is health-checked without spawning again');
  assert.equal(writes.length, readyWrites, 'a repeated ensure must not replace the iframe with Connecting or another frame');
  assert.equal(view.webview.html, readyHtml, 'the shell surface identity and search state remain intact');

  const liveInstanceId = spawnEnv.DSH_VSCODE_RUNTIME_INSTANCE_ID;
  resolvedVersion = null;
  receive({ type: 'retry' });
  await waitFor(() => view.webview.html.includes('resolved version is unverified'));
  assert.equal(ensureCalls, 1, 'an invalid selection cannot spawn a replacement');
  assert.equal(stopCalls, 0, 'an invalid selection cannot release the ready target child');
  assert.equal(spawnEnv.DSH_VSCODE_RUNTIME_INSTANCE_ID, liveInstanceId, 'the live lease retains its identity');
  assert.equal(fs.existsSync(path.join(context.globalStorageUri.fsPath, '.dsh', 'profiles', 'vscode')), false,
    'an invalid selection cannot prepare the un-suffixed profile');
  await deactivate();
  assert.equal(stopCalls, 1);
  assert.equal(spawnEnv.DSH_VSCODE_RUNTIME_INSTANCE_ID, undefined, 'shutdown still disposes the target supervisor and clears its credentials');
});

test('unverified external runtime stays browser-only and session commands perform no writes', async (t) => {
  t.after(() => deactivate());
  const fake = createFakeVscode({ 'features.changes-review': false });
  fake.api.workspace.workspaceFolders = [{ uri: { fsPath: path.join(os.tmpdir(), 'unverified-workspace') }, name: 'workspace', index: 0 }];
  const context = { globalStorageUri: { fsPath: path.join(os.tmpdir(), `dsh-unverified-external-${process.pid}`) }, subscriptions: [] };
  let apiCalls = 0;
  let stopCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => { apiCalls++; throw new Error('Unverified runtime must not receive session API requests'); });
  await activateWithDependencies(context, {
    vscode: fake.api,
    async startTextDocumentBridge() { return { env: {}, async close() {} }; },
    async startVersionedBridge() { return { env: {}, async close() {} }; },
    createServerManager() {
      return { cancelPending() {}, hasOwnedChild() { return false; }, async stop() { stopCalls++; },
        async ensureServer() { return { url: 'http://127.0.0.1:3080', host: '127.0.0.1', port: 3080, owned: false, pid: null } } };
    },
  });
  const view = { webview: { html: '', onDidReceiveMessage() { return disposable(); } }, onDidDispose() { return disposable(); } };
  fake.registrations.webview.provider.resolveWebviewView(view);
  await waitFor(() => view.webview.html.includes('<iframe'));
  const readyHtml = view.webview.html;
  await fake.commands.get('dsh.newSession')();
  await fake.commands.get('dsh.switchSession')();
  assert.equal(apiCalls, 0, 'session commands fail before sending any API request');
  assert.equal(stopCalls, 0, 'the external process remains untouched');
  assert.equal(view.webview.html, readyHtml, 'browser-only viewing remains available');
  assert.equal(fake.errorMessages.length, 2, 'both commands explain the unavailable integration');
  assert.ok(fake.errorMessages.every((message) => message.includes('verified integration handshake')));
});

test('autoStart fails closed without spawning when runtime resolution fails', async () => {
  const fake = createFakeVscode({ autoStart: true });
  const context = {
    globalStorageUri: { fsPath: path.join(os.tmpdir(), `dsh-extension-test-autostart-fail-${process.pid}`) },
    subscriptions: [],
  };
  let ensureRuntimeCalls = 0;
  let ensureServerCalls = 0;
  let statusBarText = '';
  fake.api.window.createStatusBarItem = () => {
    const item = { show() {}, text: '', tooltip: '' };
    Object.defineProperty(item, 'text', {
      get() { return statusBarText; },
      set(value) { statusBarText = value; },
    });
    return item;
  };
  const manager = {
    setResolvedRuntime() {},
    ensureServer() {
      ensureServerCalls += 1;
      return Promise.reject(new Error('spawn must not be reached'));
    },
    hasOwnedChild() { return false; },
    cancelPending() {},
    async stop() {},
  };

  await activateWithDependencies(context, {
    vscode: fake.api,
    async startTextDocumentBridge() {
      return { env: { DSH_VSCODE_OPEN_TOKEN: 'test-only' }, async close() {} }; // allow-secret-scan
    },
    async startVersionedBridge() {
      return { env: { DSH_VSCODE_BRIDGE_TOKEN: 'versioned-test' }, async close() {} }; // allow-secret-scan
    },
    createServerManager() { return manager; },
    async ensureRuntime() {
      ensureRuntimeCalls += 1;
      throw new Error('runtime verification failed');
    },
    async discoverDshWebPorts() { return []; }, // no real process scan in tests
  });

  await waitFor(() => ensureRuntimeCalls === 1);
  // Give the caught connectNow a tick to finish rendering the status page.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.strictEqual(ensureServerCalls, 0, 'failed runtime resolution must not spawn');
  assert.ok(statusBarText.includes('DSH: unavailable'), `status bar should show unavailable, got "${statusBarText}"`);

  await deactivate();
});

test('autoStart adopts a running DSH instance when local runtime resolution fails', async () => {
  const fake = createFakeVscode({ autoStart: true });
  const context = {
    globalStorageUri: { fsPath: path.join(os.tmpdir(), `dsh-extension-test-autostart-adopt-${process.pid}`) },
    subscriptions: [],
  };
  let ensureRuntimeCalls = 0;
  let adoptCalls = 0;
  let ensureServerCalls = 0;
  let setResolvedRuntimeArgs = [];
  const manager = {
    setResolvedRuntime(value) { setResolvedRuntimeArgs.push(value); },
    async adoptRunningDsh(host, port) {
      adoptCalls += 1;
      return {
        url: `http://${host}:${port}`,
        host,
        port,
        pid: null,
        owned: false,
      };
    },
    ensureServer() {
      ensureServerCalls += 1;
      throw new Error('ensureServer must not be reached after adoption');
    },
    hasOwnedChild() { return false; },
    cancelPending() {},
    async stop() {},
  };

  await activateWithDependencies(context, {
    vscode: fake.api,
    async startTextDocumentBridge() {
      return { env: {}, async close() {} };
    },
    async startVersionedBridge() {
      return { env: {}, async close() {} };
    },
    createServerManager() { return manager; },
    async ensureRuntime() {
      ensureRuntimeCalls += 1;
      throw new Error('local runtime unavailable');
    },
    async discoverDshWebPorts() { return []; },
  });

  let viewHtml = '';
  const view = {
    webview: {
      options: null,
      onDidReceiveMessage() { return disposable(); },
      set html(value) { viewHtml = value; },
      get html() { return viewHtml; },
    },
    onDidDispose() { return disposable(); },
  };
  fake.registrations.webview.provider.resolveWebviewView(view);
  await waitFor(() => viewHtml.includes('iframe'));

  assert.ok(ensureRuntimeCalls >= 1, 'local runtime resolution must be attempted');
  assert.ok(adoptCalls >= 1, 'the configured endpoint must be probed at least once');
  assert.strictEqual(ensureServerCalls, 0, 'an adopted server must not re-enter ensureServer');
  assert.ok(setResolvedRuntimeArgs.length >= 1, 'adoption must clear managed runtime state');
  assert.ok(setResolvedRuntimeArgs.every((value) => value === null), 'adoption must never leave a managed runtime active');
  assert.ok(viewHtml.includes('http://127.0.0.1:3080'), 'iframe must point at the adopted endpoint');
  assert.ok(!viewHtml.includes('dsh_session='), 'adopted external instances must never be auto-bound');

  await deactivate();
});

test('failed-connect status page can open the configured endpoint in browser', async () => {
  const fake = createFakeVscode({ autoStart: true });
  const openExternalCalls = [];
  fake.api.env.openExternal = async (uri) => {
    openExternalCalls.push(uri.toString());
  };
  const context = {
    globalStorageUri: { fsPath: path.join(os.tmpdir(), `dsh-extension-test-status-open-${process.pid}`) },
    subscriptions: [],
  };
  const manager = {
    setResolvedRuntime() {},
    async adoptRunningDsh() { return null; },
    ensureServer() {
      return Promise.reject(new Error('no dsh service'));
    },
    hasOwnedChild() { return false; },
    cancelPending() {},
    async stop() {},
  };
  let receive;
  await activateWithDependencies(context, {
    vscode: fake.api,
    async startTextDocumentBridge() { return { env: {}, async close() {} }; },
    async startVersionedBridge() { return { env: {}, async close() {} }; },
    createServerManager() { return manager; },
    async ensureRuntime() { throw new Error('runtime unavailable'); },
    async discoverDshWebPorts() { return []; },
  });
  const view = { webview: {
    onDidReceiveMessage(handler) { receive = handler; return disposable(); },
    html: '',
  }, onDidDispose() { return disposable(); } };
  fake.registrations.webview.provider.resolveWebviewView(view);
  await waitFor(() => view.webview.html.includes('DeepSeek Harness unavailable'));
  await receive({ type: 'openBrowser' });
  assert.ok(openExternalCalls.includes('http://127.0.0.1:3080'),
    'the status page opens the configured endpoint in the system browser');
  await deactivate();
});

test('changes-review L2 feature mounts the tree view and commands only when enabled', async () => {
  for (const enabled of [true, false]) {
    const fake = createFakeVscode({ 'features.changes-review': enabled });
    const context = {
      globalStorageUri: { fsPath: path.join(os.tmpdir(), `dsh-changes-gate-${enabled}-${process.pid}`) },
      subscriptions: [],
    };
    await activateWithDependencies(context, {
      vscode: fake.api,
      async startTextDocumentBridge() { return { env: {}, async close() {} }; },
      async startVersionedBridge() { return { env: {}, async close() {} }; },
      createServerManager() {
        return { cancelPending() {}, hasOwnedChild() { return false; }, async stop() {} };
      },
    });
    if (enabled) {
      assert.ok(fake.registrations.treeView, 'the dsh.changes tree view is mounted');
      assert.strictEqual(fake.registrations.treeView.id, 'dsh.changes');
      for (const command of ['dsh.changes.openDiff', 'dsh.changes.accept', 'dsh.changes.undo', 'dsh.changes.refresh', 'dsh.changes.toggleScope']) {
        assert.ok(fake.commands.has(command), command + ' must be registered');
      }
    } else {
      assert.ok(!fake.registrations.treeView, 'the tree view is not mounted while disabled');
      for (const command of ['dsh.changes.openDiff', 'dsh.changes.accept', 'dsh.changes.undo', 'dsh.changes.refresh', 'dsh.changes.toggleScope']) {
        assert.ok(!fake.commands.has(command), command + ' must not be registered while disabled');
      }
    }
    await deactivate();
  }
});

test('C1 spawn env injection: heartbeat path + window id always; watchdog off only under closePolicy=never', async () => {
  const setSpawnEnvCalls = [];
  const setOwnerIdentityCalls = [];

  async function activateWith(closePolicy) {
    const fake = createFakeVscode({ closePolicy });
    const context = {
      globalStorageUri: { fsPath: path.join(os.tmpdir(), `dsh-env-test-${process.pid}-${closePolicy}`) },
      subscriptions: [],
    };
    const manager = {
      setSpawnEnv(env) { setSpawnEnvCalls.push(env); },
      setOwnerIdentity(identity) { setOwnerIdentityCalls.push(identity); },
      hasOwnedChild() { return false; },
      cancelPending() {},
      currentChildPid() { return null; },
    };
    await activateWithDependencies(context, {
      vscode: fake.api,
      extensionHostStartMs: () => 2222,
      async startTextDocumentBridge() {
        return { env: {}, async close() {} };
      },
      async startVersionedBridge() {
        return { env: {}, async close() {} };
      },
      createServerManager() { return manager; },
    });
    await deactivate();
  }

  await activateWith('onVscodeExit');
  await activateWith('never');

  const first = setSpawnEnvCalls.filter((env) => env.DSH_VSCODE_WINDOW_ID && env.DSH_VSCODE_HEARTBEAT_PATH)
    .map((env) => JSON.parse(JSON.stringify(env)));
  assert.ok(first.length >= 2, 'each activation injects the heartbeat + window identity');

  const normal = first[0];
  assert.strictEqual(typeof normal.DSH_VSCODE_WINDOW_ID, 'string');
  assert.ok(normal.DSH_VSCODE_WINDOW_ID.length > 0);
  assert.ok(path.isAbsolute(normal.DSH_VSCODE_HEARTBEAT_PATH), 'heartbeat path must be absolute');
  assert.strictEqual(normal.DSH_VSCODE_WATCHDOG, undefined, 'onVscodeExit keeps the watchdog on (no override)');

  const never = first[1];
  assert.strictEqual(never.DSH_VSCODE_WATCHDOG, 'off', 'closePolicy=never disables the DSH-side watchdog');

  // Every activation stamps the registry owner identity (that the scan relies on).\n  assert.strictEqual(setOwnerIdentityCalls.length, 2);
  for (const identity of setOwnerIdentityCalls) {
    assert.strictEqual(identity.vscodePid, process.pid, 'owner vscodePid is this extension host');
    assert.ok(typeof identity.windowId === 'string' && identity.windowId.length > 0);
  }
});

test('isRetryableStartupError is re-exported for the status-page retry gate', () => {
  assert.strictEqual(typeof isRetryableStartupError, 'function');
  assert.strictEqual(isRetryableStartupError(Object.assign(new Error('x'), { code: 'HEALTH_TIMEOUT' })), true);
});

test('FEATURE_CATALOG exposes exactly the kept IDE feature set', () => {
  assert.deepStrictEqual(FEATURE_CATALOG.map((entry) => entry.id), [
    'core-server',
    'core-sidebar',
    'clipboard-bridge',
    'thread-attachment',
    'editor-links',
    'statusbar-basic',
    'theme-follow',
    'changes-review',
    'ctrl-k',
    'ctrl-i',
  ]);
});
