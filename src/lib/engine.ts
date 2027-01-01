import { db, getDbStatus } from "@/db";
import { accounts, profiles, rentals, customers, platforms, settings, whatsappLogs } from "@/db/schema";
import { and, eq, lt, lte, gte, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { refreshDueExpiry, createExpiryReadGate, PAGE_MAINTENANCE_MS, RECENT_PROFILE_CLAIM_MS } from "./expiry-job-policy";
import { EXPIRY_REMINDER_DAYS, EXPIRY_REMINDER_WINDOW_MS, EXPIRY_REMINDER_TEMPLATE, expiryReminderEligible, expiryReminderMessage } from "./expiry-reminder";

export async function getSetting(key: string, fallback = "") {
  const [row] = await db.select().from(settings).where(eq(settings.key, key)).limit(1);
  return row?.value ?? fallback;
}

// HA captures statements, not affected PKs, for UPDATE. A conditional UPDATE
// affecting zero primary rows must roll back instead of replaying on a lagging
// standby where the old predicate might still match.
const NO_REPAIR_CHANGE = new Error("no matching repair row");
type WriteTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
async function commitNonemptyWrite<T>(write: (tx: WriteTx) => Promise<T[]>): Promise<T[]> {
  try {
    return await db.transaction(async tx => {
      const rows = await write(tx);
      if (!rows.length) throw NO_REPAIR_CHANGE;
      return rows;
    });
  } catch (e) {
    if (e === NO_REPAIR_CHANGE) return [];
    throw e;
  }
}
function applyProfileRepair(patch: Partial<typeof profiles.$inferInsert>, predicate: SQL | undefined) {
  if (!predicate) throw new Error("missing repair predicate");
  return commitNonemptyWrite(tx => tx.update(profiles).set(patch).where(predicate).returning({ id: profiles.id }));
}

export async function refreshAccountStatus(accountId: number, query: Pick<typeof db, "select" | "update"> = db, guardConcurrentWrites = false) {
  const [acc] = await query.select().from(accounts).where(eq(accounts.id, accountId)).limit(1);
  if (!acc || acc.isDeleted) return;
  const target = guardConcurrentWrites ? and(eq(accounts.id, accountId), eq(accounts.updatedAt, acc.updatedAt), eq(accounts.isDeleted, false)) : eq(accounts.id, accountId);
  const writeStatus = async (status: string) => {
    const values = { status, updatedAt: new Date() };
    if (guardConcurrentWrites) {
      await commitNonemptyWrite(tx => tx.update(accounts).set(values).where(target).returning({ id: accounts.id }));
    } else {
      await query.update(accounts).set(values).where(target);
    }
  };
  // روابط الدعوة والأكواد: الحالة حسب مرات الاستخدام فقط (لا علاقة لها بالاشتراكات النشطة)
  if (acc.deliveryKind === "INVITE_LINK" || acc.deliveryKind === "LICENSE_KEY") {
    const exhausted = acc.maxUses != null && (acc.usedCount ?? 0) >= acc.maxUses;
    await writeStatus(exhausted ? "RENTED" : "AVAILABLE");
    return;
  }
  const activeRentals = await query.select({ id: rentals.id }).from(rentals)
    .where(and(eq(rentals.accountId, accountId), eq(rentals.status, "ACTIVE")));
  const endedRentals = await query.select({ id: rentals.id }).from(rentals)
    .where(and(eq(rentals.accountId, accountId), eq(rentals.status, "ENDED")));

  let status: string;
  if (acc.type === "FULL") {
    if (activeRentals.length) status = "RENTED";
    else if (endedRentals.length) status = "NEEDS_PASSWORD_CHANGE";
    else status = acc.status === "NEEDS_PASSWORD_CHANGE" ? "NEEDS_PASSWORD_CHANGE" : "AVAILABLE";
    // If ended rentals were closed by password-change action, caller sets AVAILABLE explicitly.
    if (!activeRentals.length && !endedRentals.length && acc.status !== "NEEDS_PASSWORD_CHANGE") status = "AVAILABLE";
  } else {
    // حساب بروفايلات: الحالة حسب عدد البروفايلات المتاحة فعلياً
    const freeCount = await query.select({ id: profiles.id }).from(profiles)
      .where(and(eq(profiles.accountId, accountId), eq(profiles.status, "AVAILABLE")));
    if (acc.status === "NEEDS_PASSWORD_CHANGE" && activeRentals.length === 0) status = "NEEDS_PASSWORD_CHANGE";
    else status = freeCount.length > 0 ? "AVAILABLE" : "RENTED";
  }
  await writeStatus(status);
}

/** Only write on a positive probe. A zero-row UPDATE also enters the HA
 * dual-write machinery, so the usual no-due path is now one read, no write. */
async function markExpiredRentals(now: Date): Promise<{ endedCount: number; success: boolean }> {
  const due = and(eq(rentals.status, "ACTIVE"), eq(rentals.isLifetime, false), lt(rentals.endDate, now), isNull(rentals.deletedAt));
  try {
    const endedCount = await refreshDueExpiry(
      async () => (await db.select({ id: rentals.id }).from(rentals).where(due).limit(1)).length > 0,
      async () => commitNonemptyWrite(tx => tx.update(rentals).set({ status: "ENDED", updatedAt: now })
        .where(due).returning({ id: rentals.id, accountId: rentals.accountId })),
      async accountId => refreshAccountStatus(accountId).catch(() => {}),
    );
    return { endedCount, success: true };
  } catch (e) {
    console.error("[daily-job] ended-mark section failed:", e instanceof Error ? e.message : e);
    return { endedCount: 0, success: false };
  }
}

async function notifyExpiry(endedCount: number, alertsSent: number) {
  if (!endedCount && !alertsSent) return;
  try {
    const { notifyAdmin } = await import("./notify");
    const parts: string[] = [];
    if (endedCount > 0) parts.push(`انتهى ${endedCount} اشتراك وتحتاج مراجعة/تغيير كلمة المرور`);
    if (alertsSent > 0) parts.push(`تم تجهيز ${alertsSent} تذكير انتهاء قبل ${EXPIRY_REMINDER_DAYS} أيام`);
    await notifyAdmin({
      title: endedCount > 0 ? "⏳ اشتراكات منتهية وتنبيهات جديدة" : "🔔 تنبيهات انتهاء قريبة",
      body: parts.join(" • "), kind: "EXPIRY", href: "/inbox",
    });
  } catch {}
}

const pageExpiry = createExpiryReadGate(async (nowMs: number) => {
  const result = await markExpiredRentals(new Date(nowMs));
  await notifyExpiry(result.endedCount, 0);
  return result;
});

/** Before page data is read: retain the existing one-minute warm throttle,
 * coalesce overlapping checks, and never run full inventory repair here. */
export async function runPageExpiryCheck() {
  const nowMs = Date.now();
  const result = await pageExpiry(nowMs);
  return { endedCount: result?.endedCount ?? 0, alertsSent: 0,
    orphanFreed: 0, reconciled: 0, ranAt: new Date(nowMs).toISOString(),
    ...(result ? {} : { throttled: true }) };
}

let lastPageMaintenanceAt = 0;
/** Best-effort fallback on administrator dashboard and inventory reads.
 * Manual/cron and sale preflight remain the existing synchronous safety net.
 * Background only uses guarded writes and skips freshly claimed profiles. */
export function schedulePageInventoryMaintenance(schedule: (task: () => Promise<void>) => void) {
  const now = Date.now();
  if (now - lastPageMaintenanceAt < PAGE_MAINTENANCE_MS) return;
  lastPageMaintenanceAt = now;
  try {
    schedule(async () => {
      try {
        // Avoid holding the global card/renewal lock during a read-triggered
        // repair. Guarded profile updates revalidate their current ownership.
        if (getDbStatus().mode !== "primary") return;
        await cleanupOrphanProfiles({ protectRecentClaims: true });
        if (getDbStatus().mode === "primary") await reconcileProfileOccupation({ protectRecentClaims: true });
      } catch {
        // A background repair failure is not a failure of the page or sale.
        // Retry on a later visit, no added interval/poll requests.
        lastPageMaintenanceAt = Date.now() - PAGE_MAINTENANCE_MS + 60_000;
      }
    });
  } catch { lastPageMaintenanceAt = 0; }
}

let lastDailySilentRunAt = 0;

/** Full manual/cron job and sale preflight. Keep expiry safety inline; throttle
 * only the expensive maintenance part on repetitive silent sales. */
export async function runDailyJob(opts: { sendAlerts?: boolean; force?: boolean } = {}) {
  const now = new Date();
  const sendAlerts = opts.sendAlerts !== false;
  const nowMs = now.getTime();
  const skipMaintenance = !sendAlerts && !opts.force && nowMs - lastDailySilentRunAt < 60_000;
  if (!sendAlerts && !skipMaintenance) lastDailySilentRunAt = nowMs;
  const { endedCount } = await markExpiredRentals(now);

  // B) Expiry warnings: within the shared 3-day window, not sent
  let alertsSent = 0;
  if (sendAlerts) {
    try {
      const soon = await db.select().from(rentals).where(
        and(eq(rentals.status, "ACTIVE"), eq(rentals.isLifetime, false), eq(rentals.whatsappAlertSent, false), isNull(rentals.deletedAt),
          gte(rentals.endDate, now), lte(rentals.endDate, new Date(nowMs + EXPIRY_REMINDER_WINDOW_MS)))
      );

      const dueSoon = soon.filter((r) => expiryReminderEligible(r, nowMs));

      if (dueSoon.length > 0) {
        const tpl = await getSetting("whatsapp_expiry_template", EXPIRY_REMINDER_TEMPLATE);
        const custIds = Array.from(new Set(dueSoon.map((r) => r.customerId)));
        const platIds = Array.from(new Set(dueSoon.map((r) => r.platformId)));
        const [custRows, platRows] = await Promise.all([
          db.select().from(customers).where(inArray(customers.id, custIds)),
          db.select().from(platforms).where(inArray(platforms.id, platIds)),
        ]);
        const custMap = new Map(custRows.map((c) => [c.id, c]));
        const platMap = new Map(platRows.map((p) => [p.id, p]));

        for (const r of dueSoon) {
          const cust = custMap.get(r.customerId);
          const plat = platMap.get(r.platformId);
          if (!cust) continue;
          const message = expiryReminderMessage(tpl, cust.name, plat?.name ?? "", r.endDate, nowMs);

          let status = "PREPARED";
          const token = process.env.WHATSAPP_TOKEN;
          const phoneId = process.env.WHATSAPP_PHONE_ID;
          if (token && phoneId) {
            try {
              let to = cust.phone.replace(/\D/g, "");
              if (to.length === 9 && to.startsWith("7")) to = "967" + to;
              const res = await fetch(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
                method: "POST",
                headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
                body: JSON.stringify({ messaging_product: "whatsapp", to, type: "text", text: { body: message } }),
              });
              status = res.ok ? "SENT" : "FAILED";
            } catch {
              status = "FAILED";
            }
          }
          if (status === "PREPARED") {
            // No WhatsApp API: the employee sends explicitly from the inbox.
            alertsSent++;
            continue;
          }
          await db.insert(whatsappLogs).values({ rentalId: r.id, customerId: cust.id, phone: cust.phone, message, kind: "EXPIRY_WARNING", status });
          if (status === "SENT") {
            await db.update(rentals).set({ whatsappAlertSent: true, whatsappAlertSentAt: now }).where(eq(rentals.id, r.id));
            alertsSent++;
          }
        }
      }
    } catch (e) {
      console.error("[daily-job] expiry-warnings section failed:", e instanceof Error ? e.message : e);
    }
  }
  // C) تنظيف البروفايلات اليتيمة (محجوزة بدون زبون) — يعيدها AVAILABLE دون حذف بيانات
  let orphanFreed = 0;
  if (!skipMaintenance) try {
    const res = await cleanupOrphanProfiles();
    orphanFreed = res.freed;
  } catch {}

  // D) مطابقة سريعة: أي بروفايل مرتبط باشتراك حامل يصبح محجوزاً فوراً ولا يُعرض كمقعد متاح (بدون حذف أي بيانات)
  let reconciled = 0;
  if (!skipMaintenance) try {
    const res = await reconcileProfileOccupation();
    reconciled = res.occupied + res.cleared;
  } catch {}

  await notifyExpiry(endedCount, alertsSent);

  return { endedCount, alertsSent, orphanFreed, reconciled, ranAt: now.toISOString(), ...(skipMaintenance ? { throttled: true } : {}) };
}

export async function accountOccupancy(accountId: number) {
  const profs = await db.select().from(profiles).where(eq(profiles.accountId, accountId)).orderBy(profiles.profileNo);
  const active = await db.select({ id: rentals.id }).from(rentals)
    .where(and(eq(rentals.accountId, accountId), inArray(rentals.status, ["ACTIVE", "ENDED"])));
  return { profiles: profs, used: profs.filter((p) => p.isOccupied).length, activeOrEnded: active.length };
}

/**
 * تنظيف البروفايلات اليتيمة (محجوزة بدون زبون):
 * بروفايل يظهر محجوزاً (isOccupied=true أو status=SOLD) لكن لا يوجد اشتراك
 * نشط/منتهٍ يربطه (rentals.profileId) ولا اشتراك نشط يشير إليه عبر currentRentalId.
 * يُعيده إلى AVAILABLE فقط — لا يحذف أي بيانات، ولا يمس البروفايلات المرتبطة باشتراكات حقيقية.
 * آمن للتشغيل التلقائي في runDailyJob وللتشغيل اليدوي من لوحة التحكم.
 */
type MaintenanceOptions = { protectRecentClaims?: boolean };
function noHeldRental() {
  // Keep ACTIVE, ENDED, COMPLETED and archived held records exactly as before.
  return sql`NOT EXISTS (SELECT 1 FROM rentals h WHERE h.status IN ('ACTIVE','ENDED','COMPLETED') AND (h.profile_id=${profiles.id} OR h.id=${profiles.currentRentalId}))`;
}
function olderClaim(opts: MaintenanceOptions, now: Date) {
  return opts.protectRecentClaims ? or(isNull(profiles.soldAt), lt(profiles.soldAt, new Date(now.getTime() - RECENT_PROFILE_CLAIM_MS))) : undefined;
}
function unchangedProfile(p: { id: number; currentRentalId: number | null; isOccupied: boolean; status: string; soldAt: Date | null }) {
  return and(eq(profiles.id,p.id),eq(profiles.status,p.status),eq(profiles.isOccupied,p.isOccupied),
    p.currentRentalId == null ? isNull(profiles.currentRentalId) : eq(profiles.currentRentalId,p.currentRentalId),
    p.soldAt == null ? isNull(profiles.soldAt) : eq(profiles.soldAt,p.soldAt));
}

export async function cleanupOrphanProfiles(opts: MaintenanceOptions = {}): Promise<{ freed: number; freedIds: number[] }> {
  try {
    const claimAge = olderClaim(opts, new Date());
    // Replace duplicate occupied scans and linked-ID materialization with one
    // guarded read. Recheck linkage/current reservation in each actual update.
    const orphans = await db.select({
      id: profiles.id, accountId: profiles.accountId, currentRentalId: profiles.currentRentalId,
      status: profiles.status, isOccupied: profiles.isOccupied, soldAt: profiles.soldAt,
    }).from(profiles).where(and(or(eq(profiles.status,"SOLD"),eq(profiles.isOccupied,true)),noHeldRental(),claimAge));
    const freedIds: number[] = [];
    const accountIds = new Set<number>();
    for (const p of orphans) {
      const freed = await applyProfileRepair({
        isOccupied:false,currentRentalId:null,status:"AVAILABLE",soldAt:null,soldBy:null,
      },and(unchangedProfile(p),noHeldRental(),claimAge));
      if (freed.length) { freedIds.push(p.id); accountIds.add(p.accountId); }
    }
    await Promise.all([...accountIds].map(id=>refreshAccountStatus(id,db,Boolean(opts.protectRecentClaims)).catch(()=>{})));
    return { freed: freedIds.length, freedIds };
  } catch (e) {
    console.error("[cleanup-orphan-profiles] failed:", e instanceof Error ? e.message : e);
    return { freed: 0, freedIds: [] };
  }
}

/**
 * مطابقة سريعة بين الاشتراكات والبروفايلات (الاتجاه العكسي لتنظيف اليتيم):
 * 1) أي بروفايل مرتبط باشتراك نشط/منتهٍ/مكتمل (عبر rentals.profileId أو profiles.currentRentalId)
 *    يُجعل محجوزاً فوراً مع تخزين اسم العميل وتاريخ الانتهاء على صف البروفايل —
 *    لا يُعرض أبداً كمقعد متاح ولا يمكن حجزه مجدداً.
 * 2) أي بروفايل متاح فعلياً يحمل بقايا تخصيص قديمة (اسم/تاريخ/ربط) تُصفَّر.
 * لا يحذف أي بيانات — تحديثات فقط، وينطبق على قاعدتي Supabase وNeon عبر نفس db.
 */
export async function reconcileProfileOccupation(opts: MaintenanceOptions = {}): Promise<{ occupied: number; cleared: number }> {
  try {
    const HELD_STATUSES = ["ACTIVE", "ENDED", "COMPLETED"];
    let occupied = 0;
    let cleared = 0;
    const claimAge=olderClaim(opts,new Date());

    // (1) الاشتراكات الحاملة لبروفايلات → تشغيل صفوفها
    const held = await db.select({
      id: rentals.id,
      profileId: rentals.profileId,
      endDate: rentals.endDate,
      customerName: customers.name,
    }).from(rentals)
      .innerJoin(customers, eq(rentals.customerId, customers.id))
      .where(and(inArray(rentals.status, HELD_STATUSES), isNotNull(rentals.profileId)));

    const byProfile = new Map<number, { id: number; endDate: Date; customerName: string }>();
    for (const h of held) {
      if (h.profileId != null) byProfile.set(h.profileId, { id: h.id, endDate: h.endDate, customerName: h.customerName });
    }

    // + الاتجاه الآخر: بروفايل يشير إلى اشتراك حامل عبر currentRentalId
    const heldIds = held.map((h) => h.id);
    if (heldIds.length > 0) {
      const heldById = new Map(held.map((h) => [h.id, h] as const));
      const pointed = await db.select({ id: profiles.id, currentRentalId: profiles.currentRentalId })
        .from(profiles).where(inArray(profiles.currentRentalId, heldIds));
      for (const p of pointed) {
        const h = p.currentRentalId != null ? heldById.get(p.currentRentalId) : undefined;
        if (h) byProfile.set(p.id, { id: h.id, endDate: h.endDate, customerName: h.customerName });
      }
    }

    const pids = Array.from(byProfile.keys());
    if (pids.length > 0) {
      const rows = await db.select({
        id: profiles.id, currentRentalId: profiles.currentRentalId, isOccupied: profiles.isOccupied,
        status: profiles.status, soldAt: profiles.soldAt, customerName: profiles.customerName, endDate: profiles.endDate,
      }).from(profiles).where(and(inArray(profiles.id, pids),claimAge));
      for (const p of rows) {
        const h = byProfile.get(p.id);
        if (!h) continue;
        const endOk = p.endDate != null && new Date(p.endDate).getTime() === new Date(h.endDate).getTime();
        const needs = !p.isOccupied || p.status !== "SOLD" || p.currentRentalId !== h.id || p.customerName !== h.customerName || !endOk;
        if (needs) {
          const stillHeld = sql`EXISTS(SELECT 1 FROM rentals h JOIN customers c ON c.id=h.customer_id
            WHERE h.id=${h.id} AND h.status IN ('ACTIVE','ENDED','COMPLETED') AND (h.profile_id=${profiles.id} OR h.id=${profiles.currentRentalId})
            AND h.end_date=${h.endDate} AND c.name=${h.customerName})`;
          const changed=await applyProfileRepair({
            isOccupied: true, status: "SOLD", currentRentalId: h.id,
            customerName: h.customerName, endDate: h.endDate,
          },and(unchangedProfile(p),stillHeld,claimAge));
          occupied+=changed.length;
        }
      }
    }

    // (2) بروفايلات متاحة فعلياً مع بقايا تخصيص قديمة → تصفية (بدون حذف أي بيانات)
    const stale = await db.select({
      id: profiles.id, currentRentalId: profiles.currentRentalId,
      status: profiles.status,isOccupied:profiles.isOccupied,soldAt:profiles.soldAt,
      customerName: profiles.customerName, endDate: profiles.endDate,
    }).from(profiles)
      .where(and(
        eq(profiles.isOccupied, false),
        eq(profiles.status, "AVAILABLE"),
        or(isNotNull(profiles.customerName), isNotNull(profiles.endDate), isNotNull(profiles.currentRentalId)),
        noHeldRental(),claimAge,
      ))
      .limit(1000);
    for (const p of stale) {
      const changed=await applyProfileRepair({ currentRentalId: null, customerName: null, endDate: null },
        and(unchangedProfile(p),noHeldRental(),claimAge));
      cleared+=changed.length;
    }

    if (occupied > 0 || cleared > 0) console.log(`[reconcile-profiles] occupied=${occupied} cleared=${cleared}`);
    return { occupied, cleared };
  } catch (e) {
    console.error("[reconcile-profiles] failed:", e instanceof Error ? e.message : e);
    return { occupied: 0, cleared: 0 };
  }
}
