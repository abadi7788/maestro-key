import { db } from "@/db";
import { accounts, profiles, rentals, customers, platforms, settings, whatsappLogs } from "@/db/schema";
import { and, eq, lt, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { renderTemplate, formatDate, addDays } from "./constants";

export async function getSetting(key: string, fallback = "") {
  const [row] = await db.select().from(settings).where(eq(settings.key, key)).limit(1);
  return row?.value ?? fallback;
}

export async function refreshAccountStatus(accountId: number, query: Pick<typeof db, "select" | "update"> = db) {
  const [acc] = await query.select().from(accounts).where(eq(accounts.id, accountId)).limit(1);
  if (!acc || acc.isDeleted) return;
  // روابط الدعوة والأكواد: الحالة حسب مرات الاستخدام فقط (لا علاقة لها بالاشتراكات النشطة)
  if (acc.deliveryKind === "INVITE_LINK" || acc.deliveryKind === "LICENSE_KEY") {
    const exhausted = acc.maxUses != null && (acc.usedCount ?? 0) >= acc.maxUses;
    await query.update(accounts).set({ status: exhausted ? "RENTED" : "AVAILABLE", updatedAt: new Date() }).where(eq(accounts.id, accountId));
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
  await query.update(accounts).set({ status, updatedAt: new Date() }).where(eq(accounts.id, accountId));
}

let lastDailySilentRunAt = 0;

/** Daily job: mark ended rentals, queue expiry warnings (2 days before). Runs on demand / throttled on page load. */
export async function runDailyJob(opts: { sendAlerts?: boolean; force?: boolean } = {}) {
  const now = new Date();
  const sendAlerts = opts.sendAlerts !== false;
  const nowMs = now.getTime();

  // تخطي الفحص الصامت المتكرر خلال 60 ثانية لتسريع التنقل بين الصفحات
  if (!sendAlerts && !opts.force && nowMs - lastDailySilentRunAt < 60_000) {
    return { endedCount: 0, alertsSent: 0, ranAt: now.toISOString(), throttled: true };
  }
  if (!sendAlerts) lastDailySilentRunAt = nowMs;

  // A) Ended rentals (استعلام واحد فقط بدلاً من حلقة تحديث صفاً بصف)
  let endedCount = 0;
  try {
    const ended = await db
      .update(rentals)
      .set({ status: "ENDED", updatedAt: now })
      .where(and(eq(rentals.status, "ACTIVE"), eq(rentals.isLifetime, false), lt(rentals.endDate, now), isNull(rentals.deletedAt)))
      .returning({ id: rentals.id, accountId: rentals.accountId });

    endedCount = ended.length;
    if (ended.length > 0) {
      const uniqueAccountIds = Array.from(
        new Set(ended.map((r) => r.accountId).filter((id): id is number => typeof id === "number" && id > 0))
      );
      await Promise.all(uniqueAccountIds.map((accId) => refreshAccountStatus(accId).catch(() => {})));
    }
  } catch (e) {
    console.error("[daily-job] ended-mark section failed:", e instanceof Error ? e.message : e);
  }

  // B) Expiry warnings: within next 2 days, not sent
  let alertsSent = 0;
  if (sendAlerts) {
    try {
      const windowEnd = addDays(now, 2);
      const [soon, tpl] = await Promise.all([
        db.select().from(rentals).where(
          and(eq(rentals.status, "ACTIVE"), eq(rentals.isLifetime, false), eq(rentals.whatsappAlertSent, false), isNull(rentals.deletedAt))
        ),
        getSetting("whatsapp_expiry_template", "مرحباً {{name}}، اشتراكك في {{platform}} ينتهي {{end_date}}."),
      ]);

      const dueSoon = soon.filter((r) => {
        const endMs = new Date(r.endDate).getTime();
        return endMs <= windowEnd.getTime() && endMs >= now.getTime();
      });

      if (dueSoon.length > 0) {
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
          const days = String(Math.max(0, Math.ceil((new Date(r.endDate).getTime() - now.getTime()) / 86400000)));
          const message = renderTemplate(tpl, { name: cust.name, platform: plat?.name ?? "", end_date: formatDate(r.endDate), days });

          let status = "SIMULATED";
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
          await db.insert(whatsappLogs).values({ rentalId: r.id, customerId: cust.id, phone: cust.phone, message, kind: "EXPIRY_WARNING", status });
          if (status !== "FAILED") {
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
  try {
    const res = await cleanupOrphanProfiles();
    orphanFreed = res.freed;
  } catch {}

  // D) مطابقة سريعة: أي بروفايل مرتبط باشتراك حامل يصبح محجوزاً فوراً ولا يُعرض كمقعد متاح (بدون حذف أي بيانات)
  let reconciled = 0;
  try {
    const res = await reconcileProfileOccupation();
    reconciled = res.occupied + res.cleared;
  } catch {}

  if (endedCount > 0 || alertsSent > 0) {
    try {
      const { notifyAdmin } = await import("./notify");
      const parts: string[] = [];
      if (endedCount > 0) parts.push(`انتهى ${endedCount} اشتراك وتحتاج مراجعة/تغيير كلمة المرور`);
      if (alertsSent > 0) parts.push(`تم تجهيز ${alertsSent} تذكير انتهاء قبل يومين`);
      await notifyAdmin({
        title: endedCount > 0 ? "⏳ اشتراكات منتهية وتنبيهات جديدة" : "🔔 تنبيهات انتهاء قريبة",
        body: parts.join(" • "),
        kind: "EXPIRY",
        href: "/inbox",
      });
    } catch {}
  }

  return { endedCount, alertsSent, orphanFreed, reconciled, ranAt: now.toISOString() };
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
export async function cleanupOrphanProfiles(): Promise<{ freed: number; freedIds: number[] }> {
  try {
    const occupied = await db.select({
      id: profiles.id,
      accountId: profiles.accountId,
      profileNo: profiles.profileNo,
      currentRentalId: profiles.currentRentalId,
    }).from(profiles).where(inArray(profiles.status, ["SOLD"]));

    // أيضاً البروفايلات ذات isOccupied=true لكن status غير SOLD (حالات قديمة غير متسقة)
    const occupiedFlag = await db.select({
      id: profiles.id,
      accountId: profiles.accountId,
      profileNo: profiles.profileNo,
      currentRentalId: profiles.currentRentalId,
    }).from(profiles).where(eq(profiles.isOccupied, true));

    const seen = new Map<number, { id: number; accountId: number; profileNo: number; currentRentalId: number | null }>();
    for (const p of [...occupied, ...occupiedFlag]) seen.set(p.id, p);
    if (seen.size === 0) return { freed: 0, freedIds: [] };

    const ids = Array.from(seen.keys());
    // الحالات التي يبقى فيها البروفايل محجوزاً legally (بما فيها اشتراكات مدى الحياة المكتملة)
    const HELD_STATUSES = ["ACTIVE", "ENDED", "COMPLETED"];
    // الاشتراكات التي تربط بروفايلاً فعلياً
    const linked = await db.select({ profileId: rentals.profileId, id: rentals.id })
      .from(rentals)
      .where(and(inArray(rentals.profileId, ids), inArray(rentals.status, HELD_STATUSES)));
    const linkedProfileIds = new Set(linked.map((r) => r.profileId).filter((v): v is number => typeof v === "number"));
    const linkedRentalIds = new Set(linked.map((r) => r.id));

    // الاشتراكات التي تشير إليها currentRentalId
    const currentIds = Array.from(new Set(Array.from(seen.values()).map((p) => p.currentRentalId).filter((v): v is number => typeof v === "number")));
    let activeCurrent = new Set<number>();
    if (currentIds.length) {
      const rows = await db.select({ id: rentals.id }).from(rentals)
        .where(and(inArray(rentals.id, currentIds), inArray(rentals.status, HELD_STATUSES)));
      activeCurrent = new Set(rows.map((r) => r.id));
    }

    const orphans = Array.from(seen.values()).filter((p) => {
      if (linkedProfileIds.has(p.id)) return false;
      if (p.currentRentalId != null && activeCurrent.has(p.currentRentalId)) return false;
      if (p.currentRentalId != null && linkedRentalIds.has(p.currentRentalId)) return false;
      return true;
    });

    if (orphans.length === 0) return { freed: 0, freedIds: [] };

    const freedIds: number[] = [];
    for (const p of orphans) {
      await db.update(profiles).set({
        isOccupied: false,
        currentRentalId: null,
        status: "AVAILABLE",
        soldAt: null,
        soldBy: null,
      }).where(eq(profiles.id, p.id));
      freedIds.push(p.id);
    }

    // تحديث حالة الحسابات المتأثرة
    const accountIds = Array.from(new Set(orphans.map((p) => p.accountId)));
    await Promise.all(accountIds.map((id) => refreshAccountStatus(id).catch(() => {})));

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
export async function reconcileProfileOccupation(): Promise<{ occupied: number; cleared: number }> {
  try {
    const HELD_STATUSES = ["ACTIVE", "ENDED", "COMPLETED"];
    let occupied = 0;
    let cleared = 0;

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
        status: profiles.status, customerName: profiles.customerName, endDate: profiles.endDate,
      }).from(profiles).where(inArray(profiles.id, pids));
      for (const p of rows) {
        const h = byProfile.get(p.id);
        if (!h) continue;
        const endOk = p.endDate != null && new Date(p.endDate).getTime() === new Date(h.endDate).getTime();
        const needs = !p.isOccupied || p.status !== "SOLD" || p.currentRentalId !== h.id || p.customerName !== h.customerName || !endOk;
        if (needs) {
          await db.update(profiles).set({
            isOccupied: true, status: "SOLD", currentRentalId: h.id,
            customerName: h.customerName, endDate: h.endDate,
          }).where(eq(profiles.id, p.id));
          occupied++;
        }
      }
    }

    // (2) بروفايلات متاحة فعلياً مع بقايا تخصيص قديمة → تصفية (بدون حذف أي بيانات)
    const stale = await db.select({
      id: profiles.id, currentRentalId: profiles.currentRentalId,
      customerName: profiles.customerName, endDate: profiles.endDate,
    }).from(profiles)
      .where(and(
        eq(profiles.isOccupied, false),
        eq(profiles.status, "AVAILABLE"),
        or(isNotNull(profiles.customerName), isNotNull(profiles.endDate), isNotNull(profiles.currentRentalId)),
      ))
      .limit(1000);
    for (const p of stale) {
      await db.update(profiles).set({ currentRentalId: null, customerName: null, endDate: null }).where(eq(profiles.id, p.id));
      cleared++;
    }

    if (occupied > 0 || cleared > 0) console.log(`[reconcile-profiles] occupied=${occupied} cleared=${cleared}`);
    return { occupied, cleared };
  } catch (e) {
    console.error("[reconcile-profiles] failed:", e instanceof Error ? e.message : e);
    return { occupied: 0, cleared: 0 };
  }
}
