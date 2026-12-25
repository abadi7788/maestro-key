#!/usr/bin/env node
/**
 * Maestro Key — Daily Lightweight Backup & Dual Sync Script
 * ---------------------------------------------------------
 * يعمل كل 24 ساعة (عبر GitHub Actions أو محلياً):
 *   1) يسحب نسخة نصية خفيفة (بدون صور Base64) من قاعدة Supabase الأساسية (DATABASE_URL)
 *   2) يضغطها ويحفظها في backups/maestro-key-backup-latest.json.gz
 *   3) يرسل ملف النسخة الاحتياطية مباشرة إلى قناة تيليجرام للأرشفة الدائمة
 *   4) يحدّث قاعدة Neon الاحتياطية الواقفة (DATABASE_BACKUP_URL) مرة واحدة يومياً فقط
 */

import fs from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { promisify } from "node:util";
import pgPkg from "pg";

const { Pool, types: pgTypes } = pgPkg;

// الحفاظ على الطوابع الزمنية كنص خام كامل الدقة (ميكروثانية) — ضروري لتطابق checksum التحقق بين القاعدتين
// لأن تحويلها إلى Date يفقد الميكروثانية (دقة JS ميلي ثانية فقط)
pgTypes.setTypeParser(1114, (v) => v); // timestamp
pgTypes.setTypeParser(1184, (v) => v); // timestamptz

const gzipAsync = promisify(zlib.gzip);

try {
  const dotenv = await import("dotenv");
  dotenv.config({ path: ".env.local", quiet: true });
  dotenv.config({ path: ".env", quiet: true });
} catch {}

const TABLES_IN_ORDER = [
  { name: "users", pk: "id", seqCol: "id" },
  { name: "platforms", pk: "id", seqCol: "id" },
  { name: "payment_methods", pk: "id", seqCol: "id" },
  { name: "customers", pk: "id", seqCol: "id" },
  { name: "accounts", pk: "id", seqCol: "id" },
  { name: "profiles", pk: "id", seqCol: "id" },
  { name: "rentals", pk: "id", seqCol: "id" },
  { name: "payments", pk: "id", seqCol: "id" },
  { name: "wallet_balances", pk: "user_id", seqCol: null },
  { name: "wallet_transactions", pk: "id", seqCol: "id" },
  { name: "alerts", pk: "id", seqCol: "id" },
  { name: "audit_logs", pk: "id", seqCol: "id" },
  { name: "settings", pk: "id", seqCol: "id" },
  { name: "whatsapp_logs", pk: "id", seqCol: "id" },
];

const ENSURE_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    username VARCHAR(80) NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    display_name VARCHAR(120) NOT NULL,
    role VARCHAR(20) NOT NULL DEFAULT 'USER',
    wallet_balance NUMERIC(12, 2) DEFAULT '0.00',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until TIMESTAMP,
    last_login_at TIMESTAMP,
    email VARCHAR(180),
    avatar_url TEXT,
    permissions TEXT,
    created_at TIMESTAMP NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS platforms (
    id SERIAL PRIMARY KEY,
    name VARCHAR(120) NOT NULL UNIQUE,
    color VARCHAR(20) NOT NULL DEFAULT '#0f172a',
    short_name VARCHAR(10) NOT NULL DEFAULT '▶',
    image_url TEXT,
    delivery_mode VARCHAR(20) NOT NULL DEFAULT 'INSTANT_INVENTORY',
    requires_customer_email BOOLEAN NOT NULL DEFAULT FALSE,
    extra_field_label VARCHAR(200),
    is_lifetime BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    low_stock_threshold INTEGER NOT NULL DEFAULT 3,
    created_at TIMESTAMP NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS payment_methods (
    id SERIAL PRIMARY KEY,
    name VARCHAR(120) NOT NULL UNIQUE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS customers (
    id SERIAL PRIMARY KEY,
    name VARCHAR(160) NOT NULL,
    phone VARCHAR(40) NOT NULL UNIQUE,
    notes TEXT,
    created_at TIMESTAMP NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS accounts (
    id SERIAL PRIMARY KEY,
    platform_id INTEGER NOT NULL REFERENCES platforms(id),
    type VARCHAR(20) NOT NULL DEFAULT 'FULL',
    max_profiles INTEGER NOT NULL DEFAULT 1,
    delivery_kind VARCHAR(20) NOT NULL DEFAULT 'CREDENTIALS',
    email VARCHAR(200),
    password_encrypted TEXT,
    invite_link TEXT,
    license_key_encrypted TEXT,
    max_uses INTEGER,
    used_count INTEGER NOT NULL DEFAULT 0,
    pin VARCHAR(40),
    expiry_date TIMESTAMP,
    status VARCHAR(40) NOT NULL DEFAULT 'AVAILABLE',
    notes TEXT,
    sale_price INTEGER,
    is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
    deleted_at TIMESTAMP,
    deleted_reason TEXT,
    created_at TIMESTAMP NOT NULL DEFAULT now(),
    updated_at TIMESTAMP NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS profiles (
    id SERIAL PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    profile_no INTEGER NOT NULL,
    profile_name VARCHAR(80),
    pin VARCHAR(40),
    is_occupied BOOLEAN NOT NULL DEFAULT FALSE,
    current_rental_id INTEGER,
    status VARCHAR(20) NOT NULL DEFAULT 'AVAILABLE',
    sold_at TIMESTAMP,
    sold_by INTEGER REFERENCES users(id),
    created_at TIMESTAMP NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS rentals (
    id SERIAL PRIMARY KEY,
    account_id INTEGER REFERENCES accounts(id),
    profile_id INTEGER REFERENCES profiles(id),
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    platform_id INTEGER NOT NULL REFERENCES platforms(id),
    created_by INTEGER NOT NULL REFERENCES users(id),
    rental_type VARCHAR(20) NOT NULL DEFAULT 'NEW',
    start_date TIMESTAMP NOT NULL,
    end_date TIMESTAMP NOT NULL,
    duration_days INTEGER NOT NULL,
    is_lifetime BOOLEAN NOT NULL DEFAULT FALSE,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
    password_used_encrypted TEXT,
    whatsapp_alert_sent BOOLEAN NOT NULL DEFAULT FALSE,
    whatsapp_alert_sent_at TIMESTAMP,
    customer_email VARCHAR(200),
    customer_extra TEXT,
    activation_status VARCHAR(20) NOT NULL DEFAULT 'NOT_REQUIRED',
    activated_email VARCHAR(200),
    activated_password TEXT,
    activated_link TEXT,
    activated_pin VARCHAR(40),
    activated_note TEXT,
    activated_at TIMESTAMP,
    activated_by INTEGER REFERENCES users(id),
    delivery_source VARCHAR(20) NOT NULL DEFAULT 'AUTO',
    manual_email VARCHAR(200),
    manual_password_encrypted TEXT,
    manual_link TEXT,
    manual_code_encrypted TEXT,
    manual_note TEXT,
    refunded_at TIMESTAMP,
    refund_reason TEXT,
    created_at TIMESTAMP NOT NULL DEFAULT now(),
    updated_at TIMESTAMP NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS payments (
    id SERIAL PRIMARY KEY,
    rental_id INTEGER NOT NULL REFERENCES rentals(id),
    payment_method_id INTEGER REFERENCES payment_methods(id),
    transaction_ref VARCHAR(160) NOT NULL,
    amount INTEGER NOT NULL DEFAULT 0,
    receipt_image_data TEXT,
    receipt_hash VARCHAR(128),
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
    reviewed_by INTEGER REFERENCES users(id),
    reviewed_at TIMESTAMP,
    rejection_reason TEXT,
    is_extension BOOLEAN NOT NULL DEFAULT FALSE,
    duration_days INTEGER NOT NULL DEFAULT 0,
    previous_end_date TIMESTAMP,
    previous_rental_status VARCHAR(20),
    created_by INTEGER REFERENCES users(id),
    created_at TIMESTAMP NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS wallet_balances (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
    updated_at TIMESTAMP NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS wallet_transactions (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type VARCHAR(20) NOT NULL,
    amount INTEGER NOT NULL,
    balance_before INTEGER NOT NULL,
    balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
    rental_id INTEGER REFERENCES rentals(id),
    note TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TIMESTAMP NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS alerts (
    id SERIAL PRIMARY KEY,
    title VARCHAR(200) NOT NULL,
    body TEXT NOT NULL,
    kind VARCHAR(40) NOT NULL DEFAULT 'INFO',
    href VARCHAR(200),
    for_user_id INTEGER REFERENCES users(id),
    created_at TIMESTAMP NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id SERIAL PRIMARY KEY,
    user_id INTEGER REFERENCES users(id),
    username VARCHAR(80),
    action VARCHAR(80) NOT NULL,
    entity_type VARCHAR(60),
    entity_id INTEGER,
    details TEXT,
    created_at TIMESTAMP NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS settings (
    id SERIAL PRIMARY KEY,
    key VARCHAR(120) NOT NULL UNIQUE,
    value TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMP NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS whatsapp_logs (
    id SERIAL PRIMARY KEY,
    rental_id INTEGER REFERENCES rentals(id),
    customer_id INTEGER REFERENCES customers(id),
    phone VARCHAR(40) NOT NULL,
    message TEXT NOT NULL,
    kind VARCHAR(40) NOT NULL DEFAULT 'EXPIRY_WARNING',
    status VARCHAR(40) NOT NULL DEFAULT 'QUEUED',
    created_at TIMESTAMP NOT NULL DEFAULT now()
  )`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS email VARCHAR(180)`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions TEXT`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS wallet_balance NUMERIC(12, 2) DEFAULT '0.00'`,
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT`,
  `ALTER TABLE platforms ADD COLUMN IF NOT EXISTS low_stock_threshold INTEGER NOT NULL DEFAULT 3`,
  `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'AVAILABLE'`,
  `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS sold_at TIMESTAMP`,
  `ALTER TABLE profiles ADD COLUMN IF NOT EXISTS sold_by INTEGER REFERENCES users(id)`,
  `ALTER TABLE rentals ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMP`,
  `ALTER TABLE rentals ADD COLUMN IF NOT EXISTS refund_reason TEXT`,
  `ALTER TABLE payments ALTER COLUMN payment_method_id DROP NOT NULL`,
];

function buildPgPool(rawUrl) {
  let connectionString = rawUrl.trim();
  let disableSsl = false;
  let isLocalhost = false;

  try {
    const parsed = new URL(connectionString);
    const sslMode = parsed.searchParams.get("sslmode")?.toLowerCase();
    if (sslMode === "disable") {
      disableSsl = true;
    } else if (sslMode) {
      parsed.searchParams.delete("sslmode");
      connectionString = parsed.toString();
    }
    isLocalhost = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname.toLowerCase());
  } catch {}

  const cfg = {
    connectionString,
    max: 2,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 20000,
    allowExitOnIdle: true,
  };

  if (!disableSsl && (!isLocalhost || rawUrl.includes("sslmode=") || rawUrl.includes("supabase") || rawUrl.includes("neon.tech"))) {
    cfg.ssl = { rejectUnauthorized: false };
  }

  return new Pool(cfg);
}

async function getTableColumns(poolOrClient, tableName) {
  const res = await poolOrClient.query(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1
     ORDER BY ordinal_position`,
    [tableName]
  );
  return res.rows.map((r) => r.column_name);
}

async function extractLightSnapshotFromPrimary(primaryPool) {
  const snapshot = {
    version: 1,
    exportedAt: new Date().toISOString(),
    source: "supabase-primary-lightweight",
    tables: {},
    counts: {},
  };

  for (const tbl of TABLES_IN_ORDER) {
    const cols = await getTableColumns(primaryPool, tbl.name);
    if (cols.length === 0) {
      snapshot.tables[tbl.name] = [];
      snapshot.counts[tbl.name] = 0;
      continue;
    }

    const selectExprs = cols.map((col) => {
      if (tbl.name === "payments" && col === "receipt_image_data") {
        return `CASE WHEN "receipt_image_data" LIKE 'data:%' THEN NULL ELSE "receipt_image_data" END AS "receipt_image_data"`;
      }
      return `"${col}"`;
    });

    const orderCol = cols.includes(tbl.pk) ? ` ORDER BY "${tbl.pk}" ASC` : "";
    const res = await primaryPool.query(`SELECT ${selectExprs.join(", ")} FROM "${tbl.name}"${orderCol}`);

    snapshot.tables[tbl.name] = res.rows.map((row) => {
      const out = {};
      for (const c of cols) {
        const v = row[c];
        out[c] = v instanceof Date ? v.toISOString() : v;
      }
      return out;
    });
    snapshot.counts[tbl.name] = res.rows.length;
    console.log(`  ✓ ${tbl.name}: ${res.rows.length} صف`);
  }

  return snapshot;
}

async function sendBackupToTelegram({ buffer, filename, snapshot }) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_ARCHIVE_CHAT_ID?.trim();

  if (!botToken || !chatId) {
    console.warn("[Telegram] تخطي الإرسال: TELEGRAM_BOT_TOKEN أو TELEGRAM_ARCHIVE_CHAT_ID غير مضبوط.");
    return { sent: false, skipped: true };
  }

  const totalRows = Object.values(snapshot.counts).reduce((a, b) => a + b, 0);
  const sizeKb = (buffer.length / 1024).toFixed(1);
  const dateLabel = new Date().toISOString().slice(0, 16).replace("T", " ");

  const caption = [
    `🗄️ <b>نسخة احتياطية يومية — متجر مايسترو كي</b>`,
    `📅 التاريخ: ${dateLabel} UTC`,
    `📦 الحجم المضغوط: <code>${sizeKb} KB</code> (بيانات نصية فقط بدون صور)`,
    `📊 إجمالي السجلات: <b>${totalRows}</b>`,
    `• المستخدمون: ${snapshot.counts.users || 0} | العملاء: ${snapshot.counts.customers || 0}`,
    `• الحسابات: ${snapshot.counts.accounts || 0} | البروفايلات: ${snapshot.counts.profiles || 0}`,
    `• الاشتراكات: ${snapshot.counts.rentals || 0} | المدفوعات: ${snapshot.counts.payments || 0}`,
    `• محافظ: ${snapshot.counts.wallet_balances || 0} | حركات المحفظة: ${snapshot.counts.wallet_transactions || 0}`,
  ].join("\n");

  const form = new FormData();
  form.append("chat_id", chatId);
  form.append("caption", caption);
  form.append("parse_mode", "HTML");
  form.append("document", new Blob([buffer], { type: "application/gzip" }), filename);

  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, {
    method: "POST",
    body: form,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`فشل إرسال النسخة لتيليجرام (${res.status}): ${errText}`);
  }

  console.log(`  ✅ تم إرسال ${filename} (${sizeKb} KB) إلى قناة تيليجرام بنجاح.`);
  return { sent: true };
}

async function sendTelegramNotice(text) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = process.env.TELEGRAM_ARCHIVE_CHAT_ID?.trim();
  if (!botToken || !chatId) return;

  await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML" }),
  }).catch(() => {});
}

const UNIQUE_KEYS_BY_TABLE = {
  users: [["username"]],
  platforms: [["name"]],
  payment_methods: [["name"]],
  customers: [["phone"]],
  settings: [["key"]],
  profiles: [["account_id", "profile_no"]],
};

async function upsertSingleStandbyRow(client, tbl, cols, row) {
  const updateCols = cols.filter((c) => c !== tbl.pk);
  const updateSet = updateCols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(", ");
  const values = cols.map((c) => (row[c] === undefined ? null : row[c]));
  const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(", ");

  await client.query("SAVEPOINT sp_standby_row");
  try {
    await client.query(
      `INSERT INTO "${tbl.name}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${placeholders}) ON CONFLICT ("${tbl.pk}") DO UPDATE SET ${updateSet}`,
      values
    );
    await client.query("RELEASE SAVEPOINT sp_standby_row");
    return;
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT sp_standby_row").catch(() => {});
    const uniqueSets = UNIQUE_KEYS_BY_TABLE[tbl.name];
    if (String(err?.code || "") === "23505" && uniqueSets) {
      for (const keyCols of uniqueSets) {
        const keyVals = keyCols.map((k) => row[k]);
        if (keyVals.some((v) => v === undefined || v === null)) continue;
        const nonKeyCols = cols.filter((c) => c !== tbl.pk && !keyCols.includes(c));
        if (!nonKeyCols.length) return;
        const setParams = nonKeyCols.map((c) => (row[c] === undefined ? null : row[c]));
        const setSql = nonKeyCols.map((c, idx) => `"${c}" = $${idx + 1}`).join(", ");
        const whereSql = keyCols
          .map((k, idx) => {
            setParams.push(row[k]);
            return `"${k}" = $${nonKeyCols.length + idx + 1}`;
          })
          .join(" AND ");
        await client.query("SAVEPOINT sp_standby_uk");
        try {
          await client.query(`UPDATE "${tbl.name}" SET ${setSql} WHERE ${whereSql}`, setParams);
          await client.query("RELEASE SAVEPOINT sp_standby_uk");
          return;
        } catch {
          await client.query("ROLLBACK TO SAVEPOINT sp_standby_uk").catch(() => {});
        }
      }
    }
    throw err;
  }
}

/* ---------- أدوات المزامنة المحصّنة: أقفال، إعادة محاولة، طوابير، تحقق محتوى ---------- */

const HA_LOCK_KEYS = {
  reconcile: "maestro_ha_reconcile",
  fullSync: "maestro_ha_full_sync",
  dualDrain: "maestro_ha_dual_drain",
};

const HA_SYNC_QUEUE_DDL = `CREATE TABLE IF NOT EXISTS _ha_sync_queue (
  id SERIAL PRIMARY KEY,
  sql_text TEXT NOT NULL,
  params_json TEXT NOT NULL DEFAULT '[]',
  table_name VARCHAR(80),
  inserted_id INTEGER,
  synced BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`;

const HA_DUAL_QUEUE_DDL = [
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

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRetry(fn, { attempts = 3, baseDelayMs = 3000 } = {}) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || err);
      const transient =
        /timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|ssl handshake|connection terminated|server closed the connection|remaining connection slots|fetch failed|socket hang up/i.test(
          msg
        ) || String(err?.code || "").startsWith("08");
      if (!transient || i >= attempts) break;
      console.warn(`  ↻ محاولة ${i} فشلت (${msg.slice(0, 120)}) — إعادة المحاولة بعد ${baseDelayMs * i}ms...`);
      await sleepMs(baseDelayMs * i);
    }
  }
  throw lastErr;
}

function isPermanentReplayError(err) {
  const code = String(err?.code || "");
  return (
    ["42P02", "08P01", "42601", "42703"].includes(code) ||
    /there is no parameter \$|bind message supplies|syntax error at or near/i.test(String(err?.message || ""))
  );
}

/** استخراج أعلى رقم متغير $n خارج النصوص المقتبسة (نسخة مطابقة لمنطق التطبيق) */
function getMaxSqlParamIndex(sqlText) {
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

async function tryAdvisoryLock(client, key) {
  try {
    const res = await client.query(`SELECT pg_try_advisory_lock(hashtext('${key}')) AS ok`);
    return res.rows?.[0]?.ok === true;
  } catch {
    return false;
  }
}

async function unlockAdvisory(client, key) {
  await client.query(`SELECT pg_advisory_unlock(hashtext('${key}')) AS ok`).catch(() => {});
}

/**
 * [تصريف طابور الطوارئ] إعادة تشغيل عمليات الطوارئ المسجلة في Neon (_ha_sync_queue)
 * إلى Supabase الأساسية بأمان: معاملة واحدة، SAVEPOINT لكل صف، تخطي الأخطاء الدائمة،
 * مزامنة التسلسلات، وتعليم الصفوف كمُزامنة فقط بعد نجاحها فعلاً.
 */
async function reconcileFailoverQueueToPrimary({ backupUrl, primaryUrl }) {
  const backupPool = buildPgPool(backupUrl);
  const primaryPool = buildPgPool(primaryUrl);
  let backupClient = null;
  let primaryClient = null;
  let locked = false;
  let synced = 0;
  let remaining = -1;

  try {
    backupClient = await backupPool.connect();
    primaryClient = await primaryPool.connect();

    await backupClient.query(HA_SYNC_QUEUE_DDL).catch(() => {});

    locked = await tryAdvisoryLock(backupClient, HA_LOCK_KEYS.reconcile);
    if (!locked) {
      const remRes = await backupClient
        .query(`SELECT COUNT(*)::int AS c FROM _ha_sync_queue WHERE synced = FALSE`)
        .catch(() => null);
      return { synced: 0, remaining: Number(remRes?.rows?.[0]?.c ?? -1), skipped: true };
    }

    const pendingRes = await backupClient.query(
      `SELECT id, sql_text, params_json FROM _ha_sync_queue WHERE synced = FALSE ORDER BY id ASC LIMIT 2000`
    );
    const rows = pendingRes.rows || [];
    if (rows.length === 0) {
      return { synced: 0, remaining: 0 };
    }

    await primaryClient.query("BEGIN");
    try {
      for (const row of rows) {
        let params = [];
        try {
          params = JSON.parse(row.params_json || "[]");
        } catch {
          params = [];
        }
        const sqlText = String(row.sql_text || "");
        if (!Array.isArray(params) || params.length < getMaxSqlParamIndex(sqlText)) {
          synced++; // صف تالف المعاملات — يُعلَّم مُزامناً كي لا يسد الطابور
          continue;
        }
        await primaryClient.query("SAVEPOINT sp_reconcile_row");
        try {
          await primaryClient.query(sqlText, params);
          await primaryClient.query("RELEASE SAVEPOINT sp_reconcile_row");
          synced++;
        } catch (rowErr) {
          await primaryClient.query("ROLLBACK TO SAVEPOINT sp_reconcile_row").catch(() => {});
          if (isPermanentReplayError(rowErr)) {
            synced++;
          } else {
            throw rowErr;
          }
        }
      }

      // مزامنة التسلسلات على الأساسية بعد الإدراج بمعرفات صريحة
      for (const tbl of TABLES_IN_ORDER) {
        if (!tbl.seqCol) continue;
        await primaryClient
          .query(
            `SELECT setval(pg_get_serial_sequence($1, $2), GREATEST(COALESCE((SELECT MAX("${tbl.seqCol}") FROM "${tbl.name}"), 1), 1), true)`,
            [tbl.name, tbl.seqCol]
          )
          .catch(() => {});
      }

      await primaryClient.query("COMMIT");
    } catch (txErr) {
      await primaryClient.query("ROLLBACK").catch(() => {});
      throw txErr;
    }

    const rowIds = rows.map((r) => Number(r.id));
    await backupClient.query(`UPDATE _ha_sync_queue SET synced = TRUE WHERE id = ANY($1::int[])`, [rowIds]);

    const remRes = await backupClient
      .query(`SELECT COUNT(*)::int AS c FROM _ha_sync_queue WHERE synced = FALSE`)
      .catch(() => null);
    remaining = Number(remRes?.rows?.[0]?.c ?? -1);
    return { synced, remaining, skipped: false };
  } finally {
    if (locked && backupClient) await unlockAdvisory(backupClient, HA_LOCK_KEYS.reconcile);
    try { if (backupClient) backupClient.release(); } catch {}
    try { if (primaryClient) primaryClient.release(); } catch {}
    await backupPool.end().catch(() => {});
    await primaryPool.end().catch(() => {});
  }
}

/** تعليم الطوابير بعد نجاح المزامنة الكاملة (snapshot من الأساسية يشمل محتواها) */
async function markQueuesSyncedAfterSnapshot({ backupUrl, canMarkSyncQueue }) {
  const pool = buildPgPool(backupUrl);
  let client = null;
  let dualMarked = 0;
  try {
    client = await pool.connect();
    for (const sql of HA_DUAL_QUEUE_DDL) await client.query(sql).catch(() => {});
    const res = await client
      .query(`UPDATE _ha_dual_write_queue SET status = 'SYNCED', updated_at = NOW() WHERE status = 'PENDING' RETURNING id`)
      .catch(() => null);
    dualMarked = res?.rowCount || 0;
    // طابور الطوارئ يُعلَّم فقط إذا كان قد صُرِّف بالكامل إلى الأساسية — حماية من فقدان عمليات
    if (canMarkSyncQueue) {
      await client.query(`UPDATE _ha_sync_queue SET synced = TRUE WHERE synced = FALSE`).catch(() => {});
    }
    return dualMarked;
  } finally {
    try { if (client) client.release(); } catch {}
    await pool.end().catch(() => {});
  }
}

/** checksum لجدول واحد على طرف معين (md5 لكل صف بالأعمدة المشتركة — UTC موحد) */
async function computeTableChecksum(client, tableName, pk, cols, cap) {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    const obj = cols.map((c) => `'${c}', "${c}"::text`).join(", ");
    const res = await client.query(
      `SELECT COUNT(*)::int AS cnt, MD5(COALESCE(string_agg(h, '' ORDER BY pk), '')) AS chk
       FROM (
         SELECT "${pk}" AS pk, md5(json_build_object(${obj})::text) AS h
         FROM "${tableName}" ORDER BY "${pk}" ASC LIMIT ${cap}
       ) s`
    );
    return { cnt: Number(res.rows?.[0]?.cnt || 0), chk: String(res.rows?.[0]?.chk || "") };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
}

/**
 * [تحقق فعلي] مقارنة محتوى السجلات بين Supabase و Neon صف-بصف (وليس عدد الصفوف فقط)
 * — تشمل الأرصدة والمدفوعات والاشتراكات — وتحدد المعرفات المفقودة في كل اتجاه.
 */
async function verifySyncParity({ primaryUrl, backupUrl, tablesFilter = null, cap = 100000 }) {
  const primaryPool = buildPgPool(primaryUrl);
  const backupPool = buildPgPool(backupUrl);
  let pClient = null;
  let bClient = null;
  const tables = [];
  try {
    pClient = await primaryPool.connect();
    bClient = await backupPool.connect();
    for (const tbl of TABLES_IN_ORDER) {
      if (tablesFilter && !tablesFilter.includes(tbl.name)) continue;
      try {
        const [pCols, bCols] = await Promise.all([
          getTableColumns(pClient, tbl.name),
          getTableColumns(bClient, tbl.name),
        ]);
        const bSet = new Set(bCols);
        const cols = pCols.filter((c) => bSet.has(c));
        if (!cols.length || !pCols.includes(tbl.pk) || !bCols.includes(tbl.pk)) {
          tables.push({
            table: tbl.name,
            primaryRows: -1,
            backupRows: -1,
            matched: false,
            missingIdsOnBackup: [],
            missingIdsOnPrimary: [],
          });
          continue;
        }
        const [p, b] = await Promise.all([
          computeTableChecksum(pClient, tbl.name, tbl.pk, cols, cap),
          computeTableChecksum(bClient, tbl.name, tbl.pk, cols, cap),
        ]);
        const matched = p.cnt === b.cnt && p.chk === b.chk;
        const missingIdsOnBackup = [];
        const missingIdsOnPrimary = [];
        if (!matched) {
          try {
            const [pIds, bIds] = await Promise.all([
              pClient.query(`SELECT "${tbl.pk}" AS pk FROM "${tbl.name}" ORDER BY "${tbl.pk}" ASC LIMIT 100000`),
              bClient.query(`SELECT "${tbl.pk}" AS pk FROM "${tbl.name}" ORDER BY "${tbl.pk}" ASC LIMIT 100000`),
            ]);
            const pSet = new Set(pIds.rows.map((r) => Number(r.pk)));
            const bIdSet = new Set(bIds.rows.map((r) => Number(r.pk)));
            for (const id of pSet) {
              if (!bIdSet.has(id) && missingIdsOnBackup.length < 25) missingIdsOnBackup.push(id);
            }
            for (const id of bIdSet) {
              if (!pSet.has(id) && missingIdsOnPrimary.length < 25) missingIdsOnPrimary.push(id);
            }
          } catch {}
        }
        tables.push({
          table: tbl.name,
          primaryRows: p.cnt,
          backupRows: b.cnt,
          primaryChecksum: p.chk.slice(0, 10),
          backupChecksum: b.chk.slice(0, 10),
          matched,
          missingIdsOnBackup,
          missingIdsOnPrimary,
        });
      } catch (tErr) {
        console.warn(`  ⚠️ [VERIFY] تعذر فحص جدول ${tbl.name}: ${tErr?.message || tErr}`);
        tables.push({
          table: tbl.name,
          primaryRows: -1,
          backupRows: -1,
          matched: false,
          missingIdsOnBackup: [],
          missingIdsOnPrimary: [],
        });
      }
    }
    return { matched: tables.every((t) => t.matched), tables };
  } finally {
    try { if (pClient) pClient.release(); } catch {}
    try { if (bClient) bClient.release(); } catch {}
    await primaryPool.end().catch(() => {});
    await backupPool.end().catch(() => {});
  }
}

/** إعادة مزامنة موجهة لجداول غير متطابقة من الـ snapshot الموجود بالذاكرة (Upsert فقط — لا حذف) */
async function resyncTablesFromSnapshot({ backupUrl, snapshot, tableNames }) {
  const pool = buildPgPool(backupUrl);
  let client = null;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    try {
      for (const name of tableNames) {
        const tbl = TABLES_IN_ORDER.find((t) => t.name === name);
        const rows = snapshot.tables?.[name] || [];
        if (!tbl || rows.length === 0) continue;
        const targetCols = await getTableColumns(client, name);
        const sourceCols = Object.keys(rows[0]);
        const cols = sourceCols.filter((c) => targetCols.includes(c));
        if (!cols.length) continue;

        const updateCols = cols.filter((c) => c !== tbl.pk);
        const updateSet = updateCols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(", ");
        const chunkSize = 150;
        for (let i = 0; i < rows.length; i += chunkSize) {
          const chunk = rows.slice(i, i + chunkSize);
          const values = [];
          const placeholders = chunk.map((row, rIdx) => {
            const rowPh = cols.map((col, cIdx) => {
              values.push(row[col] === undefined ? null : row[col]);
              return `$${rIdx * cols.length + cIdx + 1}`;
            });
            return `(${rowPh.join(", ")})`;
          });
          await client.query("SAVEPOINT sp_resync_chunk");
          try {
            await client.query(
              `INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES ${placeholders.join(", ")} ON CONFLICT ("${tbl.pk}") DO UPDATE SET ${updateSet}`,
              values
            );
            await client.query("RELEASE SAVEPOINT sp_resync_chunk");
          } catch {
            await client.query("ROLLBACK TO SAVEPOINT sp_resync_chunk").catch(() => {});
            for (const row of chunk) {
              await upsertSingleStandbyRow(client, { name, pk: tbl.pk }, cols, row);
            }
          }
        }
        if (tbl.seqCol) {
          await client
            .query(
              `SELECT setval(pg_get_serial_sequence($1, $2), COALESCE((SELECT MAX("${tbl.seqCol}") FROM "${name}"), 1), EXISTS(SELECT 1 FROM "${name}"))`,
              [name, tbl.seqCol]
            )
            .catch(() => {});
        }
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    }
  } finally {
    try { if (client) client.release(); } catch {}
    await pool.end().catch(() => {});
  }
}

async function syncNeonStandby(backupUrl, snapshot) {  const backupPool = buildPgPool(backupUrl);
  const client = await backupPool.connect();
  try {
    for (const sql of ENSURE_SCHEMA_STATEMENTS) {
      try {
        await client.query(sql);
      } catch {}
    }

    await client.query("BEGIN");

    for (const tbl of TABLES_IN_ORDER) {
      const rows = snapshot.tables[tbl.name] || [];
      if (rows.length === 0) continue;

      const targetCols = await getTableColumns(client, tbl.name);
      const sourceCols = Object.keys(rows[0]);
      const cols = sourceCols.filter((c) => targetCols.includes(c));
      if (cols.length === 0) continue;

      const updateCols = cols.filter((c) => c !== tbl.pk);
      const updateSet = updateCols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(", ");

      const chunkSize = 150;
      for (let i = 0; i < rows.length; i += chunkSize) {
        const chunk = rows.slice(i, i + chunkSize);
        const values = [];
        const placeholders = chunk.map((row, rIdx) => {
          const rowPh = cols.map((col, cIdx) => {
            values.push(row[col] === undefined ? null : row[col]);
            return `$${rIdx * cols.length + cIdx + 1}`;
          });
          return `(${rowPh.join(", ")})`;
        });

        await client.query("SAVEPOINT sp_standby_chunk");
        try {
          await client.query(
            `INSERT INTO "${tbl.name}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES ${placeholders.join(", ")} ON CONFLICT ("${tbl.pk}") DO UPDATE SET ${updateSet}`,
            values
          );
          await client.query("RELEASE SAVEPOINT sp_standby_chunk");
        } catch {
          await client.query("ROLLBACK TO SAVEPOINT sp_standby_chunk").catch(() => {});
          for (const row of chunk) {
            await upsertSingleStandbyRow(client, tbl, cols, row);
          }
        }
      }

      if (tbl.seqCol) {
        await client.query(
          `SELECT setval(pg_get_serial_sequence($1, $2), COALESCE((SELECT MAX("${tbl.seqCol}") FROM "${tbl.name}"), 1), EXISTS(SELECT 1 FROM "${tbl.name}"))`,
          [tbl.name, tbl.seqCol]
        );
      }
    }

    await client.query("COMMIT");
    console.log("  ✅ تم تحديث قاعدة Neon الاحتياطية الواقفة بالدمج الآمن (Safe Upsert) بنجاح.");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
    await backupPool.end();
  }
}

async function main() {
  const primaryUrl = process.env.DATABASE_URL?.trim();
  const backupUrl = process.env.DATABASE_BACKUP_URL?.trim();

  if (!primaryUrl) {
    throw new Error("DATABASE_URL (Supabase) مطلوب لأخذ النسخة الاحتياطية اليومية.");
  }

  const hasBackup = backupUrl && backupUrl !== primaryUrl;

  // [1] تصريف طابور الطوارئ أولاً — قبل سحب النسخة — كي يشمل الـ snapshot أي عمليات وصلت للأساسية
  let queueResult = null;
  if (hasBackup) {
    console.log("\n[1/6] تصريف عمليات الطوارئ المعلقة من Neon إلى Supabase بأمان (مع إعادة محاولات تلقائية)...");
    try {
      queueResult = await withRetry(() => reconcileFailoverQueueToPrimary({ backupUrl, primaryUrl }), { attempts: 3 });
      if (queueResult.skipped) {
        console.log(`  ℹ️ [Queue] عملية مزامنة عكسية جارية بالفعل من نسخة أخرى — المتبقي المعلق: ${Math.max(queueResult.remaining, 0)}`);
      } else {
        console.log(
          `  ✅ [Queue] تمت مزامنة ${queueResult.synced} عملية طوارئ إلى Supabase — المتبقي المعلق: ${Math.max(queueResult.remaining, 0)}`
        );
      }
    } catch (queueErr) {
      console.warn(`  ⚠️ [Queue] تعذر تصريف طابور الطوارئ الآن (سيُعاد تلقائياً): ${queueErr?.message || queueErr}`);
      await sendTelegramNotice(
        `⚠️ <b>تعذر تصريف طابور عمليات الطوارئ (_ha_sync_queue) اليوم</b>\nالسبب: <code>${String(queueErr?.message || queueErr).slice(0, 300)}</code>\n🔁 سيُعاد التصريف تلقائياً في الجولة القادمة أو عند فحص الصحة — العمليات محفوظة ولا تُفقد.`
      );
    }
  } else {
    console.log("\n[1/6] DATABASE_BACKUP_URL غير مضبوط — تخطي تصريف طابور الطوارئ.");
  }

  console.log("\n[2/6] سحب نسخة خفيفة (بدون صور) من Supabase...");
  const primaryPool = buildPgPool(primaryUrl);
  let snapshot;
  try {
    snapshot = await withRetry(() => extractLightSnapshotFromPrimary(primaryPool), { attempts: 3, baseDelayMs: 4000 });
  } finally {
    await primaryPool.end();
  }

  console.log("\n[3/6] ضغط النسخة وحفظها لرفعها إلى مستودع GitHub الخاص...");
  const outDir = path.resolve("backups");
  await fs.mkdir(outDir, { recursive: true, mode: 0o700 });

  const today = new Date().toISOString().slice(0, 10);
  const latestPath = path.join(outDir, "maestro-key-backup-latest.json.gz");
  const jsonBuffer = Buffer.from(JSON.stringify(snapshot), "utf8");
  const gzBuffer = await gzipAsync(jsonBuffer, { level: 9 });

  await fs.writeFile(latestPath, gzBuffer, { mode: 0o600 });
  console.log(`  ✓ حُفظت النسخة في ${path.relative(process.cwd(), latestPath)} (${(gzBuffer.length / 1024).toFixed(1)} KB)`);

  console.log("\n[4/6] إرسال النسخة الاحتياطية إلى تيليجرام...");
  await sendBackupToTelegram({
    buffer: gzBuffer,
    filename: `maestro-key-backup-${today}.json.gz`,
    snapshot,
  });

  if (hasBackup) {
    console.log("\n[5/6] مزامنة قاعدة Neon الاحتياطية الواقفة (دمج آمن بترتيب المفاتيح الخارجية — بدون حذف)...");
    let syncOk = false;
    try {
      await withRetry(() => syncNeonStandby(backupUrl, snapshot), { attempts: 2, baseDelayMs: 5000 });
      syncOk = true;

      // تعليم الطوابير: الكتابات المزدوجة الدائم أصبح محتواها في الـ snapshot؛
      // طابور الطوارئ يُعلَّم فقط إذا كان قد صُرِّف بالكامل إلى الأساسية.
      const canMarkSyncQueue = queueResult != null && queueResult.remaining === 0;
      const dualMarked = await markQueuesSyncedAfterSnapshot({ backupUrl, canMarkSyncQueue }).catch(() => 0);
      if (dualMarked > 0) console.log(`  🛡️ [Queue] تم تعليم ${dualMarked} عملية من الطابور الدائم كمُزامنة.`);
      if (canMarkSyncQueue) console.log(`  🛡️ [Queue] طابور الطوارئ صُرِّف بالكامل وتم تعليمه كمُزامن.`);
    } catch (neonErr) {
      const msg = neonErr?.message || String(neonErr);
      console.warn(`  ⚠️ تعذر تحديث قاعدة Neon الاحتياطية اليوم: ${msg}`);
      process.exitCode = 1;
      await sendTelegramNotice(
        `⚠️ <b>تنبيه المزامنة اليومية (Neon Standby)</b>\nتم حفظ نسخة Supabase وإرسالها لتيليجرام وGitHub، لكن تعذر تحديث قاعدة Neon الاحتياطية:\n<code>${msg.slice(0, 300)}</code>`
      );
    }

    if (syncOk) {
      console.log("\n[6/6] تحقق فعلي من تطابق المحتوى بين القاعدتين (checksum صف-بصف: أرصدة، مدفوعات، اشتراكات...)...");
      let verification = null;
      try {
        verification = await withRetry(() => verifySyncParity({ primaryUrl, backupUrl }), { attempts: 2, baseDelayMs: 3000 });

        if (!verification.matched) {
          const mismatched = verification.tables.filter((t) => !t.matched).map((t) => t.table);
          console.warn(`  ⚠️ [VERIFY] عدم تطابق في: ${mismatched.join(", ")} — إعادة مزامنة موجهة ثم تحقق نهائي...`);
          await resyncTablesFromSnapshot({ backupUrl, snapshot, tableNames: mismatched });
          verification = await verifySyncParity({ primaryUrl, backupUrl });
        }

        const mismatchedFinal = verification.tables.filter((t) => !t.matched);
        if (verification.matched) {
          console.log(`  ✅ [VERIFY] تطابق المحتوى مؤكد بين Supabase و Neon لجميع الجداول (${verification.tables.length} جدول).`);
        } else {
          console.warn(`  ❌ [VERIFY] فشل التحقق النهائي — جداول غير متطابقة:`);
          for (const t of mismatchedFinal) {
            console.warn(
              `     • ${t.table}: أساسي=${t.primaryRows} مقابل احتياطي=${t.backupRows} | مفقود-على-Neon=${t.missingIdsOnBackup.length} | مفقود-على-أساسي=${t.missingIdsOnPrimary.length}`
            );
          }
          process.exitCode = 1;
        }

        // ملخص تيليجرام للمزامنة والتحقق
        const critical = verification.tables.filter((t) =>
          ["users", "wallet_balances", "wallet_transactions", "payments", "rentals", "customers"].includes(t.table)
        );
        const critLine = critical
          .map((t) => `${t.table}: ${t.primaryRows}${t.matched ? "✓" : "✗"}`)
          .join(" | ");
        await sendTelegramNotice(
          [
            verification.matched
              ? `✅ <b>مزامنة Neon اليومية + تحقق المحتوى: نجاح</b>`
              : `⚠️ <b>مزامنة Neon اليومية اكتملت لكن التحقق وجد فروقات</b>`,
            `🧾 الجداول الحرجة: ${critLine || "—"}`,
            queueResult && !queueResult.skipped
              ? `🔄 طابور الطوارئ: تمت مزامنة ${queueResult.synced} عملية عكسياً — المتبقي: ${Math.max(queueResult.remaining, 0)}`
              : `🔄 طابور الطوارئ: لم يُصرف هذه الجولة`,
            verification.matched
              ? `🔍 تحقق صف-بصف (checksum): تطابق كامل لجميع الجداول (${verification.tables.length}).`
              : `🔍 تحقق صف-بصف: فروقات في ${mismatchedFinal.map((t) => t.table).join(", ") || "جداول غير معروفة"} — راجع سجل الجولة.`,
          ].join("\n")
        );
      } catch (verifyErr) {
        console.warn(`  ⚠️ [VERIFY] تعذر إكمال التحقق: ${verifyErr?.message || verifyErr}`);
      }
    }
  } else {
    console.log("\n[5/6 و 6/6] تخطي مزامنة Neon والتحقق (DATABASE_BACKUP_URL غير مضبوط).");
  }
}

main()
  .catch((err) => {
    console.error("\n❌ فشل سكربت النسخ الاحتياطي:", err?.message || err);
    process.exitCode = 1;
  })
  .finally(() => {
    // خروج صريح: كل العمل (نسخ، إرسال، مزامنة، تحقق) قد انتهى أو فشل قبل هذه النقطة
    setTimeout(() => process.exit(process.exitCode || 0), 500).unref?.();
  });
