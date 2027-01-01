import { EXPIRY_REMINDER_WINDOW_MS } from "@/lib/expiry-reminder";
import { after } from "next/server";
import { creditBlocked, creditNeedsApproval, groupCreditRows, CREDIT_ORDER_PREFIX } from "@/lib/credit-contract";
import { db } from "@/db";
import { accounts, rentals, payments, customers, platforms, users, auditLogs, whatsappLogs, settings, paymentMethods, walletBalances } from "@/db/schema";
import { and, count, desc, eq, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import { requireAdmin, jsonError } from "@/lib/auth";
import { ensureSeeded } from "@/lib/seed";
import { runPageExpiryCheck, schedulePageInventoryMaintenance } from "@/lib/engine";
import { getLastTelegramBackupAt } from "@/lib/backup";
import { resolveTelegramArchiveConfig, retryConfirmedReceiptArchives } from "@/lib/telegram";

export const dynamic = "force-dynamic";
let lastReceiptArchiveRetryAt = 0;
function scheduleArchiveRetry() {
  if(Date.now()-lastReceiptArchiveRetryAt < 30*60_000)return;
  lastReceiptArchiveRetryAt=Date.now();
  // Retry in the background when an administrator opens the dashboard, not on customer visits.
  after(async()=>{
    try{await retryConfirmedReceiptArchives(3);}
    catch{lastReceiptArchiveRetryAt=0;}
  });
}

export async function GET(req: Request) {
  try {
    await ensureSeeded();
    await requireAdmin();
    const view = new URL(req.url).searchParams.get("view") || "dashboard";

    if (view === "badge") {
      const [[pAct], [pPay], [nPw], [ended]] = await Promise.all([
        db.select({ c: count() }).from(rentals).where(
          and(eq(rentals.activationStatus, "PENDING"), notInArray(rentals.status, ["REJECTED", "CLOSED"]), isNull(rentals.deletedAt))
        ),
        db.select({ c: count() }).from(payments).innerJoin(rentals, eq(payments.rentalId, rentals.id)).where(and(eq(payments.status, "PENDING"), isNull(rentals.deletedAt), sql`(${payments.isCredit}=false OR (${payments.transactionRef} LIKE ${CREDIT_ORDER_PREFIX+"%"} AND ${payments.reviewedAt} IS NULL))`)),
        db.select({ c: count() }).from(accounts).where(
          and(eq(accounts.isDeleted, false), eq(accounts.status, "NEEDS_PASSWORD_CHANGE"))
        ),
        db.select({ c: count() }).from(rentals).where(and(eq(rentals.status, "ENDED"), isNull(rentals.deletedAt))),
      ]);
      const pendingActivations = Number(pAct?.c || 0);
      const pendingPayments = Number(pPay?.c || 0);
      const needsPasswordChange = Number(nPw?.c || 0);
      const endedRentals = Number(ended?.c || 0);
      const inboxCount = pendingActivations + pendingPayments + needsPasswordChange + endedRentals;
      return Response.json({
        inboxCount,
        pendingActivations,
        pendingPayments,
        needsPasswordChange,
        endedRentals,
      });
    }

    if (view === "dashboard") {
      scheduleArchiveRetry();
      const job = await runPageExpiryCheck();
      schedulePageInventoryMaintenance(after);
      const [accs, allRentals, pays, [custCountRow], allUsers, creditSalesRows] = await Promise.all([
        db.select({
          id: accounts.id,
          status: accounts.status,
          expiryDate: accounts.expiryDate,
        }).from(accounts).where(eq(accounts.isDeleted, false)),
        db.select({
          id: rentals.id,
          status: rentals.status,
          isLifetime: rentals.isLifetime,
          endDate: rentals.endDate,
          createdAt: rentals.createdAt,
          createdBy: rentals.createdBy,
          activationStatus: rentals.activationStatus,
          deletedAt: rentals.deletedAt,
        }).from(rentals),
        db.select({
          id: payments.id,
          rentalId: payments.rentalId,
          amount: payments.amount,
          status: payments.status,
          isCredit: payments.isCredit, reviewedAt: payments.reviewedAt,
          createdAt: payments.createdAt,
          createdBy: payments.createdBy,
          paymentMethodId: payments.paymentMethodId,
          transactionRef: payments.transactionRef,
        }).from(payments),
        db.select({ c: count() }).from(customers).where(isNull(customers.deletedAt)),
        db.select({
          id: users.id,
          name: users.displayName,
          username: users.username,
          role: users.role,
        }).from(users),
        // المبيعات الآجلة / المعلّقة: بيع آجل بانتظار سداد المدير (يُقيَّد في الحسابات النهائية بعد التأكيد)
        db.select({
          id: payments.id,
          rentalId: payments.rentalId,
          amount: payments.amount,
          transactionRef: payments.transactionRef,
          status: payments.status,
          isCredit: payments.isCredit,
          reviewedAt: payments.reviewedAt,
          createdAt: payments.createdAt,
          sellerName: users.displayName,
          sellerUsername: users.username,
          customerId: customers.id,
          customerName: customers.name,
          customerPhone: customers.phone,
          customerDeletedAt: customers.deletedAt,
          platformName: platforms.name,
          endDate: rentals.endDate,
          rentalStatus: rentals.status,
          rentalDeletedAt: rentals.deletedAt,
          refundedAt: rentals.refundedAt,
        }).from(payments)
          .innerJoin(rentals, eq(payments.rentalId, rentals.id))
          .innerJoin(customers, eq(rentals.customerId, customers.id))
          .innerJoin(platforms, eq(rentals.platformId, platforms.id))
          .leftJoin(users, eq(payments.createdBy, users.id))
          .where(and(eq(payments.isCredit, true), eq(payments.status, "PENDING")))
          .orderBy(desc(payments.createdAt)),
      ]);

      const now = Date.now();
      const todayStr = new Date().toDateString();
      const isToday = (d: Date | string) => new Date(d).toDateString() === todayStr;

      let revenueConfirmed = 0;
      let revenuePending = 0;
      let pendingPaymentsCount = 0;
      let pendingReceiptApprovals = 0;
      let todayWalletTotal = 0;
      let todayReceiptTotal = 0;
      let todayCreditTotal = 0;

      const isWalletPay = (p: { transactionRef: string | null; paymentMethodId: number | null }) =>
        Boolean(p.transactionRef?.startsWith("WALLET-") || !p.paymentMethodId);

      const archivedRentalIds = new Set(allRentals.filter((r) => r.deletedAt).map((r) => r.id));
      const todayPayments: typeof pays = [];
      for (const p of pays) {
        const amt = p.amount || 0;
        if (p.status === "CONFIRMED") revenueConfirmed += amt;
        else if (p.status === "PENDING") {
          revenuePending += amt;
          if (!p.isCredit && !archivedRentalIds.has(p.rentalId)) pendingReceiptApprovals++;
          if (!p.isCredit || creditNeedsApproval(p)) {
            if (!archivedRentalIds.has(p.rentalId)) pendingPaymentsCount++;
          }
        }
        if (p.isCredit) {
          if (p.status === "CONFIRMED" && isToday(p.reviewedAt || p.createdAt)) {
            todayCreditTotal += amt; todayPayments.push(p);
          }
          continue;
        }
        if (p.status !== "REJECTED" && isToday(p.createdAt)) {
          todayPayments.push(p);
          if (isWalletPay(p)) todayWalletTotal += amt;
          else todayReceiptTotal += amt;
        }
      }
      const todayTotalAmount = todayWalletTotal + todayReceiptTotal + todayCreditTotal;

      let accountsAvailable = 0;
      let accountsRented = 0;
      let needsPasswordCount = 0;
      let accountsExpiringSoon = 0;
      for (const a of accs) {
        if (a.status === "AVAILABLE") accountsAvailable++;
        else if (a.status === "RENTED") accountsRented++;
        else if (a.status === "NEEDS_PASSWORD_CHANGE") needsPasswordCount++;
        if (a.expiryDate) {
          const diff = new Date(a.expiryDate).getTime() - now;
          if (diff > 0 && diff < 30 * 86400000) accountsExpiringSoon++;
        }
      }

      let activeRentals = 0;
      let completedDigitalSales = 0;
      let endedRentalsCount = 0;
      let endingIn3Days = 0;
      let pendingActivations = 0;
      const todayRentals: typeof allRentals = [];
      const rentalOwnerMap = new Map<number, number>();

      for (const r of allRentals) {
        rentalOwnerMap.set(r.id, r.createdBy);
        if (!r.deletedAt && r.status === "ACTIVE" && !r.isLifetime) {
          activeRentals++;
          const diff = new Date(r.endDate).getTime() - now;
          if (diff >= 0 && diff <= EXPIRY_REMINDER_WINDOW_MS) endingIn3Days++;
        }
        if (r.status === "COMPLETED" || r.isLifetime) completedDigitalSales++;
        if (!r.deletedAt && r.status === "ENDED") endedRentalsCount++;
        if (!r.deletedAt && r.activationStatus === "PENDING" && r.status !== "REJECTED" && r.status !== "CLOSED") pendingActivations++;
        if (isToday(r.createdAt)) todayRentals.push(r);
      }

      const pendingDebtApprovals = creditSalesRows.filter((p) => creditNeedsApproval(p) && !creditBlocked(p)).length;
      const outstandingDebtCustomers = groupCreditRows(creditSalesRows).length;
      const actionableInboxCount = pendingActivations + pendingPaymentsCount + needsPasswordCount + endedRentalsCount;

      const salesCountByUser = new Map<number, number>();
      for (const r of todayRentals) {
        salesCountByUser.set(r.createdBy, (salesCountByUser.get(r.createdBy) || 0) + 1);
      }
      const walletByUser = new Map<number, number>();
      const receiptByUser = new Map<number, number>();
      const creditByUser = new Map<number, number>();
      for (const p of todayPayments) {
        const uid = p.createdBy ?? rentalOwnerMap.get(p.rentalId);
        if (!uid) continue;
        const amt = p.amount || 0;
        if (p.isCredit) creditByUser.set(uid, (creditByUser.get(uid)||0)+amt);
        else if (isWalletPay(p)) walletByUser.set(uid, (walletByUser.get(uid) || 0) + amt);
        else receiptByUser.set(uid, (receiptByUser.get(uid) || 0) + amt);
      }

      const staffReconciliation = allUsers.map((u) => {
        const salesCount = salesCountByUser.get(u.id) || 0;
        const walletAmount = walletByUser.get(u.id) || 0;
        const receiptAmount = receiptByUser.get(u.id) || 0;
        const creditAmount = creditByUser.get(u.id)||0;
        return {
          userId: u.id,
          name: u.name,
          username: u.username,
          role: u.role,
          salesCount,
          walletAmount,
          receiptAmount, creditAmount,
          totalAmount: walletAmount + receiptAmount + creditAmount,
        };
      }).filter((s) => s.salesCount > 0 || s.totalAmount > 0 || s.role === "STAFF" || s.role === "EMPLOYEE");

      return Response.json({
        job,
        stats: {
          accountsTotal: accs.length,
          accountsAvailable,
          accountsRented,
          needsPasswordChange: needsPasswordCount,
          accountsExpiringSoon,
          activeRentals,
          completedDigitalSales,
          endedRentals: endedRentalsCount,
          endingIn3Days,
          pendingPayments: pendingPaymentsCount,
          pendingReceiptApprovals,
          pendingDebtApprovals,
          outstandingDebtCustomers,
          pendingActivations,
          inboxCount: actionableInboxCount,
          actionableTotal: actionableInboxCount,
          revenueConfirmed,
          revenuePending,
          customers: Number(custCountRow?.c || 0),
          todaySales: todayRentals.length,
        },
        dailyReconciliation: {
          todayWalletTotal,
          todayReceiptTotal, todayCreditTotal,
          todayTotalAmount,
          todaySalesCount: todayRentals.length,
          staffReconciliation,
        },
        creditSales: creditSalesRows,
      });
    }

    if (view === "customers") {
      const { customerPaymentSummary, customerPaymentState } = await import("@/lib/customer-profile");
      const [custs, rel, pays, logs] = await Promise.all([
        db.select().from(customers).where(isNull(customers.deletedAt)).orderBy(desc(customers.createdAt)),
        db.select({
          id: rentals.id,
          customerId: rentals.customerId,
          platformId: rentals.platformId,
          status: rentals.status,
          rentalType: rentals.rentalType,
          startDate: rentals.startDate,
          endDate: rentals.endDate,
          durationDays: rentals.durationDays,
          isLifetime: rentals.isLifetime,
          platformName: platforms.name,
          accountEmail: accounts.email,
          whatsappAlertSent: rentals.whatsappAlertSent,
          whatsappAlertSentAt: rentals.whatsappAlertSentAt,
          reminderConfirmed: sql<boolean>`(${rentals.whatsappAlertSent} AND EXISTS (SELECT 1 FROM ${whatsappLogs} WHERE ${whatsappLogs.rentalId}=${rentals.id} AND ${whatsappLogs.kind}='EXPIRY_WARNING' AND ${whatsappLogs.status}='SENT' AND ${whatsappLogs.createdAt} BETWEEN ${rentals.whatsappAlertSentAt} - interval '5 minutes' AND ${rentals.whatsappAlertSentAt} + interval '5 minutes'))`,
          activationStatus: rentals.activationStatus,
          deletedAt: rentals.deletedAt,
          refundedAt: rentals.refundedAt,
        }).from(rentals)
          .innerJoin(customers,eq(rentals.customerId,customers.id))
          .innerJoin(platforms, eq(rentals.platformId, platforms.id))
          .leftJoin(accounts, eq(rentals.accountId, accounts.id))
          .where(isNull(customers.deletedAt))
          .orderBy(desc(rentals.createdAt)),
        db.select({
          id: payments.id, rentalId: payments.rentalId,
          amount: payments.amount, status: payments.status, isCredit: payments.isCredit,
          transactionRef: payments.transactionRef, reviewedAt: payments.reviewedAt,
          createdAt: payments.createdAt, isExtension: payments.isExtension,
          durationDays: payments.durationDays, bankName: paymentMethods.name,
        }).from(payments)
          .innerJoin(rentals,eq(payments.rentalId,rentals.id))
          .innerJoin(customers,eq(rentals.customerId,customers.id))
          .leftJoin(paymentMethods,eq(payments.paymentMethodId,paymentMethods.id))
          .where(isNull(customers.deletedAt))
          .orderBy(desc(payments.createdAt),desc(payments.id)),
        // Keep log metadata only; message bodies may contain passwords, PINs or activation links.
        db.select({id:whatsappLogs.id,customerId:whatsappLogs.customerId,
          rentalId:whatsappLogs.rentalId,kind:whatsappLogs.kind,status:whatsappLogs.status,createdAt:whatsappLogs.createdAt})
          .from(whatsappLogs).innerJoin(customers,eq(whatsappLogs.customerId,customers.id))
          .where(isNull(customers.deletedAt)).orderBy(desc(whatsappLogs.createdAt)).limit(300),
      ]);

      const rentalsByCust = new Map<number, typeof rel>();
      const rentalById = new Map(rel.map(r=>[r.id,r]));
      const customerMap = new Map(custs.map(c=>[c.id,c]));
      for (const r of rel) {
        const list = rentalsByCust.get(r.customerId);
        if (list) list.push(r); else rentalsByCust.set(r.customerId, [r]);
      }
      const enrichedPays = pays.flatMap(p=>{
        const r=rentalById.get(p.rentalId);
        const c=r?customerMap.get(r.customerId):null;
        if(!r||!c)return [];
        return [{...p,customerId:c.id,customerName:c.name,customerPhone:c.phone,
          customerDeletedAt:c.deletedAt, platformName:r.platformName, rentalStatus:r.status,
          rentalDeletedAt:r.deletedAt,refundedAt:r.refundedAt}];
      });
      const paysByCust = new Map<number,typeof enrichedPays>();
      for (const p of enrichedPays) {
        const list=paysByCust.get(p.customerId);
        if(list)list.push(p);else paysByCust.set(p.customerId,[p]);
      }
      const waByCust = new Map<number, typeof logs>();
      for (const l of logs) {
        if (!l.customerId) continue;
        const list = waByCust.get(l.customerId);
        if (list) list.push(l); else waByCust.set(l.customerId, [l]);
      }
      return Response.json({
        customers: custs.map((c) => {
          const rows=paysByCust.get(c.id)||[];
          const summary=customerPaymentSummary(rows);
          return {
            ...c,
            rentals: (rentalsByCust.get(c.id)||[]).map(r=>({...r,reminderRecorded:Boolean(r.whatsappAlertSent),whatsappAlertSent:Boolean(r.reminderConfirmed)})),
            totalPaid:summary.confirmed,
            paymentSummary:summary,
            payments:rows.map(({customerId,customerName,customerPhone,customerDeletedAt,...p})=>({...p,state:customerPaymentState({...p,customerId,customerName,customerPhone,customerDeletedAt})})),
            whatsapp:waByCust.get(c.id)||[],
          };
        }),
      },{headers:{"cache-control":"no-store, private"}});
    }

    if (view === "trash") {
      const [trashedCustomers, trashedRentals] = await Promise.all([
        db.select({
          id: customers.id, name: customers.name, phone: customers.phone, deletedAt: customers.deletedAt,
          rentalCount: sql<number>`(SELECT count(*)::int FROM rentals WHERE rentals.customer_id = customers.id)`,
        }).from(customers).where(isNotNull(customers.deletedAt)).orderBy(desc(customers.deletedAt)),
        db.select({
          id: rentals.id, customerName: customers.name, customerPhone: customers.phone,
          platformName: platforms.name, status: rentals.status, endDate: rentals.endDate, deletedAt: rentals.deletedAt,
          paymentCount: sql<number>`(SELECT count(*)::int FROM payments WHERE payments.rental_id = rentals.id)`,
        }).from(rentals)
          .innerJoin(customers, eq(rentals.customerId, customers.id))
          .innerJoin(platforms, eq(rentals.platformId, platforms.id))
          .where(isNotNull(rentals.deletedAt)).orderBy(desc(rentals.deletedAt)),
      ]);
      return Response.json({ customers: trashedCustomers, rentals: trashedRentals });
    }

    if (view === "audit") {
      const rows = await db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(300);
      return Response.json({ audit: rows });
    }

    if (view === "settings") {
      const [rows, allUsers, balances, plats, banks, logs, lastTelegramBackupAt, tgCfg] = await Promise.all([
        db.select({ key: settings.key, value: settings.value }).from(settings),
        db.select({
          id: users.id,
          username: users.username,
          email: users.email,
          displayName: users.displayName,
          avatarUrl: users.avatarUrl,
          role: users.role,
          permissions: users.permissions,
          isActive: users.isActive,
          lastLoginAt: users.lastLoginAt,
          createdAt: users.createdAt,
          allowBankSale: users.allowBankSale,
          allowWalletSale: users.allowWalletSale,
          allowCreditSale: users.allowCreditSale,
        }).from(users).orderBy(users.id),
        db.select({ userId: walletBalances.userId, balance: walletBalances.balance }).from(walletBalances),
        db.select().from(platforms).orderBy(platforms.id),
        db.select().from(paymentMethods).orderBy(paymentMethods.id),
        db.select().from(whatsappLogs).orderBy(desc(whatsappLogs.createdAt)).limit(100),
        getLastTelegramBackupAt(),
        resolveTelegramArchiveConfig(),
      ]);

      const balanceMap = new Map(balances.map((b) => [b.userId, b.balance]));
      const enrichedUsers = allUsers.map((u) => ({
        ...u,
        walletBalance: balanceMap.get(u.id) ?? 0,
      }));
      const map: Record<string, string> = {};
      for (const r of rows) if(!r.key.startsWith("smart_card_")&&!r.key.startsWith("receipt_evidence_")&&!r.key.startsWith("receipt_archive_cleanup_")) map[r.key] = r.value;
      return Response.json({
        settings: map,
        users: enrichedUsers,
        platforms: plats,
        paymentMethods: banks,
        whatsappLogs: logs,
        backupStatus: {
          lastTelegramBackupAt,
          telegramConfigured: Boolean(tgCfg.token && tgCfg.archiveChatId),
        },
      });
    }

    return jsonError("عرض غير معروف");
  } catch (e) {
    if (e instanceof Response) return e;
    console.error("[api/admin-data] failed:", e instanceof Error ? e.message : e);
    return jsonError("خطأ في الخادم", 500);
  }
}
