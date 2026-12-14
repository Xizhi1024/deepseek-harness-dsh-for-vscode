// ---------------------------------------------------------------------------
// Active VS Code editor → DSH runtime context (2026-12-14, user request:
// "let the plugin automatically bring in the file I am currently editing").
//
// The extension knows the editor; this DSH-side module only normalizes the
// state the extension pushes over POST /api/vscode/configure and renders it as
// one system-prompt runtime-context contribution. It is deliberately PURE (no
// VS Code access, no I/O) so both halves of the contract are unit-testable:
//
//   extension snapshot  →  POST /api/vscode/configure { activeEditor: {...} }
//                       →  runtimeConfig.activeEditor (normalized here)
//                       →  renderActiveEditorContext() (systemPrompt.context)
//
// Privacy boundary: only the URI, language, dirty flag, selection RANGE and
// (when the user opted into the "selection" mode) the selected TEXT ever leave
// VS Code. The full file buffer is never pushed — the agent reads it through
// its own file tools or the opt-in vscode_editor_read bridge method.
// ---------------------------------------------------------------------------

/** Maximum URI length accepted from the extension. */
export const MAX_ACTIVE_EDITOR_URI_CHARS = 4096;

/** Maximum selected-text length kept for the model (characters, not bytes). */
export const MAX_ACTIVE_EDITOR_SELECTION_CHARS = 8000;

/** Maximum language id length. */
const MAX_LANGUAGE_ID_CHARS = 128;

/** Maximum VS Code window id length. */
const MAX_WINDOW_ID_CHARS = 200;

/** Largest accepted 0-based line/character coordinate (sanity bound). */
const MAX_POSITION = 10_000_000;

const STATE_FIELDS = new Set([
  'uri',
  'languageId',
  'dirty',
  'selection',
  'selectedText',
  'windowId',
  'at',
  'readable',
]);

function isRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function assertKnownFields(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`unknown ${label} field: ${key}`);
  }
}

function normalizedPosition(point, label) {
  if (!isRecord(point)) throw new TypeError(`${label} must be an object`);
  assertKnownFields(point, new Set(['line', 'character']), label);
  for (const field of ['line', 'character']) {
    const value = point[field];
    if (!Number.isInteger(value) || value < 0 || value > MAX_POSITION) {
      throw new TypeError(`${label}.${field} must be a non-negative integer no greater than ${MAX_POSITION}`);
    }
  }
  return { line: point.line, character: point.character };
}

function normalizeSelection(selection) {
  if (selection === undefined || selection === null) return null;
  if (!isRecord(selection)) throw new TypeError('activeEditor.selection must be an object');
  assertKnownFields(selection, new Set(['start', 'end']), 'activeEditor.selection');
  return {
    start: normalizedPosition(selection.start, 'activeEditor.selection.start'),
    end: normalizedPosition(selection.end, 'activeEditor.selection.end'),
  };
}

/**
 * Validate and cap one active-editor snapshot pushed by the extension.
 *
 * Unknown fields are rejected (the configure route maps a throw to HTTP 400,
 * which the extension reports and then stops pushing for that instance — the
 * forward-compatible signal that the running plugin predates this feature).
 *
 * @param {unknown} input - Wire value; `null` clears the state.
 * @returns {null|{
 *   uri: string,
 *   languageId: string,
 *   dirty: boolean,
 *   selection: null|{start: {line: number, character: number}, end: {line: number, character: number}},
 *   selectedText: string,
 *   windowId: string,
 *   at: number,
 *   readable: boolean,
 * }} Normalized state.
 * @throws {TypeError} On a malformed snapshot.
 */
export function normalizeActiveEditorState(input) {
  if (input === null) return null;
  if (!isRecord(input)) throw new TypeError('activeEditor must be an object or null');
  assertKnownFields(input, STATE_FIELDS, 'activeEditor');

  if (typeof input.uri !== 'string' || input.uri.length === 0) {
    throw new TypeError('activeEditor.uri must be a non-empty string');
  }
  if (input.uri.length > MAX_ACTIVE_EDITOR_URI_CHARS) {
    throw new TypeError(`activeEditor.uri must be at most ${MAX_ACTIVE_EDITOR_URI_CHARS} characters`);
  }
  const languageId = input.languageId === undefined
    ? ''
    : (typeof input.languageId === 'string' && input.languageId.length <= MAX_LANGUAGE_ID_CHARS
      ? input.languageId
      : null);
  if (languageId === null) {
    throw new TypeError(`activeEditor.languageId must be a string of at most ${MAX_LANGUAGE_ID_CHARS} characters`);
  }
  if (input.dirty !== undefined && typeof input.dirty !== 'boolean') {
    throw new TypeError('activeEditor.dirty must be a boolean');
  }
  const selectedText = input.selectedText === undefined
    ? ''
    : (typeof input.selectedText === 'string' ? input.selectedText : null);
  if (selectedText === null) throw new TypeError('activeEditor.selectedText must be a string');
  if (input.windowId !== undefined && (typeof input.windowId !== 'string' || input.windowId.length > MAX_WINDOW_ID_CHARS)) {
    throw new TypeError(`activeEditor.windowId must be a string of at most ${MAX_WINDOW_ID_CHARS} characters`);
  }
  if (input.at !== undefined && (typeof input.at !== 'number' || !Number.isFinite(input.at))) {
    throw new TypeError('activeEditor.at must be a finite number');
  }
  if (input.readable !== undefined && typeof input.readable !== 'boolean') {
    throw new TypeError('activeEditor.readable must be a boolean');
  }

  let text = selectedText;
  let truncated = false;
  if (text.length > MAX_ACTIVE_EDITOR_SELECTION_CHARS) {
    text = text.slice(0, MAX_ACTIVE_EDITOR_SELECTION_CHARS);
    truncated = true;
  }

  return Object.freeze({
    uri: input.uri,
    languageId,
    dirty: input.dirty === true,
    selection: normalizeSelection(input.selection),
    selectedText: truncated ? `${text}\n… (truncated)` : text,
    windowId: typeof input.windowId === 'string' ? input.windowId : '',
    at: typeof input.at === 'number' ? input.at : 0,
    readable: input.readable === true,
  });
}

/**
 * Pick a Markdown code fence that the text cannot terminate early.
 * @param {string} text - Fenced content.
 * @returns {string} A fence of backticks longer than any run inside the text.
 */
function safeFence(text) {
  let longest = 0;
  for (const run of text.match(/`+/g) || []) {
    if (run.length > longest) longest = run.length;
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

/**
 * Register the active-editor contribution on a DSH plugin context.
 *
 * Dynamic `ctx.inject` (not a module-level `inject = [...]`) is deliberate: a
 * declared-but-missing service keeps the plugin "pending" forever and aborts
 * the whole plugin tree at boot (the apiProxy incident in index.js). With the
 * dynamic form an older DSH without `systemPrompt` simply contributes nothing.
 *
 * @param {object} ctx - Cordis plugin context (needs `inject`).
 * @param {object} config - runtimeConfig store (reads `config.activeEditor`).
 * @returns {boolean} true when the registration was attempted.
 */
export function registerActiveEditorContext(ctx, config) {
  if (!ctx || typeof ctx.inject !== 'function') return false;
  ctx.inject(['systemPrompt'], (promptCtx) => {
    const systemPrompt = promptCtx && promptCtx.systemPrompt;
    if (!systemPrompt || typeof systemPrompt.context !== 'function') return;
    systemPrompt.context({
      name: 'vscode:active-editor',
      // After the working-directory/sandbox/approval/team block (≤125) and
      // before the harness/app runtime context (200+).
      order: 130,
      interpolate: false,
      text: () => renderActiveEditorContext(config ? config.activeEditor : null),
    });
  });
  return true;
}

/**
 * Render one normalized active-editor state as model-facing runtime context.
 *
 * Empty string contributes nothing (the SystemPrompt registry drops empty
 * contributions), which is also the "no active editor / feature off" state.
 *
 * @param {object|null} state - normalizeActiveEditorState output.
 * @returns {string} One context paragraph, or ''.
 */
export function renderActiveEditorContext(state) {
  if (!state || typeof state.uri !== 'string' || state.uri.length === 0) return '';
  const details = [];
  if (state.languageId) details.push(state.languageId);
  details.push(state.dirty ? 'unsaved changes' : 'saved');
  const lines = [
    `The user's currently active VS Code editor is \`${state.uri}\` (${details.join(', ')}).`,
  ];

  const selection = state.selection;
  if (selection) {
    const startLine = selection.start.line + 1;
    const endLine = selection.end.line + 1;
    const endCharacter = selection.end.character;
    if (startLine === endLine) {
      // A collapsed selection (caret only) is not a selection; the extension
      // omits the field in that case, so a same-line range is a real range.
      lines.push(`Selection: line ${startLine}, columns ${selection.start.character + 1}–${endCharacter + 1}.`);
    } else {
      lines.push(`Selection: lines ${startLine}–${endLine}.`);
    }
  }

  if (typeof state.selectedText === 'string' && state.selectedText.length > 0) {
    const fence = safeFence(state.selectedText);
    lines.push('Selected text:', `${fence}text`, state.selectedText, fence);
  }

  if (state.readable) {
    lines.push(
      'The user may say "this file" or "here" to mean it. Use vscode_editor_read with no uri to read the live buffer (including unsaved changes) before answering about it.'
    );
  } else {
    lines.push(
      'The user may say "this file" or "here" to mean it. Read the workspace file when you need its contents; if it has unsaved changes, the on-disk copy may be stale.'
    );
  }
  return lines.join('\n');
}
