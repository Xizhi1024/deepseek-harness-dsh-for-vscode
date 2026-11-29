'use strict';

// In-extension-host half of the real-VS Code paste E2E (driver:
// ../largePaste.e2e.js). VS Code loads this module through
// --extensionTestsPath: activate the development extension, open the DSH
// sidebar so the webview and its embedded composer come up, then wait for the
// CDP driver's result file and assert it. Every step is appended to
// <result>.host.log so a truncated run still explains itself.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vscode = require('vscode');

async function run() {
  const resultPath = process.env.DSH_E2E_RESULT;
  assert.ok(resultPath, 'DSH_E2E_RESULT must point at the driver result file');
  const timeoutMs = Number(process.env.DSH_E2E_TIMEOUT_MS || 420000);
  const logPath = resultPath + '.host.log';
  const log = (line) => { try { fs.appendFileSync(logPath, new Date().toISOString() + ' ' + line + '\n'); } catch { /* best effort */ } };
  log('suite start');
  try {
    const extension = vscode.extensions.getExtension('Xizhi1024.dsh-vs-sidebar');
    assert.ok(extension, 'development extension must be discoverable');
    await extension.activate();
    assert.strictEqual(extension.isActive, true);
    log('extension active');

    await vscode.commands.executeCommand('dsh.focusSidebar');
    log('focusSidebar done');
    fs.writeFileSync(resultPath + '.host-ready', JSON.stringify({ active: extension.isActive }));

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(resultPath)) {
        const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
        log('driver result read: ok=' + result.ok);
        assert.strictEqual(result.ok, true, JSON.stringify(result, null, 2));
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.fail('CDP driver produced no result before the deadline');
  } catch (error) {
    log('suite failed: ' + (error && error.stack || error));
    throw error;
  }
}

module.exports = { run };
