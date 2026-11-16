'use strict';

/**
 * CH1 protocol contract for the versioned VS Code bridge.
 *
 * This module is the single source of truth for the protocol versions the
 * extension host can serve, the request methods available in each version and
 * the notifications available in each version. It intentionally contains no
 * runtime dependencies and no VS Code API usage.
 *
 * Subtraction (subtraction/ide-core): the bridge serves only the IDE feature
 * surface — the `vscode/editor/open` request method (editor links:
 * linkRoutes' one-shot client opens file references in this window) and the
 * client→server edit observation notification `vscode/dshEditObserved`
 * (v3+, feeds the Changes review attribution pipeline through
 * editObserver/editEventProjector; the DSH-side transport is the
 * integration's lib/bridgeNotify.js, notification-only). The request
 * surfaces terminal/tasks/debug/git/progress/statusbar/output/confirm/mcp/
 * callExport/editor-read/changes-push and the v1/v2 push notifications are
 * gone: their DSH-side tool registration (integration lib/tools.js) was cut.
 *
 * Protocol versions 1 and 2 stay negotiable because the installed client
 * chunks and the integration's one-shot open client request the version the
 * server advertises; their tables are the same reduced method set.
 */

const PROTOCOL_VERSIONS = Object.freeze([1, 2, 3]);

const METHODS_V1 = Object.freeze([
  'vscode/editor/open',
]);

// v2 and v3 keep the same reduced method set.
const METHODS_V2 = Object.freeze([...METHODS_V1]);
const METHODS_V3 = Object.freeze([...METHODS_V2]);

const METHODS_BY_VERSION = Object.freeze({
  1: METHODS_V1,
  2: METHODS_V2,
  3: METHODS_V3,
});

// C2 (1.1.0): the client→server edit-observation notification on v3+ only.
// The DSH plugin fires it after observing an edit/write tool pre-execute; the
// payload is metadata-only plus the optional bounded beforeText snapshot.
const NOTIFICATIONS_V1 = Object.freeze([]);
const NOTIFICATIONS_V2 = Object.freeze([]);
const NOTIFICATIONS_V3 = Object.freeze(['vscode/dshEditObserved']);

const NOTIFICATIONS_BY_VERSION = Object.freeze({
  1: NOTIFICATIONS_V1,
  2: NOTIFICATIONS_V2,
  3: NOTIFICATIONS_V3,
});

module.exports = {
  METHODS_BY_VERSION,
  METHODS_V1,
  METHODS_V2,
  METHODS_V3,
  NOTIFICATIONS_BY_VERSION,
  PROTOCOL_VERSIONS,
};
