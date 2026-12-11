'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const flush = () => new Promise(resolve => setImmediate(resolve));
const source = fs.readFileSync(path.resolve(__dirname, '../renderer.mjs'), 'utf8')
  .replace("import React from 'react';", '')
  .replaceAll('export function ', 'function ') + '\nmodule.exports = { onLoad, onUnload };';

function snapshot(total, extra = {}) {
  return { ok: true, sessionId: 'one', running: true, totalTokens: total, inputTokens: total - 20,
    outputTokens: 20, reasoningTokens: 10, turns: 1, steps: 2, coverage: 'all-statuses', source: 'local-usage-db', ...extra };
}

function renderer(t, dispatch) {
  let id = 0;
  let now = 0;
  let component;
  const timers = new Map();
  const listeners = new Map();
  const domListeners = new Map();
  const context = {
    module: { exports: {} }, console: { warn() {} },
    React: {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: value => [value, () => {}], useEffect() {},
    },
    setTimeout: (fn, delay) => { const timer = ++id; timers.set(timer, { fn, at: now + delay }); return timer; },
    clearTimeout: timer => timers.delete(timer),
    document: {
      visibilityState: 'visible',
      addEventListener: (name, fn) => domListeners.set(name, fn),
      removeEventListener: name => domListeners.delete(name),
    },
    window: {
      addEventListener() {}, removeEventListener() {},
      piDesktop: {
        channels: { event: { agentMessage: 'agent-events' } },
        on: (channel, fn) => { listeners.set(channel, fn); return () => listeners.delete(channel); },
      },
    },
  };
  vm.runInNewContext(source, context, { filename: 'renderer.mjs' });
  const lifecycle = context.module.exports;
  const api = { dispatch, ui: { injectStyle: () => () => {} },
    slots: { register: entry => { component = entry.component; return () => {}; } } };
  t.after(() => lifecycle.onUnload());
  return {
    load() { lifecycle.onLoad(api); }, unload: lifecycle.onUnload,
    view: () => component(),
    timers, listeners, context,
    event(type, sessionId = 'one') { listeners.get('agent-events')?.({ sessionId, event: { type } }); },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at;
        timers.delete(next[0]);
        await next[1].fn();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}

test('polling continues across multiple model calls without accumulating prior snapshots', async t => {
  let calls = 0;
  const r = renderer(t, async () => snapshot(++calls * 100));
  r.load();
  await flush();
  assert.equal(r.view().props['data-total-tokens'], 100);
  await r.advance(2100);
  assert.equal(calls, 4);
  assert.equal(r.view().props['data-total-tokens'], 400);
  assert.match(r.view().props.title, /失败和取消/);
});

test('duplicate usage/message-end events coalesce and do not add tokens', async t => {
  let calls = 0;
  const r = renderer(t, async () => { calls++; return snapshot(500, { running: false }); });
  r.load();
  await flush();
  r.event('usage', 'other-session');
  await r.advance(500);
  assert.equal(calls, 1);
  r.event('usage');
  r.event('message_end');
  r.event('agent_end');
  await r.advance(450);
  assert.equal(calls, 2);
  assert.equal(r.view().props['data-total-tokens'], 500);
});

test('late response after hot reload cannot overwrite a new snapshot; listeners are disposed', async t => {
  let calls = 0;
  let release;
  const r = renderer(t, () => ++calls === 1 ? new Promise(resolve => { release = resolve; }) : Promise.resolve(snapshot(900)));
  r.load();
  r.unload();
  r.load();
  await flush();
  assert.equal(r.view().props['data-total-tokens'], 900);
  release(snapshot(100));
  await flush();
  assert.equal(r.view().props['data-total-tokens'], 900);
  r.unload();
  assert.equal(r.timers.size, 0);
  assert.equal(r.listeners.size, 0);
});

test('visibility suspension resumes polling and fallback coverage is visible', async t => {
  let calls = 0;
  const r = renderer(t, async () => { calls++; return snapshot(500, { coverage: 'completed-only', warning: '仅统计已完成' }); });
  r.load();
  await flush();
  assert.match(JSON.stringify(r.view()), /仅已完成/);
  r.context.document.visibilityState = 'hidden';
  await r.advance(1400);
  assert.equal(calls, 1);
  r.context.document.visibilityState = 'visible';
  await r.advance(700);
  assert.equal(calls, 2);
});

test('session switch discards stale data and retries promptly', async t => {
  let calls = 0;
  const r = renderer(t, async () => ++calls === 1 ? { ok: false, reason: 'session-changed' } : snapshot(750, { sessionId: 'two' }));
  r.load();
  await flush();
  assert.equal(r.view(), null);
  await r.advance(700);
  assert.equal(r.view().props['data-total-tokens'], 750);
});

test('unavailable current-turn usage is labelled pending instead of zero', async t => {
  const r = renderer(t, async () => snapshot(500, { activeTurnTokens: null, dataStale: true, warning: '用量暂未同步' }));
  r.load();
  await flush();
  assert.match(r.view().props.title, /当前轮已确认：待同步/);
  assert.equal(r.view().props['data-total-tokens'], 500);
});
