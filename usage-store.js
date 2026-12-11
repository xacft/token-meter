'use strict';

const path = require('node:path');
const fs = require('node:fs');

// Read counters only. Never select message content, credentials, or operation
// payloads. A turn's aggregate is already deduplicated by the host; do not sum
// its operations again. All statuses belong to the session's consumed usage.
const QUERY = `
  SELECT id, status, model_id AS modelId, provider_id AS providerId,
         started_at AS startedAt, ended_at AS endedAt,
         input_tokens AS storedInput, output_tokens AS storedOutput,
         CASE WHEN usage_json IS NOT NULL AND NOT json_valid(usage_json)
              THEN 1 ELSE 0 END AS invalidUsage,
         json_extract(usage, '$.inputTokens') AS inputTokens,
         json_extract(usage, '$.outputTokens') AS outputTokens,
         json_extract(usage, '$.cacheReadTokens') AS cacheReadTokens,
         json_extract(usage, '$.cacheWriteTokens') AS cacheWriteTokens,
         json_extract(usage, '$.reasoningTokens') AS reasoningTokens,
         json_extract(usage, '$.totalTokens') AS totalTokens,
         json_array_length(usage, '$.operations') AS steps
  FROM (
    SELECT id, status, model_id, provider_id, started_at, ended_at,
           input_tokens, output_tokens, usage_json,
           CASE WHEN json_valid(usage_json) THEN usage_json ELSE NULL END AS usage
    FROM turns WHERE session_id = ?
  )
  ORDER BY started_at ASC, id ASC
`;

function databasePathFor(pluginDataPath, pluginId) {
  if (typeof pluginDataPath !== 'string' || !path.isAbsolute(pluginDataPath) ||
      typeof pluginId !== 'string' || !pluginId) {
    throw new Error('宿主未提供有效的插件数据目录');
  }
  const directory = path.normalize(pluginDataPath);
  if (path.basename(directory) !== pluginId ||
      path.basename(path.dirname(directory)) !== 'data' ||
      path.basename(path.dirname(path.dirname(directory))) !== 'plugins') {
    throw new Error('宿主数据目录结构不受支持');
  }
  // <app-data>/plugins/data/<plugin-id> -> <app-data>/pi.sqlite
  return path.resolve(directory, '../../..', 'pi.sqlite');
}

function count(value, fallback = 0) {
  const number = value ?? fallback;
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error('宿主用量记录包含无效计数');
  }
  return number;
}

function normalizeRow(row) {
  if (row.invalidUsage) throw new Error('宿主用量记录暂不可解析');
  const inputTokens = count(row.inputTokens, row.storedInput);
  const outputTokens = count(row.outputTokens, row.storedOutput);
  const cacheReadTokens = count(row.cacheReadTokens);
  const cacheWriteTokens = count(row.cacheWriteTokens);
  return {
    id: row.id,
    status: row.status,
    modelId: row.modelId,
    providerId: row.providerId,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens: count(row.reasoningTokens),
    totalTokens: count(row.totalTokens, inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens),
    steps: count(row.steps),
  };
}

function createUsageStore({ getDataPath, getPluginId }) {
  let database = null;
  let statement = null;
  let opening = null;
  let disposed = false;

  function closeDatabase() {
    statement = null;
    if (database) {
      try { database.close(); } catch { /* release best-effort on teardown */ }
      database = null;
    }
  }

  async function open() {
    if (disposed) throw new Error('用量读取已停止');
    if (statement) return;
    if (!opening) {
      opening = (async () => {
        const file = databasePathFor(await getDataPath(), getPluginId());
        if (disposed) throw new Error('用量读取已停止');
        if (!fs.statSync(file).isFile()) throw new Error('宿主用量数据库不存在');
        const { DatabaseSync } = require('node:sqlite');
        database = new DatabaseSync(file, { readOnly: true });
        try {
          database.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 250;');
          statement = database.prepare(QUERY);
        } catch (error) {
          closeDatabase();
          throw error;
        }
      })().finally(() => { opening = null; });
    }
    await opening;
  }

  return {
    async read(sessionId) {
      if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 256) {
        throw new Error('无效会话 ID');
      }
      await open();
      if (disposed || !statement) throw new Error('用量读取已停止');
      try {
        return statement.all(sessionId).map(normalizeRow);
      } catch (error) {
        closeDatabase();
        throw error;
      }
    },
    close() {
      disposed = true;
      closeDatabase();
    },
  };
}

module.exports = { createUsageStore };
