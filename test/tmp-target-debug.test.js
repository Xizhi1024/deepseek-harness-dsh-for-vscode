'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { activateWithDependencies, deactivate } = require('../src/extension');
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


let REC = { writes: [], channel: [] };
function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline) {
        console.log('==== WAIT TIMEOUT ====');
        for (const c of REC.channel.slice(-30)) console.log('CHAN>', c.slice(0, 240));
        return reject(new Error('waitFor condition was not met before timeout'));
      }
      setTimeout(poll, 10);
    };
    poll();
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
  const writes = (REC.writes = []);
  const __after = () => { const ch = fake.outputChannels.get('DSH'); if (ch) REC.channel = ch.lines; };
  setTimeout(__after, 50); setTimeout(__after, 400); setTimeout(__after, 900);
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


