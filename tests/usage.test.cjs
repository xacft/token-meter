'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { DatabaseSync } = require('node:sqlite');
const { createUsageStore } = require('../usage-store.js');
const mainFile = path.resolve(__dirname, '../main.js');
const disposers = new WeakMap();

function fixture(t) {
  const root = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), 'token-meter-test-'));
  const dataPath = path.join(root, 'plugins', 'data', 'local.token-meter');
  fs.mkdirSync(dataPath, { recursive: true });
  const db = new DatabaseSync(path.join(root, 'pi.sqlite'));
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE turns (id TEXT PRIMARY KEY, session_id TEXT, status TEXT,
      model_id TEXT, provider_id TEXT, started_at INTEGER, ended_at INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, usage_json TEXT);`);
  disposers.set(t, []);
  t.after(async () => {
    for (const dispose of disposers.get(t)) await dispose();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const put = db.prepare('INSERT OR REPLACE INTO turns VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  function set(id, status, total, sessionId = 'one', time = Date.now()) {
    const usage = total === 0 ? null : {
      inputTokens: total - 50, outputTokens: 20, cacheReadTokens: 25, cacheWriteTokens: 5,
      reasoningTokens: 12, totalTokens: total,
      operations: [{ operationId: id + ':call', totalTokens: total }],
    };
    put.run(id, sessionId, status, 'model', 'provider', time, status === 'running' ? null : time + 1000,
      usage?.inputTokens ?? 0, usage?.outputTokens ?? 0, usage ? JSON.stringify(usage) : null);
  }
  return { root, dataPath, db, set };
}

async function plugin(t, dataPath) {
  let active = { sessionId: 'one', activeTurn: { turnId: 'live', startedAt: Date.now() } };
  let clock = Date.now();
  let fallbackCalls = 0;
  let fallbackRows = [];
  const events = new Map();
  const context = {
    require: createRequire(mainFile), module: { exports: {} }, console: { info() {}, warn() {} },
    Date: class extends Date { static now() { return clock; } },
    pi: {
      plugin: { getDataPath: async () => dataPath, getId: () => 'local.token-meter' },
      session: { getActive: async () => active },
      models: { list: async () => [{ modelId: 'model', providerId: 'provider', label: 'Test Model' }] },
      usage: { listTurns: async () => { fallbackCalls++; return { turns: fallbackRows }; } },
      events: { on: (name, fn) => events.set(name, fn), off: name => events.delete(name) },
    },
  };
  vm.runInNewContext(fs.readFileSync(mainFile, 'utf8'), context, { filename: mainFile });
  const api = context.module.exports;
  await api.onLoad();
  disposers.get(t).push(() => api.onUnload());
  return {
    async snapshot() { clock += 6000; return api.onRendererCall('meter.snapshot', {}); },
    setActive(value) { active = value; events.get('session:activated')?.(); },
    setFallback(rows) { fallbackRows = rows; },
    get fallbackCalls() { return fallbackCalls; },
    context,
  };
}

test('running usage grows before completion; failure/cancellation stay included without double counting', async t => {
  const f = fixture(t);
  f.set('done', 'completed', 100);
  f.set('failed', 'error', 200);
  f.set('cancelled', 'aborted', 300);
  f.set('live', 'running', 400);
  f.set('other-session', 'completed', 9000, 'two');
  const p = await plugin(t, f.dataPath);
  let snap = await p.snapshot();
  assert.equal(snap.coverage, 'all-statuses');
  assert.equal(snap.totalTokens, 1000);
  assert.equal(snap.activeTurnTokens, 400);
  assert.equal(snap.reasoningTokens, 48);
  assert.equal(snap.steps, 4);
  assert.equal(snap.failedTurns, 1);
  assert.equal(snap.cancelledTurns, 1);
  assert.equal(p.fallbackCalls, 0);
  f.set('live', 'running', 800);
  snap = await p.snapshot();
  assert.equal(snap.totalTokens, 1400);
  assert.equal(snap.activeTurnTokens, 800);
  assert.equal(snap.running, true);
  for (const status of ['error', 'aborted', 'completed']) {
    f.set('live', status, 800);
    p.setActive({ sessionId: 'one', activeTurn: null });
    const settled = await p.snapshot();
    assert.equal(settled.totalTokens, 1400, 'status changes must not add another copy');
    assert.equal(settled.steps, 4);
    assert.equal(settled.inputTokens + settled.outputTokens + settled.cacheReadTokens + settled.cacheWriteTokens, 1400);
    assert.equal((await p.snapshot()).totalTokens, 1400, 'repeat polling must replace, not add');
  }
});

test('all history is included beyond the old time and 3000-turn limits', async t => {
  const f = fixture(t);
  f.db.exec('BEGIN');
  for (let i = 0; i < 3010; i++) f.set(String(i), 'completed', 100, 'one', 1);
  f.db.exec('COMMIT');
  const p = await plugin(t, f.dataPath);
  const snap = await p.snapshot();
  assert.equal(snap.turns, 3010);
  assert.equal(snap.totalTokens, 301000);
});

test('read-only connection sees WAL updates, binds session IDs, and returns metadata only', async t => {
  const f = fixture(t);
  f.set('live', 'running', 100);
  const store = createUsageStore({ getDataPath: async () => f.dataPath, getPluginId: () => 'local.token-meter' });
  try {
    assert.equal((await store.read('one'))[0].totalTokens, 100);
    f.set('live', 'running', 200);
    assert.equal((await store.read('one'))[0].totalTokens, 200);
    assert.deepEqual(await store.read("one' OR 1=1 --"), []);
    const row = (await store.read('one'))[0];
    assert.equal('operations' in row, false);
    assert.equal('usage_json' in row, false);
    assert.equal(f.db.prepare('SELECT count(*) AS count FROM turns').get().count, 1);
  } finally { store.close(); }
  await assert.rejects(store.read('one'), /停止/);
});

test('malformed usage retains last complete snapshot, then recovers', async t => {
  const f = fixture(t);
  f.set('live', 'running', 500);
  const p = await plugin(t, f.dataPath);
  assert.equal((await p.snapshot()).totalTokens, 500);
  f.db.prepare('UPDATE turns SET usage_json = ? WHERE id = ?').run('{broken', 'live');
  const stale = await p.snapshot();
  assert.equal(stale.totalTokens, 500);
  assert.equal(stale.dataStale, true);
  assert.match(stale.warning, /保留/);
  assert.equal(p.fallbackCalls, 0);
  p.setActive({ sessionId: 'one', activeTurn: { turnId: 'new-turn', startedAt: Date.now() } });
  const nextTurnStale = await p.snapshot();
  assert.equal(nextTurnStale.totalTokens, 500);
  assert.equal(nextTurnStale.activeTurnTokens, null, 'the previous turn must not appear as the new turn usage');
  f.set('live', 'aborted', 600);
  p.setActive({ sessionId: 'one', activeTurn: null });
  const recovered = await p.snapshot();
  assert.equal(recovered.totalTokens, 600);
  assert.equal(recovered.dataStale, false);
  assert.equal(recovered.cancelledTurns, 1);
});

test('unavailable data source visibly falls back and never confuses monetary cost with tokens', async t => {
  const f = fixture(t);
  const p = await plugin(t, path.join(f.root, 'unexpected'));
  p.setFallback([{ inputTokens: 100, outputTokens: 20, usage: { cacheReadTokens: 30, cost: { total: 0.5 } } }]);
  const snap = await p.snapshot();
  assert.equal(snap.coverage, 'completed-only');
  assert.equal(snap.totalTokens, 150);
  assert.match(snap.warning, /不含运行中、失败和取消/);
});

test('a changed selected session discards a pending snapshot', async t => {
  const f = fixture(t);
  f.set('live', 'running', 100);
  const p = await plugin(t, f.dataPath);
  let release;
  p.context.pi.models.list = () => new Promise(resolve => { release = resolve; });
  const pending = p.snapshot();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof release, 'function');
  p.setActive({ sessionId: 'two', activeTurn: null });
  release([]);
  assert.equal((await pending).reason, 'session-changed');
  assert.equal((await p.snapshot()).totalTokens, 0);
});
