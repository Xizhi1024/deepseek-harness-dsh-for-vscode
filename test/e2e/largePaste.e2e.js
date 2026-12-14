'use strict';

// Real-VS Code E2E for the composer large-paste attachment guard (R26).
//
// Launches VS Code (the installed build named by VSCODE_TEST_EXECUTABLE, else
// the bundled 1.106 archive under .vscode-test/) with this repository as the
// development extension, an isolated DSH home and
// the workspace-local DSH 0.2.2-rc.1 install on PATH (see "Runtime" below),
// then drives the REAL embedded composer over CDP (Playwright connectOverCDP):
//   1. a native Ctrl+V with a small clipboard must land in the editor as text;
//   2. a native Ctrl+V with a >256 KB clipboard must NOT land in the editor —
//      the guard turns it into one application/octet-stream file upload named
//      pasted-*.txt and the composer shows a file card.
// The in-host suite (./suite/index.js) opens the sidebar and asserts the
// driver result; VS Code exits with the suite's exit code.
//
// Runtime: install an exact supported DSH version into the prefix this
// runner puts on PATH. DSH_E2E_RUNTIME_PREFIX can override the local prefix:
//   node "C:\Program Files\nodejs\node_modules\npm\bin\npm-cli.js" install \
//     --prefix .vscode-test/e2e-runtime --cache .vscode-test/npm-cache @deepseek-ai/dsh@0.2.2-rc.1
// Playwright: DSH_E2E_PLAYWRIGHT may point at a playwright-core package;
//             the default is the copy shipped with the global @playwright/cli.
// Run: npm run test:e2e:paste   (or: node test/e2e/largePaste.e2e.js)

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { isTargetRuntimeVersion } = require('../../src/runtime/compatibility');

const ROOT = path.resolve(__dirname, '..', '..');
// Same override as test/extension-host/run.js: any installed VS Code >= 1.106.
const CODE_EXE = process.env.VSCODE_TEST_EXECUTABLE
  || path.join(ROOT, '.vscode-test', 'vscode-win32-x64-archive-1.106.0', 'Code.exe');
const RUNTIME_PREFIX = process.env.DSH_E2E_RUNTIME_PREFIX || path.join(ROOT, '.vscode-test', 'e2e-runtime');
const PLAYWRIGHT_CORE = process.env.DSH_E2E_PLAYWRIGHT
  || 'C:\\Users\\MSI\\AppData\\Roaming\\npm\\node_modules\\@playwright\\cli\\node_modules\\playwright-core';
const DEBUG_PORT = 9400 + (process.pid % 500);
const SMALL = 'small paste control line\n';
const LARGE_MARKER = 'LARGE-PASTE-MARKER';
const LARGE = LARGE_MARKER + '\n' + '多行粘贴回归用例  '.repeat(4).concat('\n').repeat(25000);
const STATE_DIR = path.join(ROOT, '.vscode-test', 'e2e-' + process.pid);
const RESULT_PATH = path.join(STATE_DIR, 'driver-result.json');
const HOST_ONLY_ENV_KEYS = ['ELECTRON_RUN_AS_NODE', 'VSCODE_CODE_CACHE_PATH', 'VSCODE_CRASH_REPORTER_PROCESS_TYPE',
  'VSCODE_CWD', 'VSCODE_ESM_ENTRYPOINT', 'VSCODE_HANDLES_UNCAUGHT_ERRORS', 'VSCODE_IPC_HOOK', 'VSCODE_NLS_CONFIG', 'VSCODE_PID'];

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function prepareState() {
  const dirs = {
    DSH_HOME: path.join(STATE_DIR, 'dsh-home'),
    DSH_VSCODE_STORAGE_ROOT: path.join(STATE_DIR, 'extension-storage'),
    USERPROFILE: path.join(STATE_DIR, 'user-home'),
    APPDATA: path.join(STATE_DIR, 'appdata'),
    LOCALAPPDATA: path.join(STATE_DIR, 'localappdata'),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  // A fresh home opens the modal "Preview Notice" (dsh-client-ui-settings-
  // models) before the composer can take focus; acknowledge it up front the
  // way its own Continue button would (ui-settings-general.welcomeNoticeVersion).
  fs.writeFileSync(path.join(dirs.DSH_HOME, 'settings.yaml'),
    'ui-settings-general:\n  welcomeNoticeVersion: "2026-09-28.1"\n');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(PATH|PATHEXT|SystemRoot|ComSpec|WINDIR|TEMP|TMP|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|ProgramFiles|ProgramData)$/i.test(name)));
  for (const key of HOST_ONLY_ENV_KEYS) delete env[key];
  // The resolver probes PATH shims (dsh.cmd) before layout guesses and takes
  // the first package it finds; drop every other dsh shim from PATH so the
  // machine's global install (another version) cannot shadow the test runtime.
  const rawPath = env.PATH || env.Path || '';
  const pathKey = env.PATH ? 'PATH' : 'Path';
  const kept = rawPath.split(path.delimiter).filter((segment) => segment.trim()
    && !fs.existsSync(path.join(segment.trim(), 'dsh.cmd'))
    && !fs.existsSync(path.join(segment.trim(), 'dsh.ps1')));
  Object.assign(env, dirs, {
    DSH_E2E_RESULT: RESULT_PATH,
    NPM_CONFIG_PREFIX: RUNTIME_PREFIX,
    [pathKey]: [RUNTIME_PREFIX, ...kept].join(path.delimiter),
  });
  if (env.Path && !env.PATH) { env.PATH = env.Path; delete env.Path; }
  return env;
}

function assertRuntimeInstalled() {
  const manifest = path.join(RUNTIME_PREFIX, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
  assert.ok(fs.existsSync(manifest), 'DSH is missing from ' + RUNTIME_PREFIX);
  const { version } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.ok(isTargetRuntimeVersion(version), 'Unsupported DSH E2E runtime: ' + version);
}

function launchCode(env) {
  const args = [
    '--extensionDevelopmentPath=' + ROOT,
    '--extensionTestsPath=' + path.join(__dirname, 'suite'),
    '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window',
    '--remote-debugging-port=' + DEBUG_PORT,
    '--user-data-dir=' + path.join(STATE_DIR, 'user-data'),
    '--extensions-dir=' + path.join(STATE_DIR, 'extensions'),
    // Own fixture: the extension-host smoke fixture disables dsh.autoStart.
    path.resolve(__dirname, 'fixture'),
  ];
  const child = spawn(CODE_EXE, args, { env, stdio: 'inherit' });
  return new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
}

async function waitForDebugEndpoint(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch('http://127.0.0.1:' + DEBUG_PORT + '/json/version');
      if (response.ok) return;
    } catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error('VS Code CDP endpoint did not come up');
}

async function findComposerFrame(browser, timeoutMs, snapshots) {
  const deadline = Date.now() + timeoutMs;
  let nextSnapshot = 0;
  while (Date.now() < deadline) {
    if (Date.now() >= nextSnapshot) {
      nextSnapshot = Date.now() + 15000;
      snapshots.push(await cdpSnapshot(browser));
    }
    for (const context of browser.contexts()) {
      for (const page of context.pages()) {
        for (const frame of page.frames()) {
          if (frame.url().includes('dsh_embed=vscode')) {
            try {
              // The intake's hidden file input is never visible: wait for the DOM,
              // not for visibility (its enabled state is the guard's own gate).
              await frame.waitForSelector('[data-composer-card] input[type="file"]:not([disabled])', { state: 'attached', timeout: 15000 });
              await frame.waitForSelector('[data-composer-input="true"]', { timeout: 15000 });
              return { page, frame };
            } catch { /* composer not mounted yet: the surface reloads while the runtime boots */ }
          }
        }
      }
    }
    await sleep(1000);
  }
  // Self-diagnosis: show what the embedded page rendered instead of a composer.
  const seen = new Error('embedded DSH composer frame never became ready');
  for (const context of browser.contexts()) {
    for (const page of context.pages()) {
      for (const frame of page.frames()) {
        if (!frame.url().includes('dsh_embed=vscode')) continue;
        seen.frame = await describeFrame(frame);
        await page.screenshot({ path: path.join(STATE_DIR, 'no-composer.png') }).catch(() => {});
        break;
      }
    }
  }
  throw seen;
}

/** Close modal notices (the fresh-home "Preview Notice") that intercept pointer
 * events. Only aria-modal dialogs are touched: the sidebar's "Workspaces"
 * panel is a non-modal role=dialog and must stay as it is. The notice keeps a
 * copy button after its confirm button, so the confirm is picked by text. */
async function dismissOverlays(page, frame) {
  const seen = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const dialogs = frame.locator('[role="dialog"][aria-modal="true"]');
    if ((await dialogs.count()) === 0) return seen;
    const dialog = dialogs.first();
    const buttons = dialog.locator('button');
    const inventory = await buttons.evaluateAll((nodes) => nodes.map((node) => ({
      text: (node.textContent || '').trim().slice(0, 40),
      aria: node.getAttribute('aria-label'),
      disabled: node.disabled === true,
    })));
    seen.push({
      text: (await dialog.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160),
      alert: await dialog.locator('[role="alert"]').allInnerTexts().catch(() => []),
      buttons: inventory,
    });
    for (const box of await dialog.locator('input[type="checkbox"]').all()) await box.check({ force: true }).catch(() => {});
    const confirmPattern = /ok|got it|understood|understand|agree|accept|acknowledge|continue|close|知道|同意|确定|接受|继续|关闭/i;
    const index = inventory.findIndex((button) => !button.disabled && confirmPattern.test(button.text + ' ' + (button.aria || '')));
    if (index >= 0) {
      await buttons.nth(index).click({ timeout: 5000 }).catch(() => {});
    } else {
      const fallback = inventory.findIndex((button) => !button.disabled && button.text && !/copy/i.test(button.text + ' ' + (button.aria || '')));
      if (fallback >= 0) await buttons.nth(fallback).click({ timeout: 5000 }).catch(() => {});
      else await page.keyboard.press('Escape').catch(() => {});
    }
    await sleep(800);
  }
  return seen;
}

/** Focus the composer for a native paste. A real click is what gives the
 * cross-origin frame window focus; the programmatic fallback is recorded so a
 * run that lost focus explains itself. */
async function focusComposer(page, frame) {
  try {
    await frame.click('[data-composer-input="true"]', { timeout: 10000 });
    return 'click';
  } catch (error) {
    await frame.evaluate(() => document.querySelector('[data-composer-input="true"]').focus());
    return 'programmatic (' + String(error && error.message || error).split('\n')[0] + ')';
  }
}

/** Whether the embedded frame owns the keyboard focus and the composer is active. */
async function focusState(frame) {
  return frame.evaluate(() => ({
    hasFocus: document.hasFocus(),
    activeIsComposer: Boolean(document.activeElement && document.activeElement.hasAttribute('data-composer-input')),
  }));
}

/** What the embedded DSH page shows, for a run that never reached a composer. */
async function describeFrame(frame) {
  return frame.evaluate(() => {
    const q = (selector) => document.querySelector(selector);
    const input = q('[data-composer-card] input[type="file"]');
    return {
      readyState: document.readyState,
      title: document.title,
      composerCard: Boolean(q('[data-composer-card]')),
      composerInput: Boolean(q('[data-composer-input="true"]')),
      fileInput: input ? { disabled: input.disabled } : null,
      text: (document.body && document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 500),
    };
  }).catch((error) => ({ error: String(error && error.message || error) }));
}

/** Raw CDP target list plus Playwright's view of it, for a truncated run. */
async function cdpSnapshot(browser) {
  const at = new Date().toISOString();
  let targets = [];
  try {
    targets = (await (await fetch('http://127.0.0.1:' + DEBUG_PORT + '/json/list')).json())
      .map((target) => target.type + ' ' + String(target.url).replace(/dsh_bridge_nonce=[^&]+/, 'dsh_bridge_nonce=…').slice(0, 120));
  } catch (error) {
    targets = ['list failed: ' + String(error && error.message || error)];
  }
  const pages = browser.contexts().map((context) => context.pages().map((page) => ({
    url: page.url().slice(0, 120),
    frames: page.frames().map((frame) => frame.url().replace(/dsh_bridge_nonce=[^&]+/, 'dsh_bridge_nonce=…').slice(0, 160)),
  })));
  return { at, targets, pages };
}

function writeClipboardFixture(text) {
  // Use the OS clipboard. In the iframe navigator.clipboard is wrapped by
  // the bridge, whose size limit makes it unsuitable for the large fixture.
  const file = path.join(STATE_DIR, 'clipboard-fixture.txt');
  fs.writeFileSync(file, text, 'utf8');
  execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-STA', '-Command',
    '$ErrorActionPreference = "Stop"; Set-Clipboard -Value ([IO.File]::ReadAllText($env:DSH_E2E_CLIPBOARD_FIXTURE))',
  ], { env: { ...process.env, DSH_E2E_CLIPBOARD_FIXTURE: file }, windowsHide: true, timeout: 10000 });
}

async function drive(browser, result) {
  const steps = {};
  result.steps = steps;
  const uploads = [];
  browser.contexts().forEach((context) => context.pages().forEach((page) => {
    page.on('response', (response) => {
      const request = response.request();
      const url = new URL(response.url());
      const name = url.searchParams.get('name');
      if (request.method() === 'POST' && url.pathname === '/api/session/uploadFileBinary' && name?.startsWith('pasted-')) {
        uploads.push({ origin: url.origin, name, status: response.status(), type: request.headers()['content-type'] || '' });
      }
    });
  }));
  const snapshots = [];
  result.snapshots = snapshots;
  const { page, frame } = await findComposerFrame(browser, 210000, snapshots);
  steps.frameUrl = frame.url().replace(/dsh_bridge_nonce=[^&]+/, 'dsh_bridge_nonce=…');
  const origin = new URL(frame.url()).origin;
  steps.overlays = await dismissOverlays(page, frame);

  // Bubble-phase recorder: what reaches the composer's own PASTE handler after
  // the capture-phase guard had its say (defaultPrevented is the guard's).
  await frame.evaluate(() => {
    window.__pasteLog = [];
    document.addEventListener('paste', (event) => {
      const data = event.clipboardData;
      const files = Array.from(data?.items || []).filter((item) => item.kind === 'file').map((item) => {
        const file = item.getAsFile();
        return file && { name: file.name, size: file.size, type: file.type };
      });
      window.__pasteLog.push({
        trusted: event.isTrusted,
        textLength: data ? (data.getData('text/plain') || '').length : 0,
        files,
        prevented: event.defaultPrevented,
      });
    }, false);
  });
  // A native Ctrl+V needs the editing command in the focused frame's own
  // renderer: dispatch it on the iframe's CDP session, not the workbench page.
  const cdp = await page.context().newCDPSession(frame);
  const paste = async () => {
    const key = { key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 };
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key, commands: ['paste'] });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  };
  const editorHas = (text) => frame.waitForFunction(
    (needle) => (document.querySelector('[data-composer-input="true"]')?.textContent || '').includes(needle),
    text.trim(), { timeout: 15000 });
  /** Native paste through the frame's own renderer; the workbench-level key is the fallback. */
  const pasteAndLand = async (text) => {
    await paste();
    try {
      await Promise.race([editorHas(text), sleep(5000).then(() => { throw new Error('no text within 5s'); })]);
      return 'cdp-session';
    } catch {
      await page.keyboard.press('Control+V');
      await editorHas(text);
      return 'workbench-key';
    }
  };

  writeClipboardFixture(SMALL);
  steps.smallFocus = await focusComposer(page, frame);
  steps.smallFocusState = await focusState(frame);
  steps.smallPasteRoute = await pasteAndLand(SMALL);
  steps.smallPasteInEditor = true;
  steps.pasteLogAfterSmall = await frame.evaluate(() => window.__pasteLog);

  // Windows can normalize LF to CRLF on native paste.
  writeClipboardFixture(LARGE);
  steps.clipboardLarge = {
    lfBytes: Buffer.byteLength(LARGE),
    crlfBytes: Buffer.byteLength(LARGE.replace(/\n/g, '\r\n')),
  };
  steps.largeFocus = await focusComposer(page, frame);
  steps.largeFocusState = await focusState(frame);
  await paste();
  await frame.waitForFunction(
    () => /pasted-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.txt/.test(document.querySelector('[data-composer-card]')?.textContent || ''),
    null, { timeout: 30000 });
  steps.fileCardSeen = true;
  steps.pasteLogAfterLarge = await frame.evaluate(() => window.__pasteLog);
  const largeEvents = steps.pasteLogAfterLarge.slice(steps.pasteLogAfterSmall.length);
  assert.strictEqual(largeEvents.length, 1, 'only the synthetic file paste should reach the composer');
  const [filePaste] = largeEvents;
  assert.strictEqual(filePaste.trusted, false);
  assert.strictEqual(filePaste.prevented, true, 'the composer must accept the file paste');
  assert.strictEqual(filePaste.textLength, 0);
  assert.strictEqual(filePaste.files.length, 1);
  const [file] = filePaste.files;
  assert.match(file.name, /^pasted-.*\.txt$/);
  assert.strictEqual(file.type, 'text/plain');
  assert.ok([steps.clipboardLarge.lfBytes, steps.clipboardLarge.crlfBytes].includes(file.size),
    'the attachment must contain the full UTF-8 clipboard text');

  const editorText = await frame.evaluate(() => document.querySelector('[data-composer-input="true"]')?.textContent || '');
  steps.editorTextAfterLargePaste = editorText.length;
  assert.ok(!editorText.includes(LARGE_MARKER), 'oversized paste must not reach the editor');
  assert.ok(editorText.includes(SMALL.trim()), 'the earlier small paste must survive untouched');

  // A file card can appear before upload succeeds. Match the response to
  // the attachment we saw in this exact composer.
  const deadline = Date.now() + 60000;
  const matchingUpload = () => uploads.find((entry) => entry.origin === origin && entry.name === file.name);
  while (Date.now() < deadline) {
    if (matchingUpload()) break;
    await sleep(250);
  }
  steps.cardText = await frame.evaluate(() => (document.querySelector('[data-composer-card]')?.textContent || '').replace(/\s+/g, ' ').slice(0, 300));
  steps.uploads = uploads;
  const upload = matchingUpload();
  assert.ok(upload, 'the staged text attachment must reach uploadFileBinary');
  assert.strictEqual(upload.status, 200, 'the staged text attachment must upload successfully');
  assert.match(upload.type, /^application\/octet-stream\b/);
  steps.uploadCompleted = true;

  // Exercise the original freeze path when file intake is unavailable.
  const input = frame.locator('[data-composer-card] input[type="file"]');
  await input.evaluate((element) => { element.disabled = true; });
  await paste();
  await frame.locator('[data-dsh-vscode-paste-notice]').waitFor({ timeout: 5000 });
  const afterBlocked = await frame.locator('[data-composer-input="true"]').textContent();
  assert.strictEqual(afterBlocked, editorText, 'a blocked paste must leave the draft intact');
  assert.strictEqual((await frame.evaluate(() => window.__pasteLog)).length, steps.pasteLogAfterLarge.length,
    'a blocked oversized paste must not reach the composer');
  steps.blockedWithIntakeDisabled = true;
  return steps;
}

async function main() {
  assert.ok(fs.existsSync(CODE_EXE), 'VS Code executable is missing (set VSCODE_TEST_EXECUTABLE or install the 1.106 archive): ' + CODE_EXE);
  assertRuntimeInstalled();
  const { chromium } = require(PLAYWRIGHT_CORE);
  const env = prepareState();
  const exited = launchCode(env);
  let browser = null;
  const result = { ok: false, debugPort: DEBUG_PORT };
  try {
    await waitForDebugEndpoint(120000);
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + DEBUG_PORT);
    Object.assign(result, await drive(browser, result));
    result.ok = true;
  } catch (error) {
    result.error = String(error && error.stack || error);
    if (error && error.frame) result.frame = error.frame;
    if (result.snapshots) result.snapshots = result.snapshots.slice(-4);
    try {
      const pages = browser ? browser.contexts().flatMap((context) => context.pages()) : [];
      for (const [index, page] of pages.entries()) {
        await page.screenshot({ path: path.join(STATE_DIR, 'failure-' + index + '.png') });
      }
      result.pages = pages.map((page) => page.url().slice(0, 160));
    } catch { /* best effort */ }
  } finally {
    fs.writeFileSync(RESULT_PATH, JSON.stringify(result, null, 2));
  }
  const { code, signal } = await exited;
  console.log('[e2e] VS Code exit', { code, signal });
  console.log('[e2e] result', JSON.stringify(result, null, 2));
  console.log('[e2e] state dir', STATE_DIR);
  assert.strictEqual(result.ok, true, result.error || 'driver failed');
  assert.strictEqual(code, 0, 'in-host suite must pass (exit code)');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
