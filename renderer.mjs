import React from 'react';

/**
 * Token Meter — renderer half.
 *
 * Registers one `composerControl` slot entry: the compact meter that sits in the
 * composer's control row. Snapshots include every local turn status. Host agent
 * events only wake the poller; usage is always replaced from the main process's
 * read-only snapshot, never added from event payloads.
 *
 * The host hands `pi` to `onLoad`; it is NOT a global in the renderer sandbox.
 */

const POLL_ACTIVE_MS = 700;
const POLL_IDLE_MS = 3000;
const EVENT_REFRESH_MS = 450;

let api = null;

const CSS = `
.pi-token-meter {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
  min-width: max-content;
  padding: 2px 7px;
  border-radius: 7px;
  border: 1px solid transparent;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--ds-text-tertiary, #8b8b8b);
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
  transition: background-color .15s ease, color .15s ease, border-color .15s ease;
}
.pi-token-meter:hover {
  color: var(--ds-text-secondary, #b4b4b4);
  background: var(--ds-bg-hover, rgba(127, 127, 127, .12));
  border-color: var(--ds-border-subtle, rgba(127, 127, 127, .25));
}
.pi-token-meter:focus-visible {
  outline: 2px solid var(--ds-accent, #4c8dff);
  outline-offset: 1px;
}
.pi-token-meter__dot {
  width: 5px;
  height: 5px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: var(--ds-text-tertiary, #8b8b8b);
}
.pi-token-meter--live .pi-token-meter__dot {
  background: var(--ds-accent, #4c8dff);
  animation: pi-token-meter-pulse 1.2s ease-in-out infinite;
}
.pi-token-meter--muted {
  opacity: .6;
  cursor: default;
}
.pi-token-meter__total {
  color: var(--ds-text-secondary, #b4b4b4);
  font-weight: 600;
}
.pi-token-meter__sep {
  opacity: .55;
}
.pi-token-meter__hit {
  color: var(--ds-success, #3fa96b);
}
.pi-token-meter--error .pi-token-meter__dot {
  background: var(--ds-warning, #d08b2c);
}
@keyframes pi-token-meter-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: .35; transform: scale(.75); }
}
@media (prefers-reduced-motion: reduce) {
  .pi-token-meter--live .pi-token-meter__dot { animation: none; }
}
/* The host gives every slot wrapper min-width: 0 so a crowded toolbar can
   squeeze it to nothing; this row is crowded. Keep the entry at its content
   width so the toolbar overflows instead of silently hiding the meter. */
.composer-left > .pi-plugin-slot[data-pi-slot="composerControl"],
.composer-right > .pi-plugin-slot[data-pi-slot="composerControl"] {
  min-width: max-content;
  overflow: visible;
}
`;

const store = {
  state: { status: 'idle', data: null, error: '' },
  listeners: new Set(),
};

const pump = { timer: null, eventTimer: null, inflight: null, disposed: true, detail: false, revision: 0, retrySoon: false };

function warn(message, detail) {
  try {
    console.warn(`[token-meter] ${message}`, detail ?? '');
  } catch {
    /* console may be gone during teardown */
  }
}

function setState(patch) {
  store.state = { ...store.state, ...patch };
  for (const listener of store.listeners) {
    try {
      listener(store.state);
    } catch {
      /* a listener must never break the pump */
    }
  }
}

function formatTokens(value) {
  const n = Number(value) || 0;
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2).replace(/\\.0+$/, '')}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\\.0$/, '')}K`;
  return String(Math.round(n));
}

function formatRate(fraction) {
  const value = (Number(fraction) || 0) * 100;
  return `${Math.round(value)}%`;
}

function formatSpeed(value) {
  const n = Number(value) || 0;
  if (n <= 0) return '';
  return `${n >= 100 ? Math.round(n) : n.toFixed(1)} tok/s`;
}

function nextDelay(data) {
  return pump.retrySoon || (data && data.running) ? POLL_ACTIVE_MS : POLL_IDLE_MS;
}

async function pull() {
  if (pump.disposed || pump.inflight || !api) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  const request = { revision: pump.revision };
  pump.inflight = request;
  pump.retrySoon = false;
  try {
    const result = await api.dispatch('plugin.call', {
      method: 'meter.snapshot',
      args: {},
    });
    if (pump.disposed || request.revision !== pump.revision) return;
    if (result?.stale || result?.reason === 'session-changed') {
      pump.retrySoon = true;
      setState({ status: 'idle', data: null, error: '' });
    } else if (result && result.ok) {
      setState({ status: result.running ? 'live' : 'ready', data: result, error: '' });
    } else if (result && result.reason === 'no-session') {
      setState({ status: 'idle', data: null, error: '' });
    } else {
      warn('snapshot unavailable', result);
      setState({ status: 'error', data: null, error: String(result?.message || result?.reason || '') });
    }
  } catch (error) {
    if (!pump.disposed && request.revision === pump.revision) {
      warn('snapshot call failed', error);
      setState({ status: 'error', data: null, error: String(error?.message || error) });
    }
  } finally {
    if (pump.inflight === request) pump.inflight = null;
  }
}

function schedule(delay) {
  if (pump.disposed) return;
  clearTimeout(pump.timer);
  const revision = pump.revision;
  pump.timer = setTimeout(async () => {
    await pull();
    if (revision !== pump.revision) return;
    schedule(nextDelay(store.state.data));
  }, delay);
}

function kick() {
  const revision = pump.revision;
  void pull().then(() => {
    if (revision === pump.revision) schedule(nextDelay(store.state.data));
  });
}

function tooltip(data) {
  const lines = [
    `本会话已确认 token（${data.turns} 轮${data.steps ? ` / ${data.steps} 次调用` : ''}）`,
    `总量：${(data.totalTokens || 0).toLocaleString()}`,
    `输入（未命中缓存）：${(data.inputTokens || 0).toLocaleString()}`,
    `缓存命中读取：${(data.cacheReadTokens || 0).toLocaleString()}`,
  ];
  if (data.cacheWriteTokens) lines.push(`缓存写入：${(data.cacheWriteTokens || 0).toLocaleString()}`);
  lines.push(`输出：${(data.outputTokens || 0).toLocaleString()}`);
  if (data.reasoningTokens) lines.push(`其中推理：${data.reasoningTokens.toLocaleString()}（已含在输出中）`);
  if (data.coverage === 'all-statuses') {
    lines.push(`统计范围：全部轮次，含运行中、失败和取消的已确认消耗`);
    lines.push(`轮次：完成 ${data.completedTurns || 0} / 运行中 ${data.runningTurns || 0} / 失败 ${data.failedTurns || 0} / 取消 ${data.cancelledTurns || 0}`);
    if (data.running) lines.push(`当前轮已确认：${data.activeTurnTokens == null ? '待同步' : data.activeTurnTokens.toLocaleString()}`);
  }
  if (data.warning) lines.push(data.warning);
  lines.push(`缓存命中率：${formatRate(data.cacheHitRate)}`);
  const speed = formatSpeed(data.tokensPerSecond);
  if (speed) lines.push(`上一轮速度：${speed}`);
  if (data.model) lines.push(`模型：${data.model}`);
  if (data.running) lines.push('状态：正在生成；每次调用返回用量后更新，尚未返回的用量不估算');
  lines.push('点击切换详细 / 简洁显示');
  return lines.join('\\n');
}

function part(key, className, text) {
  return React.createElement('span', { className, key }, text);
}

function Meter() {
  const [snap, setSnap] = React.useState(store.state);
  const [detail, setDetail] = React.useState(pump.detail);

  React.useEffect(() => {
    const listener = (next) => setSnap(next);
    store.listeners.add(listener);
    setSnap(store.state);
    return () => {
      store.listeners.delete(listener);
    };
  }, []);

  const data = snap.data;

  if (snap.status === 'error') {
    return React.createElement(
      'div',
      {
        className: 'pi-token-meter pi-token-meter--error pi-token-meter--muted',
        title: `Token 计量暂不可用\\n${snap.error || ''}`,
        role: 'status',
      },
      part('dot', 'pi-token-meter__dot', ''),
      part('label', '', 'token —'),
    );
  }

  if (!data || !data.ok) return null;

  const live = Boolean(data.running);
  const cached = (data.cacheReadTokens || 0) > 0;
  const children = [
    React.createElement('span', { key: 'dot', className: 'pi-token-meter__dot', 'aria-hidden': 'true' }),
    part('total', 'pi-token-meter__total', formatTokens(data.totalTokens)),
  ];

  const push = (key, text, className) => {
    children.push(part(`${key}-sep`, 'pi-token-meter__sep', '·'));
    children.push(part(key, className, text));
  };

  // Cache hit rate leads: if the row ever clips, the two numbers that matter
  // most (session total and hit rate) stay on screen.
  if (data.dataStale) push('coverage', '待同步');
  else if (data.coverage !== 'all-statuses') push('coverage', '仅已完成');
  if (cached) push('hit', `命中 ${formatRate(data.cacheHitRate)}`, 'pi-token-meter__hit');
  push('in', `入 ${formatTokens(data.inputTokens)}`);
  if (cached) push('cache', `存 ${formatTokens(data.cacheReadTokens)}`);
  push('out', `出 ${formatTokens(data.outputTokens)}`);
  if (detail) {
    push('turns', data.steps ? `${data.turns} 轮 ${data.steps} 次调用` : `${data.turns} 轮`);
    if (data.reasoningTokens) push('reasoning', `思 ${formatTokens(data.reasoningTokens)}`);
    const speed = formatSpeed(data.tokensPerSecond);
    if (speed) push('speed', speed);
  }

  const className = ['pi-token-meter', live ? 'pi-token-meter--live' : '', data.warning ? 'pi-token-meter--error' : ''].filter(Boolean).join(' ');

  return React.createElement(
    'div',
    {
      className,
      'data-usage-source': data.source,
      'data-total-tokens': data.totalTokens,
      role: 'status',
      tabIndex: 0,
      title: tooltip(data),
      'aria-label': `本会话已确认 token：总 ${data.totalTokens}，输入 ${data.inputTokens}，缓存读取 ${data.cacheReadTokens}，输出 ${data.outputTokens}${data.warning ? `。${data.warning}` : ''}`,
      onClick: () => {
        pump.detail = !pump.detail;
        setDetail(pump.detail);
      },
      onKeyDown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          pump.detail = !pump.detail;
          setDetail(pump.detail);
        }
      },
    },
    children,
  );
}

let disposeSlot = null;
let styleHandle = null;
let visibilityHandler = null;
let disposeAgentEvents = null;

function subscribeUsageRefresh() {
  const bridge = window.piDesktop;
  const channel = bridge?.channels?.event?.agentMessage;
  if (typeof bridge?.on !== 'function' || typeof channel !== 'string') return;
  try {
    disposeAgentEvents = bridge.on(channel, (envelope) => {
      if (pump.disposed || !envelope || typeof envelope !== 'object') return;
      const sessionId = store.state.data?.sessionId;
      if (sessionId && envelope.sessionId !== sessionId) return;
      // Only inspect lifecycle metadata. Never accumulate usage from events:
      // usage/message_end/subagent summaries can describe the same operation.
      if (!['usage', 'message_end', 'agent_start', 'agent_end', 'error', 'turn_end'].includes(envelope.event?.type)) return;
      if (pump.eventTimer !== null) return;
      const revision = pump.revision;
      pump.eventTimer = setTimeout(() => {
        pump.eventTimer = null;
        if (revision === pump.revision) kick();
      }, EVENT_REFRESH_MS);
    });
  } catch (error) {
    warn('event wakeup unavailable; polling remains active', error);
  }
}

export function onLoad(pi) {
  onUnload();
  api = pi;
  pump.disposed = false;

  try {
    styleHandle = pi.ui.injectStyle(CSS);
  } catch (error) {
    // A rejected stylesheet must not cost the user the meter itself.
    warn('injectStyle failed', error);
  }

  disposeSlot = pi.slots.register({
    slot: 'composerControl',
    positions: ['left'],
    component: Meter,
  });

  visibilityHandler = () => {
    if (document.visibilityState === 'visible') kick();
  };
  document.addEventListener('visibilitychange', visibilityHandler);
  window.addEventListener('focus', visibilityHandler);
  subscribeUsageRefresh();
  kick();
  return onUnload;
}

export function onUnload() {
  pump.revision += 1;
  pump.inflight = null;
  pump.retrySoon = false;
  clearTimeout(pump.eventTimer);
  pump.eventTimer = null;
  if (typeof disposeAgentEvents === 'function') {
    try { disposeAgentEvents(); } catch { /* host already disposed */ }
  }
  disposeAgentEvents = null;
  pump.disposed = true;
  clearTimeout(pump.timer);
  pump.timer = null;
  if (visibilityHandler) {
    document.removeEventListener('visibilitychange', visibilityHandler);
    window.removeEventListener('focus', visibilityHandler);
    visibilityHandler = null;
  }
  if (disposeSlot) {
    try {
      disposeSlot();
    } catch {
      /* already gone */
    }
    disposeSlot = null;
  }
  if (styleHandle) {
    try {
      styleHandle();
    } catch {
      /* already gone */
    }
    styleHandle = null;
  }
  store.listeners.clear();
  store.state = { status: 'idle', data: null, error: '' };
  api = null;
}
