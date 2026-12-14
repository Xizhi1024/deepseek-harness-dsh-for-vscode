'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { createWorkspaceContext } = require('../src/workspaceContext');

function createHost({ folders = [], activeUri = null, activeFolder = null, values = {}, inspect = null } = {}) {
  return {
    Uri: {
      joinPath(base, child) { return { fsPath: path.join(base.fsPath, child) }; },
    },
    window: {
      activeTextEditor: activeUri ? { document: { uri: activeUri } } : null,
    },
    workspace: {
      workspaceFolders: folders,
      getConfiguration() {
        const settings = { get: (key, fallback) => values[key] ?? fallback };
        if (inspect) settings.inspect = inspect;
        return settings;
      },
      getWorkspaceFolder(uri) {
        return uri === activeUri ? activeFolder : undefined;
      },
    },
  };
}

test('workspace context reads normalized settings and stable storage path', () => {
  const vscode = createHost({
    values: { port: 4100, autoStart: false, closePolicy: 'never' },
  });
  const context = createWorkspaceContext(vscode, { globalStorageUri: { fsPath: 'D:\\state' } });
  assert.deepStrictEqual(context.config(), {
    host: '127.0.0.1',
    port: 4100,
    // No inspect() in this fake → the port counts as not explicitly set.
    portExplicitlySet: false,
    // Extension default: windows of one OS environment share one instance.
    shareMode: 'environment',
    autoStart: false,
    profile: 'web',
    closePolicy: 'never',
    runtimeManifestUrl: '',
    executablePath: '',
    launchMethod: 'auto',
    launchCommand: 'dsh',
    extraArgs: [],
    runtimeVersion: '',
    localPackageRoot: '',
    localNodePath: '',
    homeMode: 'shared',
    homePath: '',
    // Active-editor context default: path + selected text (user request
    // 2026-12-14); 'off' and 'metadata' degrade gracefully, unknown → default.
    contextActiveEditor: 'selection',
  });
  assert.strictEqual(context.registryFilePath(), path.join('D:\\state', 'dsh-instances.json'));
});

test('workspace context normalizes the active-editor context mode', () => {
  const withMode = (value) => createWorkspaceContext(
    createHost({ values: { 'context.activeEditor': value } }),
    { globalStorageUri: { fsPath: 'D:\\state' } }
  ).config().contextActiveEditor;
  assert.strictEqual(withMode('off'), 'off');
  assert.strictEqual(withMode('metadata'), 'metadata');
  assert.strictEqual(withMode('selection'), 'selection');
  assert.strictEqual(withMode('nonsense'), 'selection', 'unknown modes fall back to the default');
  assert.strictEqual(withMode(undefined), 'selection');
});

test('workspace context detects an explicitly pinned port and share mode overrides', () => {
  const vscode = createHost({
    values: { 'share.mode': 'window' },
    inspect: (key) => (key === 'port' ? { workspaceValue: 4100 } : undefined),
  });
  const context = createWorkspaceContext(vscode, { globalStorageUri: { fsPath: 'D:\\state' } });
  const config = context.config();
  assert.strictEqual(config.portExplicitlySet, true, 'a workspace-scoped dsh.port counts as explicit');
  assert.strictEqual(config.shareMode, 'window', 'the user-selected share mode wins');
});

test('workspace context falls back to the environment default on unknown share modes', () => {
  const vscode = createHost({ values: { 'share.mode': 'enviroment' /* typo */ } });
  const context = createWorkspaceContext(vscode, { globalStorageUri: { fsPath: 'D:\\state' } });
  assert.strictEqual(context.config().shareMode, 'environment');
});

test('workspace context reads a custom window-scoped profile', () => {
  const vscode = createHost({ values: { profile: 'dev' } });
  const context = createWorkspaceContext(vscode, { globalStorageUri: { fsPath: 'D:\\state' } });
  assert.strictEqual(context.config().profile, 'dev');
});

test('workspace context prefers the active editor root and falls back safely', () => {
  const first = { uri: { fsPath: 'D:\\first' } };
  const second = { uri: { fsPath: 'D:\\second' } };
  const activeUri = { scheme: 'file', path: '/second/file.js' };
  const active = createWorkspaceContext(createHost({
    folders: [first, second], activeUri, activeFolder: second,
  }), { globalStorageUri: { fsPath: 'D:\\state' } });
  assert.strictEqual(active.workspaceCwd(), 'D:\\second');

  const fallback = createWorkspaceContext(createHost({ folders: [first, second] }), {
    globalStorageUri: { fsPath: 'D:\\state' },
  });
  assert.strictEqual(fallback.workspaceCwd(), 'D:\\first');

  const empty = createWorkspaceContext(createHost(), {
    globalStorageUri: { fsPath: 'D:\\state' },
  });
  assert.strictEqual(empty.workspaceCwd(), null);
  assert.strictEqual(empty.sameRoot(null, null), true);
  assert.strictEqual(empty.sameRoot(null, 'D:\\first'), false);
});
