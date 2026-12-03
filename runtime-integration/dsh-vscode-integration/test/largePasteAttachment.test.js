'use strict';

// Regression tests for the embedded composer large-paste attachment guard in
// dsh-vscode-integration client.js (R26). Upstream DSH 0.2.2-rc.1 hands the
// whole clipboard text to Lexical in one editor update with no size cap; a
// multi-megabyte paste freezes the sidebar (and can take the webview renderer
// down). The guard converts an oversized plain-text paste into the composer's
// own file intake — one synthetic paste carrying a single text/plain File —
// so the bulk travels out of band as a streamed upload and the draft only
// references it. Small pastes and clipboards with native files pass through.
// An oversized text paste that cannot be attached is blocked with a notice.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Browser globals the guard synthesizes with; fakes keep the test in Node. */
class FakeFile {
  constructor(parts, name, options = {}) {
    this.text = parts.join('');
    this.name = name;
    this.type = options.type ?? '';
    this.size = Buffer.byteLength(this.text, 'utf8');
  }
}

class FakeDataTransfer {
  constructor() {
    this.items = [];
    this.items.add = (file) => {
      const item = { kind: 'file', type: file.type, getAsFile: () => file };
      this.items.push(item);
      return item;
    };
    this.text = new Map();
  }
  getData(type) { return this.text.get(type) ?? ''; }
  setData(type, data) { this.text.set(type, data); }
}

class FakeClipboardEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.clipboardData = init.clipboardData ?? null;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.isTrusted = false;
    this.defaultPrevented = false;
    this.stopped = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopImmediatePropagation() { this.stopped = true; }
}

function loadClient(shim, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'client.js'), 'utf8').replace(/^\uFEFF/, '');
  const head = 'window.__ModuleLoader__.load(';
  assert.ok(source.startsWith(head), 'client.js must start with the module loader call');
  assert.ok(source.trimEnd().endsWith('});'), 'client.js must end with the loader call');
  const objectLiteral = '(' + source.slice(head.length).trimEnd().slice(0, -2) + ')';
  const names = ['window', 'navigator', 'document', 'URLSearchParams', 'TextEncoder', 'ClipboardEvent', 'DataTransfer', 'File'];
  const values = [shim.window, shim.navigator, shim.document, URLSearchParams, TextEncoder, globals.ClipboardEvent, globals.DataTransfer, globals.File];
  // eslint-disable-next-line no-new-func
  const loaded = new Function(...names, 'return ' + objectLiteral)(...values);
  return loaded.factory();
}

/**
 * Fake composer: the Lexical contenteditable inside its card, plus the hidden
 * file input upstream disables whenever file intake would silently drop files.
 */
function createComposer({ fileInput, acceptsSyntheticPaste }) {
  const card = { querySelector: (selector) => (selector === 'input[type="file"]' ? fileInput : null) };
  const editor = {
    tagName: 'DIV',
    isContentEditable: true,
    textContent: 'draft',
    value: undefined,
    disabled: false,
    readOnly: false,
    dispatched: [],
    closest(selector) {
      if (selector === '[data-composer-card]') return card;
      return selector.includes('data-composer-input') || selector.includes('contenteditable') ? this : null;
    },
    dispatchEvent(event) {
      this.dispatched.push(event);
      if (acceptsSyntheticPaste) event.preventDefault();
      return !event.defaultPrevented;
    },
  };
  return { editor, card, fileInput };
}

function createShim({ fileInput = { disabled: false }, execInsertSucceeds = false, acceptsSyntheticPaste = true } = {}) {
  const composer = createComposer({ fileInput, acceptsSyntheticPaste });
  const execCalls = [];
  const pasteListeners = [];
  const keyListeners = [];
  const messageListeners = [];
  const bridgePosts = [];
  const notices = new Set();
  const document = {
    activeElement: composer.editor,
    documentElement: { lang: 'en' },
    body: { appendChild: (notice) => notices.add(notice) },
    createElement: () => {
      const notice = { style: {}, setAttribute() {}, remove: () => notices.delete(notice) };
      return notice;
    },
    addEventListener(type, listener, capture) {
      if (type === 'paste' && capture) pasteListeners.push(listener);
      if (type === 'keydown' && capture) keyListeners.push(listener);
    },
    removeEventListener(type, listener, capture) {
      if (type !== 'paste' || !capture) return;
      const index = pasteListeners.indexOf(listener);
      if (index >= 0) pasteListeners.splice(index, 1);
    },
    execCommand(command, showUi, value) {
      execCalls.push({ command, showUi, value });
      return command === 'insertText' ? execInsertSucceeds : false;
    },
  };
  const window = {
    location: { search: '?dsh_embed=vscode&dsh_runtime=0.2.2-rc.1' },
    addEventListener(type, listener) {
      if (type === 'message') messageListeners.push(listener);
    },
    removeEventListener() {},
    getSelection() { return { toString: () => '' }; },
    URLSearchParams,
    TextEncoder,
  };
  // Like the shell, the test answers the hello explicitly (see ready()):
  // apply() posts dshWebviewHello before its own message listener exists.
  window.parent = {
    postMessage(message) {
      if (message && message.type === 'dshBridge') bridgePosts.push(message);
    },
  };
  return {
    window, document, execCalls, pasteListeners, keyListeners, messageListeners, bridgePosts, composer, notices,
    navigator: { platform: 'Win32' },
  };
}

const browserGlobals = { ClipboardEvent: FakeClipboardEvent, DataTransfer: FakeDataTransfer, File: FakeFile };

function applyClient(shim, globals = browserGlobals) {
  const client = loadClient(shim, globals);
  let cleanup = () => {};
  client.apply({ effect: (fn) => { cleanup = fn(); return () => {}; } });
  return { client, cleanup };
}

/** A real user paste as the DOM delivers it: trusted, targeted at the focused composer. */
function trustedPaste(shim, { text = '', files = [] } = {}) {
  const transfer = new FakeDataTransfer();
  if (text) transfer.setData('text/plain', text);
  for (const file of files) transfer.items.add(file);
  const event = new FakeClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true });
  event.isTrusted = true;
  event.target = shim.composer.editor;
  return event;
}

/** Deliver the shell's dshWebviewReady to the client's message listener. */
function ready(shim) {
  for (const listener of shim.messageListeners) {
    listener({
      source: shim.window.parent,
      data: { type: 'dshWebviewReady', channel: 'dsh-vscode-interaction', version: 1, capabilities: {} },
    });
  }
}

function dispatchPaste(shim, event) {
  for (const listener of shim.pasteListeners) listener(event);
  return event;
}

const LARGE = 'x'.repeat(256 * 1024 + 1);
const SMALL = 'x'.repeat(256 * 1024);

test('pure helpers: threshold bounds are decided without encoding on both sides', () => {
  const { client } = applyClient(createShim());
  const { LARGE_PASTE_BYTES, isLargePasteText } = client.__largePaste;
  assert.strictEqual(LARGE_PASTE_BYTES, 262144);
  assert.strictEqual(isLargePasteText(''), false);
  assert.strictEqual(isLargePasteText(undefined), false);
  assert.strictEqual(isLargePasteText(SMALL), false, 'exactly at the threshold stays in the editor');
  assert.strictEqual(isLargePasteText(LARGE), true);
  // Three-byte characters: 87381 x 3 = 262143 bytes (under), 87382 -> 262146 (over).
  assert.strictEqual(isLargePasteText('中'.repeat(87381)), false);
  assert.strictEqual(isLargePasteText('中'.repeat(87382)), true);
});

test('pure helpers: file names carry a local timestamp and intake acceptance follows the hidden input', () => {
  const { client } = applyClient(createShim());
  const { pastedTextFileName, fileIntakeAccepted } = client.__largePaste;
  assert.strictEqual(pastedTextFileName(new Date(2026, 10, 28, 7, 5, 9)), 'pasted-2026-11-28_07-05-09.txt');
  assert.strictEqual(fileIntakeAccepted(null), false);
  assert.strictEqual(fileIntakeAccepted({ querySelector: () => null }), false, 'no hidden input: unknown surface, do not convert');
  assert.strictEqual(fileIntakeAccepted({ querySelector: () => ({ disabled: true }) }), false);
  assert.strictEqual(fileIntakeAccepted({ querySelector: () => ({ disabled: false }) }), true);
});

test('an oversized trusted paste is claimed and re-offered as one text/plain File paste', () => {
  const shim = createShim();
  const { cleanup } = applyClient(shim);
  const event = dispatchPaste(shim, trustedPaste(shim, { text: LARGE }));
  assert.strictEqual(event.defaultPrevented, true, 'the native paste must not reach Lexical');
  assert.strictEqual(event.stopped, true, 'the capture guard stops the event before the composer root');
  const dispatched = shim.composer.editor.dispatched;
  assert.strictEqual(dispatched.length, 1, 'exactly one replacement paste is dispatched on the composer');
  const replacement = dispatched[0];
  assert.strictEqual(replacement.type, 'paste');
  assert.strictEqual(replacement.isTrusted, false, 'the replacement is synthetic');
  assert.strictEqual(replacement.bubbles, true);
  assert.strictEqual(replacement.clipboardData.items.length, 1);
  const item = replacement.clipboardData.items[0];
  assert.strictEqual(item.kind, 'file');
  const file = item.getAsFile();
  assert.strictEqual(file.type, 'text/plain');
  assert.match(file.name, /^pasted-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.txt$/);
  assert.strictEqual(file.text, LARGE, 'the whole clipboard text travels as the file body');
  assert.strictEqual(replacement.clipboardData.getData('text/plain'), '', 'no text/plain on the replacement: upstream takes the file branch');
  assert.strictEqual(shim.execCalls.length, 0, 'no editor-side insertion');
  cleanup();
});

test('a paste at or below the threshold is untouched', () => {
  const shim = createShim();
  const { cleanup } = applyClient(shim);
  const event = dispatchPaste(shim, trustedPaste(shim, { text: SMALL }));
  assert.strictEqual(event.defaultPrevented, false);
  assert.strictEqual(shim.composer.editor.dispatched.length, 0);
  cleanup();
});

test('a clipboard that already carries files keeps upstream intake', () => {
  const shim = createShim();
  const { cleanup } = applyClient(shim);
  const event = dispatchPaste(shim, trustedPaste(shim, { text: LARGE, files: [new FakeFile(['image'], 'a.png', { type: 'image/png' })] }));
  assert.strictEqual(event.defaultPrevented, false);
  assert.strictEqual(shim.composer.editor.dispatched.length, 0);
  cleanup();
});

test('disabled or missing file intake blocks oversized text with a clipboard notice', () => {
  for (const fileInput of [{ disabled: true }, null]) {
    const shim = createShim({ fileInput });
    const { cleanup } = applyClient(shim);
    const event = dispatchPaste(shim, trustedPaste(shim, { text: LARGE }));
    assert.strictEqual(event.defaultPrevented, true);
    assert.strictEqual(event.stopped, true, 'the oversized text must not reach the editor');
    assert.strictEqual(shim.composer.editor.dispatched.length, 0);
    assert.match([...shim.notices][0].textContent, /still on the clipboard/);
    cleanup();
    assert.strictEqual(shim.notices.size, 0);
  }
});

test('an unhandled synthetic attachment blocks the raw paste and shows the notice', () => {
  const shim = createShim({ acceptsSyntheticPaste: false });
  const { cleanup } = applyClient(shim);
  const event = dispatchPaste(shim, trustedPaste(shim, { text: LARGE }));
  assert.strictEqual(event.defaultPrevented, true);
  assert.strictEqual(shim.composer.editor.dispatched.length, 1);
  assert.strictEqual(shim.notices.size, 1);
  cleanup();
});

test('the synthetic replacement passes through the guard untouched', () => {
  const shim = createShim();
  const { cleanup } = applyClient(shim);
  const transfer = new FakeDataTransfer();
  transfer.items.add(new FakeFile([LARGE], 'pasted.txt', { type: 'text/plain' }));
  const synthetic = new FakeClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true });
  synthetic.target = shim.composer.editor;
  assert.strictEqual(synthetic.isTrusted, false);
  dispatchPaste(shim, synthetic);
  assert.strictEqual(synthetic.defaultPrevented, false);
  assert.strictEqual(shim.composer.editor.dispatched.length, 0);
  cleanup();
});

test('unfocused, disabled and read-only composers are skipped', () => {
  const shim = createShim();
  const { cleanup } = applyClient(shim);
  const editor = shim.composer.editor;
  shim.document.activeElement = {};
  const unfocused = dispatchPaste(shim, trustedPaste(shim, { text: LARGE }));
  shim.document.activeElement = editor;
  editor.disabled = true;
  const disabled = dispatchPaste(shim, trustedPaste(shim, { text: LARGE }));
  editor.disabled = false;
  editor.readOnly = true;
  const readOnly = dispatchPaste(shim, trustedPaste(shim, { text: LARGE }));
  assert.strictEqual(unfocused.defaultPrevented, false);
  assert.strictEqual(disabled.defaultPrevented, false);
  assert.strictEqual(readOnly.defaultPrevented, false);
  assert.strictEqual(editor.dispatched.length, 0);
  cleanup();
});

test('unavailable attachment constructors still block oversized text', () => {
  for (const missing of ['ClipboardEvent', 'DataTransfer', 'File']) {
    const shim = createShim();
    const globals = { ...browserGlobals, [missing]: undefined };
    const { cleanup } = applyClient(shim, globals);
    const event = dispatchPaste(shim, trustedPaste(shim, { text: LARGE }));
    assert.strictEqual(event.defaultPrevented, true, missing + ' missing: stop the unsafe paste');
    assert.strictEqual(shim.composer.editor.dispatched.length, 0);
    assert.strictEqual(shim.notices.size, 1);
    cleanup();
  }
});

test('cleanup removes the capture paste listener', () => {
  const shim = createShim();
  const { cleanup } = applyClient(shim);
  assert.strictEqual(shim.pasteListeners.length, 1);
  cleanup();
  assert.strictEqual(shim.pasteListeners.length, 0);
  const event = dispatchPaste(shim, trustedPaste(shim, { text: LARGE }));
  assert.strictEqual(event.defaultPrevented, false);
});

test('execCommand paste fallback routes an oversized bridged read to the attachment path', async () => {
  const shim = createShim({ execInsertSucceeds: true });
  const { cleanup } = applyClient(shim);
  ready(shim);
  shim.document.execCommand('paste');
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(shim.bridgePosts.length, 1);
  const posted = shim.bridgePosts[0];
  assert.strictEqual(posted.method, 'clipboard/readText');
  for (const listener of shim.messageListeners) {
    listener({ source: shim.window.parent, data: { type: 'dshBridgeResult', channel: posted.channel, version: posted.version, requestId: posted.requestId, ok: true, data: { text: LARGE } } });
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(shim.execCalls.filter((call) => call.command === 'insertText').length, 0, 'the editor never receives the raw text');
  assert.strictEqual(shim.composer.editor.dispatched.length, 1, 'one file paste replacement instead');
  cleanup();
});

test('execCommand paste fallback still inserts small bridged reads as text', async () => {
  const shim = createShim({ execInsertSucceeds: true });
  const { cleanup } = applyClient(shim);
  ready(shim);
  shim.document.execCommand('paste');
  await new Promise((resolve) => setImmediate(resolve));
  const posted = shim.bridgePosts[0];
  for (const listener of shim.messageListeners) {
    listener({ source: shim.window.parent, data: { type: 'dshBridgeResult', channel: posted.channel, version: posted.version, requestId: posted.requestId, ok: true, data: { text: SMALL } } });
  }
  await new Promise((resolve) => setImmediate(resolve));
  const inserts = shim.execCalls.filter((call) => call.command === 'insertText');
  assert.strictEqual(inserts.length, 1);
  assert.strictEqual(inserts[0].value, SMALL);
  assert.strictEqual(shim.composer.editor.dispatched.length, 0);
  cleanup();
});

test('execCommand paste fallback blocks oversized text when file intake is disabled', async () => {
  const shim = createShim({ fileInput: { disabled: true }, execInsertSucceeds: true });
  const { cleanup } = applyClient(shim);
  ready(shim);
  shim.document.execCommand('paste');
  await new Promise((resolve) => setImmediate(resolve));
  const posted = shim.bridgePosts[0];
  for (const listener of shim.messageListeners) {
    listener({ source: shim.window.parent, data: { type: 'dshBridgeResult', channel: posted.channel, version: posted.version, requestId: posted.requestId, ok: true, data: { text: LARGE } } });
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(shim.execCalls.filter((call) => call.command === 'insertText').length, 0);
  assert.strictEqual(shim.composer.editor.dispatched.length, 0);
  assert.strictEqual(shim.notices.size, 1);
  cleanup();
});

test('execCommand paste fallback shows the notice when the host rejects the clipboard size', async () => {
  const shim = createShim({ execInsertSucceeds: true });
  const { cleanup } = applyClient(shim);
  ready(shim);
  shim.document.execCommand('paste');
  await new Promise((resolve) => setImmediate(resolve));
  const posted = shim.bridgePosts[0];
  for (const listener of shim.messageListeners) {
    listener({ source: shim.window.parent, data: { type: 'dshBridgeResult', channel: posted.channel, version: posted.version, requestId: posted.requestId, ok: true, data: { tooLarge: true } } });
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(shim.execCalls.filter((call) => call.command === 'insertText').length, 0);
  assert.strictEqual(shim.composer.editor.dispatched.length, 0);
  assert.match([...shim.notices][0].textContent, /still on the clipboard/);
  cleanup();
});
