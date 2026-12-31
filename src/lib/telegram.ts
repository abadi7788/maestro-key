import {RECEIPT_EVIDENCE_PREFIX,parseStoredEvidence,receiptCurrencyLabel,receiptOperationLabel} from "./receipt-validation";
import { db } from "@/db";
import { customers, paymentMethods, payments, platforms, rentals, settings } from "@/db/schema";
import { and, eq, inArray, like, or, lt, asc, isNull } from "drizzle-orm";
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
}): Promise<{ ok: boolean; messageId?: number; error?: string }> {
  const { token, archiveChatId } = await resolveTelegramArchiveConfig();
  if (!token || !archiveChatId) {
    return { ok: false, error: "TELEGRAM_BOT_TOKEN or TELEGRAM_ARCHIVE_CHAT_ID not configured" };
  }

  const form = new FormData();
  form.append("chat_id", archiveChatId);
  form.append("caption", opts.caption.slice(0, 1024));
  const blob = new Blob([new Uint8Array(opts.buffer)], { type: opts.mimeType || "image/jpeg" });
  form.append("photo", blob, opts.filename);

  const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({} as any));
  if (!res.ok || !json?.ok) {
    return { ok: false, error: json?.description || `HTTP ${res.status}` };
  }
  return { ok: true, messageId: json?.result?.message_id };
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

/**
 * عند اعتماد/تأكيد الطلب:
 * 1) جلب صورة السند من Supabase Storage (أو من Base64 القديم)
 * 2) إرسال الصورة مع تفاصيل الطلب إلى قناة تيليجرام للأرشفة
 * 3) حذف الصورة فوراً من Supabase Storage وتفريغها من قاعدة البيانات (tg://archived)
 *    مع الإبقاء على receipt_hash لمنع تكرار نفس السند مستقبلاً.
 */
export async function archivePaymentReceiptToTelegram(
  paymentId: number,
  confirmedBy?: string
): Promise<{ ok: boolean; archived: boolean; skipped?: boolean; error?: string }> {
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

  const sent = await sendPhotoToTelegramArchive({
    buffer: imgData.buffer,
    mimeType: imgData.mimeType,
    filename: `receipt-order-${rental?.id ?? pay.rentalId}-pay-${pay.id}.${ext}`,
    caption,
  });

  if (!sent.ok) {
    console.error(`[Telegram Archive] Failed to send receipt for payment #${pay.id}:`, sent.error);
    return { ok: false, archived: false, error: sent.error };
  }

  // Mark only after Telegram confirms receipt; keep a short storage-cleanup reference,
  // never the image. If cleanup fails, it can be retried without sending the photo again.
  const cleanupKey = "receipt_archive_cleanup_" + pay.id;
  await db.transaction(async tx => {
    if (fromStorage) {
      await tx.insert(settings).values({key:cleanupKey,value:ref,updatedAt:new Date()})
        .onConflictDoUpdate({target:settings.key,set:{value:ref,updatedAt:new Date()}}).returning({id:settings.id});
    }
    await tx.update(payments).set({receiptImageData:TELEGRAM_ARCHIVED_MARKER})
      .where(and(eq(payments.id,pay.id),eq(payments.receiptImageData,ref)));
  });
  if (fromStorage && await deleteReceiptFromStorage(ref)) {
    await db.delete(settings).where(eq(settings.key,cleanupKey));
  }
  return { ok: true, archived: true };
}

/** Retry only confirmed, older receipts in the existing archive channel. */
export async function retryConfirmedReceiptArchives(limit=5): Promise<number> {
  const config=await resolveTelegramArchiveConfig();
  if(!config.token||!config.archiveChatId)return 0;
  const cleanup=await db.select({key:settings.key,value:settings.value}).from(settings)
    .where(like(settings.key,"receipt_archive_cleanup_%")).limit(limit);
  for(const c of cleanup) {
    if(c.key.startsWith("receipt_archive_cleanup_")&&isStorageRef(c.value)&&await deleteReceiptFromStorage(c.value))await db.delete(settings).where(eq(settings.key,c.key));
  }
  const cutoff=new Date(Date.now()-60_000);
  const rows=await db.select({id:payments.id}).from(payments)
    .where(and(eq(payments.status,"CONFIRMED"),or(lt(payments.reviewedAt,cutoff),and(isNull(payments.reviewedAt),lt(payments.createdAt,cutoff))),
      or(like(payments.receiptImageData,"sb://%"),like(payments.receiptImageData,"data:image/%"))))
    .orderBy(asc(payments.id)).limit(limit);
  let archived=0;
  for(const p of rows) {
    try{const r=await archivePaymentReceiptToTelegram(p.id);if(r.archived)archived++;}
    catch{console.warn("[Telegram Archive] Will retry confirmed receipt",p.id);}
  }
  return archived;
}
