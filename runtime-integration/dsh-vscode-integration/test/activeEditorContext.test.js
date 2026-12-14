'use strict';

// activeEditorContext — the plugin half of the auto "current file" context:
// validation/capping of the snapshot the extension pushes, and the exact
// model-facing paragraph rendered from it.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  MAX_ACTIVE_EDITOR_SELECTION_CHARS,
  normalizeActiveEditorState,
  registerActiveEditorContext,
  renderActiveEditorContext,
} from '../lib/activeEditorContext.js';
import { createRuntimeConfig } from '../lib/runtimeConfig.js';

test('normalizeActiveEditorState accepts a full snapshot and fills defaults', () => {
  const state = normalizeActiveEditorState({
    uri: 'file:///workspace/src/a.ts',
    languageId: 'typescript',
    dirty: true,
    selection: { start: { line: 1, character: 2 }, end: { line: 3, character: 4 } },
    selectedText: 'hello',
    windowId: 'w-42',
    at: 99,
    readable: true,
  });
  assert.deepStrictEqual(state, {
    uri: 'file:///workspace/src/a.ts',
    languageId: 'typescript',
    dirty: true,
    selection: { start: { line: 1, character: 2 }, end: { line: 3, character: 4 } },
    selectedText: 'hello',
    windowId: 'w-42',
    at: 99,
    readable: true,
  });
  const minimal = normalizeActiveEditorState({ uri: 'file:///a.ts' });
  assert.strictEqual(minimal.languageId, '');
  assert.strictEqual(minimal.dirty, false);
  assert.strictEqual(minimal.selection, null);
  assert.strictEqual(minimal.selectedText, '');
  assert.strictEqual(minimal.windowId, '');
  assert.strictEqual(minimal.at, 0);
  assert.strictEqual(minimal.readable, false);
});

test('normalizeActiveEditorState clears on null and rejects malformed input', () => {
  assert.strictEqual(normalizeActiveEditorState(null), null);
  assert.throws(() => normalizeActiveEditorState(undefined), /must be an object or null/);
  assert.throws(() => normalizeActiveEditorState([]), /must be an object or null/);
  assert.throws(() => normalizeActiveEditorState({}), /uri must be a non-empty string/);
  assert.throws(() => normalizeActiveEditorState({ uri: 'x'.repeat(5000) }), /at most 4096/);
  assert.throws(() => normalizeActiveEditorState({ uri: 'file:///a', nope: true }), /unknown activeEditor field/);
  assert.throws(() => normalizeActiveEditorState({ uri: 'file:///a', dirty: 'yes' }), /dirty must be a boolean/);
  assert.throws(() => normalizeActiveEditorState({ uri: 'file:///a', selectedText: 42 }), /selectedText must be a string/);
  assert.throws(
    () => normalizeActiveEditorState({ uri: 'file:///a', selection: { start: { line: 0 }, end: { line: 0, character: 0 } } }),
    /selection\.start\.character/
  );
});

test('selected text is capped and marked as truncated', () => {
  const long = 'x'.repeat(MAX_ACTIVE_EDITOR_SELECTION_CHARS + 50);
  const state = normalizeActiveEditorState({ uri: 'file:///a.ts', selectedText: long });
  assert.strictEqual(state.selectedText.length, MAX_ACTIVE_EDITOR_SELECTION_CHARS + '\n… (truncated)'.length);
  assert.ok(state.selectedText.endsWith('\n… (truncated)'));
});

test('renderActiveEditorContext returns nothing without a state', () => {
  assert.strictEqual(renderActiveEditorContext(null), '');
  assert.strictEqual(renderActiveEditorContext({}), '');
});

test('renderActiveEditorContext renders path, language, dirty flag and instruction', () => {
  const text = renderActiveEditorContext(normalizeActiveEditorState({
    uri: 'file:///workspace/src/a.ts',
    languageId: 'typescript',
    dirty: true,
    readable: true,
  }));
  assert.match(text, /active VS Code editor is `file:\/\/\/workspace\/src\/a\.ts` \(typescript, unsaved changes\)/);
  assert.match(text, /vscode_editor_read with no uri/);
  assert.ok(!text.includes('Selection:'), 'no selection line without a selection');

  const saved = renderActiveEditorContext(normalizeActiveEditorState({
    uri: 'file:///workspace/src/b.py',
    languageId: 'python',
    readable: false,
  }));
  assert.match(saved, /python, saved/);
  assert.match(saved, /Read the workspace file when you need its contents/);
  assert.ok(!saved.includes('vscode_editor_read'), 'must not advertise a disabled read tool');
});

test('renderActiveEditorContext renders the selection range and selected text', () => {
  const text = renderActiveEditorContext(normalizeActiveEditorState({
    uri: 'file:///workspace/src/a.ts',
    selection: { start: { line: 4, character: 1 }, end: { line: 6, character: 3 } },
    selectedText: 'const answer = 42;\nreturn answer;',
  }));
  assert.match(text, /Selection: lines 5–7\./);
  assert.match(text, /```text\nconst answer = 42;\nreturn answer;\n```/);

  const singleLine = renderActiveEditorContext(normalizeActiveEditorState({
    uri: 'file:///workspace/src/a.ts',
    selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
    selectedText: 'abcd',
  }));
  assert.match(singleLine, /Selection: line 1, columns 1–5\./);
});

test('selected text cannot break out of its fence', () => {
  const text = renderActiveEditorContext(normalizeActiveEditorState({
    uri: 'file:///workspace/src/a.md',
    selectedText: 'before ``` inside fence',
  }));
  // The renderer must use a longer fence than the longest run in the text.
  assert.match(text, /````text\nbefore ``` inside fence\n````/);
});

test('registerActiveEditorContext registers one lazy systemPrompt context', () => {
  const config = createRuntimeConfig({ env: {} });
  const injected = [];
  const contributions = [];
  const ctx = {
    inject(deps, callback) {
      injected.push(deps);
      callback({ systemPrompt: { context: (contribution) => contributions.push(contribution) } });
    },
  };
  assert.strictEqual(registerActiveEditorContext(ctx, config), true);
  assert.deepStrictEqual(injected, [['systemPrompt']]);
  assert.strictEqual(contributions.length, 1);
  const contribution = contributions[0];
  assert.strictEqual(contribution.name, 'vscode:active-editor');
  assert.strictEqual(contribution.order, 130);
  assert.strictEqual(contribution.interpolate, false);
  assert.strictEqual(contribution.text(), '', 'no push yet → no context');

  config.applyConfigure({ activeEditor: { uri: 'file:///workspace/src/a.ts', languageId: 'typescript' } });
  assert.match(contribution.text(), /file:\/\/\/workspace\/src\/a\.ts/);

  config.applyConfigure({ activeEditor: null });
  assert.strictEqual(contribution.text(), '', 'cleared state contributes nothing again');
});

test('registerActiveEditorContext degrades on an old runtime without systemPrompt', () => {
  const config = createRuntimeConfig({ env: {} });
  let called = 0;
  const ctx = {
    inject(deps, callback) {
      called += 1;
      callback({}); // no systemPrompt service on this runtime
    },
  };
  assert.strictEqual(registerActiveEditorContext(ctx, config), true);
  assert.strictEqual(called, 1, 'dynamic inject still runs; the callback answers nothing');
  assert.strictEqual(registerActiveEditorContext(null, config), false);
});
