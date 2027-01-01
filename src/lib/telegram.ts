import {RECEIPT_EVIDENCE_PREFIX,parseStoredEvidence,receiptCurrencyLabel,receiptOperationLabel} from "./receipt-validation";
import { db, getDbStatus, getRawPools } from "@/db";
import { randomUUID } from "node:crypto";
import { prepareCapturedWrite, scheduleDualWriteToBackup, type CapturedWrite } from "./db-ha";
import type { QueryResult } from "pg";
import { RECEIPT_ARCHIVE_ATTEMPT_PREFIX, parseArchiveAttempt, canClaimArchiveAttempt, classifyTelegramPhotoResponse, runReceiptArchiveAttempt, type ArchiveAttempt, type TelegramSend } from "./receipt-archive-attempt";
import { customers, paymentMethods, payments, platforms, rentals, settings } from "@/db/schema";
import { and, eq, inArray, like, or, lt, asc, isNull, sql } from "drizzle-orm";
import {
  deleteReceiptFromStorage,
  downloadReceiptFromStorage,
  isStorageRef,
  parseDataUrlImage,
} from "./supabase-storage";

export const TELEGRAM_ARCHIVED_MARKER = "tg://archived";

const globalForTg = globalThis as typeof globalThis & {
  __maestroTgCfgCache?: { token: string; archiveChatId: string; cachedAt: number };
  __maestroHaAlertCooldowns?: Map<string, number>;
};

const HA_ALERT_COOLDOWN_MS = 15 * 60 * 1000; // 15 دقيقة

export type HaAlertEventKey =
  | "PRIMARY_FAILOVER"
  | "PRIMARY_DOWN_NO_BACKUP"
  | "PRIMARY_RECOVERED"
  | "BACKUP_FAILURE"
  | "SYNC_ERROR"
  | "SYNC_RECOVERED";

function getTelegramConfig() {
  const token = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const archiveChatId = (process.env.TELEGRAM_ARCHIVE_CHAT_ID || "").trim();
  const adminChatId = (process.env.TELEGRAM_ADMIN_CHAT_ID || "").trim();
  return { token, archiveChatId, adminChatId };
}

export async function resolveTelegramArchiveConfig(): Promise<{ token: string; archiveChatId: string }> {
  const envCfg = getTelegramConfig();
  if (envCfg.token && envCfg.archiveChatId) {
    globalForTg.__maestroTgCfgCache = { ...envCfg, cachedAt: Date.now() };
    return { token: envCfg.token, archiveChatId: envCfg.archiveChatId };
  }

  // استخدام الكاش الفوري إن وُجد (مفيد في حالات الطوارئ عند انقطاع القاعدة)
  const cached = globalForTg.__maestroTgCfgCache;
  if (cached && Date.now() - cached.cachedAt < 10 * 60 * 1000 && cached.token && cached.archiveChatId) {
    return { token: envCfg.token || cached.token, archiveChatId: envCfg.archiveChatId || cached.archiveChatId };
  }

  try {
    const rows = await db
      .select({ key: settings.key, value: settings.value })
      .from(settings)
      .where(inArray(settings.key, ["telegram_bot_token", "telegram_archive_chat_id"]));
    const map = new Map(rows.map((r) => [r.key, r.value.trim()]));
    const resolved = {
      token: envCfg.token || map.get("telegram_bot_token") || cached?.token || "",
      archiveChatId: envCfg.archiveChatId || map.get("telegram_archive_chat_id") || cached?.archiveChatId || "",
    };
    if (resolved.token && resolved.archiveChatId) {
      globalForTg.__maestroTgCfgCache = { ...resolved, cachedAt: Date.now() };
    }
    return resolved;
  } catch {
    return {
      token: envCfg.token || cached?.token || "",
      archiveChatId: envCfg.archiveChatId || cached?.archiveChatId || "",
    };
  }
}

export async function sendHaEmergencyTelegramAlert(
  eventKey: HaAlertEventKey,
  title: string,
  lines: string[] = []
): Promise<{ sent: boolean; throttled?: boolean; error?: string }> {
  if (!globalForTg.__maestroHaAlertCooldowns) {
    globalForTg.__maestroHaAlertCooldowns = new Map<string, number>();
  }

  const now = Date.now();
  const lastSent = globalForTg.__maestroHaAlertCooldowns.get(eventKey) || 0;
  if (now - lastSent < HA_ALERT_COOLDOWN_MS) {
    return { sent: false, throttled: true };
  }

  // تسجيل الوقت مبكراً لمنع إرسال تنبيهات متوازية مكررة خلال نفس اللحظة
  globalForTg.__maestroHaAlertCooldowns.set(eventKey, now);

  try {
    const { token, archiveChatId } = await resolveTelegramArchiveConfig();
    if (!token || !archiveChatId) {
      globalForTg.__maestroHaAlertCooldowns.delete(eventKey);
      return { sent: false, error: "Telegram archive bot/channel not configured" };
    }

    const timeAden = new Date().toLocaleString("en-GB", { timeZone: "Asia/Aden", hour12: false });
    const text = [
      title,
      `━━━━━━━━━━━━━━━━━━`,
      ...lines.filter(Boolean),
      `🕒 الوقت (عدن): ${timeAden}`,
    ]
      .join("\n")
      .slice(0, 4000);

    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: archiveChatId, text }),
      signal: AbortSignal.timeout(10000),
    });
    const json = await res.json().catch(() => ({} as any));
    if (!res.ok || !json?.ok) {
      globalForTg.__maestroHaAlertCooldowns.delete(eventKey);
      return { sent: false, error: json?.description || `HTTP ${res.status}` };
    }
    return { sent: true };
  } catch (e: any) {
    globalForTg.__maestroHaAlertCooldowns.delete(eventKey);
    return { sent: false, error: e?.message || "Network error" };
  }
}

export function isTelegramArchiveConfigured(): boolean {
  const { token, archiveChatId } = getTelegramConfig();
  return Boolean(token && archiveChatId);
}

export async function sendPhotoToTelegramArchive(opts: {
  buffer: Buffer;
  mimeType: string;
  filename: string;
  caption: string;
}): Promise<{ ok: boolean; messageId?: number; error?: string; outcome: TelegramSend }> {
  const { token, archiveChatId } = await resolveTelegramArchiveConfig();
  if (!token || !archiveChatId) {
    return { ok: false, error: "Telegram not configured", outcome: {kind:"retryable"} };
  }

  const form = new FormData();
  form.append("chat_id", archiveChatId);
  form.append("caption", opts.caption.slice(0, 1024));
  const blob = new Blob([new Uint8Array(opts.buffer)], { type: opts.mimeType || "image/jpeg" });
  form.append("photo", blob, opts.filename);

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(20000),
    });
    const outcome=classifyTelegramPhotoResponse(res.status,await res.json().catch(()=>null));
    return outcome.kind==="confirmed"
      ? {ok:true,messageId:outcome.messageId,outcome}
      : {ok:false,error:"Telegram photo delivery "+outcome.kind,outcome};
  }catch{
    return {ok:false,error:"Telegram photo delivery status unknown",outcome:{kind:"uncertain"}};
  }
}

export async function sendDocumentToTelegramArchive(opts: {
  buffer: Buffer;
  filename: string;
  caption?: string;
  mimeType?: string;
}): Promise<{ ok: boolean; messageId?: number; error?: string }> {
  const { token, archiveChatId } = await resolveTelegramArchiveConfig();
  if (!token || !archiveChatId) {
    return { ok: false, error: "TELEGRAM_BOT_TOKEN or TELEGRAM_ARCHIVE_CHAT_ID not configured" };
  }

  const form = new FormData();
  form.append("chat_id", archiveChatId);
  if (opts.caption) form.append("caption", opts.caption.slice(0, 1024));
  const blob = new Blob([new Uint8Array(opts.buffer)], { type: opts.mimeType || "application/gzip" });
  form.append("document", blob, opts.filename);

  const res = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(30000),
  });
  const json = await res.json().catch(() => ({} as any));
  if (!res.ok || !json?.ok) {
    return { ok: false, error: json?.description || `HTTP ${res.status}` };
  }
  return { ok: true, messageId: json?.result?.message_id };
}

export async function sendAdminTelegramMessage(text: string): Promise<boolean> {
  const { token, adminChatId } = getTelegramConfig();
  if (!token || !adminChatId) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: adminChatId, text }),
      signal: AbortSignal.timeout(10000),
    });
    const json = await res.json().catch(() => ({} as any));
    return Boolean(res.ok && json?.ok);
  } catch {
    return false;
  }
}

// Reuse the established HA write-capture machinery, but never route these
// claim/acknowledgement writes through a failover connection. An archive cannot
// be safely dispatched from a standby snapshot or emergency write queue.
async function primaryArchiveTx<T>(fn:(query:(statement:string,params:unknown[])=>Promise<QueryResult>)=>Promise<T>):Promise<T>{
  const pool=getRawPools().primaryPool;
  if(!pool||getDbStatus().mode!=="primary")throw Error("Receipt archive primary unavailable");
  const client=await pool.connect();
  const writes:CapturedWrite[]=[];
  try{
    await client.query("BEGIN");
    const result=await fn(async(statement,params)=>{
      const res=await client.query(statement,params);
      // A conditional claim/finish that changed no row must not replay against
      // a possibly older standby value.
      const captured=(res.rowCount??0)>0?prepareCapturedWrite(statement,params,res):null;
      if(captured)writes.push(captured);
      return res;
    });
    await client.query("COMMIT");
    if(writes.length)scheduleDualWriteToBackup(writes);
    return result;
  }catch(e){
    await client.query("ROLLBACK").catch(()=>{});
    throw e;
  }finally{client.release();}
}
// Primary proof is necessary because the HA wrapper can temporarily route to Neon.
// A backup-only claim can never authorize an irreversible Telegram send.
async function primaryAttempt(key:string):Promise<ArchiveAttempt|null>{
  const pool=getRawPools().primaryPool;
  if(!pool||getDbStatus().mode!=="primary")throw Error("Receipt archive primary unavailable");
  const result=await pool.query("SELECT value FROM settings WHERE key=$1",[key]);
  return parseArchiveAttempt(result.rows[0]?.value);
}
async function primaryMarkerMatches(id:number,key:string,token:string,state:"sending"|"cleanup"|"archived",ref?:string){
  const pool=getRawPools().primaryPool;
  if(!pool||getDbStatus().mode!=="primary")return false;
  try{
    const result=await pool.query("SELECT s.value,p.status,p.receipt_image_data FROM settings s JOIN payments p ON p.id=$2 WHERE s.key=$1",[key,id]);
    const row=result.rows[0],attempt=parseArchiveAttempt(row?.value);
    return Boolean(attempt?.token===token&&attempt.state===state&&row?.status==="CONFIRMED"&&
      row.receipt_image_data===(state==="sending"?ref:TELEGRAM_ARCHIVED_MARKER));
  }catch{return false;}
}
export async function receiptArchiveReviewRequired(paymentId:number):Promise<boolean>{
  const [row]=await db.select({value:settings.value,updatedAt:settings.updatedAt}).from(settings)
    .where(eq(settings.key,RECEIPT_ARCHIVE_ATTEMPT_PREFIX+paymentId)).limit(1);
  const state=parseArchiveAttempt(row?.value);
  return state?.state==="uncertain" || (state?.state==="sending" && (!row?.updatedAt || Date.now()-new Date(row.updatedAt).getTime()>120_000));
}
async function cleanupArchiveAttempt(paymentId:number,key:string,attempt:Extract<ArchiveAttempt,{state:"cleanup"}>){
  if(key!==RECEIPT_ARCHIVE_ATTEMPT_PREFIX+paymentId||JSON.stringify(await primaryAttempt(key))!==JSON.stringify(attempt))return;
  const pool=getRawPools().primaryPool;
  if(!pool)return;
  const used=await pool.query("SELECT 1 FROM payments WHERE receipt_image_data=$1 LIMIT 1",[attempt.ref]);
  if(used.rows.length)return;
  // The Telegram message ID and archived payment marker are durable; 404 is a
  // safe cleanup success. Keep a compact completed record, never delete a marker.
  if(await deleteReceiptFromStorage(attempt.ref)){
    const completed:ArchiveAttempt={state:"archived",token:attempt.token,messageId:attempt.messageId};
    await primaryArchiveTx(query=>query("UPDATE settings SET value=$1,updated_at=$2 WHERE key=$3 AND value=$4",[JSON.stringify(completed),new Date(),key,JSON.stringify(attempt)]));
  }
}

/** Archive in a bounded background callback. No long-held smart-card lock during Telegram I/O. */
export async function archivePaymentReceiptToTelegram(
  paymentId: number,
  confirmedBy?: string
): Promise<{ ok: boolean; archived: boolean; skipped?: boolean; error?: string }> {
  if(getDbStatus().mode!=="primary")return {ok:false,archived:false,skipped:true,error:"Primary archive unavailable"};
  const attemptKey=RECEIPT_ARCHIVE_ATTEMPT_PREFIX+paymentId;
  try{
    if(!canClaimArchiveAttempt(await primaryAttempt(attemptKey))) return {ok:true,archived:false,skipped:true};
  }catch{return {ok:false,archived:false,skipped:true,error:"Primary archive unavailable"};}
  const [pay] = await db.select().from(payments).where(eq(payments.id, paymentId)).limit(1);
  if (!pay) return { ok: false, archived: false, skipped: true, error: "Payment not found" };

  if(pay.status!=="CONFIRMED")return {ok:false,archived:false,skipped:true,error:"Payment not confirmed"};
  const ref = pay.receiptImageData;
  if (!ref || ref === TELEGRAM_ARCHIVED_MARKER) {
    return { ok: true, archived: false, skipped: true };
  }

  // Archive channel may live in the system settings, not necessarily in environment variables.
  const config = await resolveTelegramArchiveConfig();
  if (!config.token || !config.archiveChatId) {
    return { ok: false, archived: false, skipped: true, error: "Telegram not configured" };
  }

  let imgData: { buffer: Buffer; mimeType: string } | null = null;
  const fromStorage = isStorageRef(ref);
  if (fromStorage) {
    const dl = await downloadReceiptFromStorage(ref);
    if (dl) imgData = { buffer: dl.buffer, mimeType: dl.mimeType };
  } else {
    const parsed = parseDataUrlImage(ref);
    if (parsed) imgData = { buffer: parsed.buffer, mimeType: parsed.mimeType };
  }

  if (!imgData) {
    return { ok: false, archived: false, error: "Receipt image data missing or unreadable" };
  }

  const [rental] = await db.select().from(rentals).where(eq(rentals.id, pay.rentalId)).limit(1);
  const [cust] = rental
    ? await db.select().from(customers).where(eq(customers.id, rental.customerId)).limit(1)
    : [];
  const [plat] = rental
    ? await db.select().from(platforms).where(eq(platforms.id, rental.platformId)).limit(1)
    : [];
  const [bank] = pay.paymentMethodId
    ? await db.select().from(paymentMethods).where(eq(paymentMethods.id, pay.paymentMethodId)).limit(1)
    : [];

  const [evidenceRow]=await db.select({value:settings.value}).from(settings).where(eq(settings.key,RECEIPT_EVIDENCE_PREFIX+pay.id)).limit(1);
  const evidence=evidenceRow?parseStoredEvidence(evidenceRow.value):null;
  const ext = imgData.mimeType === "image/png" ? "png" : imgData.mimeType === "image/webp" ? "webp" : "jpg";
  const dateStr = new Date().toLocaleString("en-GB", { timeZone: "Asia/Aden", hour12: false });

  const caption = [
    `🧾 أرشفة سند دفع معتمد`,
    `━━━━━━━━━━━━━━━━━━`,
    `📌 رقم الطلب: #${rental?.id ?? pay.rentalId} (سند #${pay.id})`,
    `👤 العميل: ${cust?.name || "غير محدد"}`,
    `📱 الواتساب: ${cust?.phone || "—"}`,
    `🎬 المنصة: ${plat?.name || "—"}`,
    `💰 سعر الاشتراك: ${Number(pay.amount || 0).toLocaleString("en-US")} ر.ي`,
    evidence?.gross!=null?`🧾 مبلغ السند: ${evidence.gross.toLocaleString("en-US")} ${receiptCurrencyLabel(evidence.currency)}`:null,
    evidence?.net!=null?`الصافي: ${evidence.net.toLocaleString("en-US")} ر.ي • العمولة: ${evidence.fee} ر.ي`:null,
    evidence&&evidence.operation!=="UNKNOWN"?`نوع العملية: ${receiptOperationLabel(evidence.operation)}`:null,
    `🏦 البنك: ${bank?.name || "—"}`,
    `🔢 رقم العملية: ${pay.transactionRef || "—"}`,
    confirmedBy ? `✅ اعتمد بواسطة: ${confirmedBy}` : null,
    `🕒 وقت الأرشفة: ${dateStr}`,
  ]
    .filter(Boolean)
    .join("\n");

  const image=imgData;
  const token=randomUUID();
  const sending:ArchiveAttempt={state:"sending",token};
  let cleanup:Extract<ArchiveAttempt,{state:"cleanup"}>|null=null;
  const result=await runReceiptArchiveAttempt({
    claim:async()=>{
      try{
        const claimed=await primaryArchiveTx(async query=>{
          const current=(await query("SELECT status,receipt_image_data FROM payments WHERE id=$1 FOR UPDATE",[pay.id])).rows[0];
          if(current?.status!=="CONFIRMED"||current.receipt_image_data!==ref)return false;
          const prior=(await query("SELECT value FROM settings WHERE key=$1",[attemptKey])).rows[0];
          if(!canClaimArchiveAttempt(parseArchiveAttempt(prior?.value)))return false;
          const updatedAt=new Date();
          const changed=prior
            ? await query("UPDATE settings SET value=$1,updated_at=$2 WHERE key=$3 AND value=$4 RETURNING id",[JSON.stringify(sending),updatedAt,attemptKey,prior.value])
            : await query("INSERT INTO settings (key,value,updated_at) VALUES ($1,$2,$3) ON CONFLICT (key) DO NOTHING RETURNING id",[attemptKey,JSON.stringify(sending),updatedAt]);
          return changed.rows.length===1;
        });
        return claimed&&await primaryMarkerMatches(pay.id,attemptKey,token,"sending",ref);
      }catch{return false;}
    },
    deliver:async()=>{
      return (await sendPhotoToTelegramArchive({
        buffer:image.buffer,mimeType:image.mimeType,
        filename:`receipt-order-${rental?.id??pay.rentalId}-pay-${pay.id}.${ext}`,
        caption,
      })).outcome;
    },
    finish:async(outcome)=>{
      const done:ArchiveAttempt=outcome.kind==="confirmed"
        ? fromStorage
          ? {state:"cleanup",token,messageId:outcome.messageId,ref}
          : {state:"archived",token,messageId:outcome.messageId}
        : {state:outcome.kind,token};
      try{
        const saved=await primaryArchiveTx(async query=>{
          const current=(await query("SELECT status,receipt_image_data FROM payments WHERE id=$1 FOR UPDATE",[pay.id])).rows[0];
          const prior=(await query("SELECT value FROM settings WHERE key=$1",[attemptKey])).rows[0];
          if(current?.status!=="CONFIRMED"||current.receipt_image_data!==ref||prior?.value!==JSON.stringify(sending))return false;
          if(outcome.kind==="confirmed"){
            const updated=await query("UPDATE payments SET receipt_image_data=$1 WHERE id=$2 AND receipt_image_data=$3 RETURNING id",[TELEGRAM_ARCHIVED_MARKER,pay.id,ref]);
            if(updated.rows.length!==1)throw Error("Receipt changed");
          }
          const updated=await query("UPDATE settings SET value=$1,updated_at=$2 WHERE key=$3 AND value=$4 RETURNING id",[JSON.stringify(done),new Date(),attemptKey,JSON.stringify(sending)]);
          if(updated.rows.length!==1)throw Error("Archive claim changed");
          return true;
        });
        if(!saved)return false;
        if(outcome.kind!=="confirmed")return (await primaryAttempt(attemptKey))?.state===done.state;
        if(!await primaryMarkerMatches(pay.id,attemptKey,token,fromStorage?"cleanup":"archived"))return false;
        if(done.state==="cleanup")cleanup=done;
        return true;
      }catch{return false;}
    },
    cleanup:async()=>{if(cleanup)await cleanupArchiveAttempt(pay.id,attemptKey,cleanup);},
  });
  if(result.uncertain)console.warn("[Telegram Archive] Receipt requires delivery verification",pay.id);
  return {ok:result.archived||Boolean(result.skipped),archived:result.archived,skipped:result.skipped,
    error:result.uncertain?"Telegram delivery requires manual verification":undefined};
}

/** Retry only confirmed, older receipts in the existing archive channel. */
export async function retryConfirmedReceiptArchives(limit=5): Promise<number> {
  if(getDbStatus().mode!=="primary")return 0;
  const config=await resolveTelegramArchiveConfig();
  if(!config.token||!config.archiveChatId)return 0;
  // One bounded cleanup batch, shared with old cleanup records; don't add a
  // new worker/polling loop or double the number of storage deletes per run.
  const cleanup=await db.select({key:settings.key,value:settings.value}).from(settings)
    .where(or(
      and(like(settings.key,"receipt_archive_cleanup_%"),like(settings.value,"sb://%")),
      and(like(settings.key,RECEIPT_ARCHIVE_ATTEMPT_PREFIX+"%"),like(settings.value,'{"state":"cleanup",%')),
    )).limit(limit);
  for(const c of cleanup) {
    if(c.key.startsWith(RECEIPT_ARCHIVE_ATTEMPT_PREFIX)){
      const id=Number(c.key.slice(RECEIPT_ARCHIVE_ATTEMPT_PREFIX.length));
      const state=parseArchiveAttempt(c.value);
      if(state?.state==="cleanup"&&Number.isSafeInteger(id)&&id>0)
        await cleanupArchiveAttempt(id,c.key,state).catch(()=>{});
      continue;
    }
    // A legacy cleanup marker was created only after Telegram accepted.
    // Verify the actual primary marker; retain it as "done" after cleanup
    // instead of deleting a row whose deletion may not replicate immediately.
    if(!c.key.startsWith("receipt_archive_cleanup_"))continue;
    const id=Number(c.key.slice("receipt_archive_cleanup_".length));
    const pool=getRawPools().primaryPool;
    if(!pool||!Number.isSafeInteger(id)||id<=0||!isStorageRef(c.value))continue;
    try{
      const proof=await pool.query("SELECT p.receipt_image_data,s.value FROM payments p JOIN settings s ON s.key=$2 WHERE p.id=$1",[id,c.key]);
      if(proof.rows[0]?.receipt_image_data!==TELEGRAM_ARCHIVED_MARKER||proof.rows[0]?.value!==c.value)continue;
      const used=await pool.query("SELECT 1 FROM payments WHERE receipt_image_data=$1 LIMIT 1",[c.value]);
      if(!used.rows.length&&await deleteReceiptFromStorage(c.value))
        await primaryArchiveTx(query=>query("UPDATE settings SET value=$1,updated_at=$2 WHERE key=$3 AND value=$4",["done",new Date(),c.key,c.value]));
    }catch{}
  }
  const cutoff=new Date(Date.now()-60_000);
  const rows=await db.select({id:payments.id}).from(payments)
    .where(and(eq(payments.status,"CONFIRMED"),or(lt(payments.reviewedAt,cutoff),and(isNull(payments.reviewedAt),lt(payments.createdAt,cutoff))),
      or(like(payments.receiptImageData,"sb://%"),like(payments.receiptImageData,"data:image/%")),
       sql`not exists (select 1 from ${settings} where ${settings.key} = ${RECEIPT_ARCHIVE_ATTEMPT_PREFIX} || ${payments.id}::text and ${settings.value} not like '{"state":"retryable",%')`))
    .orderBy(asc(payments.id)).limit(limit);
  let archived=0;
  for(const p of rows) {
    try{const r=await archivePaymentReceiptToTelegram(p.id);if(r.archived)archived++;}
    catch{console.warn("[Telegram Archive] Will retry confirmed receipt",p.id);}
  }
  return archived;
}
