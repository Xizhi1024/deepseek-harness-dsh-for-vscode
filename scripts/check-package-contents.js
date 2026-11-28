'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const vsceEntry = path.join(path.dirname(require.resolve('@vscode/vsce/package.json')), 'vsce');
// Test seam for hosts that cannot spawn piped children (sandboxed runners):
// DSH_VSCE_LIST_FILE supplies the `vsce ls --no-dependencies` output verbatim.
let result;
if (process.env.DSH_VSCE_LIST_FILE) {
  const fsOnce = require('node:fs');
  result = { status: 0, stdout: fsOnce.readFileSync(process.env.DSH_VSCE_LIST_FILE, 'utf8'), stderr: '' };
} else {
  result = spawnSync(process.execPath, [vsceEntry, 'ls', '--no-dependencies'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  });
}
if (result.status !== 0) {
  process.stderr.write(result.stderr || result.stdout || 'vsce ls failed\n');
  process.exit(result.status || 1);
}

const files = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
const forbidden = [
  /^\.agents\//i,
  /^\.dsh-[^/]+\//i,
  /^PLAN-/i,
  /^HANDOFF-/i,
  /^planning\//i,
  /^VERSIONS\.md$/i,
  /^USABILITY-AUDIT\.md$/i,
  /^\.git(?:hub)?\//i,
  /^\.vscode(?:-test)?\//i,
  /^ci\//i,
  /^docs\//i,
  /^\.tmp-/i,
  /^scripts\//i,
  // Any test directory, root or nested (the integration package's suite must
  // never ship either).
  /(?:^|\/)test\//i,
  /(?:^|\/)node_modules\//i,
  /(?:^|\/)\.env(?:\.|$)/i,
  /(?:^|\/)(?:credentials?|secrets?)(?:\.|\/|$)/i,
  /\.log$/i,
  /\.vsix$/i,
  /^thinking-effort-loaded\.json$/i,
];
const rejected = files.filter((file) => forbidden.some((pattern) => pattern.test(file)));
assert.deepStrictEqual(rejected, [], `Forbidden package entries: ${rejected.join(', ')}`);

// Required-entry list reflects the subtraction keep set: the local-runtime
// launch path (no provisioning pipeline), the webview/session/bridge surface
// and the 0.2.2-rc.1-only integration package.
for (const required of [
  'package.json',
  'LICENSE',
  'README.md',
  'README.zh-CN.md',
  'CHANGELOG.md',
  'src/extension.js',
  'src/lifecycle.js',
  'src/startupGate.js',
  'src/loopbackAuth.js',
  'src/managedRuntimeLaunch.js',
  'src/embedOverlay.js',
  'src/dshIntegration.js',
  'src/interactionBridge.js',
  'src/threadAttachment.js',
  'src/editorContext.js',
  'src/versionedBridgeServer.js',
  'src/serverManager.js',
  'src/sessionNavigation.js',
  'src/textDocumentBridge.js',
  'src/types.js',
  'src/vscodeFacade.js',
  'src/webviewHtml.js',
  'src/webviewMessages.js',
  'src/workspaceContext.js',
  'src/commands/addFileToThread.js',
  'src/commands/cleanupOrphans.js',
  'src/commands/shell.js',
  'src/protocol/ch1.js',
  'src/protocol/webview.js',
  'src/protocol/runtime.js',
  'src/runtime/identity.js',
  'src/runtime/compatibility.js',
  'src/runtime/supervisor.js',
  'src/runtime/client.js',
  'src/session/coordinator.js',
  'src/session/browserProxy.js',
  'runtime-integration/dsh-vscode-integration/package.json',
  'runtime-integration/dsh-vscode-integration/lib/index.js',
  'runtime-integration/dsh-vscode-integration/lib/client.js',
  'runtime-integration/dsh-vscode-integration/lib/client.dsh020.js',
  'runtime-integration/dsh-vscode-integration/lib/client.sessionBridge.js',
  'runtime-integration/dsh-vscode-integration/lib/runtimeFacade.js',
  'runtime-integration/dsh-vscode-integration/lib/adapters/dsh020.js',
  'runtime-integration/dsh-vscode-integration/lib/adapters/dsh022rc1.js',
  'runtime-integration/dsh-vscode-integration/contracts/runtime-v1.json',
  'runtime-integration/dsh-vscode-integration/contracts/session-bridge-v1.json',
  'runtime-integration/dsh-vscode-integration/contracts/validate.cjs',
]) {
  assert.ok(files.includes(required), `Required package entry is missing: ${required}`);
}
// Bundled-integration gate (1.1.1): the 1.0.0 VSIX shipped a stale
// runtime-integration snapshot — its client.js predated the dsh_session
// session-follow bridge (KNOWN_ISSUES #6/#9), and every activation of that
// build synced the regressed file into the DSH profile. vsce packages (and
// lists) from the working tree, so a tree-vs-tree comparison can never
// catch that; the guard here compares the working tree against git HEAD:
// a release must carry committed integration code, byte for byte.
const integrationRoot = 'runtime-integration/dsh-vscode-integration';
const fs = require('node:fs');

const bundledIntegration = files
  .filter((entry) => entry.startsWith(`${integrationRoot}/`))
  .sort();
const treeIntegration = [];
const walk = (dir) => {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) {
      walk(full);
      continue;
    }
    // Mirror .vscodeignore: **/*.log, **/codemap.md and the package's own
    // test/ suite (runtime-integration/**/test/**) never ship.
    if (item.name.endsWith('.log')) continue;
    if (item.name === 'codemap.md') continue;
    const relative = path.relative(process.cwd(), full).split(path.sep).join('/');
    if (/(?:^|\/)test\//.test(relative)) continue;
    treeIntegration.push(relative);
  }
};
walk(path.join(process.cwd(), integrationRoot));
treeIntegration.sort();
assert.deepStrictEqual(
  bundledIntegration,
  treeIntegration,
  'Bundled runtime-integration file set must match the working tree exactly (missing or extra files)',
);

// Sandboxed hosts leak GIT_CONFIG_COUNT/GIT_CONFIG_VALUE_* pairs that make
// every git invocation exit 128 ("missing config key"); strip them and pin
// safe.directory so the gate works in any environment. Hosts that cannot
// spawn piped children at all supply the equivalent combined porcelain
// output through DSH_GIT_STATUS_FILE (empty file = clean tree).
const gitEnv = { ...process.env };
for (const key of Object.keys(gitEnv)) {
  if (key.startsWith('GIT_CONFIG_')) delete gitEnv[key];
}
function gitStatusFor(rel) {
  if (process.env.DSH_GIT_STATUS_FILE) {
    const cached = gitStatusFor.cache ??= new Set(
      fs.readFileSync(process.env.DSH_GIT_STATUS_FILE, 'utf8').split(/\r?\n/)
        .map((line) => line.slice(3).trim()).filter(Boolean));
    return cached.has(rel) ? 'diverges' : '';
  }
  const status = spawnSync('git', ['-c', 'safe.directory=*', 'status', '--porcelain', '--', rel], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: gitEnv,
  });
  assert.strictEqual(status.status, 0, 'git status failed for ' + rel);
  return status.stdout.trim();
}
for (const rel of treeIntegration) {
  // git status --porcelain is empty only when the working-tree file matches the
  // committed content (after clean filters such as CRLF normalization).
  assert.strictEqual(
    gitStatusFor(rel),
    '',
    'runtime-integration file diverges from HEAD (commit or revert before packaging - the 1.0.0 VSIX shipped such a stale snapshot): ' + rel,
  );
}

const clientJs = fs.readFileSync(path.join(process.cwd(), integrationRoot, 'lib/client.js'), 'utf8');
assert.ok(
  clientJs.includes('startEmbeddedSessionFollow'),
  'runtime-integration client.js lost the dsh_session session-follow bridge (KNOWN_ISSUES #6/#9 regression canary)',
);

console.log(`Package-content gate passed for ${files.length} files.`);
