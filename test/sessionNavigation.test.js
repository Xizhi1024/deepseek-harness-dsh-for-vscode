'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  DshSessionError,
  listSessions,
  createSession,
  renameSession,
  ensureWorkspaceSession,
  rootSessionItems,
  reuseBlankSession,
  buildQuickPickItems,
  sessionIdFromValue,
} = require('../src/sessionNavigation');

const BASE_URL = 'http://127.0.0.1:3080';

/** Minimal target RuntimeApi fake for the runtimeApi-only client. */
function fakeRuntimeApi({ sessions = [], workspaces = [], created = {}, ensured = null, renamed = null } = {}) {
  const calls = [];
  return {
    calls,
    async listSessions(workspaceId, op) {
      calls.push({ method: 'listSessions', workspaceId, requestId: op && op.requestId });
      return sessions.filter((session) => !workspaceId || session.workspaceId === workspaceId);
    },
    async listWorkspaces(op) {
      calls.push({ method: 'listWorkspaces', requestId: op && op.requestId });
      return workspaces;
    },
    async createSession(workspaceId, op) {
      calls.push({ method: 'createSession', workspaceId });
      return created;
    },
    async ensureWorkspace(cwd, op) {
      calls.push({ method: 'ensureWorkspace', cwd });
      return ensured;
    },
    async renameSession(sessionId, title, op) {
      calls.push({ method: 'renameSession', sessionId, title });
      return renamed;
    },
  };
}

test('listSessions maps facade sessions with workspace cwd, parsed updatedAt and title projections', async () => {
  const api = fakeRuntimeApi({
    sessions: [
      { id: 's1', workspaceId: 'w1', title: 'Alpha', updatedAt: '2026-11-01T00:00:00.000Z' },
      { id: 's2', workspaceId: 'w2', title: null, updatedAt: null },
    ],
    workspaces: [
      { id: 'w1', rootPath: 'D:\\work' },
      { id: 'w2', rootPath: '/other' },
    ],
  });
  const items = await listSessions(BASE_URL, { runtimeApi: api });
  assert.deepStrictEqual(items, [
    {
      sessionId: 's1',
      workspaceId: 'w1',
      cwd: 'D:\\work',
      updatedAt: Date.parse('2026-11-01T00:00:00.000Z'),
      projections: { values: { title: 'Alpha' } },
    },
    {
      sessionId: 's2',
      workspaceId: 'w2',
      cwd: '/other',
      updatedAt: null,
      projections: { values: { title: null } },
    },
  ]);
  assert.deepStrictEqual(api.calls.map((c) => c.method), ['listSessions', 'listWorkspaces']);
  assert.ok(typeof api.calls[0].requestId === 'string' && api.calls[0].requestId.length > 0, 'each facade call carries a requestId');
});

test('listSessions scopes to the requested workspace id when provided', async () => {
  const api = fakeRuntimeApi({
    sessions: [{ id: 's1', workspaceId: 'w1', title: 'T', updatedAt: null }],
    workspaces: [{ id: 'w1', rootPath: '/w' }],
  });
  const items = await listSessions(BASE_URL, { runtimeApi: api, workspaceId: 'w1' });
  assert.strictEqual(items.length, 1);
  assert.strictEqual(api.calls[0].workspaceId, 'w1');
});

test('listSessions rejects non-loopback base URLs', async () => {
  const api = fakeRuntimeApi();
  for (const bad of [
    'http://example.com:3080',
    'https://127.0.0.1:3080',
    'http://127.0.0.1',
    'not a url',
    '',
  ]) {
    await assert.rejects(
      listSessions(bad, { runtimeApi: api }),
      (err) => err instanceof DshSessionError && err.code === 'DSH_SESSION_API_UNAVAILABLE'
    );
  }
  assert.strictEqual(api.calls.length, 0, 'no facade call happens for an invalid base URL');
});

test('listSessions fails closed without the target runtime API (no REST fallback)', async () => {
  for (const runtimeApi of [undefined, null, 42]) {
    await assert.rejects(
      listSessions(BASE_URL, { runtimeApi }),
      (err) => err instanceof DshSessionError
        && err.code === 'DSH_SESSION_API_UNAVAILABLE'
        && /target runtime API is not connected/.test(err.message)
    );
  }
});

test('listSessions accepts localhost loopback base URLs', async () => {
  const api = fakeRuntimeApi({
    sessions: [{ id: 'local', workspaceId: 'w', title: '', updatedAt: null }],
    workspaces: [],
  });
  const items = await listSessions('http://localhost:3080', { runtimeApi: api });
  assert.strictEqual(items[0].sessionId, 'local');
});

test('createSession uses the provided workspaceId directly', async () => {
  const api = fakeRuntimeApi({ created: { id: 's-ws' } });
  const sessionId = await createSession(BASE_URL, { runtimeApi: api, workspaceId: 'w-1', cwd: 'D:\\ignored' });
  assert.strictEqual(sessionId, 's-ws');
  assert.deepStrictEqual(api.calls, [{ method: 'createSession', workspaceId: 'w-1' }]);
});

test('createSession resolves cwd through ensureWorkspace before creating', async () => {
  const api = fakeRuntimeApi({ ensured: { id: 'w-from-cwd' }, created: { id: 's1' } });
  const sessionId = await createSession(BASE_URL, { runtimeApi: api, cwd: 'D:\\workspace' });
  assert.strictEqual(sessionId, 's1');
  assert.deepStrictEqual(api.calls.map((c) => c.method), ['ensureWorkspace', 'createSession']);
  assert.strictEqual(api.calls[1].workspaceId, 'w-from-cwd');
});

test('createSession rejects a missing workspace fail-closed', async () => {
  const api = fakeRuntimeApi();
  await assert.rejects(
    createSession(BASE_URL, { runtimeApi: api }),
    (err) => err instanceof DshSessionError && err.code === 'DSH_SESSION_API_INVALID_REQUEST'
  );
});

test('createSession fails closed without the target runtime API', async () => {
  await assert.rejects(
    createSession(BASE_URL, {}),
    (err) => err instanceof DshSessionError && err.code === 'DSH_SESSION_API_UNAVAILABLE'
  );
});

test('ensureWorkspaceSession ensures the workspace and returns null on the target line', async () => {
  const api = fakeRuntimeApi({ ensured: { id: 'w1' } });
  assert.strictEqual(await ensureWorkspaceSession(BASE_URL, 'D:\\workspace', { runtimeApi: api }), null);
  assert.deepStrictEqual(api.calls.map((c) => c.method), ['ensureWorkspace']);
});

test('ensureWorkspaceSession returns null for empty or non-string cwd without calling the runtime', async () => {
  const api = fakeRuntimeApi();
  for (const cwd of ['', null, undefined, 42, false]) {
    assert.strictEqual(await ensureWorkspaceSession(BASE_URL, cwd, { runtimeApi: api }), null);
  }
  assert.strictEqual(api.calls.length, 0);
});

test('rootSessionItems filters subagent/child rows and maps title fallback', () => {
  const items = [
    { sessionId: 'root1', cwd: '/a', updatedAt: 1, running: true, blank: false, projections: { values: { sessionTitle: { title: 'Root One' } } } },
    { sessionId: 'root2', cwd: '/b', updatedAt: 2, running: false, blank: true },
    { sessionId: 'child1', parentSessionId: 'root1', updatedAt: 3 },
    { sessionId: 'agent1', origin: 'subagent', updatedAt: 4 },
    { sessionId: 'root3', cwd: '/c', updatedAt: 5, projections: { values: { sessionTitle: { title: '' } } } },
  ];

  assert.deepStrictEqual(rootSessionItems(items), [
    { sessionId: 'root1', title: 'Root One', cwd: '/a', updatedAt: 1, running: true, blank: false },
    { sessionId: 'root2', title: 'root2', cwd: '/b', updatedAt: 2, running: false, blank: true },
    { sessionId: 'root3', title: 'root3', cwd: '/c', updatedAt: 5, running: undefined, blank: undefined },
  ]);
});

test('rootSessionItems reads the current projections.values.title shape (B2 follow-up)', () => {
  const items = [
    // Current runtime rc: plain string title in the projection values.
    { sessionId: 'cur1', updatedAt: 1, projections: { values: { title: '创建test文件并写入helloworld' } } },
    // Legacy shape still accepted.
    { sessionId: 'leg1', updatedAt: 2, projections: { values: { sessionTitle: { title: 'Legacy Title' } } } },
    // Current shape wins when both are somehow present.
    { sessionId: 'both', updatedAt: 3, projections: { values: { title: 'Current', sessionTitle: { title: 'Legacy' } } } },
    // Projection column failed to serve (runtime fail-soft): bare id fallback.
    { sessionId: 'nocol', updatedAt: 4, projections: null },
    { sessionId: 'empty', updatedAt: 5, projections: { values: { title: '' } } },
  ];

  assert.deepStrictEqual(
    rootSessionItems(items).map((row) => [row.sessionId, row.title]),
    [
      ['cur1', '创建test文件并写入helloworld'],
      ['leg1', 'Legacy Title'],
      ['both', 'Current'],
      ['nocol', 'nocol'],
      ['empty', 'empty'],
    ],
  );
});

test('reuseBlankSession matches blank sessions by platform-normalized cwd', () => {
  const items = [
    { sessionId: 'blank-win', blank: true, cwd: 'C:\\Work\\App' },
    { sessionId: 'blank-posix', blank: true, cwd: '/home/me/project' },
    { sessionId: 'not-blank', blank: false, cwd: process.platform === 'win32' ? 'C:\\Work\\App' : '/home/me/project' },
  ];

  if (process.platform === 'win32') {
    assert.strictEqual(reuseBlankSession(items, 'c:\\work\\app\\'), 'blank-win');
    assert.strictEqual(reuseBlankSession(items, 'C:\\Work\\Other'), null);
  } else {
    assert.strictEqual(reuseBlankSession(items, '/home/me/project/'), 'blank-posix');
    assert.strictEqual(reuseBlankSession(items, '/HOME/ME/PROJECT'), null);
  }
  assert.strictEqual(reuseBlankSession(items, ''), null);
  assert.strictEqual(reuseBlankSession(items, null), null);
});

test('buildQuickPickItems maps rows and formats en/zh details', () => {
  const now = Date.now();
  const rows = [
    { sessionId: 's1', title: 'Alpha', cwd: '/a', updatedAt: now - 30_000, running: false, blank: false },
    { sessionId: 's2', title: 'Beta', cwd: '/b', updatedAt: now - 5 * 60_000, running: true, blank: false },
    { sessionId: 's3', title: 'Gamma', cwd: undefined, updatedAt: now - 2 * 3600_000, running: false, blank: true },
    { sessionId: 's4', title: 'Delta', cwd: '/d', updatedAt: now - 25 * 3600_000, running: false, blank: false },
    { sessionId: 's5', title: 'Both', cwd: '/e', updatedAt: now - 10_000, running: true, blank: true },
    { sessionId: 's6', title: 'Min', cwd: '/f', updatedAt: now - 5 * 60_000, running: false, blank: false },
    { sessionId: 's7', title: 'Hour', cwd: '/g', updatedAt: now - 2 * 3600_000, running: false, blank: false },
  ];

  const en = buildQuickPickItems(rows, { locale: 'en', now });
  assert.deepStrictEqual(en.map((item) => item.label), ['Alpha', 'Beta', 'Gamma', 'Delta', 'Both', 'Min', 'Hour']);
  assert.deepStrictEqual(en.map((item) => item.description), ['/a', '/b', 's3', '/d', '/e', '/f', '/g']);
  assert.strictEqual(en[0].detail, 'updated just now');
  assert.strictEqual(en[1].detail, 'running');
  assert.strictEqual(en[2].detail, 'new');
  assert.strictEqual(en[3].detail, 'updated ' + new Date(now - 25 * 3600_000).toISOString());
  assert.strictEqual(en[4].detail, 'running · new');
  assert.strictEqual(en[5].detail, 'updated 5 min ago');
  assert.strictEqual(en[6].detail, 'updated 2 h ago');
  assert.ok(!en[0].label.includes('/a'), 'label must not contain cwd');

  const zh = buildQuickPickItems(rows, { locale: 'zh', now });
  assert.strictEqual(zh[0].detail, '更新于 刚刚');
  assert.strictEqual(zh[1].detail, '运行中');
  assert.strictEqual(zh[2].detail, '新会话');
  assert.strictEqual(zh[3].detail, '更新于 ' + new Date(now - 25 * 3600_000).toISOString());
  assert.strictEqual(zh[4].detail, '运行中 · 新会话');
  assert.strictEqual(zh[5].detail, '更新于 5 分钟前');
  assert.strictEqual(zh[6].detail, '更新于 2 小时前');
});

test('sessionIdFromValue accepts non-empty strings ≤ 200 without NUL', () => {
  assert.strictEqual(sessionIdFromValue('abc-123'), 'abc-123');
  assert.strictEqual(sessionIdFromValue('a'.repeat(200)), 'a'.repeat(200));
  for (const bad of ['', null, undefined, 42, {}, 'a'.repeat(201), 'bad\0id']) {
    assert.throws(
      () => sessionIdFromValue(bad),
      (err) => err instanceof DshSessionError && err.code === 'DSH_SESSION_INVALID_SESSION_ID'
    );
  }
});

// ---------------------------------------------------------------------------
// renameSession (B2 readable titles)
// ---------------------------------------------------------------------------

test('renameSession calls the facade rename and echoes the accepted title with a null seq', async () => {
  const api = fakeRuntimeApi();
  const result = await renameSession(BASE_URL, {
    sessionId: 'session-1',
    title: 'Fix the login bug',
    runtimeApi: api,
  });
  assert.deepStrictEqual(api.calls, [{ method: 'renameSession', sessionId: 'session-1', title: 'Fix the login bug' }]);
  assert.deepStrictEqual(result, { title: 'Fix the login bug', seq: null });
});

test('renameSession rejects missing sessionId/title before any facade call', async () => {
  const api = fakeRuntimeApi();
  await assert.rejects(renameSession(BASE_URL, { title: 'x', runtimeApi: api }), TypeError);
  await assert.rejects(renameSession(BASE_URL, { sessionId: 's', runtimeApi: api }), TypeError);
  assert.strictEqual(api.calls.length, 0);
});

test('renameSession fails closed without the target runtime API', async () => {
  await assert.rejects(
    renameSession(BASE_URL, { sessionId: 's', title: 't' }),
    (err) => err instanceof DshSessionError && err.code === 'DSH_SESSION_API_UNAVAILABLE'
  );
});
