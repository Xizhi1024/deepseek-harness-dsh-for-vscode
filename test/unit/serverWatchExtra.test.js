'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');

const { ServerManager } = require('../../src/serverManager');

function makeRuntime(home) {
  return {
    executablePath: process.execPath,
    entrypointArgs: [],
    dshHome: home,
    profileHome: path.join(home, 'profiles', 'web'),
    profileName: 'web',
    dshVersion: '0.1.1-rc.1',
  };
}

test('setExtraArgs validates and appends to owned launch specs', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-extra-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const manager = new ServerManager({ spawnFn: () => { throw new Error('never spawned'); } });
  manager.setResolvedRuntime(makeRuntime(home));

  assert.deepStrictEqual(manager.setExtraArgs(['--patch', '/tmp/o.yml']), ['--patch', '/tmp/o.yml']);
  const spec = manager._buildLaunchSpec('127.0.0.1', 3080, true);
  assert.strictEqual(spec.args[spec.args.length - 2], '--patch');
  assert.strictEqual(spec.args[spec.args.length - 1], '/tmp/o.yml');
  assert.ok(spec.args.includes('--host'), 'extension-owned flags stay present');

  assert.throws(() => manager.setExtraArgs([42]), TypeError);
  assert.throws(() => manager.setExtraArgs(['bad\0arg']), TypeError);
  manager.setExtraArgs(undefined);
  const cleared = manager._buildLaunchSpec('127.0.0.1', 3080, true);
  assert.strictEqual(cleared.args.includes('--patch'), false);
});

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

/**
 * One watchdog fixture: `phase.healthy` says whether the endpoint answers,
 * `phase.failNext` injects a bounded run of misses (a post-resume blip).
 * Fast test-only cadences keep the suite quick.
 */
function makeWatcher(t, { intervalMs = 20 } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-watch-'));
  const registryFile = path.join(os.tmpdir(), `dsh-watch-reg-${process.pid}-${Date.now()}-${Math.random()}.json`);
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(registryFile, { force: true });
  });
  const events = [];
  const phase = { healthy: false, failNext: 0, probeCalls: 0 };
  class FakeManager extends ServerManager {
    async probe(host, port) {
      phase.probeCalls += 1;
      if (phase.failNext > 0) {
        phase.failNext -= 1;
        return { reachable: false, reason: 'timeout' };
      }
      return phase.healthy
        ? { reachable: true, isDsh: true }
        : { reachable: false, reason: 'refused' };
    }
  }
  const manager = new FakeManager({
    onStatus: (s) => events.push(s),
    spawnFn: () => {
      const child = new EventEmitter();
      child.pid = 9910;
      child.kill = () => true;
      phase.healthy = true; // the child answers from the moment it is spawned
      return child;
    },
  });
  manager.setResolvedRuntime(makeRuntime(home));
  manager._healthIntervalMs = intervalMs;
  manager._healthConfirmAttempts = 3;
  manager._healthConfirmDelayMs = 5;
  manager._healthRecoveryMs = 20;
  return {
    manager,
    phase,
    events,
    states: () => events.map((s) => s.state),
    lost: () => events.filter((s) => s.state === 'lost'),
    recovered: () => events.filter((s) => s.state === 'recovered'),
    serve: () => {
      const server = manager.ensureServer({
        host: '127.0.0.1', port: 4611, autoStart: true, cwd: null, registryFile,
      });
      return server;
    },
  };
}

test('a single missed probe (post-resume blip) is retried, not reported as lost', async (t) => {
  const w = makeWatcher(t);
  const server = await w.serve();
  assert.ok(server);
  assert.notStrictEqual(w.manager._healthTimer, null, 'watchdog armed after ready');
  assert.strictEqual(w.manager._healthLost, false);

  // Two consecutive misses shorter than the 3-attempt confirmation window:
  // exactly what a WSL/VM resume produces while the DSH child is re-scheduled.
  w.phase.failNext = 2;
  await new Promise((resolve) => setTimeout(resolve, 120));

  assert.deepStrictEqual(w.lost(), [], 'a transient miss must not surface the lost page');
  assert.strictEqual(w.manager._healthLost, false);
  assert.notStrictEqual(w.manager._healthTimer, null, 'watchdog stays armed');
  w.manager.clearHealthWatch();
});

test('confirmed loss emits lost once, keeps probing, and emits recovered in place', async (t) => {
  const w = makeWatcher(t);
  assert.ok(await w.serve());

  w.phase.healthy = false;
  assert.ok(await waitFor(() => w.lost().length > 0), 'lost emitted after confirmation: ' + w.states().join(','));
  const lostEvent = w.lost()[0];
  assert.strictEqual(lostEvent.params.port, 4611);
  assert.strictEqual(w.manager._healthLost, true);
  // Auto-recovery contract: the watchdog is still armed (recovery cadence),
  // it did NOT disarm itself as the old single-shot implementation did.
  assert.notStrictEqual(w.manager._healthTimer, null, 'recovery poll stays armed');

  // Several recovery ticks keep the single 'lost' page instead of re-emitting.
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.strictEqual(w.lost().length, 1, 'lost must be emitted once per episode');

  w.phase.healthy = true;
  assert.ok(await waitFor(() => w.recovered().length > 0), 'recovered emitted when service answers: ' + w.states().join(','));
  assert.strictEqual(w.recovered()[0].params.port, 4611);
  assert.strictEqual(w.manager._healthLost, false);

  // Recovered once, then the regular watch continues (no duplicate event).
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.strictEqual(w.recovered().length, 1, 'recovered must be emitted once per episode');
  w.manager.clearHealthWatch();
  assert.strictEqual(w.manager._healthTimer, null, 'clearHealthWatch disarms the poll');
});

test('kickHealthCheck probes immediately instead of waiting for the next tick', async (t) => {
  const w = makeWatcher(t, { intervalMs: 60000 });
  assert.ok(await w.serve());
  const before = w.phase.probeCalls;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.strictEqual(w.phase.probeCalls, before, 'no natural tick at a 60s cadence');

  w.phase.healthy = false;
  assert.strictEqual(w.manager.kickHealthCheck(), true);
  assert.ok(await waitFor(() => w.lost().length > 0, 2000), 'focus kick checked right away: ' + w.states().join(','));
  w.manager.clearHealthWatch();
  assert.strictEqual(w.manager.kickHealthCheck(), false, 'no watchdog once cleared');
});
