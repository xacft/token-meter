'use strict';

/**
 * Read the host's persisted usage through a read-only SQLite connection.
 * The SDK listTurns endpoint is a visibly marked completed-only fallback.
 * Each snapshot replaces the previous aggregate; operations are never added
 * a second time when a running turn completes, fails, or is cancelled.
 */
const { createUsageStore } = require('./usage-store.js');

const WINDOW_MS = 365 * 24 * 60 * 60 * 1000;
const PAGE_LIMIT = 500;
const MAX_PAGES = 6;
const SNAPSHOT_TTL_MS = 400;
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;

let modelCache = { at: 0, byId: new Map() };
let lastSnapshot = { at: 0, key: '', value: null };
let usageStore = null;
let retryDatabaseAt = 0;
let generation = 0;
let lastSource = '';
const fullSnapshots = new Map();

function invalidateSnapshot() {
  generation += 1;
  lastSnapshot = { at: 0, key: '', value: null };
}

function toNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Flattens a turn record (including a nested or JSON-encoded usage blob) into
 * normalized numeric fields. First occurrence wins, so top-level counters take
 * precedence over provider-specific detail.
 */
function flattenNumbers(source, out, depth) {
  if (!source || typeof source !== 'object' || depth > 3) return out;
  for (const [key, value] of Object.entries(source)) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'string' && value.trim().startsWith('{')) {
      try {
        flattenNumbers(JSON.parse(value), out, depth + 1);
      } catch {
        /* not JSON — ignore */
      }
      continue;
    }
    // Arrays carry per-operation detail (and their own counters); summing the
    // aggregate counters is both correct and cheaper, so never recurse into them.
    if (Array.isArray(value)) continue;
    if (typeof value === 'object') {
      flattenNumbers(value, out, depth + 1);
      continue;
    }
    const num = toNumber(value);
    if (num === undefined) continue;
    const name = normalizeKey(key);
    if (!(name in out)) out[name] = num;
  }
  return out;
}

/**
 * The number of model calls a turn billed — PI-Desktop stores them as the
 * `operations` array inside the turn's usage blob. This is the "步" count.
 */
function countSteps(turn) {
  if (Number.isSafeInteger(turn?.steps) && turn.steps >= 0) return turn.steps;
  const candidates = [turn, turn?.usage, turn?.detail, turn?.usageDetail];
  for (const key of ['usageJson', 'usage_json', 'usage', 'detail']) {
    const raw = turn?.[key];
    if (typeof raw === 'string' && raw.trim().startsWith('{')) {
      try {
        candidates.push(JSON.parse(raw));
      } catch {
        /* not JSON */
      }
    }
  }
  let best = 0;
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const list = candidate.operations ?? candidate.steps ?? candidate.calls;
    if (Array.isArray(list) && list.length > best) best = list.length;
  }
  return best;
}

function firstNumber(map, names) {
  for (const name of names) {
    if (map[name] !== undefined) return map[name];
  }
  return undefined;
}

const PROMPT_KEYS = ['inputtokens', 'prompttokens', 'inputtokencount', 'prompttokencount'];
const COMPLETION_KEYS = ['outputtokens', 'completiontokens', 'outputtokencount', 'completiontokencount'];
const CACHE_READ_KEYS = [
  'cachereadinputtokens',
  'cachereadtokens',
  'cachedinputtokens',
  'cachedtokens',
  'cachehitinputtokens',
  'cachehittokens',
];
const CACHE_WRITE_KEYS = ['cachewriteinputtokens', 'cachecreationinputtokens', 'cachewritetokens'];
const TOTAL_KEYS = ['totaltokens'];

/**
 * Splits a turn into uncached input, cache read, cache write and output.
 *
 * Providers disagree on whether the prompt counter already contains the cached
 * part: OpenAI-style `prompt_tokens` includes `cached_tokens`, while
 * Anthropic-style `input_tokens` excludes the two cache counters. The shape
 * decides, so a session never shows cache tokens twice.
 */
function readTurnUsage(turn) {
  const flat = flattenNumbers(turn, {}, 0);
  const prompt = firstNumber(flat, PROMPT_KEYS) ?? 0;
  const completion = firstNumber(flat, COMPLETION_KEYS) ?? 0;
  const cacheRead = firstNumber(flat, CACHE_READ_KEYS) ?? 0;
  const cacheWrite = firstNumber(flat, CACHE_WRITE_KEYS) ?? 0;
  const inclusivePrompt = PROMPT_KEYS.some((key) => flat[key] !== undefined) &&
    !flat.inputtokens &&
    (flat.prompttokens !== undefined || flat.prompttokencount !== undefined);
  const input = inclusivePrompt ? Math.max(prompt - cacheRead, 0) : Math.max(prompt, 0);
  const total = firstNumber(flat, TOTAL_KEYS) ?? input + cacheRead + cacheWrite + completion;
  const startedAt = firstNumber(flat, ['startedat', 'createdat', 'startedatms', 'createdatms']);
  const endedAt = firstNumber(flat, ['endedat', 'completedat', 'endedatms', 'completedatms']);
  return {
    input,
    cacheRead,
    cacheWrite,
    output: Math.max(completion, 0),
    reasoning: Math.max(firstNumber(flat, ['reasoningtokens']) ?? 0, 0),
    total: Math.max(total, 0),
    modelId: typeof turn?.modelId === 'string' ? turn.modelId : typeof turn?.model_id === 'string' ? turn.model_id : '',
    providerId: typeof turn?.providerId === 'string' ? turn.providerId : typeof turn?.provider_id === 'string' ? turn.provider_id : '',
    status: typeof turn?.status === 'string' ? turn.status : '',
    steps: countSteps(turn),
    startedAt,
    endedAt,
  };
}

function turnsFromResponse(response) {
  if (Array.isArray(response)) return response;
  if (!response || typeof response !== 'object') return [];
  for (const key of ['turns', 'rows', 'items', 'data']) {
    if (Array.isArray(response[key])) return response[key];
  }
  return [];
}

async function loadTurns(sessionId) {
  const toMs = Date.now();
  const fromMs = toMs - WINDOW_MS;
  const collected = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const input = { sessionId, fromMs, toMs, limit: PAGE_LIMIT };
    if (cursor) input.cursor = cursor;
    const response = await pi.usage.listTurns(input);
    const rows = turnsFromResponse(response);
    collected.push(...rows);
    const next = typeof response?.nextCursor === 'string' ? response.nextCursor : '';
    if (!next || rows.length === 0) break;
    cursor = next;
  }
  return collected;
}

async function modelLabelFor(modelId, providerId) {
  if (!modelId) return '';
  const now = Date.now();
  if (now - modelCache.at > MODEL_CACHE_TTL_MS) {
    modelCache = { at: now, byId: new Map() };
  }
  const key = `${providerId}/${modelId}`;
  const cached = modelCache.byId.get(key);
  if (cached) return cached;
  let fallback = '';
  try {
    const catalog = await pi.models.list();
    for (const entry of Array.isArray(catalog) ? catalog : []) {
      if (entry?.modelId !== modelId) continue;
      const label = String(entry?.label || entry?.alias || entry.modelId || '');
      if (!label) continue;
      if (!providerId || entry.providerId === providerId) {
        modelCache.byId.set(key, label);
        return label;
      }
      if (!fallback) fallback = label;
    }
  } catch {
    /* fall back to the raw id */
  }
  const resolved = fallback || modelId;
  modelCache.byId.set(key, resolved);
  return resolved;
}

function summarize(turns, sessionId, activeTurn, label) {
  const totals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0, steps: 0 };
  const statuses = { completed: 0, running: 0, failed: 0, cancelled: 0 };
  let latest = null;
  let latestEnded = null;
  let activeTurnTokens = 0;
  for (const turn of turns) {
    const usage = readTurnUsage(turn);
    for (const key of Object.keys(totals)) totals[key] += usage[key];
    if (usage.status === 'running') statuses.running += 1;
    else if (['error', 'failed'].includes(usage.status)) statuses.failed += 1;
    else if (['aborted', 'cancelled', 'canceled', 'interrupted'].includes(usage.status)) statuses.cancelled += 1;
    else statuses.completed += 1;
    if (!latest || (usage.startedAt ?? 0) >= (latest.startedAt ?? 0)) latest = usage;
    if (usage.endedAt && (!latestEnded || usage.endedAt >= latestEnded.endedAt)) latestEnded = usage;
    if (activeTurn?.turnId && (turn.id ?? turn.turnId) === activeTurn.turnId) activeTurnTokens = usage.total;
  }
  const promptTokens = totals.input + totals.cacheRead + totals.cacheWrite;
  const speed = latestEnded && latestEnded.endedAt > latestEnded.startedAt
    ? latestEnded.output / ((latestEnded.endedAt - latestEnded.startedAt) / 1000) : 0;
  return {
    ok: true,
    sessionId,
    model: label,
    modelId: latest?.modelId || '',
    turns: turns.length,
    completedTurns: statuses.completed,
    runningTurns: statuses.running,
    failedTurns: statuses.failed,
    cancelledTurns: statuses.cancelled,
    steps: totals.steps,
    running: Boolean(activeTurn),
    activeTurnId: activeTurn?.turnId ?? null,
    activeTurnStartedAt: activeTurn?.startedAt ?? null,
    activeTurnTokens,
    inputTokens: totals.input,
    cacheReadTokens: totals.cacheRead,
    cacheWriteTokens: totals.cacheWrite,
    outputTokens: totals.output,
    reasoningTokens: totals.reasoning,
    totalTokens: totals.total,
    cacheHitRate: promptTokens > 0 ? totals.cacheRead / promptTokens : 0,
    tokensPerSecond: speed,
    updatedAt: Date.now(),
  };
}

async function loadUsage(sessionId) {
  if (Date.now() >= retryDatabaseAt) {
    try {
      const turns = await usageStore.read(sessionId);
      retryDatabaseAt = 0;
      return { turns, source: 'local-usage-db', coverage: 'all-statuses', warning: '', dataStale: false };
    } catch (error) {
      retryDatabaseAt = Date.now() + 5000;
      if (lastSource !== 'unavailable') console.warn('[token-meter] local usage unavailable:', String(error?.message || error));
      lastSource = 'unavailable';
    }
  }
  const previous = fullSnapshots.get(sessionId);
  if (previous) return { previous };
  return {
    turns: await loadTurns(sessionId),
    source: 'completed-turns-api',
    coverage: 'completed-only',
    dataStale: false,
    warning: '完整用量暂不可用；仅统计近一年最多 3000 条成功完成轮次，不含运行中、失败和取消的消耗。',
  };
}

function selectionKey(active) {
  return `${active?.sessionId ?? ''}:${active?.activeTurn?.turnId ?? ''}`;
}

async function snapshot() {
  const revision = generation;
  const active = await pi.session.getActive();
  const sessionId = typeof active?.sessionId === 'string' ? active.sessionId : '';
  if (!sessionId) return { ok: false, reason: 'no-session' };
  const activeTurn = active?.activeTurn ?? null;
  const cacheKey = selectionKey(active);
  if (lastSnapshot.value && lastSnapshot.key === cacheKey && Date.now() - lastSnapshot.at < SNAPSHOT_TTL_MS) {
    return lastSnapshot.value;
  }
  let source;
  try {
    source = await loadUsage(sessionId);
  } catch (error) {
    return { ok: false, reason: 'usage-unavailable', message: String(error?.message || error) };
  }
  let value;
  if (source.previous) {
    const sameTurn = (activeTurn?.turnId ?? null) === source.previous.activeTurnId;
    value = { ...source.previous, running: Boolean(activeTurn), dataStale: true,
      activeTurnId: activeTurn?.turnId ?? null,
      activeTurnStartedAt: activeTurn?.startedAt ?? null,
      activeTurnTokens: sameTurn ? source.previous.activeTurnTokens : null,
      warning: '用量暂未同步，保留上次完整统计，正在重试。' };
  } else {
    const latest = source.turns.at(-1);
    const label = await modelLabelFor(latest?.modelId ?? latest?.model_id, latest?.providerId ?? latest?.provider_id);
    const { turns, ...metadata } = source;
    value = { ...summarize(turns, sessionId, activeTurn, label), ...metadata };
  }
  // Selection may change while the database, SDK or model catalog is awaited.
  const current = await pi.session.getActive();
  if (revision !== generation || selectionKey(current) !== cacheKey) {
    return { ok: false, reason: 'session-changed' };
  }
  if (value.coverage === 'all-statuses' && !value.dataStale) {
    fullSnapshots.delete(sessionId);
    fullSnapshots.set(sessionId, value);
    while (fullSnapshots.size > 8) fullSnapshots.delete(fullSnapshots.keys().next().value);
    if (lastSource !== value.source) {
      console.info(`[token-meter] local usage ready: ${value.totalTokens} tokens / ${value.steps} calls; includes all turn statuses`);
      lastSource = value.source;
    }
  }
  lastSnapshot = { at: Date.now(), key: cacheKey, value };
  return value;
}

async function onRendererCall(method, args) {
  if (method === 'meter.snapshot') {
    const result = await snapshot();
    if (args && typeof args === 'object' && typeof args.sessionId === 'string' && result.sessionId && args.sessionId !== result.sessionId) {
      return { ...result, stale: true };
    }
    return result;
  }
  throw new Error(`Unknown method: ${String(method)}`);
}

async function onLoad() {
  generation += 1;
  modelCache = { at: 0, byId: new Map() };
  invalidateSnapshot();
  fullSnapshots.clear();
  retryDatabaseAt = 0;
  lastSource = '';
  usageStore?.close();
  usageStore = createUsageStore({
    getDataPath: () => pi.plugin.getDataPath(),
    getPluginId: () => pi.plugin.getId(),
  });
  pi.events?.on('session:activated', invalidateSnapshot);
}

async function onUnload() {
  generation += 1;
  pi.events?.off('session:activated', invalidateSnapshot);
  usageStore?.close();
  usageStore = null;
  fullSnapshots.clear();
  invalidateSnapshot();
}

module.exports = {
  onLoad,
  onUnload,
  onRendererCall,
};
