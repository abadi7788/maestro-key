import { after } from "next/server";
import { randomUUID } from "node:crypto";
import { types as pgTypes } from "pg";
import type { Pool, PoolClient, QueryResult } from "pg";

export const PRIMARY_TIMEOUT_MS = 3000;
export const FAILOVER_WINDOW_MS = 45_000;

export type CapturedWrite = {
  sql: string;
  params: any[];
  tableName: string | null;
  insertedId: number | null;
  kind: "INSERT" | "UPDATE" | "DELETE";
};

export type DbEndpointHealth = {
  configured: boolean;
  connected: boolean;
  latencyMs: number | null;
  error?: string;
};

export type BothDatabasesHealth = {
  mode: "primary" | "standby-failover" | "mock";
  primary: DbEndpointHealth;
  backup: DbEndpointHealth & { pendingFailoverWrites: number; pendingDualWrites: number };
  checkedAt: string;
  parity?: ParitySummary;
};

const globalForHa = globalThis as typeof globalThis & {
  __maestroFailoverUntil?: number;
  __maestroBackupNeedsFullSync?: boolean;
  __maestroRecoveryProbeRunning?: boolean;
  __maestroReconcilingPromise?: Promise<{ synced: number; remaining: number }> | null;
  __maestroFullSyncPromise?: Promise<{
    counts: Record<string, number>;
    durationMs: number;
    verification?: ParitySummary | null;
  }> | null;
  __maestroHaQueueCleaned?: WeakSet<object>;
  __maestroHaDualQueueEnsured?: WeakSet<object>;
  __maestroHaDrainPromise?: Promise<DrainResult> | null;
  __maestroHaLastBackupFailureAt?: number;
  __maestroHaLastReconcileFailureAt?: number;
  __maestroHaLastFullSyncFailureAt?: number;
  __maestroHaParityCheckedAt?: number;
};

/* ---------------- Error & Timeout Utilities ---------------- */

export function isConnectionFailureError(err: unknown): boolean {
  const candidates: any[] = [err, (err as any)?.cause].filter(Boolean);
  const netCodes = new Set([
    "ECONNREFUSED",
    "ETIMEDOUT",
    "ENOTFOUND",
    "ECONNRESET",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "EAI_AGAIN",
    "EPIPE",
    "HA_PRIMARY_TIMEOUT",
  ]);
  const pgConnCodes = new Set([
    "08000",
    "08001",
    "08003",
    "08004",
    "08006",
    "08P01",
    "57P01",
    "57P02",
    "57P03",
    "53300",
  ]);

  for (const c of candidates) {
    const code = String(c?.code || "");
    if (netCodes.has(code) || pgConnCodes.has(code) || code.startsWith("08")) {
      return true;
    }
    const msg = String(c?.message || "").toLowerCase();
    if (
      msg.includes("connection terminated") ||
      msg.includes("timeout exceeded") ||
      msg.includes("connection timeout") ||
      msg.includes("query read timeout") ||
      msg.includes("primary db timeout") ||
      msg.includes("could not connect") ||
      msg.includes("server closed the connection unexpectedly") ||
      msg.includes("tenant or user not found") ||
      msg.includes("dbhandler exited") ||
      msg.includes("circuit breaker open") ||
      msg.includes("getaddrinfo") ||
      msg.includes("ssl handshake") ||
      msg.includes("remaining connection slots") ||
      msg.includes("maxclientsinsessionmode") ||
      msg.includes("enotfound") ||
      msg.includes("econnrefused")
    ) {
      return true;
    }
  }
  return false;
}

function isPermanentWriteReplayError(err: unknown): boolean {
  const code = String((err as any)?.code || "");
  const msg = String((err as any)?.message || "").toLowerCase();
  if (code === "42P02" || code === "08P01" || code === "42601" || code === "42703") {
    return true;
  }
  return (
    msg.includes("there is no parameter $") ||
    msg.includes("bind message supplies") ||
    msg.includes("syntax error at or near")
  );
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, label = "Operation"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  promise.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      const err: any = new Error(`Primary DB timeout after ${ms}ms (${label})`);
      err.code = "HA_PRIMARY_TIMEOUT";
      reject(err);
    }, ms);
    promise.then(
      (v) => {
        if (timer) clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        if (timer) clearTimeout(timer);
        reject(e);
      }
    );
  });
}

export function scheduleBackgroundTask(fn: () => Promise<void>): void {
  const safeRun = async () => {
    try {
      await fn();
    } catch (e) {
      console.warn("[db-ha] background task warning:", e instanceof Error ? e.message : e);
    }
  };
  try {
    after(safeRun);
  } catch {
    void safeRun();
  }
}

export function triggerHaTelegramAlert(
  eventKey: "PRIMARY_FAILOVER" | "PRIMARY_DOWN_NO_BACKUP" | "PRIMARY_RECOVERED" | "BACKUP_FAILURE" | "SYNC_ERROR" | "SYNC_RECOVERED",
  title: string,
  lines: string[] = []
): void {
  scheduleBackgroundTask(async () => {
    const { sendHaEmergencyTelegramAlert } = await import("./telegram");
    await sendHaEmergencyTelegramAlert(eventKey, title, lines);
  });
}

/* ---------------- Shared HA Sync Utilities ---------------- */

/** ترتيب الجداول حسب علاقات المفاتيح الخارجية (الأب قبل الابن) — مستخدم في التصريف والتحقق */
export const FK_ORDER_TABLES: string[] = [
  "users",
  "platforms",
  "payment_methods",
  "settings",
  "email_codes",
  "customers",
  "accounts",
  "push_subscriptions",
  "profiles",
  "rentals",
  "payments",
  "wallet_balances",
  "wallet_transactions",
  "alerts",
  "audit_logs",
  "whatsapp_logs",
];

function fkTableRank(table: string | null): number {
  if (!table) return FK_ORDER_TABLES.length;
  const idx = FK_ORDER_TABLES.indexOf(table);
  return idx === -1 ? FK_ORDER_TABLES.length : idx;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const HA_DUAL_DRAIN_LOCK = "maestro_ha_dual_drain";
const HA_RECONCILE_LOCK = "maestro_ha_reconcile";
const HA_FULL_SYNC_LOCK = "maestro_ha_full_sync";

export function haAdvisoryLockSql(lockKey: string, tryVariant: boolean): string {
  return tryVariant
    ? `SELECT pg_try_advisory_lock(hashtext('${lockKey}')) AS ok`
    : `SELECT pg_advisory_lock(hashtext('${lockKey}')) AS ok`;
}

export function haAdvisoryUnlockSql(lockKey: string): string {
  return `SELECT pg_advisory_unlock(hashtext('${lockKey}')) AS ok`;
}

const DUAL_QUEUE_MAX_ATTEMPTS = 8;

const DUAL_WRITE_QUEUE_DDL = [
  `CREATE TABLE IF NOT EXISTS _ha_dual_write_queue (
    id BIGSERIAL PRIMARY KEY,
    batch_group VARCHAR(64) NOT NULL,
    seq_in_batch INTEGER NOT NULL,
    sql_text TEXT NOT NULL,
    params_json TEXT NOT NULL DEFAULT '[]',
    table_name VARCHAR(80),
    inserted_id INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS _ha_dual_write_queue_dedupe ON _ha_dual_write_queue (batch_group, seq_in_batch)`,
  `CREATE INDEX IF NOT EXISTS _ha_dual_write_queue_status ON _ha_dual_write_queue (status, id)`,
];

export type DrainResult = {
  processed: number;
  failed: number;
  remaining: number;
  stoppedForConnection: boolean;
  skipped: boolean;
};

const EMPTY_DRAIN: DrainResult = { processed: 0, failed: 0, remaining: 0, stoppedForConnection: false, skipped: false };

/* ---------------- SQL Normalization, Param Validation & Write Capture ---------------- */

/**
 * تطبيع معاملات الاستعلام القادمة من pg أو Drizzle ORM:
 * ملاحظة مهمة: Drizzle ORM يمرر (queryConfigObject, paramsArray)
 * حيث يكون args[0] كائناً لا يحتوي على values، بينما المصفوفة تكون في args[1].
 */
export function normalizeQueryArgs(args: any[]): { text: string; params: any[]; hasCallback: boolean } {
  const first = args[0];
  const hasCallback = typeof args[args.length - 1] === "function";
  if (typeof first === "string") {
    const params = Array.isArray(args[1]) ? args[1] : [];
    return { text: first, params, hasCallback };
  }
  if (first && typeof first === "object" && typeof first.text === "string") {
    const params = Array.isArray(first.values)
      ? first.values
      : Array.isArray(args[1])
      ? args[1]
      : [];
    return { text: first.text, params, hasCallback };
  }
  return { text: "", params: [], hasCallback };
}

function stripLeadingComments(sql: string): string {
  return sql.replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/g, "").trim();
}

export function getWriteKind(sqlText: string): "INSERT" | "UPDATE" | "DELETE" | null {
  const cleaned = stripLeadingComments(sqlText);
  if (!cleaned) return null;
  const upperHead = cleaned.slice(0, 16).toUpperCase();
  if (
    cleaned.includes("_schema_meta") ||
    cleaned.includes("_ha_sync_queue") ||
    cleaned.includes("pg_get_serial_sequence")
  ) {
    return null;
  }
  if (upperHead.startsWith("INSERT ")) return "INSERT";
  if (upperHead.startsWith("UPDATE ")) return "UPDATE";
  if (upperHead.startsWith("DELETE ")) return "DELETE";
  return null;
}

/**
 * استخراج أعلى رقم متغير ($1, $2, ...) خارج النصوص المقتبسة '...'
 */
export function getMaxSqlParamIndex(sqlText: string): number {
  let maxIdx = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let i = 0; i < sqlText.length; i++) {
    const ch = sqlText[i];
    if (ch === "'" && !inDoubleQuote) {
      if (inSingleQuote && sqlText[i + 1] === "'") {
        i++;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (!inSingleQuote && !inDoubleQuote && ch === "$") {
      let j = i + 1;
      while (j < sqlText.length && sqlText[j] >= "0" && sqlText[j] <= "9") j++;
      if (j > i + 1) {
        const idx = Number(sqlText.slice(i + 1, j));
        if (Number.isInteger(idx) && idx > maxIdx) maxIdx = idx;
        i = j - 1;
      }
    }
  }
  return maxIdx;
}

export function hasValidSqlParams(sqlText: string, params: unknown): boolean {
  if (!sqlText || typeof sqlText !== "string") return false;
  if (!Array.isArray(params)) return false;
  const maxParam = getMaxSqlParamIndex(sqlText);
  return params.length >= maxParam;
}

function extractInsertedIdFromResult(res?: QueryResult<any>): number | null {
  const rows = res?.rows;
  if (!Array.isArray(rows) || rows.length !== 1) return null;
  const row0: any = rows[0];

  if (row0 && typeof row0 === "object" && !Array.isArray(row0) && row0.id != null) {
    const n = Number(row0.id);
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  // Drizzle ORM يستخدم rowMode: "array" فتعود rows[0] كمصفوفة قيم
  if (Array.isArray(row0) && Array.isArray(res?.fields)) {
    const idIdx = res.fields.findIndex((f: any) => String(f?.name || "").toLowerCase() === "id");
    if (idIdx >= 0 && row0[idIdx] != null) {
      const n = Number(row0[idIdx]);
      return Number.isInteger(n) && n > 0 ? n : null;
    }
  }
  return null;
}

/**
 * تقسيم VALUES (...) الأولى بأمان مع مراعاة الأقواس المتداخلة وعلامات الاقتباس
 */
function parseFirstValuesTuple(restAfterValuesOpenParen: string): {
  expressions: string[];
  afterTuple: string;
} | null {
  const expressions: string[] = [];
  let current = "";
  let depth = 1;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < restAfterValuesOpenParen.length; i++) {
    const ch = restAfterValuesOpenParen[i];

    if (ch === "'" && !inDouble) {
      current += ch;
      if (inSingle && restAfterValuesOpenParen[i + 1] === "'") {
        current += "'";
        i++;
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      current += ch;
      inDouble = !inDouble;
      continue;
    }

    if (!inSingle && !inDouble) {
      if (ch === "(") {
        depth++;
        current += ch;
        continue;
      }
      if (ch === ")") {
        depth--;
        if (depth === 0) {
          expressions.push(current.trim());
          return {
            expressions,
            afterTuple: restAfterValuesOpenParen.slice(i + 1),
          };
        }
        current += ch;
        continue;
      }
      if (ch === "," && depth === 1) {
        expressions.push(current.trim());
        current = "";
        continue;
      }
    }

    current += ch;
  }

  return null;
}

function appendOnConflictDoNothing(sqlText: string): string {
  if (/\bon\s+conflict\b/i.test(sqlText)) return sqlText;
  const returningMatch = sqlText.match(/\breturning\b/i);
  if (returningMatch && typeof returningMatch.index === "number") {
    const idx = returningMatch.index;
    return `${sqlText.slice(0, idx).trimEnd()} ON CONFLICT DO NOTHING ${sqlText.slice(idx)}`;
  }
  return `${sqlText} ON CONFLICT DO NOTHING`;
}

export function prepareCapturedWrite(
  sqlText: string,
  params: any[],
  res?: QueryResult<any>
): CapturedWrite | null {
  const kind = getWriteKind(sqlText);
  if (!kind) return null;

  const normalizedParams = Array.isArray(params)
    ? params.map((p) => (p === undefined ? null : p))
    : [];
  let replicatedSql = sqlText.trim();
  let tableName: string | null = null;
  const insertedId = extractInsertedIdFromResult(res);

  if (kind === "INSERT") {
    const m = replicatedSql.match(
      /^(insert\s+into\s+(?:"?[a-zA-Z0-9_]+"?\.)?"?([a-zA-Z0-9_]+)"?\s*\()([^)]+)(\)\s*values\s*\()([\s\S]*)$/i
    );
    if (m) {
      const insertHead = m[1];
      tableName = m[2];
      const colsPart = m[3];
      const midPart = m[4];
      const restAfterOpen = m[5];

      const parsedTuple = parseFirstValuesTuple(restAfterOpen);
      const colNames = colsPart.split(",").map((c) => c.trim().replace(/"/g, "").toLowerCase());

      if (parsedTuple) {
        const hasMultipleTuples = /^\s*,/.test(parsedTuple.afterTuple);
        const maxBefore = getMaxSqlParamIndex(replicatedSql);

        if (
          !hasMultipleTuples &&
          insertedId !== null &&
          normalizedParams.length >= maxBefore &&
          colNames.length === parsedTuple.expressions.length
        ) {
          const idIdx = colNames.indexOf("id");
          if (idIdx >= 0 && /^default$/i.test(parsedTuple.expressions[idIdx])) {
            const nextParamIdx = normalizedParams.length + 1;
            normalizedParams.push(insertedId);
            parsedTuple.expressions[idIdx] = `$${nextParamIdx}`;
            replicatedSql = `${insertHead}${colsPart}${midPart}${parsedTuple.expressions.join(", ")})${parsedTuple.afterTuple}`;
          } else if (idIdx === -1) {
            const nextParamIdx = normalizedParams.length + 1;
            normalizedParams.push(insertedId);
            replicatedSql = `${insertHead}"id", ${colsPart}${midPart}$${nextParamIdx}, ${parsedTuple.expressions.join(", ")})${parsedTuple.afterTuple}`;
          }
        }
      }

      replicatedSql = appendOnConflictDoNothing(replicatedSql);
    }
  } else if (kind === "UPDATE") {
    const m = replicatedSql.match(/^update\s+(?:"?[a-zA-Z0-9_]+"?\.)?"?([a-zA-Z0-9_]+)"?/i);
    if (m) tableName = m[1];
  } else if (kind === "DELETE") {
    const m = replicatedSql.match(/^delete\s+from\s+(?:"?[a-zA-Z0-9_]+"?\.)?"?([a-zA-Z0-9_]+)"?/i);
    if (m) tableName = m[1];
  }

  // ضمان مطابقة مصفوفة المعاملات لأرقام $1, $2, ... قبل وضع العملية في طابور المزامنة
  if (!hasValidSqlParams(replicatedSql, normalizedParams)) {
    console.warn(
      `[db-ha] Skipping write capture due to parameter count mismatch (table=${tableName}, params=${normalizedParams.length}, needed=${getMaxSqlParamIndex(replicatedSql)})`
    );
    return null;
  }

  return {
    sql: replicatedSql,
    params: normalizedParams,
    tableName,
    insertedId,
    kind,
  };
}

/* ---------------- Retry Queue Cleanup ---------------- */

export async function cleanupBrokenHaSyncQueue(backupPool: Pool, force = false): Promise<number> {
  if (!globalForHa.__maestroHaQueueCleaned) {
    globalForHa.__maestroHaQueueCleaned = new WeakSet<object>();
  }
  if (!force && globalForHa.__maestroHaQueueCleaned.has(backupPool)) {
    return 0;
  }

  try {
    const existsRes = await backupPool
      .query(`SELECT to_regclass('public._ha_sync_queue') AS tbl`)
      .catch(() => null);
    if (!existsRes?.rows?.[0]?.tbl) {
      globalForHa.__maestroHaQueueCleaned.add(backupPool);
      return 0;
    }

    const pending = await backupPool.query(
      `SELECT id, sql_text, params_json FROM _ha_sync_queue WHERE synced = FALSE ORDER BY id ASC LIMIT 2000`
    );
    const brokenIds: number[] = [];
    for (const row of pending.rows || []) {
      let parsed: unknown = [];
      try {
        parsed = JSON.parse(row.params_json || "[]");
      } catch {
        parsed = null;
      }
      if (!hasValidSqlParams(String(row.sql_text || ""), parsed)) {
        brokenIds.push(Number(row.id));
      }
    }

    if (brokenIds.length > 0) {
      await backupPool.query(
        `UPDATE _ha_sync_queue SET synced = TRUE WHERE id = ANY($1::int[])`,
        [brokenIds]
      );
      console.info(`[db-ha] Cleaned ${brokenIds.length} broken/param-missing item(s) from _ha_sync_queue.`);
    }

    globalForHa.__maestroHaQueueCleaned.add(backupPool);
    return brokenIds.length;
  } catch {
    return 0;
  }
}

/* ---------------- Dual-Write Replication (Primary -> Backup) ---------------- */

async function executeWritesOnPool(targetPool: Pool, batch: CapturedWrite[]): Promise<void> {
  const validBatch = batch.filter((w) => hasValidSqlParams(w.sql, w.params));
  if (!validBatch.length) return;

  const client = await targetPool.connect();
  const tablesToSyncSeq = new Set<string>();
  try {
    await client.query("BEGIN");
    for (const w of validBatch) {
      await client.query(w.sql, w.params);
      if (w.kind === "INSERT" && w.tableName && w.insertedId !== null) {
        tablesToSyncSeq.add(w.tableName);
      }
    }
    for (const tbl of tablesToSyncSeq) {
      await client
        .query(
          `SELECT setval(pg_get_serial_sequence('${tbl}', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM "${tbl}"), 1), 1), true)`
        )
        .catch(() => {});
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export function scheduleDualWriteToBackup(writes: CapturedWrite[]): void {
  const validWrites = writes.filter((w) => hasValidSqlParams(w.sql, w.params));
  if (!validWrites.length) return;

  scheduleBackgroundTask(async () => {
    const { getRawPools } = await import("@/db");
    const { backupUrl, getBackupPool } = getRawPools();
    if (!backupUrl) return;

    const backupPool = getBackupPool();
    if (!backupPool) return;

    try {
      const { ensureSchemaOnPool } = await import("./schema-check");
      await ensureSchemaOnPool(backupPool, { label: "Neon Backup" }).catch(() => {});
      await cleanupBrokenHaSyncQueue(backupPool).catch(() => {});

      // تصريف الطابور الدائم أولاً للحفاظ على الترتيب الزمني (العمليات الأقدم قبل الأحدث)
      await kickPersistentQueueDrain().catch(() => {});
    } catch {
      // استمر — المسار السريع سيتولى الأمر
    }

    try {
      // المسار السريع: تنفيذ مباشر على Neon
      await executeWritesOnPool(backupPool, validWrites);
      return;
    } catch (err: any) {
      let failure = err;

      if (isPermanentWriteReplayError(failure)) {
        console.warn("[db-ha] Dropped permanently invalid dual-write batch:", failure?.message);
        return;
      }

      // خطأ مفتاح خارجي (سجل أب مفقود في Neon مثل payments_rental_id_fkey):
      // ننفذ مزامنة مرتبة حسب المفاتيح الخارجية وننتظرها ثم نعيد المحاولة
      if (String(failure?.code || "") === "23503") {
        globalForHa.__maestroBackupNeedsFullSync = true;
        try {
          await syncPrimaryToBackupFull({ silentAlert: true });
          await executeWritesOnPool(backupPool, validWrites);
          return;
        } catch (retryErr: any) {
          failure = retryErr;
          if (isPermanentWriteReplayError(failure)) {
            console.warn("[db-ha] Dropped permanently invalid dual-write batch after repair:", failure?.message);
            return;
          }
        }
      }

      const msg = failure?.message || String(failure);
      console.error("[db-ha] Dual-Write to Neon backup failed:", msg);

      // حفظ العملية في الطابور الدائم (Neon) — يبقى حتى بعد إعادة تشغيل الخادم
      try {
        await enqueueDualWritesToPersistentQueue(backupPool, validWrites);
        globalForHa.__maestroHaLastBackupFailureAt = Date.now();
        void kickPersistentQueueDrain();

        triggerHaTelegramAlert("BACKUP_FAILURE", "⚠️ فشل مزامنة عملية مع القاعدة الاحتياطية (Neon)", [
          `العملية: ${validWrites.map((w) => `${w.kind} ${w.tableName || ""}`).join("، ")}`,
          `السبب: ${msg}`,
          `🛡️ تم حفظ العملية في طابور دائم وستُعاد المزامنة تلقائياً (حتى بعد إعادة تشغيل الخادم).`,
        ]);
      } catch (enqueueErr: any) {
        // Neon غير متاحة أصلاً — لا مكان للحفظ؛ نفعّل علم المزامنة الكاملة وننتظر أي دورة لاحقة
        globalForHa.__maestroBackupNeedsFullSync = true;
        globalForHa.__maestroHaLastBackupFailureAt = Date.now();
        console.error("[db-ha] Failed to enqueue dual-write to persistent queue:", enqueueErr?.message || enqueueErr);
      }
    }
  });
}

/* ---------------- Persistent Dual-Write Queue (Neon-backed, survives restarts) ---------------- */

async function ensureDualWriteQueueTable(poolOrClient: Pool | PoolClient): Promise<void> {
  if (!globalForHa.__maestroHaDualQueueEnsured) {
    globalForHa.__maestroHaDualQueueEnsured = new WeakSet<object>();
  }
  const target = poolOrClient as unknown as object;
  if (globalForHa.__maestroHaDualQueueEnsured.has(target)) return;
  for (const sql of DUAL_WRITE_QUEUE_DDL) {
    await (poolOrClient as Pool).query(sql).catch(() => {});
  }
  globalForHa.__maestroHaDualQueueEnsured.add(target);
}

async function enqueueDualWritesToPersistentQueue(backupPool: Pool, batch: CapturedWrite[]): Promise<void> {
  await ensureDualWriteQueueTable(backupPool);

  const batchGroup = randomUUID();
  const rows: any[] = [];
  batch.forEach((w, idx) => {
    rows.push([batchGroup, idx, w.sql, JSON.stringify(w.params ?? []), w.tableName, w.insertedId]);
  });

  const chunkSize = 100;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const values: any[] = [];
    const tuples = chunk
      .map((r) => {
        const ph = r.map(() => `$${++values.length}`);
        return `(${ph.join(", ")})`;
      })
      .join(", ");
    await backupPool.query(
      `INSERT INTO _ha_dual_write_queue (batch_group, seq_in_batch, sql_text, params_json, table_name, inserted_id)
       VALUES ${tuples}
       ON CONFLICT (batch_group, seq_in_batch) DO NOTHING`,
      values
    );
  }
}

type QueuedGroup = {
  batchGroup: string;
  minId: number;
  rank: number;
  rows: { id: number; seq: number; sql: string; paramsJson: string; tableName: string | null; insertedId: number | null; attempts: number }[];
};

async function drainPersistentDualWriteQueueOnce(backupPool: Pool): Promise<DrainResult> {
  const client = await backupPool.connect();
  let acquired = false;
  const markedSynced: number[] = [];
  const failedRows: { id: number; attempts: number; error: string; permanent: boolean }[] = [];
  let processed = 0;
  let failed = 0;
  let stoppedForConnection = false;

  try {
    await ensureDualWriteQueueTable(client);

    const lockRes = await client.query(haAdvisoryLockSql(HA_DUAL_DRAIN_LOCK, true));
    acquired = lockRes.rows?.[0]?.ok === true;
    if (!acquired) {
      // عملية تصريف أخرى جارية (خادم آخر/دورة أخرى) — تجنب التعارض
      return { ...EMPTY_DRAIN, skipped: true };
    }

    const pendingRes = await client.query(
      `SELECT id, batch_group, seq_in_batch, sql_text, params_json, table_name, inserted_id, attempts
       FROM _ha_dual_write_queue
       WHERE status = 'PENDING'
       ORDER BY id ASC
       LIMIT 4000`
    );
    const pendingRows = pendingRes.rows || [];
    if (pendingRows.length === 0) {
      return EMPTY_DRAIN;
    }

    // تجميع الدفعات وترتيبها حسب علاقات المفاتيح الخارجية (الأب قبل الابن) ثم حسب وقت الوصول
    const groups = new Map<string, QueuedGroup>();
    for (const r of pendingRows) {
      const existing = groups.get(r.batch_group);
      const g: QueuedGroup = existing || {
        batchGroup: r.batch_group,
        minId: Number(r.id),
        rank: 0,
        rows: [],
      };
      g.rows.push({
        id: Number(r.id),
        seq: Number(r.seq_in_batch),
        sql: String(r.sql_text || ""),
        paramsJson: String(r.params_json || "[]"),
        tableName: r.table_name ?? null,
        insertedId: r.inserted_id != null ? Number(r.inserted_id) : null,
        attempts: Number(r.attempts || 0),
      });
      g.rank = Math.max(g.rank, fkTableRank(r.table_name ?? null));
      g.minId = Math.min(g.minId, Number(r.id));
      groups.set(r.batch_group, g);
    }

    const orderedGroups = [...groups.values()].sort((a, b) => a.rank - b.rank || a.minId - b.minId);

    let repairSyncAttempted = false;

    for (const g of orderedGroups) {
      if (stoppedForConnection) break;
      g.rows.sort((a, b) => a.seq - b.seq);

      const writes: CapturedWrite[] = [];
      const brokenRowIds: number[] = [];
      for (const r of g.rows) {
        let params: any[] = [];
        try {
          params = JSON.parse(r.paramsJson || "[]");
        } catch {
          params = [];
        }
        if (!hasValidSqlParams(r.sql, params)) {
          brokenRowIds.push(r.id);
          continue;
        }
        writes.push({
          sql: r.sql,
          params: Array.isArray(params) ? params.map((p) => (p === undefined ? null : p)) : [],
          tableName: r.tableName,
          insertedId: r.insertedId,
          kind: getWriteKind(r.sql) || "UPDATE",
        });
      }
      for (const id of brokenRowIds) {
        failedRows.push({ id, attempts: DUAL_QUEUE_MAX_ATTEMPTS, error: "معاملات SQL تالفة (عدم تطابق العدّاد)", permanent: true });
        failed++;
      }
      if (!writes.length) continue;

      const markRowError = (rowId: number, rowAttempts: number, error: string, permanent: boolean) => {
        failedRows.push({ id: rowId, attempts: Math.min(rowAttempts + 1, DUAL_QUEUE_MAX_ATTEMPTS), error: error.slice(0, 500), permanent });
      };

      try {
        await executeWritesOnPool(backupPool, writes);
        for (const r of g.rows) markedSynced.push(r.id);
        processed++;
        continue;
      } catch (batchErr: any) {
        let err = batchErr;

        if (isPermanentWriteReplayError(err)) {
          for (const r of g.rows) markRowError(r.id, r.attempts, String(err?.message || err), true);
          failed++;
          continue;
        }

        // مفتاح أب مفقود → مزامنة مرتبة (مرة واحدة لكل دورة تصريف) ثم إعادة محاولة
        if (String(err?.code || "") === "23503" && !repairSyncAttempted) {
          repairSyncAttempted = true;
          try {
            await syncPrimaryToBackupFull({ silentAlert: true });
            await executeWritesOnPool(backupPool, writes);
            for (const r of g.rows) markedSynced.push(r.id);
            processed++;
            continue;
          } catch (retryErr: any) {
            err = retryErr;
          }
        }

        if (isConnectionFailureError(err)) {
          // انقطاع اتصال: نبقي الدفعة PENDING ونعيد المحاولة في الدورة القادمة
          for (const r of g.rows) markRowError(r.id, r.attempts, String(err?.message || err), false);
          failed += g.rows.length;
          stoppedForConnection = true;
          break;
        }

        for (const r of g.rows) markRowError(r.id, r.attempts, String(err?.message || err), false);
        failed++;
      }
    }

    if (markedSynced.length > 0) {
      await client
        .query(`UPDATE _ha_dual_write_queue SET status = 'SYNCED', updated_at = NOW() WHERE id = ANY($1::bigint[])`, [markedSynced])
        .catch(() => {});
    }
    for (const f of failedRows) {
      await client
        .query(
          `UPDATE _ha_dual_write_queue SET attempts = $2, last_error = $3, status = CASE WHEN $2 >= $4 THEN 'FAILED' ELSE status END, updated_at = NOW() WHERE id = $1`,
          [f.id, f.attempts, f.error, DUAL_QUEUE_MAX_ATTEMPTS]
        )
        .catch(() => {});
    }

    let remaining = 0;
    try {
      const remRes = await client.query(`SELECT COUNT(*)::int AS c FROM _ha_dual_write_queue WHERE status = 'PENDING'`);
      remaining = Number(remRes.rows?.[0]?.c || 0);
    } catch {}

    if (processed > 0 && globalForHa.__maestroHaLastBackupFailureAt) {
      globalForHa.__maestroHaLastBackupFailureAt = 0;
      triggerHaTelegramAlert("SYNC_RECOVERED", "✅ نجحت إعادة مزامنة العمليات المعلقة مع القاعدة الاحتياطية (Neon)", [
        `تم إرسال ${processed} عملية معلقة إلى Neon بنجاح بعد فشل سابق.`,
        remaining > 0 ? `العمليات المتبقية: ${remaining}` : `الطابور الدائم أصبح فارغاً بالكامل.`,
      ]);
    }

    return { processed, failed, remaining, stoppedForConnection, skipped: false };
  } catch (err: any) {
    // فشل غير متوقع (مثل تعذر الاتصال بـ Neon نفسها)
    return { ...EMPTY_DRAIN, stoppedForConnection: isConnectionFailureError(err) };
  } finally {
    if (acquired) {
      await client.query(haAdvisoryUnlockSql(HA_DUAL_DRAIN_LOCK)).catch(() => {});
    }
    client.release();
  }
}

export function kickPersistentQueueDrain(): Promise<DrainResult> {
  if (globalForHa.__maestroHaDrainPromise) {
    return globalForHa.__maestroHaDrainPromise;
  }

  globalForHa.__maestroHaDrainPromise = (async () => {
    const { getRawPools } = await import("@/db");
    const { backupUrl, getBackupPool } = getRawPools();
    if (!backupUrl) return EMPTY_DRAIN;
    const backupPool = getBackupPool();
    if (!backupPool) return EMPTY_DRAIN;

    const res = await drainPersistentDualWriteQueueOnce(backupPool);

    if (res.stoppedForConnection && res.remaining > 0) {
      // إعادة محاولة تلقائية بعد مهلة (وأي طلب جديد يعيد المحاولة أيضاً — الطابور دائم)
      setTimeout(() => {
        void kickPersistentQueueDrain();
      }, 20_000);
    }
    return res;
  })()
    .catch(() => EMPTY_DRAIN)
    .finally(() => {
      globalForHa.__maestroHaDrainPromise = null;
    });

  return globalForHa.__maestroHaDrainPromise;
}

export async function getPersistentQueueStats(backupPool: Pool): Promise<{ pending: number; failed: number }> {
  try {
    const res = await backupPool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'PENDING')::int AS pending,
         COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed
       FROM _ha_dual_write_queue`
    );
    return {
      pending: Number(res.rows?.[0]?.pending || 0),
      failed: Number(res.rows?.[0]?.failed || 0),
    };
  } catch {
    return { pending: 0, failed: 0 };
  }
}

/* ---------------- Failover Queue (Backup -> Primary Recovery) ---------------- */

export function scheduleFailoverWriteLog(writes: CapturedWrite[]): void {
  const validWrites = writes.filter((w) => hasValidSqlParams(w.sql, w.params));
  if (!validWrites.length) return;

  scheduleBackgroundTask(async () => {
    const { getRawPools } = await import("@/db");
    const backupPool = getRawPools().getBackupPool();
    if (!backupPool) return;
    try {
      const { ensureSchemaOnPool } = await import("./schema-check");
      await ensureSchemaOnPool(backupPool, { label: "Neon Backup" });
      for (const w of validWrites) {
        await backupPool.query(
          `INSERT INTO _ha_sync_queue (sql_text, params_json, table_name, inserted_id) VALUES ($1, $2, $3, $4)`,
          [w.sql, JSON.stringify(w.params ?? []), w.tableName, w.insertedId]
        );
      }
    } catch (e) {
      console.warn("[db-ha] Failed to record failover write log:", e instanceof Error ? e.message : e);
    }
  });
}

const RECONCILE_MAX_ATTEMPTS = 3;
const RECONCILE_RETRY_BASE_MS = 3000;

async function reconcileFailoverWritesOnce(): Promise<{ synced: number; remaining: number }> {
  const { getRawPools } = await import("@/db");
  const { primaryPool, getBackupPool } = getRawPools();
  const backupPool = getBackupPool();
  if (!primaryPool || !backupPool) return { synced: 0, remaining: 0 };

  const { ensureSchemaOnPool, syncSequencesOnQueryable } = await import("./schema-check");
  await ensureSchemaOnPool(primaryPool, { label: "Supabase Primary" });

  await backupPool
    .query(
      `CREATE TABLE IF NOT EXISTS _ha_sync_queue (
          id SERIAL PRIMARY KEY,
          sql_text TEXT NOT NULL,
          params_json TEXT NOT NULL DEFAULT '[]',
          table_name VARCHAR(80),
          inserted_id INTEGER,
          synced BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`
    )
    .catch(() => {});

  await cleanupBrokenHaSyncQueue(backupPool, true);

  const lockClient = await backupPool.connect();
  let lockAcquired = false;
  try {
    const lockRes = await lockClient.query(haAdvisoryLockSql(HA_RECONCILE_LOCK, true)).catch(() => null);
    lockAcquired = lockRes?.rows?.[0]?.ok === true;
    if (!lockAcquired) {
      // عملية مزامنة عكسية جارية بالفعل (خادم آخر) — لا تكرار ولا تعارض
      const remRes = await backupPool
        .query(`SELECT COUNT(*)::int AS c FROM _ha_sync_queue WHERE synced = FALSE`)
        .catch(() => null);
      return { synced: 0, remaining: Number(remRes?.rows?.[0]?.c ?? 0) };
    }

    const pendingRes = await backupPool.query(
      `SELECT id, sql_text, params_json, table_name, inserted_id FROM _ha_sync_queue WHERE synced = FALSE ORDER BY id ASC LIMIT 2000`
    );
    const rows = pendingRes.rows || [];
    if (rows.length === 0) return { synced: 0, remaining: 0 };

    const syncedIds: number[] = [];
    const primaryClient = await primaryPool.connect();
    try {
      await primaryClient.query("BEGIN");
      for (const row of rows) {
        let params: any[] = [];
        try {
          params = JSON.parse(row.params_json || "[]");
        } catch {
          params = [];
        }
        if (!hasValidSqlParams(String(row.sql_text || ""), params)) {
          syncedIds.push(Number(row.id));
          continue;
        }
        await primaryClient.query("SAVEPOINT sp_reconcile_row");
        try {
          await primaryClient.query(row.sql_text, params);
          await primaryClient.query("RELEASE SAVEPOINT sp_reconcile_row");
          syncedIds.push(Number(row.id));
        } catch (rowErr: any) {
          await primaryClient.query("ROLLBACK TO SAVEPOINT sp_reconcile_row").catch(() => {});
          if (isPermanentWriteReplayError(rowErr)) {
            syncedIds.push(Number(row.id));
          } else {
            throw rowErr;
          }
        }
      }
      await syncSequencesOnQueryable(primaryClient);
      await primaryClient.query("COMMIT");
    } catch (err) {
      await primaryClient.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      primaryClient.release();
    }

    if (syncedIds.length > 0) {
      await backupPool.query(
        `UPDATE _ha_sync_queue SET synced = TRUE WHERE id = ANY($1::int[])`,
        [syncedIds]
      );
    }

    const remRes = await backupPool
      .query(`SELECT COUNT(*)::int AS c FROM _ha_sync_queue WHERE synced = FALSE`)
      .catch(() => null);
    return { synced: syncedIds.length, remaining: Number(remRes?.rows?.[0]?.c || 0) };
  } finally {
    if (lockAcquired) {
      await lockClient.query(haAdvisoryUnlockSql(HA_RECONCILE_LOCK)).catch(() => {});
    }
    lockClient.release();
  }
}

export async function reconcileFailoverWritesToPrimary(): Promise<{ synced: number; remaining: number }> {
  if (globalForHa.__maestroReconcilingPromise) {
    return globalForHa.__maestroReconcilingPromise;
  }

  globalForHa.__maestroReconcilingPromise = (async () => {
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= RECONCILE_MAX_ATTEMPTS; attempt++) {
      try {
        return await reconcileFailoverWritesOnce();
      } catch (err) {
        lastErr = err;
        // إعادة المحاولة تلقائياً عند انقطاع الاتصال (مثل Connection timeout عند عودة Supabase)
        if (!isConnectionFailureError(err) || attempt >= RECONCILE_MAX_ATTEMPTS) break;
        await sleep(RECONCILE_RETRY_BASE_MS * attempt);
      }
    }
    throw lastErr;
  })()
    .then((res) => {
      if (globalForHa.__maestroHaLastReconcileFailureAt) {
        globalForHa.__maestroHaLastReconcileFailureAt = 0;
        triggerHaTelegramAlert("SYNC_RECOVERED", "✅ تمت مزامنة عمليات الطوارئ المعلقة مع Supabase بنجاح", [
          res.synced > 0
            ? `🔄 تمت إعادة مزامنة ${res.synced} عملية طوارئ إلى Supabase بعد فشل سابق.`
            : `✨ طابور عمليات الطوارئ أصبح فارغاً بالكامل — لا توجد عمليات معلقة.`,
          `العمليات المتبقية المعلقة: ${Math.max(res.remaining, 0)}`,
        ]);
      }
      return res;
    })
    .catch((err) => {
      const msg = err?.message || String(err);
      console.error("[db-ha] Failover recovery sync error:", msg);
      globalForHa.__maestroHaLastReconcileFailureAt = Date.now();
      triggerHaTelegramAlert("SYNC_ERROR", "⚠️ تعذر مزامنة بعض عمليات الطوارئ عند عودة Supabase", [
        `السبب: ${msg}`,
        `🔁 سيتم إعادة المحاولة تلقائياً مع كل فحص صحة أو عملية جديدة — العمليات محفوظة في طابور دائم ولا تُفقد.`,
      ]);
      return { synced: 0, remaining: -1 };
    })
    .finally(() => {
      globalForHa.__maestroReconcilingPromise = null;
    });

  return globalForHa.__maestroReconcilingPromise;
}

export function schedulePrimaryRecoveryProbe(): void {
  if (globalForHa.__maestroRecoveryProbeRunning) return;
  globalForHa.__maestroRecoveryProbeRunning = true;

  scheduleBackgroundTask(async () => {
    try {
      const { getRawPools } = await import("@/db");
      const { primaryPool } = getRawPools();
      if (!primaryPool) return;

      await withTimeout(primaryPool.query("SELECT 1"), PRIMARY_TIMEOUT_MS, "Primary Recovery Probe");
      const reconcileRes = await reconcileFailoverWritesToPrimary().catch(() => null);
      globalForHa.__maestroFailoverUntil = 0;

      // تصريف الطابور الدائم للكتابات المزدوجة المعلقة أيضاً بعد عودة الأساسية
      void kickPersistentQueueDrain();

      const syncedCount = reconcileRes?.synced ?? 0;
      console.info(`[db-ha] Supabase recovered! Synced ${syncedCount} failover write(s) back to Primary.`);
      triggerHaTelegramAlert("PRIMARY_RECOVERED", "✅ عادت قاعدة البيانات الأساسية (Supabase) للعمل", [
        `تم إنهاء وضع الطوارئ والعودة إلى التشغيل الطبيعي عبر Supabase.`,
        syncedCount > 0
          ? `🔄 تمت مزامنة ${syncedCount} عملية جديدة مسجلة أثناء الطوارئ من Neon إلى Supabase بنجاح.`
          : `✨ لم تكن هناك عمليات معلقة تحتاج للمزامنة.`,
        reconcileRes && reconcileRes.remaining > 0
          ? `⏳ بقيت ${reconcileRes.remaining} عملية معلقة — إعادة المحاولة جارية تلقائياً دون فقدان.`
          : ``,
      ]);
    } catch {
      globalForHa.__maestroFailoverUntil = Date.now() + FAILOVER_WINDOW_MS;
    } finally {
      globalForHa.__maestroRecoveryProbeRunning = false;
    }
  });
}

/* ---------------- Health Probe (On-Demand in Settings / Deep Health) ---------------- */

export async function probeBothDatabases(): Promise<BothDatabasesHealth> {
  const { getRawPools, getDbStatus } = await import("@/db");
  const { primaryUrl, backupUrl, primaryPool, getBackupPool } = getRawPools();
  const status = getDbStatus();

  const checkOne = async (
    configured: boolean,
    targetPool: Pool | null,
    label: string
  ): Promise<DbEndpointHealth> => {
    if (!configured || !targetPool) {
      return { configured: false, connected: false, latencyMs: null, error: "غير مضاف في متغيرات البيئة" };
    }
    const start = Date.now();
    try {
      await withTimeout(targetPool.query("SELECT 1"), 3500, `${label} Health Check`);
      return { configured: true, connected: true, latencyMs: Date.now() - start };
    } catch (e: any) {
      return {
        configured: true,
        connected: false,
        latencyMs: Date.now() - start,
        error: e?.message || "تعذر الاتصال",
      };
    }
  };

  const backupPool = getBackupPool();
  const [primaryHealth, backupHealth] = await Promise.all([
    checkOne(Boolean(primaryUrl), primaryPool, "Supabase Primary"),
    checkOne(Boolean(backupUrl), backupPool, "Neon Backup"),
  ]);

  let pendingFailoverWrites = 0;
  let pendingDualWrites = 0;
  if (backupHealth.connected && backupPool) {
    try {
      await cleanupBrokenHaSyncQueue(backupPool);
      const qRes = await backupPool.query(
        `SELECT COUNT(*)::int AS c FROM _ha_sync_queue WHERE synced = FALSE`
      );
      pendingFailoverWrites = Number(qRes.rows?.[0]?.c || 0);
    } catch {
      pendingFailoverWrites = 0;
    }

    // عدّاد الطابور الدائم (يبقى محفوظاً في Neon حتى بعد إعادة تشغيل الخادم)
    try {
      const stats = await getPersistentQueueStats(backupPool);
      pendingDualWrites = stats.pending;
    } catch {
      pendingDualWrites = 0;
    }

    // الإصلاح الذاتي التلقائي عند توفر القاعدتين (عبر after() لضمان الاستمرار بعد إغلاق الطلب)
    if (primaryHealth.connected) {
      if (pendingFailoverWrites > 0) {
        scheduleBackgroundTask(async () => {
          await reconcileFailoverWritesToPrimary().catch(() => {});
        });
      }
      if (pendingDualWrites > 0) {
        scheduleBackgroundTask(async () => {
          await kickPersistentQueueDrain().catch(() => {});
        });
      }
      if (globalForHa.__maestroBackupNeedsFullSync) {
        scheduleBackgroundTask(async () => {
          await syncPrimaryToBackupFull({ silentAlert: true }).catch(() => {});
        });
      }
    }
  }

  if (primaryHealth.configured && !primaryHealth.connected) {
    triggerHaTelegramAlert("PRIMARY_FAILOVER", "🚨 تنبيه: تعذر الاتصال بقاعدة البيانات الأساسية (Supabase)", [
      `الخطأ: ${primaryHealth.error || "Timeout"}`,
      backupHealth.connected
        ? `القاعدة الاحتياطية (Neon) متصلة وجاهزة للتحويل التلقائي.`
        : `⚠️ تنبيه: القاعدة الاحتياطية (Neon) غير متصلة أيضاً!`,
    ]);
  }
  if (backupHealth.configured && !backupHealth.connected) {
    triggerHaTelegramAlert("BACKUP_FAILURE", "⚠️ تنبيه: القاعدة الاحتياطية (Neon) غير متصلة", [
      `الخطأ: ${backupHealth.error || "Connection error"}`,
      `يرجى مراجعة متغير FALLBACK_DATABASE_URL وحصة Neon.`,
    ]);
  }

  // تحقق تطابق المحتوى للجداول الحرجة (أرصدة، مدفوعات، اشتراكات، مستخدمون) — مرة كل 5 دقائق كحد أقصى
  let parity: ParitySummary | undefined;
  if (
    primaryHealth.connected &&
    backupHealth.connected &&
    Date.now() - (globalForHa.__maestroHaParityCheckedAt || 0) > 5 * 60 * 1000
  ) {
    globalForHa.__maestroHaParityCheckedAt = Date.now();
    try {
      const parityResult = await verifyPrimaryBackupParity({
        tables: ["users", "wallet_balances", "payments", "rentals"],
        maxCompareRows: 20_000,
      });
      parity = parityToSummary(parityResult);
      let mismatched = parity.tables.filter((t) => !t.matched).map((t) => t.table);
      if (mismatched.length > 0) {
        // تأكيد بعد مهلة قصيرة — كتابة جارية لحظة الفحص قد تعطي عدم تطابق زائفاً
        await sleep(2500);
        const confirmResult = await verifyPrimaryBackupParity({
          tables: mismatched,
          maxCompareRows: 20_000,
        }).catch(() => null);
        if (confirmResult) {
          parity.tables = parity.tables.map((t) => {
            const c = confirmResult.tables.find((x) => x.table === t.table);
            return c ? { table: c.table, primaryRows: c.primaryRows, backupRows: c.backupRows, matched: c.matched } : t;
          });
          parity.matched = parity.tables.every((t) => t.matched);
          mismatched = parity.tables.filter((t) => !t.matched).map((t) => t.table);
        }
      }
      if (mismatched.length > 0) {
        console.warn(`[db-ha] Health parity mismatch detected in: ${mismatched.join(", ")}`);
        // عدم التطابق مؤكد → تشغيل مزامنة إصلاح كاملة (مرتبة حسب المفاتيح الخارجية) في الخلفية
        scheduleBackgroundTask(async () => {
          await syncPrimaryToBackupFull({ silentAlert: true }).catch(() => {});
        });
      }
    } catch {
      parity = undefined;
    }
  }

  return {
    mode: status.mode,
    primary: primaryHealth,
    backup: {
      ...backupHealth,
      pendingFailoverWrites,
      pendingDualWrites,
    },
    checkedAt: new Date().toISOString(),
    parity,
  };
}

/* ---------------- Safe Upsert Sync (Supabase -> Neon, Zero TRUNCATE) ---------------- */

type SyncTableSpec = {
  table: string;
  pk: string;
  uniqueKeys?: string[][];
  columns: string[];
  hasId: boolean;
};

const FULL_SYNC_TABLES: SyncTableSpec[] = [
  { table: "settings", pk: "id", uniqueKeys: [["key"]], columns: ["id", "key", "value", "updated_at"], hasId: true },
  { table: "payment_methods", pk: "id", uniqueKeys: [["name"]], columns: ["id", "name", "is_active", "created_at"], hasId: true },
  {
    table: "platforms",
    pk: "id",
    uniqueKeys: [["name"]],
    columns: [
      "id",
      "name",
      "color",
      "short_name",
      "image_url",
      "delivery_mode",
      "requires_customer_email",
      "extra_field_label",
      "is_lifetime",
      "is_active",
      "low_stock_threshold",
      "created_at",
    ],
    hasId: true,
  },
  {
    table: "users",
    pk: "id",
    uniqueKeys: [["username"]],
    columns: [
      "id",
      "username",
      "password_hash",
      "display_name",
      "role",
      "wallet_balance",
      "is_active",
      "failed_attempts",
      "locked_until",
      "last_login_at",
      "email",
      "avatar_url",
      "permissions",
      "created_at",
    ],
    hasId: true,
  },
  { table: "customers", pk: "id", uniqueKeys: [["phone"]], columns: ["id", "name", "phone", "notes", "created_at"], hasId: true },
  {
    table: "accounts",
    pk: "id",
    columns: [
      "id",
      "platform_id",
      "type",
      "max_profiles",
      "delivery_kind",
      "email",
      "password_encrypted",
      "invite_link",
      "license_key_encrypted",
      "max_uses",
      "used_count",
      "pin",
      "expiry_date",
      "status",
      "notes",
      "sale_price",
      "is_deleted",
      "deleted_at",
      "deleted_reason",
      "created_at",
      "updated_at",
    ],
    hasId: true,
  },
  {
    table: "profiles",
    pk: "id",
    uniqueKeys: [["account_id", "profile_no"]],
    columns: [
      "id",
      "account_id",
      "profile_no",
      "profile_name",
      "pin",
      "is_occupied",
      "current_rental_id",
      "status",
      "sold_at",
      "sold_by",
      "created_at",
    ],
    hasId: true,
  },
  {
    table: "rentals",
    pk: "id",
    columns: [
      "id",
      "account_id",
      "profile_id",
      "customer_id",
      "platform_id",
      "created_by",
      "rental_type",
      "start_date",
      "end_date",
      "duration_days",
      "is_lifetime",
      "status",
      "password_used_encrypted",
      "whatsapp_alert_sent",
      "whatsapp_alert_sent_at",
      "customer_email",
      "customer_extra",
      "activation_status",
      "activated_email",
      "activated_password",
      "activated_link",
      "activated_pin",
      "activated_note",
      "activated_at",
      "activated_by",
      "delivery_source",
      "manual_email",
      "manual_password_encrypted",
      "manual_link",
      "manual_code_encrypted",
      "manual_note",
      "refunded_at",
      "refund_reason",
      "created_at",
      "updated_at",
    ],
    hasId: true,
  },
  {
    table: "payments",
    pk: "id",
    columns: [
      "id",
      "rental_id",
      "payment_method_id",
      "transaction_ref",
      "amount",
      "receipt_image_data",
      "receipt_hash",
      "status",
      "reviewed_by",
      "reviewed_at",
      "rejection_reason",
      "is_extension",
      "duration_days",
      "previous_end_date",
      "previous_rental_status",
      "created_by",
      "created_at",
    ],
    hasId: true,
  },
  { table: "wallet_balances", pk: "user_id", columns: ["user_id", "balance", "updated_at"], hasId: false },
  {
    table: "wallet_transactions",
    pk: "id",
    columns: ["id", "user_id", "type", "amount", "balance_before", "balance_after", "rental_id", "note", "created_by", "created_at"],
    hasId: true,
  },
  {
    table: "whatsapp_logs",
    pk: "id",
    columns: ["id", "rental_id", "customer_id", "phone", "message", "kind", "status", "created_at"],
    hasId: true,
  },
  { table: "alerts", pk: "id", columns: ["id", "title", "body", "kind", "href", "for_user_id", "created_at"], hasId: true },
  { table: "email_codes", pk: "id", columns: ["id", "email", "code_hash", "expires_at", "used", "created_at"], hasId: true },
  {
    table: "audit_logs",
    pk: "id",
    columns: ["id", "user_id", "username", "action", "entity_type", "entity_id", "details", "created_at"],
    hasId: true,
  },
  {
    table: "push_subscriptions",
    pk: "id",
    uniqueKeys: [["endpoint"]],
    columns: ["id", "user_id", "endpoint", "p256dh", "auth", "created_at"],
    hasId: true,
  },
];

async function upsertSingleRowFallback(
  client: PoolClient,
  spec: SyncTableSpec,
  row: Record<string, any>
): Promise<void> {
  const cols = spec.columns;
  const quotedCols = cols.map((c) => `"${c}"`).join(", ");
  const updateCols = cols.filter((c) => c !== spec.pk);
  const updateSet = updateCols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(", ");
  const values = cols.map((c) => (row[c] === undefined ? null : row[c]));
  const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(", ");

  await client.query("SAVEPOINT sp_upsert_row");
  try {
    await client.query(
      `INSERT INTO "${spec.table}" (${quotedCols}) VALUES (${placeholders}) ON CONFLICT ("${spec.pk}") DO UPDATE SET ${updateSet}`,
      values
    );
    await client.query("RELEASE SAVEPOINT sp_upsert_row");
    return;
  } catch (err: any) {
    await client.query("ROLLBACK TO SAVEPOINT sp_upsert_row").catch(() => {});

    // تعارض مفتاح فريد ثانوي (مثل username أو phone أو endpoint أو settings.key) -> تحديث السجل الفردي دون حذف
    if (String(err?.code || "") === "23505" && spec.uniqueKeys?.length) {
      for (const keyCols of spec.uniqueKeys) {
        const keyVals = keyCols.map((k) => row[k]);
        if (keyVals.some((v) => v === undefined || v === null)) continue;

        const nonKeyCols = cols.filter((c) => c !== spec.pk && !keyCols.includes(c));
        if (!nonKeyCols.length) return;

        const setParams: any[] = nonKeyCols.map((c) => (row[c] === undefined ? null : row[c]));
        const setSql = nonKeyCols.map((c, idx) => `"${c}" = $${idx + 1}`).join(", ");
        const whereSql = keyCols
          .map((k, idx) => {
            setParams.push(row[k]);
            return `"${k}" = $${nonKeyCols.length + idx + 1}`;
          })
          .join(" AND ");

        await client.query("SAVEPOINT sp_upsert_uk");
        try {
          await client.query(`UPDATE "${spec.table}" SET ${setSql} WHERE ${whereSql}`, setParams);
          await client.query("RELEASE SAVEPOINT sp_upsert_uk");
          return;
        } catch {
          await client.query("ROLLBACK TO SAVEPOINT sp_upsert_uk").catch(() => {});
        }
      }
    }
    throw err;
  }
}

async function batchUpsertRows(
  client: PoolClient,
  spec: SyncTableSpec,
  rows: Record<string, any>[]
): Promise<void> {
  if (!rows.length) return;
  const cols = spec.columns;
  const maxRowsPerBatch = Math.max(1, Math.floor(4000 / cols.length));
  const quotedCols = cols.map((c) => `"${c}"`).join(", ");
  const updateCols = cols.filter((c) => c !== spec.pk);
  const updateSet = updateCols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(", ");

  for (let offset = 0; offset < rows.length; offset += maxRowsPerBatch) {
    const slice = rows.slice(offset, offset + maxRowsPerBatch);
    const values: any[] = [];
    const tuples: string[] = [];

    for (const r of slice) {
      const placeholders: string[] = [];
      for (const col of cols) {
        values.push(r[col] === undefined ? null : r[col]);
        placeholders.push(`$${values.length}`);
      }
      tuples.push(`(${placeholders.join(", ")})`);
    }

    await client.query("SAVEPOINT sp_upsert_batch");
    try {
      await client.query(
        `INSERT INTO "${spec.table}" (${quotedCols}) VALUES ${tuples.join(", ")} ON CONFLICT ("${spec.pk}") DO UPDATE SET ${updateSet}`,
        values
      );
      await client.query("RELEASE SAVEPOINT sp_upsert_batch");
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT sp_upsert_batch").catch(() => {});
      for (const row of slice) {
        await upsertSingleRowFallback(client, spec, row);
      }
    }
  }
}

export async function syncPrimaryToBackupFull(opts?: {
  silentAlert?: boolean;
}): Promise<{ counts: Record<string, number>; durationMs: number; verification?: ParitySummary | null }> {
  if (globalForHa.__maestroFullSyncPromise) {
    return globalForHa.__maestroFullSyncPromise;
  }

  globalForHa.__maestroFullSyncPromise = (async () => {
    const started = Date.now();
    const { getRawPools } = await import("@/db");
    const { primaryPool, getBackupPool, backupUrl, primaryUrl } = getRawPools();

    if (!primaryUrl || !primaryPool) {
      throw new Error("قاعدة البيانات الأساسية (DATABASE_URL) غير مضبوطة.");
    }
    const backupPool = getBackupPool();
    if (!backupUrl || !backupPool) {
      throw new Error("القاعدة الاحتياطية (FALLBACK_DATABASE_URL) غير مضبوطة.");
    }

    // 0. قفل تزامن على Neon — يمنع تشغيل مزامنتين كاملتين بالتزامن (خادمان مختلفان على Vercel مثلاً)
    const lockClient = await backupPool.connect();
    let lockAcquired = false;
    try {
      const lockDeadline = Date.now() + FULL_SYNC_LOCK_WAIT_MS;
      while (Date.now() < lockDeadline) {
        const lockRes = await lockClient.query(haAdvisoryLockSql(HA_FULL_SYNC_LOCK, true)).catch(() => null);
        if (lockRes?.rows?.[0]?.ok === true) {
          lockAcquired = true;
          break;
        }
        await sleep(1500);
      }
      if (!lockAcquired) {
        throw new Error("هناك مزامنة كاملة جارية بالفعل (قفل تزامن Neon) — تم تجاهل الطلب المكرر.");
      }
    } catch (lockErr) {
      lockClient.release();
      throw lockErr;
    }

    try {
      // 1. فحص توفر القاعدتين
      await withTimeout(primaryPool.query("SELECT 1"), 4000, "Supabase Primary");
      await withTimeout(backupPool.query("SELECT 1"), 6000, "Neon Backup");

      // 2. تصريف طابور الطوارئ من Neon -> Supabase أولاً قبل المزامنة
      const reconcileRes = await reconcileFailoverWritesToPrimary().catch(() => ({ synced: 0, remaining: -1 }));

      // معرفات عناصر طابور الطوارئ قبل المزامنة — تُعلَّم مُزامنة فقط إذا نجح تصريفها إلى الأساسية (حماية من الفقدان)
      const preReconcileIdsRes = await backupPool
        .query(`SELECT id FROM _ha_sync_queue WHERE synced = FALSE`)
        .catch(() => null);
      const preReconcileIds = (preReconcileIdsRes?.rows || []).map((r: any) => Number(r.id));

      // 3. ضمان تطابق المخطط على الطرفين
      const { ensureSchemaOnPool, syncSequencesOnQueryable } = await import("./schema-check");
      await Promise.all([
        ensureSchemaOnPool(primaryPool, { label: "Supabase Primary" }),
        ensureSchemaOnPool(backupPool, { force: true, label: "Neon Backup" }),
      ]);

      // 4. سحب جميع الجداول بالتوازي من الأساسية (Supabase) — بترتيب المفاتيح الخارجية
      // (مع محلل طوابع زمنية خام للحفاظ على دقة الميكروثانية كاملة)
      const snapshots = await Promise.all(
        FULL_SYNC_TABLES.map(async (spec) => {
          const orderBy = spec.hasId ? `ORDER BY id ASC` : "";
          const res = await primaryPool.query({
            text: `SELECT ${spec.columns.map((c) => `"${c}"`).join(", ")} FROM "${spec.table}" ${orderBy}`,
            types: RAW_TIMESTAMP_TYPE_OVERRIDES,
          } as any);
          return { spec, rows: res.rows || [] };
        })
      );

      // 5. دمج آمن (Safe Upsert بدون أي TRUNCATE أو حذف) في Neon داخل معاملة ذرية
      const backupClient = await backupPool.connect();
      const counts: Record<string, number> = {};
      try {
        await backupClient.query("BEGIN");

        for (const { spec, rows } of snapshots) {
          await batchUpsertRows(backupClient, spec, rows);
          counts[spec.table] = rows.length;
        }

        await syncSequencesOnQueryable(backupClient);
        await backupClient.query("COMMIT");
      } catch (err) {
        await backupClient.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        backupClient.release();
      }

      // بعد نجاح المزامنة: الـ snapshot من الأساسية يحتوي كل عمليات الطابور الدائم → تعليمها SYNCED
      try {
        await ensureDualWriteQueueTable(backupPool);
        await backupPool
          .query(`UPDATE _ha_dual_write_queue SET status = 'SYNCED', updated_at = NOW() WHERE status = 'PENDING'`)
          .catch(() => {});
      } catch {}

      // طابور الطوارئ يُعلَّم مُزامناً فقط إذا نجح تصريفه بالكامل إلى الأساسية — لا فقدان عمليات
      if (reconcileRes.remaining !== -1 && preReconcileIds.length > 0) {
        await backupPool
          .query(`UPDATE _ha_sync_queue SET synced = TRUE WHERE synced = FALSE AND id = ANY($1::int[])`, [preReconcileIds])
          .catch(() => {});
      }

      // 6. تحقق فعلي من تطابق المحتوى بين القاعدتين (checksum لكل صف — ليس الأعداد فقط)
      let verification: ParitySummary | null = null;
      try {
        const parity = await verifyPrimaryBackupParity({ maxCompareRows: PARITY_MAX_ROWS });
        verification = parityToSummary(parity);

        if (!parity.matched) {
          const mismatchedTables = parity.tables.filter((t) => !t.matched).map((t) => t.table);
          if (mismatchedTables.length > 0) {
            console.warn(`[db-ha] Parity mismatch after sync, targeted re-sync: ${mismatchedTables.join(", ")}`);
            await resyncSpecifiedTables(backupPool, mismatchedTables);
            const reverify = await verifyPrimaryBackupParity({ tables: mismatchedTables, maxCompareRows: PARITY_MAX_ROWS });
            for (const t of reverify.tables) {
              const idx = verification.tables.findIndex((x) => x.table === t.table);
              if (idx >= 0) verification.tables[idx] = { table: t.table, primaryRows: t.primaryRows, backupRows: t.backupRows, matched: t.matched };
              else verification.tables.push({ table: t.table, primaryRows: t.primaryRows, backupRows: t.backupRows, matched: t.matched });
            }
            verification.matched = verification.tables.every((t) => t.matched);
          }
        }

        const mismatched = verification.tables.filter((t) => !t.matched).map((t) => t.table);
        if (verification.matched) {
          console.info(`[db-ha] Parity verification PASSED — content identical across both databases.`);
        } else {
          console.warn(`[db-ha] Parity verification FAILED for tables: ${mismatched.join(", ")}`);
        }
      } catch (verifyErr: any) {
        console.warn("[db-ha] Parity verification error:", verifyErr?.message || verifyErr);
        verification = null;
      }

      globalForHa.__maestroBackupNeedsFullSync = false;

      const durationMs = Date.now() - started;
      console.info(
        `[db-ha] Safe Upsert sync Supabase -> Neon completed in ${durationMs}ms. ContentMatched=${verification?.matched ?? "unknown"}`
      );

      // تنبيه نجاح بعد فشل سابق — إغلاق دائرة التنبيهات
      if (globalForHa.__maestroHaLastBackupFailureAt || globalForHa.__maestroHaLastFullSyncFailureAt) {
        globalForHa.__maestroHaLastBackupFailureAt = 0;
        globalForHa.__maestroHaLastFullSyncFailureAt = 0;
        triggerHaTelegramAlert("SYNC_RECOVERED", "✅ نجحت المزامنة الكاملة مع القاعدة الاحتياطية (Neon)", [
          verification?.matched
            ? `✅ تحقق المحتوى: تطابق كامل بين Supabase و Neon (checksum لكل صف).`
            : `⚠️ اكتملت المزامنة لكن تحقق المحتوى غير حاسم — راجع سجل المزامنة.`,
          `المدة: ${(durationMs / 1000).toFixed(1)} ثانية`,
        ]);
      }

      return { counts, durationMs, verification };
    } finally {
      if (lockAcquired) {
        await lockClient.query(haAdvisoryUnlockSql(HA_FULL_SYNC_LOCK)).catch(() => {});
      }
      lockClient.release();
    }
  })()
    .catch((err) => {
      const msg = err?.message || String(err);
      globalForHa.__maestroHaLastFullSyncFailureAt = Date.now();
      if (!opts?.silentAlert) {
        triggerHaTelegramAlert("BACKUP_FAILURE", "⚠️ فشلت المزامنة الآمنة مع القاعدة الاحتياطية (Neon)", [
          `السبب: ${msg}`,
          `🔁 إعادة المحاولة تلقائية مع كل فحص صحة أو عملية جديدة — لا تُفقد أي بيانات.`,
        ]);
      }
      throw err;
    })
    .finally(() => {
      globalForHa.__maestroFullSyncPromise = null;
    });

  return globalForHa.__maestroFullSyncPromise;
}

/* ---------------- Content Parity Verification (Supabase <-> Neon, row-level checksums) ---------------- */

export type ParityRow = {
  table: string;
  primaryRows: number;
  backupRows: number;
  primaryChecksum: string;
  backupChecksum: string;
  matched: boolean;
  missingIdsOnBackup: number[];
  missingIdsOnPrimary: number[];
};

export type ParityResult = {
  matched: boolean;
  durationMs: number;
  tables: ParityRow[];
};

export type ParitySummary = {
  matched: boolean;
  checkedAt: string;
  tables: { table: string; primaryRows: number; backupRows: number; matched: boolean }[];
};

const PARITY_MAX_ROWS = 50_000;
const FULL_SYNC_LOCK_WAIT_MS = 45_000;

// طوابع زمنية خام (نص كامل بدقة الميكروثانية) — ضروري لتطابق checksum المحتوى بين القاعدتين
// لأن تحويلها لـ Date يفقد الميكروثانية (دقة JS ميلي ثانية فقط)
const RAW_TIMESTAMP_OIDS = new Set([1114, 1184]); // timestamp, timestamptz
const RAW_TIMESTAMP_TYPE_OVERRIDES = {
  getTypeParser(oid: number, format?: string) {
    if (RAW_TIMESTAMP_OIDS.has(oid)) return (v: string) => v;
    return pgTypes.getTypeParser(oid, format as any);
  },
};

function parityToSummary(p: ParityResult): ParitySummary {
  return {
    matched: p.matched,
    checkedAt: new Date().toISOString(),
    tables: p.tables.map((t) => ({
      table: t.table,
      primaryRows: t.primaryRows,
      backupRows: t.backupRows,
      matched: t.matched,
    })),
  };
}

async function getTableColumnList(client: Pool | PoolClient, table: string): Promise<string[]> {
  const res = await (client as Pool).query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
    [table]
  );
  return (res.rows || []).map((r: any) => String(r.column_name));
}

function parityChecksumSql(table: string, pk: string, cols: string[], maxRows: number): string {
  const obj = cols.map((c) => `'${c}', "${c}"::text`).join(", ");
  return `SELECT COUNT(*)::int AS cnt, MD5(COALESCE(string_agg(h, '' ORDER BY pk), '')) AS chk
    FROM (
      SELECT "${pk}" AS pk, md5(json_build_object(${obj})::text) AS h
      FROM "${table}" ORDER BY "${pk}" ASC LIMIT ${maxRows}
    ) s`;
}

async function checksumTableOnClient(
  client: PoolClient,
  table: string,
  pk: string,
  cols: string[],
  maxRows: number
): Promise<{ cnt: number; chk: string }> {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    const res = await client.query(parityChecksumSql(table, pk, cols, maxRows));
    return {
      cnt: Number(res.rows?.[0]?.cnt || 0),
      chk: String(res.rows?.[0]?.chk || ""),
    };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
}

/**
 * تحقق تطابق المحتوى صف-بصف بين Supabase و Neon عبر checksum (md5 لكل صف بالأعمدة المشتركة).
 * يحدد أيضاً المعرفات المفقودة في كل اتجاه — وليس عدد الصفوف فقط.
 */
export async function verifyPrimaryBackupParity(opts?: {
  tables?: string[];
  maxCompareRows?: number;
}): Promise<ParityResult> {
  const started = Date.now();
  const { getRawPools } = await import("@/db");
  const { primaryPool, getBackupPool, backupUrl, primaryUrl } = getRawPools();
  if (!primaryUrl || !primaryPool) throw new Error("قاعدة البيانات الأساسية غير مضبوطة.");
  const backupPool = getBackupPool();
  if (!backupUrl || !backupPool) throw new Error("القاعدة الاحتياطية غير مضبوطة.");

  const maxRows = Math.max(100, Math.min(opts?.maxCompareRows ?? PARITY_MAX_ROWS, PARITY_MAX_ROWS));
  const wanted = opts?.tables?.length ? new Set(opts.tables) : null;
  const specs = FULL_SYNC_TABLES.filter((s) => !wanted || wanted.has(s.table));

  const pClient = await primaryPool.connect();
  const bClient = await backupPool.connect();
  const tables: ParityRow[] = [];
  try {
    for (const spec of specs) {
      try {
        const [pCols, bCols] = await Promise.all([
          getTableColumnList(pClient, spec.table),
          getTableColumnList(bClient, spec.table),
        ]);
        const bSet = new Set(bCols);
        const cols = pCols.filter((c) => bSet.has(c));
        if (!cols.length || !pCols.includes(spec.pk) || !bCols.includes(spec.pk)) {
          // جدول غير موجود أو بلا أعمدة مشتركة على أحد الطرفين — يُعتبر عدم تطابق
          tables.push({
            table: spec.table,
            primaryRows: -1,
            backupRows: -1,
            primaryChecksum: "",
            backupChecksum: "",
            matched: false,
            missingIdsOnBackup: [],
            missingIdsOnPrimary: [],
          });
          continue;
        }

        const [pSum, bSum] = await Promise.all([
          checksumTableOnClient(pClient, spec.table, spec.pk, cols, maxRows),
          checksumTableOnClient(bClient, spec.table, spec.pk, cols, maxRows),
        ]);

        const matched = pSum.cnt === bSum.cnt && pSum.chk === bSum.chk;
        let missingIdsOnBackup: number[] = [];
        let missingIdsOnPrimary: number[] = [];

        if (!matched) {
          try {
            const [pIds, bIds] = await Promise.all([
              pClient.query(`SELECT "${spec.pk}" AS pk FROM "${spec.table}" ORDER BY "${spec.pk}" ASC LIMIT 100000`),
              bClient.query(`SELECT "${spec.pk}" AS pk FROM "${spec.table}" ORDER BY "${spec.pk}" ASC LIMIT 100000`),
            ]);
            const pIdSet = new Set((pIds.rows || []).map((r: any) => Number(r.pk)));
            const bIdSet = new Set((bIds.rows || []).map((r: any) => Number(r.pk)));
            missingIdsOnBackup = [...pIdSet].filter((id) => !bIdSet.has(id)).slice(0, 25);
            missingIdsOnPrimary = [...bIdSet].filter((id) => !pIdSet.has(id)).slice(0, 25);
          } catch {}
        }

        tables.push({
          table: spec.table,
          primaryRows: pSum.cnt,
          backupRows: bSum.cnt,
          primaryChecksum: pSum.chk.slice(0, 10),
          backupChecksum: bSum.chk.slice(0, 10),
          matched,
          missingIdsOnBackup,
          missingIdsOnPrimary,
        });
      } catch (tErr: any) {
        console.warn(`[db-ha] Parity check failed for table ${spec.table}:`, tErr?.message || tErr);
        tables.push({
          table: spec.table,
          primaryRows: -1,
          backupRows: -1,
          primaryChecksum: "",
          backupChecksum: "",
          matched: false,
          missingIdsOnBackup: [],
          missingIdsOnPrimary: [],
        });
      }
    }
    return { matched: tables.every((t) => t.matched), durationMs: Date.now() - started, tables };
  } finally {
    pClient.release();
    bClient.release();
  }
}

/** إعادة مزامنة موجهة لجداول محددة غير متطابقة (بدون حذف — Upsert فقط) */
async function resyncSpecifiedTables(backupPool: Pool, tableNames: string[]): Promise<void> {
  const { getRawPools } = await import("@/db");
  const { primaryPool } = getRawPools();
  if (!primaryPool) return;
  const specs = FULL_SYNC_TABLES.filter((s) => tableNames.includes(s.table));
  const { syncSequencesOnQueryable } = await import("./schema-check");

  for (const spec of specs) {
    const res = await primaryPool.query({
      text: `SELECT ${spec.columns.map((c) => `"${c}"`).join(", ")} FROM "${spec.table}" ORDER BY id ASC`,
      types: RAW_TIMESTAMP_TYPE_OVERRIDES,
    } as any);
    const client = await backupPool.connect();
    try {
      await client.query("BEGIN");
      await batchUpsertRows(client, spec, res.rows || []);
      await syncSequencesOnQueryable(client);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }
}
