import { after } from "next/server";
import { RECEIPT_EVIDENCE_PREFIX } from "@/lib/receipt-validation";
import { hasUnarchivedConfirmedReceipt } from "@/lib/receipt-archive-attempt";
import { creditNeedsApproval, firstInstallmentRef, isFirstInstallment } from "@/lib/credit-contract";
import { smartCardEnabled } from "@/lib/smart-card-client";
import { withSmartCardLock, revokeCard, revokeCardsForAccount, revokeCardsForCustomer, revokeCardsForProfile } from "@/lib/smart-card-guard";
import { db } from "@/db";
import { accounts, profiles, rentals, payments, customers, platforms, whatsappLogs, settings, walletTransactions, auditLogs } from "@/db/schema";
import { and, eq, inArray, isNull, isNotNull, ne, or, sql } from "drizzle-orm";
import { requireUser, audit, jsonError } from "@/lib/auth";
import { ensureSeeded } from "@/lib/seed";
import { decryptText, encryptText } from "@/lib/crypto";
import { formatDate, renderTemplate, cleanPhone, phoneVariants } from "@/lib/constants";
import { getSetting, refreshAccountStatus, runDailyJob } from "@/lib/engine";
import { EXPIRY_REMINDER_TEMPLATE, expiryReminderEligible, expiryReminderMessage } from "@/lib/expiry-reminder";
import { normalizeDeliveryMode, lifetimeEndDate } from "@/lib/delivery";
import { notifyAdmin } from "@/lib/notify";
import { hasPermission } from "@/lib/permissions";
import { refundToWallet } from "@/lib/wallet";
import { isAdminRole } from "@/lib/roles";
import { buildWhatsAppMessage, buildReplacementMessage } from "@/lib/whatsapp";
import { deleteReceiptFromStorage, downloadReceiptFromStorage, isStorageRef } from "@/lib/supabase-storage";
import { archivePaymentReceiptToTelegram, retryConfirmedReceiptArchives, receiptArchiveReviewRequired, TELEGRAM_ARCHIVED_MARKER } from "@/lib/telegram";
import { triggerAutoTelegramBackupIfDue } from "@/lib/backup";

export const dynamic = "force-dynamic";

// The confirmed payment itself is the durable queue. A failed or interrupted
// after() callback leaves the reference for the existing dashboard/daily retry.
function scheduleReceiptArchives(ids:number[],confirmedBy:string){
  if(!ids.length)return;
  try{
    after(async()=>{
      for(const id of ids.slice(0,5)){
        try{await archivePaymentReceiptToTelegram(id,confirmedBy);}catch{}
      }
    });
  }catch{/* The existing retry will pick up the confirmed receipt. */}
}

async function postImpl(req: Request) {
  try {
    await ensureSeeded();
    const user = await requireUser();
    const b = await req.json().catch(() => ({}));
    const action = String(b.action || "");
    if (action && !["revealPassword", "receipt", "runDailyJob", "sendWhatsapp"].includes(action)) {
      triggerAutoTelegramBackupIfDue(`نسخة احتياطية تلقائية كل 12 ساعة (بعد ${action})`);
    }
    const canManageInventory = isAdminRole(user.role) || hasPermission(user, "INVENTORY_MANAGE");
    const canConfirmOrders = isAdminRole(user.role) || hasPermission(user, "CONFIRM_LINK_ACTIVATION");
    const now = new Date();

    if (["revealPassword", "receipt", "moveToTrash", "restore", "permanentDelete", "deleteExpired", "emptyTrash", "restoreProfile", "confirmPasswordChange", "freeProfile"].includes(action)) {
      if (!canManageInventory) return jsonError("هذه الصلاحية لإدارة المخزون فقط", 403);
    }

    if (["confirmPayment", "rejectPayment", "activateRental", "cancelAndRefundToWallet"].includes(action)) {
      if (!canConfirmOrders) return jsonError("لا تملك صلاحية مراجعة وتأكيد طلبات التفعيل", 403);
    }

    // Archived rentals are read-only until restored. Financial reports may still read them.
    if (["editRental", "rollbackRental", "freeProfile", "activateRental", "cancelAndRefundToWallet", "sendWhatsapp", "confirmWhatsapp", "compensateReplacement"].includes(action)) {
      const [target] = await db.select({ deletedAt: rentals.deletedAt }).from(rentals).where(eq(rentals.id, Number(b.rentalId))).limit(1);
      if (target?.deletedAt) return jsonError("الاشتراك في سلة المحذوفات؛ استعده أولاً.", 409);
    }
    if (["confirmPayment", "rejectPayment"].includes(action)) {
      const [target] = await db.select({ deletedAt: rentals.deletedAt }).from(payments)
        .innerJoin(rentals, eq(payments.rentalId, rentals.id)).where(eq(payments.id, Number(b.paymentId))).limit(1);
      if (target?.deletedAt) return jsonError("السند مرتبط باشتراك في سلة المحذوفات؛ استعد الاشتراك أولاً.", 409);
    }

    if (["confirmPasswordChange", "restoreAccount"].includes(action)) {
      const [held] = await db.select({ id: rentals.id }).from(rentals).where(and(
        eq(rentals.accountId, Number(b.accountId)), isNotNull(rentals.deletedAt),
        inArray(rentals.status, ["ACTIVE", "ENDED", "COMPLETED"])
      )).limit(1);
      if (held) return jsonError("المخزون مرتبط باشتراك في سلة المحذوفات؛ استعد الاشتراك أو احذفه نهائياً أولاً.", 409);
    }
    if (action === "restoreProfile") {
      const profileId = Number(b.profileId);
      const [profile] = await db.select({ currentRentalId: profiles.currentRentalId }).from(profiles).where(eq(profiles.id, profileId)).limit(1);
      const [held] = await db.select({ id: rentals.id }).from(rentals).where(and(
        or(eq(rentals.profileId, profileId), profile?.currentRentalId ? eq(rentals.id, profile.currentRentalId) : undefined),
        isNotNull(rentals.deletedAt), inArray(rentals.status, ["ACTIVE", "ENDED", "COMPLETED"])
      )).limit(1);
      if (held) return jsonError("البروفايل محجوز لاشتراك في سلة المحذوفات؛ استعد الاشتراك أو احذفه نهائياً أولاً.", 409);
    }

    // ---------- Reveal password / license (audited) ----------
    if (action === "revealPassword") {
      const [acc] = await db.select().from(accounts).where(eq(accounts.id, Number(b.accountId))).limit(1);
      if (!acc) return jsonError("حساب غير موجود", 404);
      await audit(user, "PASSWORD_REVEALED", "accounts", acc.id, `المدير عرض بيانات ${acc.email || `#${acc.id}`} من شاشة المخزون`);
      return Response.json({ password: decryptText(acc.passwordEncrypted), licenseKey: decryptText(acc.licenseKeyEncrypted) });
    }

    // ---------- Receipt image (admin only, served on demand) ----------
    if (action === "receipt") {
      const [pay] = await db.select().from(payments).where(eq(payments.id, Number(b.paymentId))).limit(1);
      if (!pay) return jsonError("سند غير موجود", 404);
      await audit(user, "RECEIPT_VIEWED", "payments", pay.id, "عرض صورة سند");
      if (pay.receiptImageData === TELEGRAM_ARCHIVED_MARKER) {
        return Response.json({
          image: null,
          archived: true,
          message: "تمت أرشفة صورة السند في قناة تيليجرام وحذفها من التخزين السحابي لتوفير المساحة.",
        });
      }
      if (isStorageRef(pay.receiptImageData)) {
        const dl = await downloadReceiptFromStorage(pay.receiptImageData!);
        if (!dl) return jsonError("تعذر جلب صورة السند من التخزين السحابي المؤقت", 404);
        return Response.json({ image: dl.dataUrl, archiveReviewRequired:pay.status==="CONFIRMED"&&await receiptArchiveReviewRequired(pay.id).catch(()=>false) });
      }
      return Response.json({ image: pay.receiptImageData, archiveReviewRequired:pay.status==="CONFIRMED"&&await receiptArchiveReviewRequired(pay.id).catch(()=>false) });
    }

    // ---------- Mark all inbox as read & reset badge ----------
    if (action === "markAllInboxRead") {
      // 1. إغلاق الاشتراكات المنتهية التي لم تعد بحاجة لإجراء معلق
      const endedList = await db.select().from(rentals).where(and(eq(rentals.status, "ENDED"), isNull(rentals.deletedAt)));
      for (const r of endedList) {
        await db.update(rentals).set({ status: "CLOSED", updatedAt: now }).where(eq(rentals.id, r.id));
        if (r.profileId) {
          await db.update(profiles).set({ isOccupied: false, currentRentalId: null, status: "AVAILABLE", soldAt: null, soldBy: null }).where(eq(profiles.id, r.profileId));
        }
        if (r.accountId) {
          await refreshAccountStatus(r.accountId);
        }
      }

      // قراءة التنبيهات لا تعني إرسال رسالة للعميل.
      // حفظ تاريخ المراجعة في الإعدادات
      const [existingSetting] = await db.select().from(settings).where(eq(settings.key, "inbox_last_read_at")).limit(1);
      if (existingSetting) {
        await db.update(settings).set({ value: now.toISOString() }).where(eq(settings.key, "inbox_last_read_at"));
      } else {
        await db.insert(settings).values({ key: "inbox_last_read_at", value: now.toISOString() });
      }

      await audit(user, "INBOX_MARKED_READ", "inbox", 0, "تحديد كافة التنبيهات كمقروءة وتصفير عداد الشارة");
      return Response.json({ ok: true, clearedEnded: endedList.length });
    }

    // ---------- Confirm payment ----------
    if (action === "confirmPayment") {
      const [pay] = await db.select().from(payments).where(eq(payments.id, Number(b.paymentId))).limit(1);
      if (!pay) return jsonError("سند غير موجود", 404);
      if (pay.isCredit) return jsonError("اعتماد البيع الآجل وتسجيل السداد من قسم المستحقات فقط", 409);
      if(!pay.isCredit)await revokeCard(pay.rentalId);
      await db.update(payments).set({ status: "CONFIRMED", reviewedBy: user.id, reviewedAt: now, rejectionReason: null }).where(eq(payments.id, pay.id));

      // المدة تبدأ من لحظة تأكيد المدير (لا من لحظة سحب السند من الموظف)
      // بيع مباشر / مدى الحياة: تكتمل دورته بمجرد التأكيد دون عدادات انتهاء
      // البيع الآجل: سُلِّم فوراً والمدة جارية أصلاً — التأكيد قيد مالي فقط بلا إعادة تعيين التواريخ
      const [rental] = await db.select().from(rentals).where(eq(rentals.id, pay.rentalId)).limit(1);
      if (rental && !pay.isCredit) {
        let isOneTime = rental.isLifetime;
        if (rental.accountId) {
          const [acc] = await db.select().from(accounts).where(eq(accounts.id, rental.accountId)).limit(1);
          if (acc?.deliveryKind === "LICENSE_KEY") isOneTime = true;
        }
        if (isOneTime) {
          await db.update(rentals).set({
            status: "COMPLETED", whatsappAlertSent: false, whatsappAlertSentAt: null, updatedAt: now,
          }).where(eq(rentals.id, rental.id));
        } else {
          const days = Math.max(1, Number(pay.durationDays || rental.durationDays || 30));
          const start = now;
          const end = new Date(now.getTime() + days * 86400000);
          await db.update(rentals).set({
            startDate: start, endDate: end, durationDays: days,
            status: "ACTIVE", whatsappAlertSent: false, whatsappAlertSentAt: null, updatedAt: now,
          }).where(eq(rentals.id, rental.id));
        }
      }

      // Telegram and temporary-storage I/O must not delay financial approval.
      // Confirmed payments with an image remain eligible for a bounded retry.
      const receiptArchiveQueued=Boolean(pay.receiptImageData&&pay.receiptImageData!==TELEGRAM_ARCHIVED_MARKER);
      if(receiptArchiveQueued)scheduleReceiptArchives([pay.id],user.displayName||user.username);

      if (rental) {
        await notifyAdmin({
          title: pay.isCredit ? "تم اعتماد سداد البيع الآجل" : "تم تأكيد الطلب",
          body: pay.isCredit
            ? `تم تأكيد سداد البيع الآجل ${pay.transactionRef} — أُقيِّد المبلغ في الحسابات النهائية.`
            : `وافق المدير على الطلب رقم ${pay.transactionRef}. يمكنك الآن عرض بيانات الحساب وإرسالها للعميل.`,
          kind: "CONFIRMED",
          href: "/my-sales",
          forUserId: rental.createdBy,
        });
      }
      await audit(
        user,
        "PAYMENT_CONFIRMED",
        "payments",
        pay.id,
        pay.isCredit
          ? `تأكيد سداد بيع آجل ${pay.transactionRef} — تحوّل إلى مدفوعة ومؤكدة وقُيِّد في الحسابات النهائية`
          : `تأكيد سند ${pay.transactionRef} — تبدأ مدة الاشتراك من اليوم${receiptArchiveQueued ? " (أرشفة السند في الخلفية)" : ""}`
      );
      return Response.json({ ok: true, receiptArchived: pay.receiptImageData===TELEGRAM_ARCHIVED_MARKER, receiptArchiveQueued });
    }

    // ---------- Reject payment: rollback rental ----------
    if (action === "rejectPayment") {
      const reason = String(b.reason || "سند غير مقبول");
      const [pay] = await db.select().from(payments).where(eq(payments.id, Number(b.paymentId))).limit(1);
      if (!pay) return jsonError("سند غير موجود", 404);
      if(hasUnarchivedConfirmedReceipt(pay))return jsonError("السند المعتمد ما زال بانتظار تأكيد الأرشفة؛ احتفظ بالصورة وراجع تيليجرام أولاً.",409);
      if (pay.isCredit && (!isAdminRole(user.role) || !creditNeedsApproval(pay) || isFirstInstallment(pay))) {
        return jsonError("رفض البيع الآجل غير المعتمد من المدير فقط. للعمليات المعتمدة راجع الاشتراك والمستحقات.", 409);
      }
      await revokeCard(pay.rentalId);
      if (isStorageRef(pay.receiptImageData)) {
        await deleteReceiptFromStorage(pay.receiptImageData);
      }
      const [rental] = await db.select().from(rentals).where(eq(rentals.id, pay.rentalId)).limit(1);
      const downRef=pay.isCredit?firstInstallmentRef(pay.transactionRef):null;
      await db.update(payments).set({
        status: "REJECTED",
        reviewedBy: user.id,
        reviewedAt: now,
        rejectionReason: reason,
        receiptImageData: isStorageRef(pay.receiptImageData) ? null : pay.receiptImageData,
      }).where(downRef?or(eq(payments.id,pay.id),and(eq(payments.rentalId,pay.rentalId),eq(payments.transactionRef,downRef),eq(payments.isCredit,true),eq(payments.status,"PENDING"))):eq(payments.id,pay.id));
      if (rental) {
        if (pay.isExtension && pay.previousEndDate) {
          const prevStatus = pay.previousRentalStatus || "ACTIVE";
          await db.update(rentals).set({ endDate: pay.previousEndDate, status: prevStatus === "ENDED" ? "ENDED" : "ACTIVE", updatedAt: now }).where(eq(rentals.id, rental.id));
        } else {
          await db.update(rentals).set({ status: "REJECTED", updatedAt: now }).where(eq(rentals.id, rental.id));
          // تحرير البروفايل بالكامل (يشمل status/soldAt/soldBy حتى لا يبقى حبيساً في SOLD)
          if (rental.profileId) await db.update(profiles).set({ isOccupied: false, currentRentalId: null, status: "AVAILABLE", soldAt: null, soldBy: null }).where(eq(profiles.id, rental.profileId));
        }
        if (rental.accountId) {
          // روابط الدعوة والأكواد: إرجاع مرة الاستخدام المستهلكة
          const [rejAcc] = await db.select().from(accounts).where(eq(accounts.id, rental.accountId)).limit(1);
          if (rejAcc && (rejAcc.deliveryKind === "INVITE_LINK" || rejAcc.deliveryKind === "LICENSE_KEY")) {
            const { sql } = await import("drizzle-orm");
            await db.update(accounts)
              .set({ usedCount: sql`GREATEST(${accounts.usedCount} - 1, 0)`, status: "AVAILABLE", updatedAt: now })
              .where(eq(accounts.id, rental.accountId));
          }
          await refreshAccountStatus(rental.accountId);
          if (!pay.isExtension) {
            const [acc] = await db.select().from(accounts).where(eq(accounts.id, rental.accountId)).limit(1);
            if (acc?.type === "FULL" && acc.deliveryKind !== "INVITE_LINK" && acc.deliveryKind !== "LICENSE_KEY") {
              const active = await db.select({ id: rentals.id }).from(rentals).where(and(eq(rentals.accountId, acc.id), eq(rentals.status, "ACTIVE")));
              if (!active.length) await db.update(accounts).set({ status: "AVAILABLE" }).where(eq(accounts.id, acc.id));
            }
          }
        }
      }
      if (rental) {
        await notifyAdmin({
          title: "تم رفض الطلب",
          body: `رفض المدير الطلب. السبب: ${reason}`,
          kind: "REJECTED",
          href: "/my-sales",
          forUserId: rental.createdBy,
        });
      }
      await audit(user, "PAYMENT_REJECTED", "payments", pay.id, `رفض سند ${pay.transactionRef} — ${reason} — تم إلغاء/تراجع الاشتراك`);
      return Response.json({ ok: true });
    }

    // ---------- Edit rental details (admin only) ----------
    if (action === "editRental") {
      if (!isAdminRole(user.role)) return jsonError("هذه الصلاحية للمدير فقط", 403);
      const rentalId = Number(b.rentalId);
      const [rental] = await db.select().from(rentals).where(eq(rentals.id, rentalId)).limit(1);
      if (!rental) return jsonError("الاشتراك غير موجود", 404);
      await revokeCard(rental.id);
      if(b.customerName||b.customerPhone) await revokeCardsForCustomer(rental.customerId);

      const customerName = String(b.customerName || "").trim();
      const customerPhone = cleanPhone(String(b.customerPhone || ""));
      const platformId = b.platformId ? Number(b.platformId) : rental.platformId;
      const isLifetime = Boolean(b.isLifetime);
      const customerEmail = b.customerEmail !== undefined ? String(b.customerEmail).trim() : rental.customerEmail;
      const customerExtra = b.customerExtra !== undefined ? String(b.customerExtra).trim() : rental.customerExtra;

      // تحديث بيانات العميل
      if (customerName || customerPhone) {
        const [cust] = await db.select().from(customers).where(eq(customers.id, rental.customerId)).limit(1);
        if (cust) {
          if (cust.deletedAt && ((customerName && customerName !== cust.name) || (customerPhone && customerPhone !== cust.phone))) {
            return jsonError("العميل في سلة المحذوفات؛ استعده قبل تعديل بياناته.", 409);
          }
          // منع اصطدام الرقم المحدَّث (نظيف) بعميل آخر مسجَّل بصيغة قديمة (+…/00…)
          if (customerPhone && customerPhone !== cust.phone) {
            const dup = await db.select({ id: customers.id }).from(customers)
              .where(and(inArray(customers.phone, phoneVariants(customerPhone)), ne(customers.id, cust.id))).limit(1);
            if (dup.length) return jsonError("يوجد عميل آخر مسجل بنفس هذا الرقم", 409);
          }
          await db.update(customers).set({
            name: customerName || cust.name,
            phone: customerPhone || cust.phone,
          }).where(eq(customers.id, cust.id));
        }
      }

      const updateData: any = { updatedAt: now };
      if (platformId) updateData.platformId = platformId;
      updateData.isLifetime = isLifetime;
      if (isLifetime) {
        updateData.endDate = lifetimeEndDate();
        updateData.durationDays = 0;
        if (rental.status === "ACTIVE") updateData.status = "COMPLETED";
      } else if (b.endDate) {
        updateData.endDate = new Date(b.endDate);
        const diffMs = updateData.endDate.getTime() - new Date(rental.startDate).getTime();
        updateData.durationDays = Math.max(1, Math.round(diffMs / 86400000));
        if (rental.status === "COMPLETED") updateData.status = "ACTIVE";
      }
      if (b.customerEmail !== undefined) updateData.customerEmail = customerEmail || null;
      if (b.customerExtra !== undefined) updateData.customerExtra = customerExtra || null;

      // ---------- تغيير الحساب/البروفايل (اختياري) — تحرير القديم وحجز الجديد بلا أي خصم ----------
      const swapProfileId = Number(b.newProfileId || 0);
      const swapAccountId = Number(b.newAccountId || 0);
      let swapNote = "";
      let oldAccountIdToRefresh: number | null = null;
      if (swapProfileId > 0 && swapProfileId !== rental.profileId) {
        // حجز محمي: البروفايل يجب أن يكون متاحاً وغير محجوزاً
        const claimed = await db.update(profiles)
          .set({ status: "SOLD", soldAt: now, soldBy: user.id, isOccupied: true, currentRentalId: null })
          .where(and(
            eq(profiles.id, swapProfileId),
            eq(profiles.isOccupied, false),
            or(eq(profiles.status, "AVAILABLE"), isNull(profiles.status)),
            // حماية من الازدواج: لا يُحجز بروفايل مرتبط باشتراك نشط/منتهٍ/مكتمل أبداً
            sql`NOT EXISTS (SELECT 1 FROM rentals r WHERE r.profile_id = ${profiles.id} AND r.status IN ('ACTIVE','ENDED','COMPLETED'))`
          ))
          .returning();
        if (!claimed.length) return jsonError("البروفايل المحدد غير متاح — قد يكون بيع للتو", 409);
        const [newAcc] = await db.select().from(accounts).where(eq(accounts.id, claimed[0].accountId)).limit(1);
        if (!newAcc || newAcc.isDeleted || newAcc.platformId !== platformId) {
          await db.update(profiles)
            .set({ isOccupied: false, currentRentalId: null, status: "AVAILABLE", soldAt: null, soldBy: null })
            .where(eq(profiles.id, swapProfileId));
          return jsonError("حساب البروفايل المحدد غير صالح لهذه المنصة", 409);
        }
        // تحرير البروفايل القديم (إن وُجد ومختلف)
        if (rental.profileId && rental.profileId !== swapProfileId) {
          await db.update(profiles)
            .set({ isOccupied: false, currentRentalId: null, status: "AVAILABLE", soldAt: null, soldBy: null })
            .where(eq(profiles.id, rental.profileId));
        }
        // ربط البروفايل الجديد بالاشتراك نفسه (بدون اشتراك/دفع جديد)
        await db.update(profiles)
          .set({ currentRentalId: rental.id, isOccupied: true, status: "SOLD" })
          .where(eq(profiles.id, swapProfileId));
        updateData.profileId = swapProfileId;
        updateData.accountId = newAcc.id;
        updateData.passwordUsedEncrypted = newAcc.passwordEncrypted;
        if (rental.accountId && rental.accountId !== newAcc.id) oldAccountIdToRefresh = rental.accountId;
        swapNote = ` — تم تغيير الملف إلى بروفايل #${claimed[0].profileNo} (إيميل ${newAcc.email || "غير محدد"}) بلا خصم جديد`;
      } else if (swapAccountId > 0 && swapAccountId !== rental.accountId && !rental.profileId) {
        // حساب كامل (FULL): حجز محمي للحساب الجديد + تحرير القديم
        const claimedAcc = await db.update(accounts)
          .set({ status: "RENTED", updatedAt: now })
          .where(and(eq(accounts.id, swapAccountId), eq(accounts.status, "AVAILABLE"), eq(accounts.isDeleted, false)))
          .returning();
        if (!claimedAcc.length) return jsonError("الحساب المحدد غير متاح — قد يكون بيع للتو", 409);
        if (claimedAcc[0].platformId !== platformId) {
          await db.update(accounts).set({ status: "AVAILABLE", updatedAt: now }).where(eq(accounts.id, swapAccountId));
          return jsonError("الحساب المحدد لا يخص هذه المنصة", 409);
        }
        // تحرير الحساب القديم إن لم يعد عليه أي اشتراك آخر (التحقق يستثني هذا الاشتراك نفسه)
        if (rental.accountId && rental.accountId !== swapAccountId) {
          const others = await db.select({ id: rentals.id }).from(rentals)
            .where(and(
              eq(rentals.accountId, rental.accountId),
              ne(rentals.id, rental.id),
              or(eq(rentals.status, "ACTIVE"), eq(rentals.status, "COMPLETED"))
            ))
            .limit(1);
          if (!others.length) {
            await db.update(accounts).set({ status: "AVAILABLE", updatedAt: now }).where(eq(accounts.id, rental.accountId));
          }
          oldAccountIdToRefresh = rental.accountId;
        }
        updateData.accountId = swapAccountId;
        updateData.passwordUsedEncrypted = claimedAcc[0].passwordEncrypted;
        swapNote = ` — تم تغيير الحساب إلى ${claimedAcc[0].email || `#${swapAccountId}`} بلا خصم جديد`;
      }

      await db.update(rentals).set(updateData).where(eq(rentals.id, rental.id));
      // تحديث حالة الحساب القديم بعد تطبيق التعديل (حتى لا يظل محتكراً بهذا الاشتراك)
      if (oldAccountIdToRefresh) await refreshAccountStatus(oldAccountIdToRefresh).catch(() => {});
      await audit(user, "RENTAL_EDITED", "rentals", rental.id, `تعديل بيانات الاشتراك #${rental.id} للعميل: ${customerName || rental.customerId}${swapNote}`);
      return Response.json({ ok: true, message: swapNote ? `تم حفظ التعديلات${swapNote}` : "تم حفظ التعديلات على الاشتراك بنجاح" });
    }

    // ---------- Rollback rental (admin only) ----------
    if (action === "rollbackRental") {
      if (!isAdminRole(user.role)) return jsonError("هذه الصلاحية للمدير فقط", 403);
      const rentalId = Number(b.rentalId);
      const reason = String(b.reason || "استرجاع وإلغاء تفعيل الاشتراك من قبل الإدارة").trim();
      const [rental] = await db.select().from(rentals).where(eq(rentals.id, rentalId)).limit(1);
      if (!rental) return jsonError("الاشتراك غير موجود", 404);
      await revokeCard(rental.id);

      // تحرير البروفايل فوراً ليعود متاحاً
      if (rental.profileId) {
        await db.update(profiles).set({
          isOccupied: false, currentRentalId: null, status: "AVAILABLE", soldAt: null, soldBy: null
        }).where(eq(profiles.id, rental.profileId));
      }

      // تحرير الحساب فوراً
      if (rental.accountId) {
        const [acc] = await db.select().from(accounts).where(eq(accounts.id, rental.accountId)).limit(1);
        if (acc) {
          if (acc.deliveryKind === "INVITE_LINK" || acc.deliveryKind === "LICENSE_KEY") {
            const { sql } = await import("drizzle-orm");
            await db.update(accounts)
              .set({ usedCount: sql`GREATEST(${accounts.usedCount} - 1, 0)`, status: "AVAILABLE", updatedAt: now })
              .where(eq(accounts.id, acc.id));
          } else if (acc.type === "FULL") {
            await db.update(accounts).set({ status: "AVAILABLE", updatedAt: now }).where(eq(accounts.id, acc.id));
          }
          await refreshAccountStatus(acc.id);
        }
      }

      // تحديث حالة الاشتراك إلى REFUNDED
      await db.update(rentals).set({
        status: "REFUNDED",
        refundedAt: now,
        refundReason: reason,
        updatedAt: now,
      }).where(eq(rentals.id, rental.id));

      // تسوية السندات وإعادة رصيد المحفظة إن وجد
      const rentalPayments = await db.select().from(payments).where(eq(payments.rentalId, rental.id));
      for (const p of rentalPayments) {
        await db.update(payments).set({
          status: "REFUNDED",
          rejectionReason: `استرجاع: ${reason}`,
        }).where(eq(payments.id, p.id));

        if (!p.isCredit && (p.transactionRef?.startsWith("WALLET-") || !p.paymentMethodId)) {
          try {
            await refundToWallet({
              userId: rental.createdBy,
              amount: p.amount,
              rentalId: rental.id,
              note: `استرجاع اشتراك: ${reason}`,
              createdBy: user.id,
            });
          } catch (err) {
            console.warn("Wallet refund error during rollback:", err);
          }
        }
      }

      await audit(user, "RENTAL_ROLLBACK", "rentals", rental.id, `استرجاع الاشتراك #${rental.id} — السبب: ${reason} — تحرير الحساب وتسوية المبلغ`);
      return Response.json({ ok: true, message: "تم استرجاع الاشتراك وتحرير الحساب/البروفايل في المخزون وتسوية السجل المالي بنجاح" });
    }

    // ---------- Subscription Trash (admin only) ----------
    if (action === "archiveRental" || action === "restoreRental") {
      if (!isAdminRole(user.role)) return jsonError("هذه الصلاحية للمدير فقط", 403);
      const rentalId = Number(b.rentalId);
      if (!Number.isSafeInteger(rentalId) || rentalId <= 0) return jsonError("رقم الاشتراك غير صالح", 400);
      const archiving = action === "archiveRental";
      if(archiving) await revokeCard(rentalId);
      const outcome = await db.transaction(async (tx) => {
        const [rental] = await tx.select({ id: rentals.id, deletedAt: rentals.deletedAt }).from(rentals).where(eq(rentals.id, rentalId)).for("update");
        if (!rental) return "missing";
        if (archiving === Boolean(rental.deletedAt)) return "unchanged";
        await tx.update(rentals).set({ deletedAt: archiving ? now : null }).where(eq(rentals.id, rentalId));
        await tx.insert(auditLogs).values({
          userId: user.id, username: user.username, action: archiving ? "SOFT_DELETE" : "RESTORE",
          entityType: "rentals", entityId: rentalId,
          details: archiving ? "نقل الاشتراك للمحذوفات دون تحرير المخزون أو تغيير السندات والأرصدة" : "استرجاع اشتراك من المحذوفات",
        }).returning({ id: auditLogs.id });
        return "ok";
      });
      if (outcome === "missing") return jsonError("الاشتراك غير موجود", 404);
      return Response.json({ ok: true, archived: archiving });
    }

    // ---------- Hard delete rental (admin only) ----------
    if (action === "hardDeleteRental") {
      if (!isAdminRole(user.role)) return jsonError("هذه الصلاحية للمدير فقط", 403);
      const rentalId = Number(b.rentalId);
      if (!Number.isSafeInteger(rentalId) || rentalId <= 0) return jsonError("رقم الاشتراك غير صالح", 400);

      if (b.confirmPermanentDelete !== true) return jsonError("يلزم تأكيد الحذف النهائي من سلة المحذوفات", 400);

      await revokeCard(rentalId);
      const result = await db.transaction(async (tx) => {
        const [rental] = await tx.select().from(rentals).where(eq(rentals.id, rentalId)).for("update");
        if (!rental) return null;
        if (!rental.deletedAt) throw jsonError("انقل الاشتراك إلى سلة المحذوفات أولاً", 409);

        // Capture the receipt refs before deletion, but do not delete objects before the database commits.
        const linkedPays = await tx.select({ id: payments.id, amount: payments.amount, status: payments.status, receiptImageData: payments.receiptImageData }).from(payments).where(eq(payments.rentalId, rentalId));
        if(linkedPays.some(hasUnarchivedConfirmedReceipt))throw jsonError("لا يمكن الحذف النهائي قبل تأكيد أرشفة صور السندات المعتمدة في تيليجرام.",409);

        // Keep the complete wallet ledger and leave balances untouched. The FK is nullable;
        // clear only the link to the deleted rental and record the original rent ID in the audit log.
        const detached = await tx.update(walletTransactions).set({ rentalId: null })
          .where(eq(walletTransactions.rentalId, rentalId)).returning({ id: walletTransactions.id });
        if(linkedPays.length)await tx.delete(settings).where(inArray(settings.key,linkedPays.map(p=>RECEIPT_EVIDENCE_PREFIX+p.id)));
        await tx.delete(payments).where(eq(payments.rentalId, rentalId));
        await tx.delete(whatsappLogs).where(eq(whatsappLogs.rentalId, rentalId));
        await tx.delete(rentals).where(eq(rentals.id, rentalId));

        // Do not release a profile already attached to a different subscription.
        if (rental.profileId) {
          const [profile] = await tx.select().from(profiles).where(eq(profiles.id, rental.profileId)).for("update");
          const [anotherRental] = await tx.select({ id: rentals.id }).from(rentals).where(
            and(eq(rentals.profileId, rental.profileId), inArray(rentals.status, ["ACTIVE", "ENDED", "COMPLETED"]))
          ).limit(1);
          if (profile && !anotherRental && (profile.currentRentalId == null || profile.currentRentalId === rentalId)) {
            await tx.update(profiles).set({
              isOccupied: false, currentRentalId: null, status: "AVAILABLE", soldAt: null, soldBy: null,
              customerName: null, endDate: null,
            }).where(eq(profiles.id, rental.profileId));
          }
        }

        if (rental.accountId) {
          const [acc] = await tx.select().from(accounts).where(eq(accounts.id, rental.accountId)).for("update");
          if (acc) {
            if ((acc.deliveryKind === "INVITE_LINK" || acc.deliveryKind === "LICENSE_KEY") &&
                !["REFUNDED", "REJECTED"].includes(rental.status) && linkedPays.length > 0) {
              // Reject/refund paths may have already returned the usage; don't decrement twice.
              await tx.update(accounts)
                .set({ usedCount: sql`GREATEST(${accounts.usedCount} - 1, 0)`, updatedAt: now })
                .where(eq(accounts.id, acc.id));
            }
            await refreshAccountStatus(acc.id, tx);
          }
        }

        // The audit entry is part of the same transaction: preserve the link from ledger rows
        // to the deleted operation, without changing amounts, history, or balances.
        await tx.insert(auditLogs).values({
          userId: user.id, username: user.username, action: "RENTAL_HARD_DELETED",
          entityType: "rentals", entityId: rentalId,
          details: `تم حذف الاشتراك #${rentalId} — السندات المحذوفة: ${linkedPays.map((p) => `#${p.id} (${p.amount}، ${p.status})`).join(", ") || "لا توجد"} — حركات المحفظة المحفوظة: ${detached.map((r) => r.id).join(", ") || "لا توجد"}`,
        }).returning({ id: auditLogs.id });
        return { linkedPays };
      });
      if (!result) return jsonError("الاشتراك غير موجود أو حُذف مسبقاً", 404);

      // Clean up temporary receipt objects only after all database changes succeeded.
      const refs = new Set(result.linkedPays.map((p) => p.receiptImageData).filter(isStorageRef));
      for (const ref of refs) {
        if (!ref) continue;
        // Another payment may refer to the same object; preserve it if so.
        const [stillUsed] = await db.select({ id: payments.id }).from(payments).where(eq(payments.receiptImageData, ref)).limit(1).catch(() => [{ id: -1 }]);
        if (!stillUsed) await deleteReceiptFromStorage(ref);
      }

      return Response.json({ ok: true, message: "تم حذف الاشتراك مع الحفاظ على حركات المحفظة والأرصدة" });
    }

    // ---------- Free a profile (admin removed customer manually on platform) ----------
    if (action === "freeProfile") {
      const [rental] = await db.select().from(rentals).where(eq(rentals.id, Number(b.rentalId))).limit(1);
      if (!rental) return jsonError("اشتراك غير موجود", 404);
      await revokeCard(rental.id);
      await db.update(rentals).set({ status: "CLOSED", updatedAt: now }).where(eq(rentals.id, rental.id));
      if (rental.profileId) await db.update(profiles).set({ isOccupied: false, currentRentalId: null, status: "AVAILABLE", soldAt: null, soldBy: null }).where(eq(profiles.id, rental.profileId));
      if (rental.accountId) {
        // If no active/ended rentals remain on a PROFILE account -> require password change before resale
        const remaining = await db.select({ id: rentals.id }).from(rentals)
          .where(and(eq(rentals.accountId, rental.accountId), eq(rentals.status, "ACTIVE")));
        const endedLeft = await db.select({ id: rentals.id }).from(rentals)
          .where(and(eq(rentals.accountId, rental.accountId), eq(rentals.status, "ENDED")));
        const [acc] = await db.select().from(accounts).where(eq(accounts.id, rental.accountId)).limit(1);
        if (acc?.type === "PROFILE" && !remaining.length && !endedLeft.length) {
          await db.update(accounts).set({ status: "NEEDS_PASSWORD_CHANGE", updatedAt: now }).where(eq(accounts.id, acc.id));
        } else {
          await refreshAccountStatus(rental.accountId);
        }
        await audit(user, "PROFILE_FREED", "rentals", rental.id, "تأكيد إزالة العميل من البروفايل يدوياً وتحرير البروفايل");
        return Response.json({ ok: true, needsPasswordChange: !remaining.length && !endedLeft.length });
      }
      await audit(user, "RENTAL_CLOSED", "rentals", rental.id, "إغلاق طلب (عند الطلب)");
      return Response.json({ ok: true, needsPasswordChange: false });
    }

    // ---------- Confirm password changed ----------
    if (action === "confirmPasswordChange") {
      const accountId = Number(b.accountId); const newPassword = String(b.newPassword || "");
      if (!newPassword) return jsonError("أدخل كلمة المرور الجديدة التي وضعتها في المنصة");
      const [acc] = await db.select().from(accounts).where(eq(accounts.id, accountId)).limit(1);
      if (!acc) return jsonError("حساب غير موجود", 404);
      const active = await db.select({ id: rentals.id }).from(rentals).where(and(eq(rentals.accountId, accountId), eq(rentals.status, "ACTIVE")));
      if (active.length) return jsonError("لا يمكن تغيير كلمة المرور — توجد اشتراكات نشطة على الحساب ستتضرر", 409);
      if (acc.type === "PROFILE") {
        const ended = await db.select({ id: rentals.id }).from(rentals).where(and(eq(rentals.accountId, accountId), eq(rentals.status, "ENDED")));
        if (ended.length) return jsonError("أزل العملاء المنتهية فترتهم من البروفايلات أولاً، ثم غيّر كلمة المرور", 409);
      }
      await revokeCardsForAccount(accountId);
      await db.update(rentals).set({ status: "CLOSED", updatedAt: now }).where(and(eq(rentals.accountId, accountId), eq(rentals.status, "ENDED")));
      await db.update(accounts).set({ passwordEncrypted: encryptText(newPassword), status: "AVAILABLE", updatedAt: now }).where(eq(accounts.id, accountId));
      await audit(user, "PASSWORD_CHANGED", "accounts", accountId, `تأكيد تغيير كلمة مرور ${acc.email} وإعادته للمخزون`);
      return Response.json({ ok: true });
    }

    // ---------- Activate an order (mode-aware) ----------
    if (action === "activateRental") {
      const rentalId = Number(b.rentalId);
      const [rental] = await db.select().from(rentals).where(eq(rentals.id, rentalId)).limit(1);
      if (!rental) return jsonError("طلب غير موجود", 404);
      if (rental.activationStatus === "ACTIVATED") return jsonError("هذا الطلب مُفعّل مسبقاً", 409);
      const creditPending = await db.select().from(payments).where(and(eq(payments.rentalId,rentalId),eq(payments.isCredit,true),eq(payments.status,"PENDING")));
      if (creditPending.some(creditNeedsApproval)) return jsonError("اعتمد البيع الآجل من المستحقات قبل التفعيل",409);
      await revokeCard(rental.id);
      const [platRow] = await db.select().from(platforms).where(eq(platforms.id, rental.platformId)).limit(1);
      const mode = normalizeDeliveryMode(platRow?.deliveryMode);

      const aLink = String(b.link || "").trim();
      const aNote = String(b.note || "").trim();
      // LINK_ONLY يتطلب الرابط فقط — لا إيميل ولا باسورد ولا PIN
      if (mode === "LINK_ONLY" && !aLink) {
        return jsonError("ضع رابط الاشتراك / الدعوة أولاً ثم أكّد الإرسال");
      }
      // بيانات اختيارية للأنماط الأخرى (تُحفظ فقط إن أُدخلت)
      const aEmail = mode === "LINK_ONLY" ? "" : String(b.email || "").trim();
      const aPass = mode === "LINK_ONLY" ? "" : String(b.password || "").trim();
      const aPin = mode === "LINK_ONLY" ? "" : String(b.pin || "").trim();

      // المدة تبدأ من لحظة التفعيل (الدائم يُحفظ كما هو)
      const patch: Record<string, unknown> = {
        activationStatus: "ACTIVATED",
        activatedEmail: aEmail || null,
        activatedPassword: aPass ? encryptText(aPass) : null,
        activatedLink: aLink || null,
        activatedPin: aPin || null,
        activatedNote: aNote || null,
        activatedAt: now,
        activatedBy: user.id,
        status: "ACTIVE",
        updatedAt: now,
      };
      if (!rental.isLifetime) {
        const days = Math.max(1, rental.durationDays || 30);
        patch.startDate = now;
        patch.endDate = new Date(now.getTime() + days * 86400000);
      }
      await db.update(rentals).set(patch).where(eq(rentals.id, rental.id));

      // التفعيل اعتماد ضمني: أكّد أي سندات معلقة على نفس الطلب وأرشفها في تيليجرام مع حذف المؤقتة
      const pendingPays = await db.select({ id: payments.id }).from(payments)
        .where(and(eq(payments.rentalId, rental.id), eq(payments.status, "PENDING"), eq(payments.isCredit,false)));
      await db.update(payments).set({ status: "CONFIRMED", reviewedBy: user.id, reviewedAt: now, rejectionReason: null })
        .where(and(eq(payments.rentalId, rental.id), eq(payments.status, "PENDING"), eq(payments.isCredit,false)));
      scheduleReceiptArchives(pendingPays.map(pp=>pp.id),user.displayName||user.username);

      const [cust] = await db.select().from(customers).where(eq(customers.id, rental.customerId)).limit(1);
      const [plat] = await db.select().from(platforms).where(eq(platforms.id, rental.platformId)).limit(1);

      // رسالة الواتساب الذكية حسب نوع الاشتراك والمنصة
      const endLabel = rental.isLifetime ? "دائم ♾️" : formatDate(patch.endDate ? new Date(String(patch.endDate)) : new Date(rental.endDate));
      const message = await buildWhatsAppMessage({
        customerName: cust?.name || "",
        customerPhone: cust?.phone || "",
        platformId: plat?.id ?? rental.platformId,
        platformName: plat?.name || "",
        accountType: mode === "LINK_ONLY" ? "LINK_ONLY" : (aPin ? "PROFILE" : "FULL"),
        accountDeliveryKind: mode === "LINK_ONLY" ? "INVITE_LINK" : "CREDENTIALS",
        email: aEmail || "",
        password: aPass || "",
        pin: aPin || "",
        link: aLink || "",
        note: aNote || "",
        endDate: patch.endDate ? new Date(String(patch.endDate)) : new Date(rental.endDate),
        isLifetime: !!rental.isLifetime,
        days: rental.durationDays,
        templateType: "ACTIVATION",
      });

      const hasMeta = !!(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_ID);
      await db.insert(whatsappLogs).values({
        rentalId: rental.id, customerId: cust?.id ?? null, phone: cust?.phone ?? "",
        message, kind: "ACTIVATION", status: hasMeta ? "QUEUED" : "SIMULATED",
      });

      // إشعار الموظف الذي سجّل الطلب
      await notifyAdmin({
        title: mode === "LINK_ONLY" ? "تم إرسال رابط التفعيل" : "تم تفعيل الطلب",
        body: mode === "LINK_ONLY"
          ? `أرسل المدير رابط اشتراك ${cust?.name || ""} (${plat?.name || ""}). اعرضه وأرسله للعميل.`
          : `فعّل المدير اشتراك ${cust?.name || ""} (${plat?.name || ""}). يمكنك الآن عرض البيانات وإرسالها للعميل.`,
        kind: "ACTIVATED",
        href: "/my-sales",
        forUserId: rental.createdBy,
      });

      await audit(user, "RENTAL_ACTIVATED", "rentals", rental.id, `تفعيل طلب ${plat?.name || ""} (${mode}) للعميل ${cust?.name || ""}`);
      return Response.json({ ok: true, rentalId: rental.id, link: aLink, customerPhone: cust?.phone || "", whatsappMessage: message, deliveryMode: mode });
    }

    // ---------- Trash ----------
    if (action === "moveToTrash") {
      const accountId = Number(b.accountId);
      const [acc] = await db.select().from(accounts).where(eq(accounts.id, accountId)).limit(1);
      if (!acc) return jsonError("حساب غير موجود", 404);
      const active = await db.select({ id: rentals.id }).from(rentals).where(and(eq(rentals.accountId, accountId), eq(rentals.status, "ACTIVE")));
      if (active.length && !b.force) return Response.json({ needsConfirmation: true, error: `للحساب ${active.length} اشتراك نشط. نقله للمحذوفات لن يوقف اشتراك العميل على المنصة لكنه سيخفي الحساب من المخزون. متابعة؟` }, { status: 409 });
      await revokeCardsForAccount(accountId);
      await db.update(accounts).set({ isDeleted: true, deletedAt: now, deletedReason: String(b.reason || "بدون سبب مذكور") }).where(eq(accounts.id, accountId));
      await audit(user, "SOFT_DELETE", "accounts", accountId, `نقل ${acc.email} للمحذوفات — ${String(b.reason || "")}`);
      return Response.json({ ok: true });
    }
    if (action === "restore") {
      const accountId = Number(b.accountId);
      await db.update(accounts).set({ isDeleted: false, deletedAt: null, deletedReason: null, updatedAt: now }).where(eq(accounts.id, accountId));
      await refreshAccountStatus(accountId);
      await audit(user, "RESTORE", "accounts", accountId, "استرجاع حساب من سلة المحذوفات");
      return Response.json({ ok: true });
    }
    if (action === "permanentDelete") {
      if (!isAdminRole(user.role)) return jsonError("هذه الصلاحية للمدير فقط", 403);
      if (b.confirmPermanentDelete !== true) return jsonError("يلزم تأكيد الحذف النهائي من سلة المحذوفات", 400);
      const accountId = Number(b.accountId);
      const outcome = await db.transaction(async (tx) => {
        const [account] = await tx.select({ id: accounts.id, isDeleted: accounts.isDeleted }).from(accounts).where(eq(accounts.id, accountId)).for("update");
        if (!account) return "missing";
        if (!account.isDeleted) return "notArchived";
        const hasRentals = await tx.select({ id: rentals.id }).from(rentals).where(eq(rentals.accountId, accountId)).limit(1);
        if (hasRentals.length) return "hasRentals";
        await tx.delete(profiles).where(eq(profiles.accountId, accountId));
        await tx.delete(accounts).where(eq(accounts.id, accountId));
        await tx.insert(auditLogs).values({
          userId: user.id, username: user.username, action: "PERMANENT_DELETE", entityType: "accounts", entityId: accountId, details: "حذف نهائي لحساب في السلة بلا اشتراكات",
        }).returning({ id: auditLogs.id });
        return "deleted";
      });
      if (outcome === "missing") return jsonError("الحساب غير موجود", 404);
      if (outcome === "notArchived") return jsonError("انقل الحساب إلى سلة المحذوفات أولاً", 409);
      if (outcome === "hasRentals") return jsonError("لا يمكن الحذف النهائي لحساب له سجل إيجارات — يبقى في المحذوفات حفاظاً على السجل المالي", 409);
      return Response.json({ ok: true });
    }
    if (action === "emptyTrash") {
      if (!isAdminRole(user.role)) return jsonError("هذه الصلاحية للمدير فقط", 403);
      if (b.confirmPermanentDelete !== true) return jsonError("يلزم تأكيد الحذف النهائي للحسابات من سلة المحذوفات", 400);
      const trashed = await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.isDeleted, true));
      let deletedCount = 0;
      let keptCount = 0;
      for (const t of trashed) {
        const deleted = await db.transaction(async (tx) => {
          const [account] = await tx.select({ id: accounts.id, isDeleted: accounts.isDeleted }).from(accounts).where(eq(accounts.id, t.id)).for("update");
          if (!account?.isDeleted) return false;
          const hasRentals = await tx.select({ id: rentals.id }).from(rentals).where(eq(rentals.accountId, t.id)).limit(1);
          if (hasRentals.length) return false;
          await tx.delete(profiles).where(eq(profiles.accountId, t.id));
          await tx.delete(accounts).where(eq(accounts.id, t.id));
          return true;
        });
        if (deleted) deletedCount++; else keptCount++;
      }
      await audit(user, "TRASH_EMPTIED", "accounts", null, `إفراغ سلة الحسابات: مسح ${deletedCount} حساب نهائياً، وتم الإبقاء على ${keptCount} حساب`);
      return Response.json({
        ok: true, deletedCount, keptCount,
        message: `تم حذف ${deletedCount} حساب نهائياً وإبقاء ${keptCount} حساب. لم تُمس الاشتراكات أو العملاء.`,
      });
    }
    if (action === "restoreProfile") {
      const profileId = Number(b.profileId);
      await revokeCardsForProfile(profileId);
      const reason = String(b.reason || "استرجاع يدوي للبيع").trim();
      const newPinRaw = b.newPin !== undefined ? String(b.newPin).trim() : undefined;
      const [prof] = await db.select().from(profiles).where(eq(profiles.id, profileId)).limit(1);
      if (!prof) return jsonError("البروفايل غير موجود", 404);

      // إذا كان مرتبطاً بطلب إيجار حالي، نغلق الاشتراك
      if (prof.currentRentalId) {
        await db.update(rentals).set({
          status: "CLOSED",
          updatedAt: now,
        }).where(eq(rentals.id, prof.currentRentalId));
      }

      const patch: Partial<typeof profiles.$inferInsert> = {
        status: "AVAILABLE",
        isOccupied: false,
        soldAt: null,
        soldBy: null,
        currentRentalId: null,
      };
      if (newPinRaw !== undefined) {
        patch.pin = newPinRaw || null;
      }

      await db.update(profiles).set(patch).where(eq(profiles.id, profileId));
      await refreshAccountStatus(prof.accountId);
      const auditNote = `استرجاع بروفايل #${prof.profileNo} (${prof.profileName || ""}) — السبب: ${reason}${newPinRaw !== undefined ? ` — PIN جديد: ${newPinRaw || "بدون"}` : ""}`;
      await audit(user, "PROFILE_RESTORED", "profiles", profileId, auditNote);
      return Response.json({ ok: true, message: "تم استرجاع البروفايل وتعيين حالته متاحاً للبيع بنجاح" });
    }

    if (action === "restoreAccount") {
      const accountId = Number(b.accountId);
      await revokeCardsForAccount(accountId);
      const reason = String(b.reason || "استرجاع الحساب يدprop للمخزون").trim();
      const newPassword = b.newPassword ? String(b.newPassword).trim() : undefined;
      const newPin = b.newPin !== undefined ? String(b.newPin).trim() : undefined;
      const [acc] = await db.select().from(accounts).where(eq(accounts.id, accountId)).limit(1);
      if (!acc) return jsonError("الحساب غير موجود", 404);

      // إغلاق أي اشتراكات نشطة على هذا الحساب
      await db.update(rentals).set({
        status: "CLOSED",
        updatedAt: now,
      }).where(and(eq(rentals.accountId, accountId), eq(rentals.status, "ACTIVE")));

      // إذا كان الحساب بروفايلات، تصفير حالة البروفايلات لتكون متاحة
      if (acc.type === "PROFILE") {
        await db.update(profiles).set({
          status: "AVAILABLE",
          isOccupied: false,
          soldAt: null,
          soldBy: null,
          currentRentalId: null,
        }).where(eq(profiles.accountId, accountId));
      }

      const patch: Partial<typeof accounts.$inferInsert> = {
        status: "AVAILABLE",
        updatedAt: now,
      };
      if (newPassword) patch.passwordEncrypted = encryptText(newPassword);
      if (newPin !== undefined) patch.pin = newPin || null;

      await db.update(accounts).set(patch).where(eq(accounts.id, accountId));
      await refreshAccountStatus(accountId);
      await audit(user, "ACCOUNT_RESTORED", "accounts", accountId, `استرجاع الحساب ${acc.email || `#${accountId}`} للمخزون — السبب: ${reason}${newPassword ? " (مع كلمة مرور جديدة)" : ""}`);
      return Response.json({ ok: true, message: "تم استرجاع الحساب للمخزون بنجاح" });
    }
    if (action === "cancelAndRefundToWallet") {
      const rentalId = Number(b.rentalId);
      const reason = String(b.reason || "تعذر توفير الرابط — تم إلغاء الطلب وإرجاع المبلغ للمحفظة");
      const [rental] = await db.select().from(rentals).where(eq(rentals.id, rentalId)).limit(1);
      if (!rental) return jsonError("طلب غير موجود", 404);
      const credit = await db.select({id:payments.id}).from(payments).where(and(eq(payments.rentalId,rental.id),eq(payments.isCredit,true))).limit(1);
      if (credit.length) return jsonError("البيع الآجل لا يُسترد إلى المحفظة تلقائياً؛ راجع المبالغ المقبوضة في المستحقات أولاً",409);
      await revokeCard(rental.id);
      if (rental.status === "REJECTED" || rental.refundedAt) {
        return jsonError("تم إلغاء هذا الطلب أو إرجاعه مسبقاً", 400);
      }
      const [pay] = await db.select().from(payments).where(eq(payments.rentalId, rental.id)).limit(1);
      const refundAmount = pay?.amount ?? 0;
      const targetUserId = rental.createdBy;

      if (refundAmount > 0) {
        await refundToWallet({
          userId: targetUserId,
          amount: refundAmount,
          rentalId: rental.id,
          note: `استرجاع رصيد لإلغاء طلب رقم #${rental.id} (${reason})`,
          createdBy: user.id,
        });
      }

      await db.update(rentals).set({
        status: "REJECTED",
        refundedAt: now,
        refundReason: reason,
        updatedAt: now,
      }).where(eq(rentals.id, rental.id));

      if (pay) {
        await db.update(payments).set({
          status: "REJECTED",
          reviewedBy: user.id,
          reviewedAt: now,
          rejectionReason: reason,
        }).where(eq(payments.id, pay.id));
      }

      if (rental.profileId) {
        await db.update(profiles).set({
          status: "AVAILABLE",
          isOccupied: false,
          currentRentalId: null,
          soldAt: null,
          soldBy: null,
        }).where(eq(profiles.id, rental.profileId));
      }
      if (rental.accountId) {
        await refreshAccountStatus(rental.accountId);
      }

      const [cust] = await db.select().from(customers).where(eq(customers.id, rental.customerId)).limit(1);
      await notifyAdmin({
        title: "إلغاء طلب وإرجاع الرصيد",
        body: `تم إلغاء طلب ${cust?.name || ""} وإرجاع ${refundAmount.toLocaleString()} ر.ي إلى محفظة الموظف.`,
        kind: "REFUND",
        href: "/inbox",
        forUserId: targetUserId,
      });

      await audit(user, "ORDER_CANCELLED_REFUNDED", "rentals", rental.id, `إلغاء الطلب #${rental.id} وإرجاع ${refundAmount} ر.ي للمحفظة — السبب: ${reason}`);
      return Response.json({ ok: true, refundAmount });
    }

    // ---------- Delete an EXPIRED account directly (expired master validity) ----------
    if (action === "deleteExpired") {
      const accountId = Number(b.accountId);
      const [acc] = await db.select().from(accounts).where(eq(accounts.id, accountId)).limit(1);
      if (!acc) return jsonError("حساب غير موجود", 404);
      if (!acc.expiryDate || new Date(acc.expiryDate) >= new Date()) return jsonError("هذا الحساب لم ينتهِ بعد — لا يمكن حذفه كمُنتهٍ", 409);
      const active = await db.select({ id: rentals.id }).from(rentals).where(and(eq(rentals.accountId, accountId), eq(rentals.status, "ACTIVE")));
      if (active.length) return jsonError("لا يمكن حذف حساب عليه اشتراكات نشطة — انتهِ أول", 409);
      await revokeCardsForAccount(accountId);
      await db.update(accounts).set({ isDeleted: true, deletedAt: now, deletedReason: "حساب منتهي الصلاحية — نُقل للمحذوفات" }).where(eq(accounts.id, accountId));
      await audit(user, "EXPIRED_TO_TRASH", "accounts", accountId, "نقل حساب منتهي للمحذوفات");
      return Response.json({ ok: true, movedToTrash: true });
    }

    // ---------- Run daily job manually ----------
    if (action === "runDailyJob") {
      const result = await runDailyJob({ sendAlerts: true });
      const receiptsArchived=isAdminRole(user.role)?await retryConfirmedReceiptArchives().catch(()=>0):0;
      await audit(user, "DAILY_JOB", "system", null, `تشغيل المهمة اليومية: انتهى ${result.endedCount}، تنبيهات ${result.alertsSent}`);
      return Response.json({ ok: true, ...result,receiptsArchived });
    }

    // ---------- Prepare a manual expiry reminder (never mark as sent here) ----------
    if (action === "sendWhatsapp") {
      const rentalId = Number(b.rentalId);
      if (!Number.isSafeInteger(rentalId) || rentalId <= 0) return jsonError("رقم الاشتراك غير صالح");
      const [rental] = await db.select().from(rentals).where(eq(rentals.id, rentalId)).limit(1);
      if (!rental) return jsonError("اشتراك غير موجود", 404);
      if (!isAdminRole(user.role) && rental.createdBy !== user.id) return jsonError("غير مصرح", 403);
      if (!expiryReminderEligible(rental)) return jsonError("التذكير متاح للاشتراك النشط قبل انتهائه بثلاثة أيام", 409);
      const [cust] = await db.select().from(customers).where(eq(customers.id, rental.customerId)).limit(1);
      const [plat] = await db.select().from(platforms).where(eq(platforms.id, rental.platformId)).limit(1);
      if (!cust?.phone || cust.deletedAt) return jsonError("بيانات العميل غير متاحة", 409);
      const tpl = await getSetting("whatsapp_expiry_template", EXPIRY_REMINDER_TEMPLATE);
      const message = expiryReminderMessage(tpl, cust.name, plat?.name ?? "", rental.endDate);
      const [log] = await db.insert(whatsappLogs).values({ rentalId: rental.id, customerId: cust.id, phone: cust.phone, message, kind: "EXPIRY_WARNING", status: "PREPARED" }).returning({id:whatsappLogs.id});
      return Response.json({ ok: true, message, phone: cust.phone, logId: log.id, endDate: new Date(rental.endDate).toISOString() });
    }

    // ---------- Employee confirms they actually pressed Send in WhatsApp ----------
    if (action === "confirmWhatsapp") {
      const rentalId = Number(b.rentalId), logId = Number(b.logId);
      if (!Number.isSafeInteger(rentalId) || rentalId <= 0 || !Number.isSafeInteger(logId) || logId <= 0) return jsonError("بيانات التذكير غير صالحة");
      return await db.transaction(async tx => {
        const [rental] = await tx.select().from(rentals).where(eq(rentals.id,rentalId)).for("update");
        if (!rental || rental.deletedAt) return jsonError("اشتراك غير موجود",404);
        if (!isAdminRole(user.role) && rental.createdBy!==user.id) return jsonError("غير مصرح",403);
        if (rental.isLifetime || !["ACTIVE","ENDED"].includes(rental.status) || new Date(rental.endDate).toISOString()!==String(b.endDate)) return jsonError("تغير الاشتراك؛ حدّث الصفحة",409);
        const [log] = await tx.select().from(whatsappLogs).where(and(eq(whatsappLogs.id,logId),eq(whatsappLogs.rentalId,rentalId),eq(whatsappLogs.kind,"EXPIRY_WARNING"))).for("update");
        if (!log || log.customerId!==rental.customerId || !["PREPARED","SENT"].includes(log.status)) return jsonError("التذكير غير موجود",409);
        if (log.status==="SENT") return Response.json({ok:true, alreadyConfirmed:true});
        if (!expiryReminderEligible({...rental,status:"ACTIVE"},new Date(log.createdAt).getTime())) return jsonError("تغير موعد الاشتراك؛ جهّز تذكيراً جديداً",409);
        const sentAt=new Date();
        await tx.update(whatsappLogs).set({status:"SENT",createdAt:sentAt}).where(eq(whatsappLogs.id,log.id));
        await tx.update(rentals).set({whatsappAlertSent:true,whatsappAlertSentAt:sentAt}).where(eq(rentals.id,rentalId));
        await tx.insert(auditLogs).values({userId:user.id,username:user.username,action:"WHATSAPP_SENT",entityType:"rentals",entityId:rentalId,details:"أكد الموظف إرسال تذكير انتهاء الاشتراك عبر واتساب"}).returning({id:auditLogs.id});
        return Response.json({ok:true});
      });
    }

    // ---------- Compensate & Replace Profile / Account (One-click) ----------
    if (action === "compensateReplacement") {
      const rentalId = Number(b.rentalId);
      const reason = String(b.reason || "تعويض واستبدال بروفايل جديد للعميل");
      const [rental] = await db.select().from(rentals).where(eq(rentals.id, rentalId)).limit(1);
      if (!rental) return jsonError("الطلب أو الاشتراك غير موجود", 404);
      if(!canManageInventory&&!canConfirmOrders)return jsonError("غير مصرح",403);
      await revokeCard(rental.id);

      const [plat] = await db.select().from(platforms).where(eq(platforms.id, rental.platformId)).limit(1);
      const [cust] = await db.select().from(customers).where(eq(customers.id, rental.customerId)).limit(1);
      if (!plat || !cust) return jsonError("بيانات المنصة أو العميل غير مكتملة", 400);

      const isProfile = !!rental.profileId;
      let newAccount: any = null;
      let newProfile: any = null;

      if (isProfile) {
        // البحث عن بروفايل متاح لنفس المنصة — حسابات البروفايلات قد تكون مشغولة جزئياً
        // (status قد تكون RENTED مع بروفايلات فارغة) فلا يُشترط حساب AVAILABLE
        const availProfiles = await db
          .select({
            profile: profiles,
            account: accounts,
          })
          .from(profiles)
          .innerJoin(accounts, eq(profiles.accountId, accounts.id))
          .where(
            and(
              eq(accounts.platformId, plat.id),
              eq(accounts.isDeleted, false),
              ne(accounts.status, "NEEDS_PASSWORD_CHANGE"),
              eq(profiles.status, "AVAILABLE"),
              eq(profiles.isOccupied, false)
            )
          )
          .limit(1);

        if (!availProfiles.length) {
          return jsonError(`لا يوجد بروفايل متاح حالياً لمنصة "${plat.name}" للتعويض الفوري. يرجى تزويد المخزون أولاً.`, 409);
        }

        newProfile = availProfiles[0].profile;
        newAccount = availProfiles[0].account;

        // إخلاء البروفايل القديم أولاً (حجز مشروط — لا يُحرَّر أكثر من مرة)
        if (rental.profileId) {
          await db.update(profiles).set({
            isOccupied: false,
            currentRentalId: null,
            status: "AVAILABLE",
            soldAt: null,
            soldBy: null,
          }).where(eq(profiles.id, rental.profileId));
        }

        // تخصيص البروفايل الجديد للطلب — حجز مشروط بحالة فراغه فعلياً (يمنع الازدواج عند تنفيذ متزامن)
        const claimedNew = await db.update(profiles).set({
          isOccupied: true,
          currentRentalId: rental.id,
          status: "SOLD",
          soldAt: now,
          soldBy: user.id,
        })
          .where(and(
            eq(profiles.id, newProfile.id),
            eq(profiles.isOccupied, false),
            eq(profiles.status, "AVAILABLE"),
            // حماية من الازدواج: لا يُحجز بروفايل مرتبط باشتراك نشط/منتهٍ/مكتمل أبداً
            sql`NOT EXISTS (SELECT 1 FROM rentals r WHERE r.profile_id = ${profiles.id} AND r.status IN ('ACTIVE','ENDED','COMPLETED'))`
          ))
          .returning();
        if (!claimedNew.length) {
          return jsonError("البروفايل المعتمد للتعويض تم حجزه للتو — أعد المحاولة واختر آخر", 409);
        }

        // تحديث بيانات الاشتراك
        await db.update(rentals).set({
          accountId: newAccount.id,
          profileId: newProfile.id,
          passwordUsedEncrypted: newAccount.passwordEncrypted,
          status: "ACTIVE",
          updatedAt: now,
        }).where(eq(rentals.id, rental.id));

        if (rental.accountId) await refreshAccountStatus(rental.accountId);
        if (newAccount.id !== rental.accountId) await refreshAccountStatus(newAccount.id);

      } else {
        // حساب كامل
        const availAccounts = await db
          .select()
          .from(accounts)
          .where(
            and(
              eq(accounts.platformId, plat.id),
              eq(accounts.type, "FULL"),
              eq(accounts.isDeleted, false),
              eq(accounts.status, "AVAILABLE")
            )
          )
          .limit(1);

        if (!availAccounts.length) {
          return jsonError(`لا يوجد حساب كامل متاح حالياً لمنصة "${plat.name}" للتعويض الفوري.`, 409);
        }

        newAccount = availAccounts[0];

        // تخصيص الحساب الجديد أولاً — حجز مشروط بحالة توفره فعلياً (يمنع الازدواج عند تنفيذ متزامن)
        const claimedNewAcc = await db.update(accounts).set({ status: "RENTED", updatedAt: now })
          .where(and(eq(accounts.id, newAccount.id), eq(accounts.status, "AVAILABLE")))
          .returning();
        if (!claimedNewAcc.length) {
          return jsonError("الحساب المعتمد للتعويض تم حجزه للتو — أعد المحاولة", 409);
        }

        // تحرير الحساب القديم بعد نجاح حجز الجديد — ما لم يكن مستخدماً باشتراك نشط آخر
        if (rental.accountId && rental.accountId !== newAccount.id) {
          const stillUsed = await db.select({ id: rentals.id }).from(rentals)
            .where(and(eq(rentals.accountId, rental.accountId), eq(rentals.status, "ACTIVE"), ne(rentals.id, rental.id))).limit(1);
          if (!stillUsed.length) {
            await db.update(accounts).set({ status: "AVAILABLE", updatedAt: now }).where(eq(accounts.id, rental.accountId));
          }
        }

        await db.update(rentals).set({
          accountId: newAccount.id,
          passwordUsedEncrypted: newAccount.passwordEncrypted,
          status: "ACTIVE",
          updatedAt: now,
        }).where(eq(rentals.id, rental.id));
      }

      const rawPassword = decryptText(newAccount.passwordEncrypted);
      const rawLicense = decryptText(newAccount.licenseKeyEncrypted);

      // تجهيز رسالة الواتساب الذكية للاعتذار والتعويض
      const replacementMessage = await buildReplacementMessage({
        customerName: cust.name,
        customerPhone: cust.phone,
        platformId: plat.id,
        platformName: plat.name,
        accountType: isProfile ? "PROFILE" : "FULL",
        accountDeliveryKind: newAccount.deliveryKind,
        email: newAccount.email,
        password: rawPassword,
        profileName: newProfile ? (newProfile.profileName || `بروفايل ${newProfile.profileNo}`) : null,
        profileNo: newProfile?.profileNo ?? null,
        pin: newProfile?.pin || (isProfile ? newAccount.pin : ""),
        link: newAccount.inviteLink,
        licenseKey: rawLicense,
        endDate: rental.endDate,
        isLifetime: rental.isLifetime,
        reason,
      });

      await audit(user, "RENTAL_REPLACEMENT", "rentals", rental.id, `تعويض العميل ${cust.name} ببيانات جديدة لمنصة ${plat.name} — السبب: ${reason}`);

      return Response.json({
        ok: true,
        message: "تم سحب الحساب/البروفايل الجديد بنجاح وتجهيز رسالة التعويض",
        whatsappMessage: replacementMessage,
        customerPhone: cust.phone,
        newCredentials: {
          email: newAccount.email,
          password: rawPassword,
          profileName: newProfile ? (newProfile.profileName || `بروفايل ${newProfile.profileNo}`) : null,
          profileNo: newProfile?.profileNo ?? null,
          pin: newProfile?.pin || (isProfile ? newAccount.pin : ""),
          link: newAccount.inviteLink,
          licenseKey: rawLicense,
        }
      });
    }

    return jsonError("إجراء غير معروف");
  } catch (e) { if (e instanceof Response) return e; console.error(e); return jsonError("خطأ في الخادم", 500); }
}

export async function POST(req: Request) {
  if(!smartCardEnabled())return postImpl(req);
  try {
    await requireUser();
    const b=await req.clone().json().catch(()=>({}));if(!["confirmPayment","rejectPayment","editRental","rollbackRental","archiveRental","restoreRental","hardDeleteRental","freeProfile","confirmPasswordChange","activateRental","moveToTrash","restore","permanentDelete","emptyTrash","restoreProfile","restoreAccount","cancelAndRefundToWallet","deleteExpired","compensateReplacement"].includes(String(b.action)))return postImpl(req);
    return await withSmartCardLock(()=>postImpl(req));
  } catch(e) {
    if(e instanceof Response)return e;
    return Response.json({error:"تعذر تأمين عملية الاشتراك. حاول مرة أخرى."},{status:503});
  }
}
