import { RECEIPT_EVIDENCE_PREFIX,parseStoredEvidence } from "@/lib/receipt-validation";
import { creditNeedsApproval, isFirstInstallment } from "@/lib/credit-contract";
import { hasPermission } from "@/lib/permissions";
import { getOtpFlags } from "@/lib/smart-card-otp";
import { db } from "@/db";
import { rentals, customers, platforms, payments, paymentMethods, users, accounts, profiles, settings, whatsappLogs } from "@/db/schema";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { requireUser, jsonError } from "@/lib/auth";
import { isAdminRole } from "@/lib/roles";
import { ensureSeeded } from "@/lib/seed";
import { runDailyJob } from "@/lib/engine";
import { expiryReminderEligible } from "@/lib/expiry-reminder";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    await ensureSeeded();
    const user = await requireUser();
    const sp = new URL(req.url).searchParams;
    const view = sp.get("view") || (isAdminRole(user.role) ? "all" : "mine");
    const status = sp.get("status") || "";
    const paymentStatus = sp.get("paymentStatus") || "";
    const targetPayment = sp.get("paymentId");
    if(targetPayment!==null&&(!isAdminRole(user.role)||!/^\d+$/.test(targetPayment)||Number(targetPayment)<1||Number(targetPayment)>2147483647))return jsonError("طلب سند غير صالح أو غير مصرح",403);
    // حد الصفوف قابل للضبط (?limit=12) — لوحة التحكم تكتفي بالأخيرة بدل تنزيل300 صف
    const limitRaw = Number(sp.get("limit"));
    const rowLimit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 300) : 300;

    const conds = [isNull(rentals.deletedAt)];
    if (view === "mine") conds.push(eq(rentals.createdBy, user.id));
    if ((view === "all" || view === "due") && !isAdminRole(user.role)) conds.push(eq(rentals.createdBy, user.id));
    if (status) conds.push(eq(rentals.status, status));
    if(targetPayment!==null)conds.push(sql`exists(select 1 from ${payments} where ${payments.id}=${Number(targetPayment)} and ${payments.rentalId}=${rentals.id})`);

    const [, rows, plats] = await Promise.all([
      runDailyJob({ sendAlerts: false }),
      db.select({
        id: rentals.id, accountId: rentals.accountId, profileId: rentals.profileId, customerId: rentals.customerId,
        platformId: rentals.platformId, createdBy: rentals.createdBy, rentalType: rentals.rentalType,
        startDate: rentals.startDate, endDate: rentals.endDate, durationDays: rentals.durationDays,
        isLifetime: rentals.isLifetime,
        deliverySource: rentals.deliverySource,
        deliveryMode: platforms.deliveryMode,
        activatedLink: rentals.activatedLink,
        activatedNote: rentals.activatedNote,
        status: rentals.status, whatsappAlertSent: rentals.whatsappAlertSent, whatsappAlertSentAt: rentals.whatsappAlertSentAt,
        reminderConfirmed: sql<boolean>`(${rentals.whatsappAlertSent} AND EXISTS (SELECT 1 FROM ${whatsappLogs} WHERE ${whatsappLogs.rentalId}=${rentals.id} AND ${whatsappLogs.kind}='EXPIRY_WARNING' AND ${whatsappLogs.status}='SENT' AND ${whatsappLogs.createdAt} BETWEEN ${rentals.whatsappAlertSentAt} - interval '5 minutes' AND ${rentals.whatsappAlertSentAt} + interval '5 minutes'))`,
        customerEmail: rentals.customerEmail, customerExtra: rentals.customerExtra,
        activationStatus: rentals.activationStatus, activatedAt: rentals.activatedAt,
        createdAt: rentals.createdAt,
        customerName: customers.name, customerPhone: customers.phone,
        platformName: platforms.name, platformColor: platforms.color, platformImage: platforms.imageUrl,
        sellerName: users.displayName, accountEmail: accounts.email, accountType: accounts.type,
        accountDeliveryKind: accounts.deliveryKind,
      }).from(rentals)
        .innerJoin(customers, eq(rentals.customerId, customers.id))
        .innerJoin(platforms, eq(rentals.platformId, platforms.id))
        .innerJoin(users, eq(rentals.createdBy, users.id))
        .leftJoin(accounts, eq(rentals.accountId, accounts.id))
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(rentals.createdAt)).limit(rowLimit),
      db.select({ id: platforms.id, name: platforms.name }).from(platforms).orderBy(platforms.id),
    ]);

    const rentalIds = rows.map((r) => r.id);
    const profileIds = Array.from(new Set(rows.map((r) => r.profileId).filter((id): id is number => id != null)));

    const [pays, profs] = await Promise.all([
      rentalIds.length
        ? db.select({
            id: payments.id,
            rentalId: payments.rentalId,
            transactionRef: payments.transactionRef,
            amount: payments.amount,
            status: payments.status,
            isCredit: payments.isCredit, reviewedAt: payments.reviewedAt,
            isExtension: payments.isExtension,
            createdAt: payments.createdAt,
            rejectionReason: payments.rejectionReason,
            bankName: paymentMethods.name,
            hasReceipt: sql<boolean>`(${payments.receiptImageData} IS NOT NULL AND ${payments.receiptImageData} <> '')`,
            receiptArchived: sql<boolean>`(${payments.receiptImageData} = 'tg://archived')`,
          }).from(payments)
            .leftJoin(paymentMethods, eq(payments.paymentMethodId, paymentMethods.id))
            .where(inArray(payments.rentalId, rentalIds))
            .orderBy(desc(payments.createdAt))
        : Promise.resolve([]),
      profileIds.length
        ? db.select({ id: profiles.id, profileNo: profiles.profileNo })
            .from(profiles)
            .where(inArray(profiles.id, profileIds))
        : Promise.resolve([]),
    ]);

    const evidenceKeys=isAdminRole(user.role)?pays.filter(p=>p.hasReceipt).map(p=>RECEIPT_EVIDENCE_PREFIX+p.id):[];
    const evidenceRows=evidenceKeys.length?await db.select({key:settings.key,value:settings.value}).from(settings).where(inArray(settings.key,evidenceKeys)):[];
    const receiptEvidenceMap=new Map(evidenceRows.map(r=>[r.key,parseStoredEvidence(r.value)]));
    const profMap = new Map(profs.map((p) => [p.id, p.profileNo]));
    const paysByRental = new Map<number, any[]>();
    for (const p of pays) {
      const item = {
        ...p,
        creditNeedsApproval: creditNeedsApproval(p), firstInstallment: isFirstInstallment(p),
        receiptAssessment: receiptEvidenceMap.get(RECEIPT_EVIDENCE_PREFIX+p.id)??null,
        bankName: p.isCredit ? "بيع آجل" : (p.bankName || (p.transactionRef?.startsWith("WALLET-") ? "المحفظة" : "غير محدد")),
        hasReceipt: Boolean(p.hasReceipt),
        receiptArchived: Boolean(p.receiptArchived),
      };
      const arr = paysByRental.get(p.rentalId);
      if (arr) arr.push(item);
      else paysByRental.set(p.rentalId, [item]);
    }

    const admin = isAdminRole(user.role);
    const otpFlags=hasPermission(user,"INVENTORY_MANAGE")?await getOtpFlags([...new Set(rows.map(r=>r.accountId).filter((id):id is number=>id!=null))]):new Map();
    const enriched = rows.map((r) => ({
      ...r,
      reminderRecorded: Boolean(r.whatsappAlertSent),
      whatsappAlertSent: Boolean(r.reminderConfirmed),
      accountEmail: admin ? r.accountEmail : null,
      hasOtpLink: r.accountId?Boolean(otpFlags.get(r.accountId)?.hasOtpLink):false,
      profileNo: r.profileId ? profMap.get(r.profileId) ?? null : null,
      payments: paysByRental.get(r.id) || [],
    })).filter((r) => !paymentStatus || r.payments.some((p) => p.status === paymentStatus));

    if (view === "due") {
      const now = Date.now();
      const due = enriched.filter((r) => !r.isLifetime && (expiryReminderEligible(r, now) || r.status === "ENDED"));
      return Response.json({ rentals: due, platforms: plats });
    }
    return Response.json({ rentals: enriched, platforms: plats });
  } catch (e) {
    if (e instanceof Response) return e;
    console.error("[api/rentals] failed:", e instanceof Error ? e.message : e);
    return jsonError("خطأ في الخادم", 500);
  }
}
