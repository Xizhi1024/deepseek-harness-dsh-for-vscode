'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { activateWithDependencies, deactivate, FEATURE_CATALOG } = require('../../src/extension');
const { VIEW_ID } = require('../../src/types');

function disposable() {
  return { dispose() {} };
}

function createFakeVscode(configOverrides = {}) {
  const commands = new Map();
  const registrations = {};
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
    Range: class Range {
      constructor(startLine, startCharacter, endLine, endCharacter) {
        this.start = { line: startLine, character: startCharacter };
        this.end = { line: endLine, character: endCharacter };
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
          items: [],
          selectedItems: [],
          canPickMany: false,
          placeholder: '',
          onDidAccept() {},
          onDidHide() {},
          show() {},
          dispose() {},
        };
      },
      createStatusBarItem() {
        return { show() {}, text: '', tooltip: '' };
      },
      onDidChangeActiveTextEditor() { return disposable(); },
      onDidChangeTextEditorSelection() { return disposable(); },
      registerWebviewViewProvider(id, provider, options) {
        registrations.webview = { id, provider, options };
        return disposable();
      },
      async showTextDocument() {},
      async showErrorMessage() {},
      async showInformationMessage() {},
      async showWarningMessage() {},
    },
    workspace: {
      workspaceFolders: [],
      isTrusted: true,
      getConfiguration() {
        return { get: (key, fallback) => configuration[key] ?? fallback };
      },
      getWorkspaceFolder() { return undefined; },
      onDidChangeConfiguration() { return disposable(); },
      onDidChangeWorkspaceFolders() { return disposable(); },
      async openTextDocument() { return {}; },
    },
  };
  return { api, commands, registrations };
}

const managerStub = () => ({
  cancelPending() {},
  hasOwnedChild() { return false; },
  async stop() {},
});

test('dsh.features.statusbar-basic=false skips status bar creation while the rest still wires', async () => {
  const fake = createFakeVscode({ 'features.statusbar-basic': false });
  let statusBarCalls = 0;
  fake.api.window.createStatusBarItem = () => {
    statusBarCalls += 1;
    return { show() {}, text: '', tooltip: '' };
  };
  const context = {
    globalStorageUri: { fsPath: path.join(os.tmpdir(), `dsh-ext-features-off-${process.pid}`) },
    subscriptions: [],
  };

  await activateWithDependencies(context, {
    vscode: fake.api,
    async startTextDocumentBridge() { return { env: {}, async close() {} }; },
    async startVersionedBridge() { return { env: {}, async close() {} }; },
    createServerManager() { return managerStub(); },
    async ensureManagedRuntime() { throw new Error('autoStart=false must not resolve the managed runtime'); },
  });

  assert.strictEqual(statusBarCalls, 0, 'no status bar item may be created while the feature is off');
  assert.strictEqual(fake.registrations.webview.id, VIEW_ID, 'core-sidebar provider must still register');
  for (const command of [
    'dsh.openInBrowser',
    'dsh.restartServer',
    'dsh.stopServer',
    'dsh.addFileToThread',
  ]) {
    assert.ok(fake.commands.has(command), command + ' must still be registered');
  }
  assert.ok(!fake.commands.has('dsh.diagnose'), 'dsh.diagnose was cut with the diagnostics surface');

  await deactivate();
});

test('default config creates the status bar item exactly once at activation', async () => {
  const fake = createFakeVscode();
  let statusBarCalls = 0;
  fake.api.window.createStatusBarItem = () => {
    statusBarCalls += 1;
    return { show() {}, text: '', tooltip: '' };
  };
  const context = {
    globalStorageUri: { fsPath: path.join(os.tmpdir(), `dsh-ext-features-on-${process.pid}`) },
    subscriptions: [],
  };

  await activateWithDependencies(context, {
    vscode: fake.api,
    async startTextDocumentBridge() { return { env: {}, async close() {} }; },
    async startVersionedBridge() { return { env: {}, async close() {} }; },
    createServerManager() { return managerStub(); },
    async ensureManagedRuntime() { throw new Error('autoStart=false must not resolve the managed runtime'); },
  });

  assert.strictEqual(statusBarCalls, 1, 'the default-on indicator feature creates the item once');

  await deactivate();
});

test('A1/U1: the status bar indicator is a clickable sidebar toggle', async () => {
  const fake = createFakeVscode();
  const items = [];
  fake.api.window.createStatusBarItem = () => {
    const item = { show() {}, text: '', tooltip: '', command: undefined };
    items.push(item);
    return item;
  };
  const context = {
    globalStorageUri: { fsPath: path.join(os.tmpdir(), `dsh-a1-statusbar-${process.pid}`) },
    subscriptions: [],
  };

  await activateWithDependencies(context, {
    vscode: fake.api,
    async startTextDocumentBridge() { return { env: {}, async close() {} }; },
    async startVersionedBridge() { return { env: {}, async close() {} }; },
    createServerManager() { return managerStub(); },
    async ensureManagedRuntime() { throw new Error('autoStart=false must not resolve the managed runtime'); },
  });

  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].command, 'dsh.focusSidebar', 'clicking the indicator toggles the DSH sidebar');

  await deactivate();
});

test('subtraction: settings changes never prompt for a restart (prompt surface was cut)', async () => {
  const fake = createFakeVscode();
  let configHandler = null;
  fake.api.workspace.onDidChangeConfiguration = (handler) => {
    configHandler = handler;
    return disposable();
  };
  const prompts = [];
  fake.api.window.showInformationMessage = async (message, ...choices) => {
    prompts.push({ message, choices });
    return choices[0];
  };
  const executed = [];
  fake.api.commands.executeCommand = async (id) => { executed.push(id); };
  const context = {
    globalStorageUri: { fsPath: path.join(os.tmpdir(), `dsh-a2-restart-prompt-${process.pid}`) },
    subscriptions: [],
  };

  await activateWithDependencies(context, {
    vscode: fake.api,
    async startTextDocumentBridge() { return { env: {}, async close() {} }; },
    async startVersionedBridge() { return { env: {}, async close() {} }; },
    createServerManager() { return managerStub(); },
  });
  assert.ok(configHandler, 'the configuration-change handler must be registered');

  // The cut injection-class keys no longer exist; any stray change event must
  // fall through to the reconciler path without ever prompting.
  configHandler({ affectsConfiguration: (key) => key === 'dsh.fim.baseUrl' });
  configHandler({ affectsConfiguration: (key) => key === 'dsh.bridge.terminal' });
  configHandler({ affectsConfiguration: () => false });
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.strictEqual(prompts.length, 0, 'no restart prompt may ever appear after the subtraction');
  assert.ok(!executed.includes('dsh.restartServer'), 'no implicit restart may be triggered by a prompt');

  await deactivate();
});

test('session commands fail closed on an adopted external runtime without a verified handshake', async (t) => {
  const http = require('node:http');
  const apiServer = http.createServer((req, res) => {
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  t.after(() => apiServer.close());
  const port = apiServer.address().port;

  const fake = createFakeVscode({ port });
  const executed = [];
  fake.api.commands.executeCommand = async (id) => { executed.push(id); };
  const errors = [];
  fake.api.window.showErrorMessage = async (message) => { errors.push(message); };
  // An adopted external instance (owned: false) has no verified integration
  // handshake — the subtraction removed the legacy REST session path, so the
  // session commands must fail closed instead of mutating it.
  const handle = { url: `http://127.0.0.1:${port}`, host: '127.0.0.1', port, pid: 4242, owned: false,
    resolvedRuntime: { dshVersion: '0.2.2-rc.1' } };
  const context = {
    globalStorageUri: { fsPath: path.join(os.tmpdir(), `dsh-a4-session-failclosed-${process.pid}`) },
    subscriptions: [],
  };

  await activateWithDependencies(context, {
    vscode: fake.api,
    async startTextDocumentBridge() { return { env: {}, async close() {} }; },
    async startVersionedBridge() { return { env: {}, async close() {} }; },
    createServerManager() {
      return { ...managerStub(), async ensureServer() { return handle; } };
    },
  });

  await fake.commands.get('dsh.newSession')();
  assert.ok(errors.length > 0, 'newSession surfaces an error on an unverified external runtime');
  assert.ok(!executed.includes('dsh.focusSidebar'), 'a failed newSession must not reveal the sidebar');

  errors.length = 0;
  await fake.commands.get('dsh.switchSession')();
  assert.ok(errors.length > 0, 'switchSession surfaces an error on an unverified external runtime');
  assert.ok(!executed.includes('dsh.focusSidebar'), 'a failed switchSession must not reveal the sidebar');

  await deactivate();
});

test('FEATURE_CATALOG carries the frozen R25 layers', () => {
  const layers = Object.fromEntries(FEATURE_CATALOG.map((entry) => [entry.id, entry.layer]));
  assert.deepStrictEqual(layers, {
    'core-server': 'L0',
    'core-sidebar': 'L0',
    'clipboard-bridge': 'L1',
    'thread-attachment': 'L1',
    'editor-links': 'L1',
    'statusbar-basic': 'L1',
    'theme-follow': 'L1',
    'changes-review': 'L2',
    'ctrl-k': 'L2',
    'ctrl-i': 'L2',
  });
});
