import { assessReceipt, normalizeEvidence, RECEIPT_EVIDENCE_PREFIX, type ReceiptAssessment } from "@/lib/receipt-validation";
import { randomUUID } from "node:crypto";
import { CREDIT_ORDER_PREFIX, firstInstallmentRef, validCreditAmounts, splitCredit, creditNeedsApproval } from "@/lib/credit-contract";
import { smartCardEnabled } from "@/lib/smart-card-client";
import { withSmartCardLock, revokeCard } from "@/lib/smart-card-guard";
import { db } from "@/db";
import { accounts, profiles, customers, rentals, payments, platforms, walletBalances, paymentMethods, settings } from "@/db/schema";
import { and, asc, desc, eq, inArray, isNull, isNotNull, lt, ne, or, sql } from "drizzle-orm";
import { deductFromWallet, refundToWallet } from "@/lib/wallet";
import { requireUser, audit, jsonError } from "@/lib/auth";
import { isAdminRole } from "@/lib/roles";
import { ensureSeeded } from "@/lib/seed";
import { encryptText, decryptText, hashText } from "@/lib/crypto";
import { ALLOWED_DURATIONS, addDays, cleanPhone, phoneVariants, formatDate, renderTemplate } from "@/lib/constants";
import { getSetting, refreshAccountStatus, runDailyJob } from "@/lib/engine";
import { normalizeDeliveryMode, lifetimeEndDate, type DeliveryMode } from "@/lib/delivery";
import { notifyAdmin, type NotifyInput } from "@/lib/notify";
import { receiptNotification } from "@/lib/push-contract";
import { buildWhatsAppMessage } from "@/lib/whatsapp";
import { uploadTempReceipt, deleteReceiptFromStorage, isStorageRef, isSupabaseStorageConfigured, parseDataUrlImage } from "@/lib/supabase-storage";
import { triggerAutoTelegramBackupIfDue } from "@/lib/backup";

export const dynamic = "force-dynamic";

/** Customer lookup by phone (employee-safe: no account credentials). */
export async function GET(req: Request) {
  try {
    await ensureSeeded();
    await requireUser();
    const phone = cleanPhone(new URL(req.url).searchParams.get("phone") || "");
    if (phone.length < 7) return Response.json({ customer: null, rentals: [] });
    const [customer] = await db.select().from(customers)
      .where(inArray(customers.phone, phoneVariants(phone))).limit(1);
    if (!customer) return Response.json({ customer: null, rentals: [] });
    if (customer.deletedAt) return Response.json({ customer: null, archivedCustomer: true, rentals: [], message: "هذا الرقم لعميل في سلة المحذوفات؛ استعده أولاً." });
    const rows = await db.select({
      id: rentals.id, platformId: rentals.platformId, status: rentals.status, rentalType: rentals.rentalType,
      startDate: rentals.startDate, endDate: rentals.endDate, durationDays: rentals.durationDays,
      platformName: platforms.name, profileId: rentals.profileId, accountType: accounts.type,
      profileNo: profiles.profileNo, accountId: rentals.accountId,
    }).from(rentals).innerJoin(platforms, eq(rentals.platformId, platforms.id)).leftJoin(accounts, eq(rentals.accountId, accounts.id))
      .leftJoin(profiles, eq(rentals.profileId, profiles.id))
      .where(and(eq(rentals.customerId, customer.id), isNull(rentals.deletedAt))).orderBy(desc(rentals.createdAt)).limit(20);
    const orderCount = rows.length;
    const tag = orderCount >= 3 ? "VIP" : orderCount >= 1 ? "ACTIVE" : "NEW";
    const archivedHeld = await db.select({ platformId: rentals.platformId }).from(rentals).where(and(
      eq(rentals.customerId, customer.id), isNotNull(rentals.deletedAt), inArray(rentals.status, ["ACTIVE", "ENDED"])
    ));
    return Response.json({ customer, rentals: rows, orderCount, tag, archivedHeldPlatformIds: [...new Set(archivedHeld.map((r) => r.platformId))] });
  } catch (e) { if (e instanceof Response) return e; return jsonError("خطأ في الخادم", 500); }
}

async function postImpl(req: Request) {
  let walletDeducted = false;
  let chargedUserId: number | null = null;
  let chargedAmount = 0;
  let latestWalletBalance: number | null = null;
  let storedReceiptRef: string | null = null;

  try {
    await ensureSeeded();
    const user = await requireUser();
    await runDailyJob({ sendAlerts: false });
    const b = await req.json().catch(() => ({}));
    const platformId = Number(b.platformId);
    const preferredAccountId = Number(b.accountId || 0) || (b.renewalMode === "MOVE" ? Number(b.newAccountId || 0) : 0);
    const durationDays = Number(b.durationDays);
    const paymentType = b.paymentType === "WALLET" ? "WALLET" : b.paymentType === "CREDIT" ? "CREDIT" : "RECEIPT";
    const paymentMethodId = paymentType === "WALLET" || paymentType === "CREDIT" ? null : Number(b.paymentMethodId);
    const transactionRef = paymentType === "WALLET"
      ? (b.transactionRef || `WALLET-${Date.now().toString().slice(-6)}`)
      : paymentType === "CREDIT"
        ? CREDIT_ORDER_PREFIX + randomUUID()
        : String(b.transactionRef || "").trim();
    const amount = Number(b.amount || 0);
    let receiptAssessment:ReceiptAssessment|null=null;
    const creditPaidNow = paymentType === "CREDIT" ? Number(b.creditPaidNow ?? 0) : 0;
    if (paymentType === "CREDIT" && !validCreditAmounts(amount, creditPaidNow)) return jsonError("مبلغ القسط غير صالح");
    const receipt: string = paymentType === "WALLET" || paymentType === "CREDIT" ? "" : String(b.receiptImageData || "");
    const customerName = String(b.customerName || "").trim();
    const customerPhone = cleanPhone(String(b.customerPhone || ""));
    const forceNew = b.mode === "NEW" || (preferredAccountId > 0 && b.renewalMode !== "MOVE");
    const deliverySource = b.deliverySource === "MANUAL" ? "MANUAL" : "AUTO";
    const manualEmail = String(b.manualEmail || "").trim();
    const manualPassword = String(b.manualPassword || "");
    const manualLink = String(b.manualLink || "").trim();
    const manualCode = String(b.manualCode || "").trim();
    const manualNote = String(b.manualNote || "").trim();
    const manualProfileName = String(b.manualProfileName || "").trim();
    const manualPin = String(b.manualPin || "").trim();

    const rawType = b.accountType ?? b.saleType;
    const saleType = rawType === "FULL" || rawType === "FULL_PROFILE" ? "FULL" : rawType === "PROFILE" ? "PROFILE" : "AUTO";

    // الاختيار اليدوي للبروفايل + وضع التجديد (نفس الحساب أو النقل لحساب آخر)
    const renewalMode = b.renewalMode === "MOVE" ? "MOVE" : "SAME";
    const newProfileId = Number(b.newProfileId || 0);
    const newAccountId = Number(b.newAccountId || 0);
    // مطابقة البروفايل المطلوب: إما profile_id مباشرة أو account_id + profile_number — لا تُهمَل أي طريقة إرسال
    let requestedProfileId = Number(b.profileId || 0) || (renewalMode === "MOVE" ? newProfileId : 0);
    if (!requestedProfileId) {
      const accForNo = Number(b.accountId || 0) || Number(b.newAccountId || 0);
      const noRaw = b.profileNumber ?? b.profileNo ?? b.profile_number;
      const profNo = Number(noRaw);
      if (accForNo > 0 && Number.isFinite(profNo) && profNo > 0 && String(noRaw).trim() !== "") {
        const [resolvedProfile] = await db.select({ id: profiles.id }).from(profiles)
          .where(and(eq(profiles.accountId, accForNo), eq(profiles.profileNo, profNo))).limit(1);
        if (!resolvedProfile) {
          return jsonError(`لا يوجد بروفايل رقم ${profNo} داخل الحساب #${accForNo} — تأكد من المطابقة`, 404);
        }
        requestedProfileId = resolvedProfile.id;
      }
    }

    if (!platformId) return jsonError("اختر المنصة أولاً");
    if (!Number.isFinite(amount) || amount <= 0) return jsonError("أدخل سعر الاشتراك يدوياً");
    if (customerPhone.length < 7) return jsonError("أدخل رقم واتساب العميل بشكل صحيح");

    // A trashed customer retains the original phone, so no duplicate customer or sale is created.
    const [existingCustomer] = await db.select({ deletedAt: customers.deletedAt }).from(customers)
      .where(inArray(customers.phone, phoneVariants(customerPhone))).limit(1);
    if (existingCustomer?.deletedAt) return jsonError("هذا العميل في سلة المحذوفات؛ استعده أولاً قبل البيع أو التجديد.", 409);

    {
      const [archivedRenewal] = await db.select({ id: rentals.id }).from(rentals)
        .innerJoin(customers, eq(rentals.customerId, customers.id))
        .where(and(inArray(customers.phone, phoneVariants(customerPhone)), eq(rentals.platformId, platformId),
          isNotNull(rentals.deletedAt), inArray(rentals.status, ["ACTIVE", "ENDED"]))).limit(1);
      // Do not silently sell a duplicate while an old subscription for this platform is still held in Trash.
      const [activeRenewal] = archivedRenewal ? await db.select({ id: rentals.id }).from(rentals)
        .innerJoin(customers, eq(rentals.customerId, customers.id))
        .where(and(inArray(customers.phone, phoneVariants(customerPhone)), eq(rentals.platformId, platformId),
          isNull(rentals.deletedAt), inArray(rentals.status, ["ACTIVE", "ENDED"]))).limit(1) : [];
      if (archivedRenewal && !activeRenewal) return jsonError("يوجد اشتراك سابق لهذه المنصة ما زال محجوزاً في سلة المحذوفات. استعده أولاً قبل البيع أو التجديد.", 409);
    }

    // ---------- صلاحيات طرق البيع لكل موظف (المدير لا يُقيَّد) ----------
    if (!isAdminRole(user.role)) {
      if (paymentType === "RECEIPT" && user.allowBankSale === false) {
        return jsonError("البيع عبر السند البنكي غير مفعل لحسابك — راجع المدير", 403);
      }
      if (paymentType === "WALLET" && user.allowWalletSale === false) {
        return jsonError("البيع من المحفظة غير مفعل لحسابك — راجع المدير", 403);
      }
      if (paymentType === "CREDIT" && user.allowCreditSale !== true) {
        return jsonError("البيع الآجل غير مفعل لحسابك — راجع المدير لتفعيله", 403);
      }
    }

    if (paymentType === "WALLET") {
      // التحقق المسبق من توفر رصيد كافٍ في المحفظة دون الخصم قبل الأوان
      const [balRow] = await db
        .select({ balance: walletBalances.balance })
        .from(walletBalances)
        .where(eq(walletBalances.userId, user.id))
        .limit(1);
      const currentBalance = balRow?.balance ?? 0;
      if (currentBalance < amount) {
        return jsonError(
          `رصيد المحفظة غير كافٍ لإتمام العملية — المتاح: ${currentBalance.toLocaleString()} ر.ي والمطلوب: ${amount.toLocaleString()} ر.ي`,
          400
        );
      }
    } else if (paymentType === "CREDIT") {
      // البيع الآجل يبقى قيد اعتماد المدير قبل تسليم البيانات.
      const dupCredit = await db.select({ id: payments.id }).from(payments)
        .where(eq(payments.transactionRef, transactionRef)).limit(1);
      if (dupCredit.length) return jsonError("رقم العملية الآجلة مُستخدم سابقاً", 409);
    } else {
      if (!paymentMethodId || !transactionRef) return jsonError("يجب اختيار البنك وإدخال رقم العملية لإتمام العملية");
      if (!receipt || !receipt.startsWith("data:image")) return jsonError("إرفاق صورة السند إلزامي — صوّر السند أو ارفعه من الألبوم");
      if(!Number.isSafeInteger(amount)||amount<=0||amount>2147483647)return jsonError("حدد سعر الاشتراك بالريال اليمني");
      const evidence=normalizeEvidence(b.receiptEvidence);
      if(!evidence)return jsonError("حدّث التطبيق وأعد قراءة بيانات السند");
      const [bank]=await db.select({name:paymentMethods.name}).from(paymentMethods).where(eq(paymentMethods.id,paymentMethodId!)).limit(1);
      if(!bank)return jsonError("البنك غير موجود");
      receiptAssessment=assessReceipt(amount,bank.name,evidence);
      if(receiptAssessment.status==="SHORT")return jsonError("المبلغ ناقص "+receiptAssessment.shortage+" ريال يمني؛ راجع سعر الاشتراك والسند",400);
      if (receipt.length > 2_200_000) return jsonError("صورة السند كبيرة جداً، أعد تصويرها");
      if (!isSupabaseStorageConfigured()) return jsonError("تخزين السندات غير متاح؛ لم تُحفظ العملية أو الصورة داخل قاعدة البيانات",503);
      const parsedReceipt=parseDataUrlImage(receipt);
      if (!parsedReceipt || !parsedReceipt.buffer.length || !["image/jpeg","image/jpg","image/png","image/webp"].includes(parsedReceipt.mimeType))return jsonError("صورة السند غير صالحة، أعد رفعها");

      const dupRef = await db.select({ id: payments.id }).from(payments)
        .where(and(eq(payments.paymentMethodId, paymentMethodId), eq(payments.transactionRef, transactionRef))).limit(1);
      if (dupRef.length) return jsonError("هذا السند مُستخدَم سابقاً — نفس البنك ورقم العملية مسجلان من قبل", 409);
      const receiptHash = hashText(receipt);
      const dupImg = await db.select({ id: payments.id }).from(payments).where(eq(payments.receiptHash, receiptHash)).limit(1);
      if (dupImg.length) return jsonError("صورة السند هذه مُستخدمة سابقاً في عملية أخرى", 409);
    }

    const receiptHashValue = receipt ? hashText(receipt) : null;
    async function getStoredReceiptRef(): Promise<string | null> {
      if (!receipt || paymentType === "WALLET") return null;
      if (storedReceiptRef) return storedReceiptRef;
      const uploaded = await uploadTempReceipt(receipt, transactionRef);
      if(!isStorageRef(uploaded))throw new Error("تعذر رفع السند إلى التخزين المؤقت؛ لن تُحفظ الصورة داخل قاعدة البيانات.");
      storedReceiptRef = uploaded;
      return storedReceiptRef;
    }

    let effectivePaymentMethodId = paymentMethodId ?? null;
    if (paymentType === "WALLET") {
      try {
        const [wMethod] = await db.select({ id: paymentMethods.id }).from(paymentMethods).where(eq(paymentMethods.name, "المحفظة")).limit(1);
        if (wMethod) {
          effectivePaymentMethodId = wMethod.id;
        } else {
          const [created] = await db.insert(paymentMethods).values({ name: "المحفظة" }).returning({ id: paymentMethods.id });
          if (created) effectivePaymentMethodId = created.id;
        }
      } catch (pmErr) {
        console.warn("[Wallet] Could not resolve paymentMethodId for wallet:", pmErr);
      }
      if (!effectivePaymentMethodId) {
        try {
          const [first] = await db.select({ id: paymentMethods.id }).from(paymentMethods).limit(1);
          if (first) effectivePaymentMethodId = first.id;
        } catch {}
      }
    }

    async function processWalletDeduction(rentalId: number, noteText: string) {
      if (paymentType !== "WALLET") return;
      const deducted = await deductFromWallet({
        userId: user.id,
        amount,
        note: noteText,
        rentalId,
        createdBy: user.id,
      });
      walletDeducted = true;
      chargedUserId = user.id;
      chargedAmount = amount;
      latestWalletBalance = deducted.balanceAfter;
    }

    const [platform] = await db.select().from(platforms).where(eq(platforms.id, platformId)).limit(1);
    if (!platform) {
      return jsonError("منصة غير موجودة");
    }

    const mode: DeliveryMode = normalizeDeliveryMode(platform.deliveryMode);
    const isLinkMode = mode === "LINK_ONLY" || (b.deliverySource === "MANUAL" && !!b.manualLink) || (b.deliveryKind === "INVITE_LINK");
    const lifetime = !!platform.isLifetime || (isLinkMode && (!durationDays || durationDays <= 0));
    const days = lifetime ? 0 : (durationDays || 0);
    if (!lifetime && !isLinkMode && (!Number.isInteger(days) || days < 1 || days > 3650)) {
      if (walletDeducted && chargedUserId) await refundToWallet({ userId: chargedUserId, amount: chargedAmount, note: "استرجاع: مدة اشتراك غير صالحة" });
      return jsonError("أدخل مدة الاشتراك بالأيام، من يوم واحد حتى 3650 يوماً");
    }

    const customerEmail = String(b.customerEmail || "").trim();
    const customerExtra = String(b.customerExtra || "").trim();
    const emailRequired = mode === "ON_DEMAND_EMAIL" || (mode === "INSTANT_INVENTORY" && platform.requiresCustomerEmail);
    if (emailRequired && !customerEmail) {
      if (walletDeducted && chargedUserId) await refundToWallet(chargedUserId, chargedAmount, "استرجاع: مطلوب إيميل العميل");
      return jsonError("هذا الاشتراك يتطلب إيميل العميل للتفعيل — اطلبه من العميل وأدخله أولاً");
    }

    let [customer] = await db.select().from(customers)
      .where(inArray(customers.phone, phoneVariants(customerPhone))).limit(1);
    if (customer?.deletedAt) {
      if (walletDeducted && chargedUserId) {
        await refundToWallet({ userId: chargedUserId, amount: chargedAmount, note: "استرجاع: العميل في سلة المحذوفات" });
        walletDeducted = false;
      }
      return jsonError("هذا العميل في سلة المحذوفات؛ استعده أولاً قبل البيع أو التجديد.", 409);
    }
    if (!customer) {
      if (!customerName) {
        if (walletDeducted && chargedUserId) await refundToWallet(chargedUserId, chargedAmount, "استرجاع: اسم العميل مفقود");
        return jsonError("أدخل اسم العميل الجديد");
      }
      [customer] = await db.insert(customers).values({ name: customerName, phone: customerPhone }).returning();
    }

    const now = new Date();
    const paymentStatus = paymentType === "WALLET" ? "CONFIRMED" : "PENDING";

    let receiptPaymentId:number|null=null;
    async function notifySale(input?:NotifyInput) {
      if(paymentType==="RECEIPT"&&receiptPaymentId!==null){
        await notifyAdmin(receiptNotification(receiptPaymentId,amount));
      }else if(input)await notifyAdmin(input);
    }
    async function recordSalePayment(row: typeof payments.$inferInsert) {
      if(paymentType==="RECEIPT"){
        if(!receiptAssessment)throw new Error("بيانات السند غير مكتملة");
        const assessment=receiptAssessment;
        // Metadata is small text only, not an image. Save it atomically with the
        // existing YER price/payment; never substitute the OCR amount for that price.
        receiptPaymentId=await db.transaction(async tx=>{
          const [saved]=await tx.insert(payments).values(row).returning({id:payments.id});
          await tx.insert(settings).values({key:RECEIPT_EVIDENCE_PREFIX+saved.id,value:JSON.stringify(assessment),updatedAt:new Date()}).returning({id:settings.id});
          return saved.id;
        });
        return;
      }
      if (paymentType !== "CREDIT" || creditPaidNow === 0) {
        await db.insert(payments).values(paymentType==="CREDIT"?{...row,createdAt:now}:row).returning({id:payments.id});
        return;
      }
      // Insert separately inside one database transaction: HA captures each returned ID
      // and replicates both installments atomically with their original identifiers.
      const parts=splitCredit(amount,creditPaidNow);
      await db.transaction(async tx=>{
        await tx.insert(payments).values({...row,amount:parts.first,transactionRef:firstInstallmentRef(transactionRef)!,status:"PENDING",createdAt:now}).returning({id:payments.id});
        await tx.insert(payments).values({...row,amount:parts.remaining,status:"PENDING",createdAt:now}).returning({id:payments.id});
      });
    }

    // ---------- مسار التسليم اليدوي الفوري ----------
    if (deliverySource === "MANUAL") {
      if (!manualEmail && !manualPassword && !manualLink && !manualCode) {
        return jsonError("أدخل بيانات التسليم اليدوي (إيميل أو كلمة مرور أو رابط أو كود)");
      }
      const neededEnd = lifetime ? lifetimeEndDate() : addDays(now, days);
      const prior = await db.select({ id: rentals.id }).from(rentals).where(eq(rentals.customerId, customer.id)).limit(1);
      const isDirectOneTime = Boolean(lifetime || manualCode);
      const initialStatus = isDirectOneTime && paymentType === "WALLET" ? "COMPLETED" : "ACTIVE";
      const uploadedReceipt = await getStoredReceiptRef();
      const [rental] = await db.insert(rentals).values({
        accountId: null, profileId: null, customerId: customer.id, platformId,
        createdBy: user.id, rentalType: prior.length ? "RENEWAL" : "NEW", startDate: now, endDate: neededEnd,
        durationDays: days, isLifetime: lifetime, status: initialStatus, activationStatus: "ACTIVATED",
        activatedAt: now, activatedBy: user.id,
        deliverySource: "MANUAL",
        manualEmail: manualEmail || null,
        manualPasswordEncrypted: manualPassword ? encryptText(manualPassword) : null,
        manualLink: manualLink || null,
        manualCodeEncrypted: manualCode ? encryptText(manualCode) : null,
        manualNote: manualNote || null,
      }).returning();

      await recordSalePayment({
        rentalId: rental.id, 
        paymentMethodId: effectivePaymentMethodId, 
        transactionRef, 
        amount, 
        receiptImageData: uploadedReceipt, 
        receiptHash: receiptHashValue,
        status: paymentStatus, 
        isCredit: paymentType === "CREDIT",
        reviewedBy: paymentType === "WALLET" ? user.id : null,
        reviewedAt: paymentType === "WALLET" ? now : null,
        durationDays: days, 
        createdBy: user.id,
      });

      await processWalletDeduction(rental.id, `تسليم يدوي: ${platform.name}`);

      const message = await buildWhatsAppMessage({
        customerName: customer.name,
        customerPhone: customer.phone,
        platformId: platform.id,
        platformName: platform.name,
        accountType: saleType,
        accountDeliveryKind: manualLink ? "INVITE_LINK" : (manualCode ? "LICENSE_KEY" : "CREDENTIALS"),
        email: manualEmail,
        password: manualPassword,
        profileName: manualProfileName,
        pin: manualPin,
        link: manualLink,
        licenseKey: manualCode,
        note: manualNote,
        endDate: neededEnd,
        isLifetime: lifetime,
        days,
        templateType: "SALE",
      });

      await notifySale({
        title: paymentType === "WALLET" ? "تسليم يدوي (مدفوع بالمحفظة)" : "طلب تسليم يدوي بانتظار الاعتماد",
        body: `سجّل ${user.displayName || user.username} اشتراك ${customer.name} (${platform.name}) — ${paymentType === "WALLET" ? "خُصم من المحفظة" : "الطلب بانتظار اعتماد المدير"}`,
        kind: "MANUAL_SALE",
        href: "/rentals",
      });

      await audit(user, "MANUAL_SALE", "rentals", rental.id, `تسليم يدوي ${platform.name} — ${customer.name} (${customerPhone}) — ${paymentType}`);
      triggerAutoTelegramBackupIfDue("نسخة احتياطية تلقائية كل 12 ساعة (بعد تسليم يدوي)");

      return Response.json({
        ok: true, rentalId: rental.id, manual: true,
        deliveryMode: mode, deliverySource: "MANUAL", isLifetime: lifetime,
        accountType: saleType,
        message: paymentType === "CREDIT" ? "تم إرسال البيع الآجل للمدير للاعتماد." : paymentType === "WALLET" ? "تم الخصم من المحفظة والتسليم اليدوي بنجاح!" : "تم تسجيل الطلب اليدوي — بانتظار تأكيد المدير للسند.",
        customer: { name: customer.name, phone: customer.phone },
        platformName: platform.name, durationDays: days,
        endDate: neededEnd.toISOString(), paymentStatus,
        walletBalance: latestWalletBalance,
        delivered: paymentType === "WALLET" ? { email: manualEmail, password: manualPassword, profileName: manualProfileName, pin: manualPin, link: manualLink, code: manualCode, note: manualNote } : null,
        whatsappMessage: paymentType === "WALLET" ? message : "",
      });
    }

    // ---------- مسار "عند الطلب" (إيميل / رابط) ----------
    if (mode !== "INSTANT_INVENTORY") {
      const neededEnd = lifetime ? lifetimeEndDate() : addDays(now, days);
      const prior = await db.select({ id: rentals.id }).from(rentals).where(eq(rentals.customerId, customer.id)).limit(1);
      const uploadedReceipt = await getStoredReceiptRef();
      const [rental] = await db.insert(rentals).values({
        accountId: null, profileId: null, customerId: customer.id, platformId,
        createdBy: user.id, rentalType: prior.length ? "RENEWAL" : "NEW", startDate: now, endDate: neededEnd,
        durationDays: days, isLifetime: lifetime, status: "ACTIVE", activationStatus: "PENDING",
        customerEmail: customerEmail || null, customerExtra: customerExtra || null,
      }).returning();

      await recordSalePayment({
        rentalId: rental.id, 
        paymentMethodId: effectivePaymentMethodId, 
        transactionRef, 
        amount, 
        receiptImageData: uploadedReceipt, 
        receiptHash: receiptHashValue,
        status: paymentStatus, 
        isCredit: paymentType === "CREDIT",
        durationDays: days, 
        createdBy: user.id,
      });

      await processWalletDeduction(rental.id, `طلب اشتراك: ${platform.name}`);

      await notifySale({
        title: mode === "LINK_ONLY" ? "طلب رابط — بانتظار الإرسال" : "طلب جديد — بانتظار التفعيل",
        body: `${customer.name} (${platform.name}) — ${paymentType === "WALLET" ? "تم الدفع بالمحفظة" : "بانتظار السند"}`,
        kind: "ACTIVATION",
        href: "/inbox",
      });
      triggerAutoTelegramBackupIfDue("نسخة احتياطية تلقائية كل 12 ساعة (بعد طلب جديد)");

      return Response.json({
        ok: true, rentalId: rental.id, onDemand: true, pendingActivation: true,
        deliveryMode: mode, isLifetime: lifetime,
        message: paymentType === "WALLET" ? "تم استلام الطلب وخصم المبلغ من المحفظة بنجاح، بانتظار التفعيل." : "تم استلام الطلب والسند وإرساله للمدير.",
        customer: { name: customer.name, phone: customer.phone },
        platformName: platform.name, durationDays: days,
        endDate: neededEnd.toISOString(), paymentStatus,
        walletBalance: latestWalletBalance,
      });
    }

    async function respondWithAccount(rentalId: number, acc: typeof accounts.$inferSelect, prof: typeof profiles.$inferSelect | null, endDate: Date, isRenewal: boolean, renewalNote?: string) {
      const accKind = acc.deliveryKind === "INVITE_LINK" || acc.deliveryKind === "LICENSE_KEY" ? acc.deliveryKind : "CREDENTIALS";
      const profileLabel = accKind === "INVITE_LINK" ? "🔗 رابط دعوة" : accKind === "LICENSE_KEY" ? "🎟️ كود ترخيص" : (prof ? (prof.profileName || `بروفايل ${prof.profileNo}`) : (acc.type === "FULL" ? "حساب كامل" : "بروفايل"));
      
      let deliveredData: any = null;
      let waMessage = "";
      // التسليم الفوري للمحفظة فقط؛ البيع الآجل يحتاج اعتماد المدير.
      if (paymentType === "WALLET") {
        const password = acc.passwordEncrypted ? decryptText(acc.passwordEncrypted) : "";
        const code = acc.licenseKeyEncrypted ? decryptText(acc.licenseKeyEncrypted) : "";
        const pin = prof?.pin || (acc.type === "FULL" ? "" : acc.pin) || "";
        waMessage = await buildWhatsAppMessage({
          customerName: customer.name,
          customerPhone: customer.phone,
          platformId: platform.id,
          platformName: platform.name,
          accountType: acc.type,
          accountDeliveryKind: accKind,
          email: acc.email || "",
          password,
          profileName: prof?.profileName || null,
          profileNo: prof?.profileNo || null,
          pin,
          link: acc.inviteLink || "",
          licenseKey: code,
          endDate,
          isLifetime: lifetime,
          days,
          templateType: isRenewal ? "RENEWAL" : "SALE",
        });
        deliveredData = {
          email: acc.email || "",
          password,
          profileName: prof?.profileName || (prof ? `بروفايل ${prof.profileNo}` : ""),
          pin,
          link: acc.inviteLink || "",
          code,
        };
      }

      triggerAutoTelegramBackupIfDue("نسخة احتياطية تلقائية كل 12 ساعة (بعد عملية بيع/تجديد)");
      return Response.json({
        ok: true, rentalId, isRenewal,
        renewalNote: renewalNote || null,
        message: paymentType === "WALLET"
          ? "تم الخصم من المحفظة واعتماد الاشتراك فوراً بنجاح!"
          : paymentType === "CREDIT"
            ? "تم تسجيل البيع الآجل — بانتظار اعتماد المدير قبل التسليم."
            : (isRenewal ? "تم استلام طلب التجديد والسند — بانتظار مراجعة المدير." : "تم استلام طلب الاشتراك والسند — بانتظار مراجعة المدير."),
        customer: { name: customer.name, phone: customer.phone },
        platformName: platform.name,
        accountType: acc.type === "FULL" ? "FULL" : "PROFILE",
        accountDeliveryKind: accKind,
        durationDays: days, isLifetime: lifetime, deliveryMode: mode,
        pendingReview: paymentType !== "WALLET",
        accountLabel: profileLabel,
        endDate: endDate.toISOString(),
        paymentStatus,
        walletBalance: latestWalletBalance,
        delivered: deliveredData,
        whatsappMessage: waMessage,
      });
    }

    // ---------- Renewal path ----------
    if (!forceNew) {
      const candidates = await db.select().from(rentals)
        .where(and(eq(rentals.customerId, customer.id), eq(rentals.platformId, platformId), isNull(rentals.deletedAt)))
        .orderBy(desc(rentals.createdAt));
      const renewable = candidates.find((r) => r.status === "ACTIVE") || candidates.find((r) => r.status === "ENDED");
      if (renewable) {
        const pending=await db.select({isCredit:payments.isCredit,status:payments.status,transactionRef:payments.transactionRef,reviewedAt:payments.reviewedAt}).from(payments)
          .where(and(eq(payments.rentalId,renewable.id),eq(payments.isCredit,true),eq(payments.status,"PENDING")));
        if(pending.some(creditNeedsApproval))return jsonError("هذا الاشتراك بانتظار اعتماد بيع آجل؛ اعتمده أولاً قبل التجديد",409);
      }


      // ===== بحث تلقائي عن بديل شاغر من المخزون (عند تعذّر التجديد على نفس الحساب بعد انتهائه) =====
      const pickRenewalReplacement = async (): Promise<{ profileId: number; accountId: number } | null> => {
        if (!renewable) return null;
        const targetEnd = lifetime ? new Date("2999-12-31") : addDays(now, days);
        if (renewable.profileId) {
          // نوع بروفايل → بروفايل شاغر على حساب سليم بنفس المنصة (الأولوية لما يغطي المدة)
          const rows = await db
            .select({ id: profiles.id, accountId: profiles.accountId })
            .from(profiles)
            .innerJoin(accounts, eq(profiles.accountId, accounts.id))
            .where(and(
              eq(accounts.platformId, platformId),
              eq(accounts.isDeleted, false),
              ne(accounts.status, "NEEDS_PASSWORD_CHANGE"),
              or(isNull(accounts.expiryDate), sql`${accounts.expiryDate} > ${now}`),
              eq(profiles.status, "AVAILABLE"),
              eq(profiles.isOccupied, false),
              sql`NOT EXISTS (SELECT 1 FROM rentals r WHERE r.profile_id = ${profiles.id} AND r.status IN ('ACTIVE','ENDED','COMPLETED'))`
            ))
            .orderBy(
              sql`CASE WHEN ${accounts.expiryDate} IS NULL OR ${accounts.expiryDate} >= ${targetEnd} THEN 0 ELSE 1 END`,
              sql`${accounts.expiryDate} ASC`
            )
            .limit(1);
          return rows.length ? { profileId: rows[0].id, accountId: rows[0].accountId } : null;
        }
        // نوع حساب كامل → حساب FULL شاغر (نفس ترتيب البيع الجديد: يغطي المدة أولاً ثم الأقرب انتهاءً)
        const candidates = await db
          .select()
          .from(accounts)
          .where(and(
            eq(accounts.platformId, platformId),
            eq(accounts.type, "FULL"),
            eq(accounts.isDeleted, false),
            ne(accounts.status, "NEEDS_PASSWORD_CHANGE"),
            or(isNull(accounts.expiryDate), sql`${accounts.expiryDate} > ${now}`)
          ))
          .orderBy(
            sql`CASE WHEN ${accounts.expiryDate} IS NULL OR ${accounts.expiryDate} >= ${targetEnd} THEN 0 ELSE 1 END`,
            sql`${accounts.expiryDate} ASC`
          );
        const free = candidates.find((a) => a.status === "AVAILABLE");
        return free ? { profileId: 0, accountId: free.id } : null;
      };

      // ===== تنفيذ النقل إلى حساب/بروفايل آخر — يُستخدم في وضع MOVE وفي البديل التلقائي =====
      const executeRenewalMove = async (moveProfileId: number, moveAccountId: number, moveKind: "MANUAL" | "AUTO" = "MANUAL") => {
        if (!renewable) return jsonError("الاشتراك غير موجود", 404);
        if (!moveProfileId && !moveAccountId) {
          return jsonError("اختر الحساب أو البروفايل الجديد الذي تريد نقل الاشتراك إليه", 400);
        }
        await revokeCard(renewable.id);

        // 1) احجز الهدف الجديد أولاً (بروفايل يدوي أو حساب كامل)
        let newAcc: typeof accounts.$inferSelect | null = null;
        let newProf: typeof profiles.$inferSelect | null = null;
        if (moveProfileId > 0) {
          const claimed = await db.update(profiles)
            .set({ status: "SOLD", soldAt: now, soldBy: user.id, isOccupied: true, currentRentalId: null })
            .where(and(
              eq(profiles.id, moveProfileId),
              eq(profiles.isOccupied, false),
              or(eq(profiles.status, "AVAILABLE"), isNull(profiles.status)),
              // حماية من الازدواج: لا يُحجز بروفايل مرتبط باشتراك نشط/منتهٍ/مكتمل أبداً
              sql`NOT EXISTS (SELECT 1 FROM rentals r WHERE r.profile_id = ${profiles.id} AND r.status IN ('ACTIVE','ENDED','COMPLETED'))`
            ))
            .returning();
          if (!claimed.length) return jsonError("البروفايل المحدد غير متاح — قد يكون محجوزاً للتو، اختر آخر", 409);
          const [accRow] = await db.select().from(accounts).where(eq(accounts.id, claimed[0].accountId)).limit(1);
          if (!accRow || accRow.isDeleted || accRow.platformId !== platformId || accRow.status === "NEEDS_PASSWORD_CHANGE"
            || (accRow.expiryDate && new Date(accRow.expiryDate) <= now)) {
            await db.update(profiles).set({ isOccupied: false, currentRentalId: null, status: "AVAILABLE", soldAt: null, soldBy: null })
              .where(eq(profiles.id, moveProfileId));
            return jsonError("حساب البروفايل المحدد غير صالح للبيع حالياً", 409);
          }
          newAcc = accRow;
          newProf = claimed[0];
        } else {
          const [accRow] = await db.select().from(accounts).where(eq(accounts.id, moveAccountId)).limit(1);
          if (!accRow || accRow.isDeleted || accRow.platformId !== platformId || accRow.type !== "FULL"
            || accRow.status !== "AVAILABLE" || (accRow.expiryDate && new Date(accRow.expiryDate) <= now)) {
            return jsonError("الحساب المحدد غير متاح للبيع حالياً", 409);
          }
          const claimedAccRows = await db.update(accounts)
            .set({ status: "RENTED", updatedAt: now })
            .where(and(eq(accounts.id, accRow.id), eq(accounts.status, "AVAILABLE")))
            .returning();
          if (!claimedAccRows.length) return jsonError("الحساب المحدد تم حجزه للتو — اختر حساباً آخر", 409);
          newAcc = claimedAccRows[0];
        }

        let rentalMoved = false;
        try {
          // 2) حدّث الاشتراك ليشير للحساب/البروفايل الجديد مع مدّ المدة
          const newEnd = lifetime ? lifetimeEndDate() : (renewable.status === "ACTIVE" ? addDays(new Date(renewable.endDate), days) : addDays(now, days));
          const uploadedReceipt = await getStoredReceiptRef();
          await db.update(rentals).set({
            accountId: newAcc.id,
            profileId: newProf?.id ?? null,
            passwordUsedEncrypted: newAcc.passwordEncrypted,
            status: "ACTIVE",
            startDate: renewable.status === "ACTIVE" ? renewable.startDate : now,
            endDate: newEnd, durationDays: lifetime ? 0 : days, isLifetime: lifetime,
            whatsappAlertSent: false, whatsappAlertSentAt: null, updatedAt: now,
          }).where(eq(rentals.id, renewable.id));
          rentalMoved = true;

          // ربط البروفايل الجديد بالاشتراك نفسه
          if (newProf) {
            await db.update(profiles).set({ currentRentalId: renewable.id, isOccupied: true, status: "SOLD", customerName: customer.name, endDate: newEnd })
              .where(eq(profiles.id, newProf.id));
          }

          // 3) حرّر البروفايل/الحساب القديم ONLY (لا يمس أي بروفايل آخر)
          if (renewable.profileId && (!newProf || renewable.profileId !== newProf.id)) {
            await db.update(profiles)
              .set({ isOccupied: false, currentRentalId: null, status: "AVAILABLE", soldAt: null, soldBy: null })
              .where(eq(profiles.id, renewable.profileId));
          }
          if (renewable.accountId && renewable.accountId !== newAcc.id) {
            const [oldAcc] = await db.select().from(accounts).where(eq(accounts.id, renewable.accountId)).limit(1);
            if (oldAcc) {
              if (oldAcc.type === "FULL") {
                const others = await db.select({ id: rentals.id }).from(rentals)
                  .where(and(eq(rentals.accountId, oldAcc.id), eq(rentals.status, "ACTIVE"), ne(rentals.id, renewable.id)));
                if (!others.length) await db.update(accounts).set({ status: "AVAILABLE", updatedAt: now }).where(eq(accounts.id, oldAcc.id));
              }
              await refreshAccountStatus(oldAcc.id);
            }
          }

          await recordSalePayment({
            rentalId: renewable.id,
            paymentMethodId: effectivePaymentMethodId,
            transactionRef,
            amount,
            receiptImageData: uploadedReceipt,
            receiptHash: receiptHashValue,
            status: paymentStatus,
            isCredit: paymentType === "CREDIT",
            isExtension: true,
            durationDays: days,
            previousEndDate: renewable.endDate,
            previousRentalStatus: renewable.status,
            createdBy: user.id,
          });

          await processWalletDeduction(renewable.id, `تجديد بنقل اشتراك: ${platform.name}`);
          await refreshAccountStatus(newAcc.id);
          if (newAcc.type === "FULL" && (newAcc.deliveryKind === "CREDENTIALS")) {
            await db.update(accounts).set({ status: "RENTED", updatedAt: now }).where(eq(accounts.id, newAcc.id));
          }
          await audit(user, "RENEWAL_MOVED", "rentals", renewable.id,
            moveKind === "AUTO"
              ? `تجديد مع بديل تلقائي من المخزون: من حساب ${renewable.accountId ?? "-"} إلى الحساب ${newAcc.id}${newProf ? ` / بروفايل #${newProf.profileNo}` : ""}`
              : `تجديد بنقل الاشتراك من حساب ${renewable.accountId ?? "-"} إلى الحساب ${newAcc.id}${newProf ? ` / بروفايل #${newProf.profileNo}` : ""}`);
          await notifySale();
          return respondWithAccount(
            renewable.id, newAcc, newProf, newEnd, true,
            moveKind === "AUTO"
              ? "🔄 تم التجديد على بديل من المخزون — الحساب/البروفايل السابق لم يعد متاحاً"
              : "🔁 تم النقل إلى حساب/بروفايل جديد كما اخترت"
          );
        } catch (moveErr) {
          // تحرير الهدف الجديد عند الفشل فقط إذا لم يُرحَّل الاشتراك إليه بعد
          // (بعد الترحيل يبقى الهدف متصلاً بالاشتراك — تحريره يُنشئ حالة معلقة أسوأ)
          if (!rentalMoved) {
            try {
              if (newProf) {
                await db.update(profiles).set({ isOccupied: false, currentRentalId: null, status: "AVAILABLE", soldAt: null, soldBy: null })
                  .where(eq(profiles.id, newProf.id));
              } else if (newAcc) {
                await db.update(accounts).set({ status: "AVAILABLE", updatedAt: new Date() }).where(eq(accounts.id, newAcc.id));
                await refreshAccountStatus(newAcc.id);
              }
            } catch {}
          }
          throw moveErr;
        }
      };

      if (renewable && renewalMode === "MOVE") {
        // الهدف الجديد يُحدَّد حصراً عبر newProfileId/newAccountId — لا يُستخدم profileId القديم إطلاقاً
        const moveProfileId = newProfileId > 0 ? newProfileId : requestedProfileId;
        const moveAccountId = newAccountId > 0 ? newAccountId : (moveProfileId > 0 ? 0 : preferredAccountId);
        return executeRenewalMove(moveProfileId, moveAccountId);
      }

      // ===== تجديد على نفس الحساب والبروفايل (SAME — افتراضي) =====
      if (renewable && renewable.accountId && renewalMode !== "MOVE") {
        await revokeCard(renewable.id);
        const [acc] = await db.select().from(accounts).where(eq(accounts.id, renewable.accountId)).limit(1);
        let prof: typeof profiles.$inferSelect | null = null;
        let stillHeld = false;
        if (acc && !acc.isDeleted) {
          if (acc.type === "PROFILE" && renewable.profileId) {
            const [p] = await db.select().from(profiles).where(eq(profiles.id, renewable.profileId)).limit(1);
            prof = p ?? null;
            if (p && (p.isOccupied || p.status === "SOLD")) {
              // البروفايل لا يزال محجوزاً لهذا الاشتراك (أو مؤشره فارغ/مكرر بسبب بيانات قديمة) — نصحح الربط للاشتراك نفسه فقط
              stillHeld = p.currentRentalId === renewable.id || p.currentRentalId == null;
              if (stillHeld && p.currentRentalId !== renewable.id) {
                await db.update(profiles).set({ currentRentalId: renewable.id, isOccupied: true, status: "SOLD" }).where(eq(profiles.id, p.id));
              }
            } else if (p && !p.isOccupied && (p.status === "AVAILABLE" || !p.status)) {
              // البروفايل نفس العميل أصبح متاحاً (مثلاً بعد تنظيف يتيم) — نعيده لهذا الاشتراك فقط دون سحب بروفايل آخر
              const reHeld = await db.update(profiles)
                .set({ isOccupied: true, status: "SOLD", currentRentalId: renewable.id, soldAt: now, soldBy: user.id })
                .where(and(eq(profiles.id, p.id), eq(profiles.isOccupied, false)))
                .returning();
              if (reHeld.length) { prof = reHeld[0]; stillHeld = true; }
            }
          } else {
            // حساب كامل أو رابط/كود على نفس الحساب — يُعاد حجزه للتجديد دون سحب حساب آخر
            if (renewable.status === "ACTIVE") {
              stillHeld = true;
            } else if (acc.status === "AVAILABLE" || acc.status === "NEEDS_PASSWORD_CHANGE") {
              // اشتراك منتهٍ والحساب عاد للمخزون — نعيده لهذا الاشتراك فقط (حساب واحد لا يُسلَّم لاشتراكين)
              if (acc.type === "FULL" && (acc.deliveryKind === "CREDENTIALS" || !acc.deliveryKind) && acc.status === "AVAILABLE") {
                const reHeld = await db.update(accounts)
                  .set({ status: "RENTED", updatedAt: now })
                  .where(and(eq(accounts.id, acc.id), eq(accounts.status, "AVAILABLE")))
                  .returning();
                stillHeld = reHeld.length > 0;
              } else {
                stillHeld = true; // روابط/أكواد لا تتطلب حجز حالة
              }
            } else if (acc.status === "RENTED") {
              // لا يزال محجوزاً — تأكد أنه ليس محجوزاً لاشتراك نشط آخر
              const others = await db.select({ id: rentals.id }).from(rentals)
                .where(and(eq(rentals.accountId, acc.id), eq(rentals.status, "ACTIVE"), ne(rentals.id, renewable.id))).limit(1);
              stillHeld = others.length === 0;
            }
          }
        }
        if (acc && stillHeld) {
          const newEnd = lifetime ? lifetimeEndDate() : (renewable.status === "ACTIVE" ? addDays(new Date(renewable.endDate), days) : addDays(now, days));
          const uploadedReceipt = await getStoredReceiptRef();
          await db.update(rentals).set({
            status: "ACTIVE", startDate: renewable.status === "ACTIVE" ? renewable.startDate : now,
            endDate: newEnd, durationDays: lifetime ? 0 : days, isLifetime: lifetime,
            whatsappAlertSent: false, whatsappAlertSentAt: null, updatedAt: now,
          }).where(eq(rentals.id, renewable.id));

          // حفظ اسم العميل وتاريخ الانتهاء على البروفايل نفسه فور تجديد SAME
          if (prof) {
            await db.update(profiles)
              .set({ currentRentalId: renewable.id, isOccupied: true, status: "SOLD", customerName: customer.name, endDate: newEnd })
              .where(eq(profiles.id, prof.id));
          }

          await recordSalePayment({
            rentalId: renewable.id, 
            paymentMethodId: effectivePaymentMethodId, 
            transactionRef, 
            amount, 
            receiptImageData: uploadedReceipt, 
            receiptHash: receiptHashValue,
            status: paymentStatus, 
            isCredit: paymentType === "CREDIT",
            isExtension: true, 
            durationDays: days, 
            previousEndDate: renewable.endDate, 
            previousRentalStatus: renewable.status, 
            createdBy: user.id,
          });

          await processWalletDeduction(renewable.id, `تجديد اشتراك: ${platform.name}`);

          await refreshAccountStatus(acc.id);
          const renKind = acc.deliveryKind === "INVITE_LINK" || acc.deliveryKind === "LICENSE_KEY" ? acc.deliveryKind : "CREDENTIALS";
          if (acc.type === "FULL" && renKind === "CREDENTIALS") await db.update(accounts).set({ status: "RENTED" }).where(eq(accounts.id, acc.id));
          await audit(user, "RENEWAL_SAME", "rentals", renewable.id,
            `تجديد على نفس ${prof ? `البروفايل #${prof.profileNo}` : "الحساب"} — بدون خصم من المخزون${renewable.status === "ACTIVE" ? " (المتبقي أُضيف فوقه)" : ""}`);
          await notifySale();
          return respondWithAccount(
            renewable.id, acc, prof, newEnd, true,
            "✅ تم التجديد على نفس الحساب/البروفايل — بدون خصم من المخزون"
          );
        }
      }
      //SAME على اشتراك مرتبط بحساب: لا يُسمح بالسقوط لمسار بيع جديد (منه ينشأ اشتراك ثانٍ يمسك بروفايلاً آخر).
      //اشتراكات التسليم اليدوي (accountId فارغ) لا تمسك بروفايلاً — يُسمح لها بالمتابعة لمسار جديد.
      if (renewable && renewalMode === "SAME" && renewable.accountId) {
        // نفس الحساب لم يعد متاحاً (انتهى وانمسك لغيره أو صار غير صالح) — بديل تلقائي من المخزون
        const replacement = await pickRenewalReplacement();
        if (replacement) {
          return executeRenewalMove(replacement.profileId, replacement.accountId, "AUTO");
        }
        return jsonError("تعذّر تجديد الاشتراك: نفس الحساب غير متاح ولا يوجد بديل شاغر في المخزون لهذه المنصة", 409);
      }
    }

    // ---------- New sale path ----------
    const neededEnd = lifetime ? lifetimeEndDate() : addDays(now, days);
    let claimedAcc: typeof accounts.$inferSelect | null = null;
    let claimedProfile: typeof profiles.$inferSelect | null = null;

    if (requestedProfileId > 0) {
      // ===== حجز بروفايل محدد يدوياً (بدون أي سحب تلقائي) =====
      const claimed = await db.update(profiles)
        .set({ status: "SOLD", soldAt: now, soldBy: user.id, isOccupied: true, currentRentalId: null })
        .where(and(
          eq(profiles.id, requestedProfileId),
          eq(profiles.isOccupied, false),
          or(eq(profiles.status, "AVAILABLE"), isNull(profiles.status)),
          // حماية من الازدواج: لا يُحجز بروفايل مرتبط باشتراك نشط/منتهٍ/مكتمل أبداً
          sql`NOT EXISTS (SELECT 1 FROM rentals r WHERE r.profile_id = ${profiles.id} AND r.status IN ('ACTIVE','ENDED','COMPLETED'))`
        ))
        .returning();
      if (!claimed.length) return jsonError("البروفايل المحدد غير متاح — قد يكون محجوزاً للتو، اختر بروفايلاً آخر من القائمة", 409);
      const [profAcc] = await db.select().from(accounts).where(eq(accounts.id, claimed[0].accountId)).limit(1);
      if (!profAcc || profAcc.isDeleted || profAcc.platformId !== platformId || profAcc.status === "NEEDS_PASSWORD_CHANGE"
        || (profAcc.expiryDate && new Date(profAcc.expiryDate) <= now)) {
        await db.update(profiles).set({ isOccupied: false, currentRentalId: null, status: "AVAILABLE", soldAt: null, soldBy: null })
          .where(eq(profiles.id, requestedProfileId));
        return jsonError("حساب البروفايل المحدد غير صالح للبيع حالياً", 409);
      }
      claimedAcc = profAcc;
      claimedProfile = claimed[0];
    } else {
      if (saleType === "PROFILE") {
        // إلغاء كامل للسحب التلقائي: بيع البروفايل يتطلب اختياراً يدوياً
        return jsonError("اختر البروفايل يدوياً من القائمة المتاحة قبل تأكيد العملية", 400);
      }

      const rawCandidates = await db.select().from(accounts)
        .where(and(eq(accounts.platformId, platformId), eq(accounts.isDeleted, false)))
        .orderBy(asc(accounts.expiryDate));

      // ترتيب ذكي: إذا اختار المستخدم حساباً محدداً يُمنح الأولوية؛ وإلا نفضل ما يغطي المدة أولاً
      // دون منع أو تقييد البيع أبداً إذا كانت أيام الإيميل المتبقية أقل من مدة اشتراك العميل
      const accCandidates = [...rawCandidates].sort((a, b) => {
        if (preferredAccountId > 0) {
          if (a.id === preferredAccountId && b.id !== preferredAccountId) return -1;
          if (b.id === preferredAccountId && a.id !== preferredAccountId) return 1;
        }
        const aCovers = lifetime || !a.expiryDate || new Date(a.expiryDate) >= neededEnd;
        const bCovers = lifetime || !b.expiryDate || new Date(b.expiryDate) >= neededEnd;
        if (aCovers !== bCovers) return aCovers ? -1 : 1;
        const aMs = a.expiryDate ? new Date(a.expiryDate).getTime() : Number.MAX_SAFE_INTEGER;
        const bMs = b.expiryDate ? new Date(b.expiryDate).getTime() : Number.MAX_SAFE_INTEGER;
        return aMs - bMs;
      });

      for (const acc of accCandidates) {
        if (acc.status === "NEEDS_PASSWORD_CHANGE") continue;
        if (acc.expiryDate && new Date(acc.expiryDate) <= now) continue;
        const accKind = acc.deliveryKind === "INVITE_LINK" || acc.deliveryKind === "LICENSE_KEY" ? acc.deliveryKind : "CREDENTIALS";
        if (accKind !== "CREDENTIALS") {
          if (acc.status !== "AVAILABLE") continue;
          const inc = await db.update(accounts).set({ usedCount: sql`${accounts.usedCount} + 1`, updatedAt: now })
            .where(and(eq(accounts.id, acc.id), eq(accounts.status, "AVAILABLE"), or(isNull(accounts.maxUses), lt(accounts.usedCount, accounts.maxUses))))
            .returning();
          if (!inc.length) continue;
          claimedAcc = inc[0]; claimedProfile = null; break;
        }

        if (acc.type === "FULL") {
          if (acc.status !== "AVAILABLE") continue;
          const claimed = await db.update(accounts).set({ status: "RENTED", updatedAt: now })
            .where(and(eq(accounts.id, acc.id), eq(accounts.status, "AVAILABLE"))).returning();
          if (claimed.length) { claimedAcc = claimed[0]; break; }
        }
        // حسابات البروفايلات لا تُسحب تلقائياً أبداً — تتطلب اختياراً يدوياً (requestedProfileId)
      }
    }

    if (!claimedAcc) {
      const typeLabel = saleType === "FULL" ? "حساب كامل" : saleType === "PROFILE" ? "ملف/بروفايل" : "حساب متاح";
      return jsonError(`عفواً، لا يوجد «${typeLabel}» متاح حالياً لهذه المنصة.`, 409);
    }

    try {
      const prior = await db.select({ id: rentals.id }).from(rentals).where(eq(rentals.customerId, customer.id)).limit(1);
      const isDirectOneTime = Boolean(lifetime || claimedAcc.deliveryKind === "LICENSE_KEY");
      const initialStatus = isDirectOneTime && paymentType === "WALLET" ? "COMPLETED" : "ACTIVE";
      const uploadedReceipt = await getStoredReceiptRef();
      const [rental] = await db.insert(rentals).values({
        accountId: claimedAcc.id, profileId: claimedProfile?.id ?? null, customerId: customer.id, platformId,
        createdBy: user.id, rentalType: prior.length ? "RENEWAL" : "NEW", startDate: now, endDate: neededEnd,
        durationDays: days, isLifetime: lifetime, status: initialStatus, passwordUsedEncrypted: claimedAcc.passwordEncrypted,
        customerEmail: customerEmail || null, customerExtra: customerExtra || null,
        activationStatus: (platform.requiresCustomerEmail || platform.extraFieldLabel) ? "PENDING" : "NOT_REQUIRED",
      }).returning();

      if (claimedProfile) {
        // ربط موثّق: تحديث كامل للصف (حجز + اسم العميل + تاريخ الانتهاء) مع التحقق من نجاحه — لا يُبتلع الفشل بصمت
        const linked = await db.update(profiles)
          .set({ currentRentalId: rental.id, isOccupied: true, status: "SOLD", customerName: customer.name, endDate: neededEnd })
          .where(eq(profiles.id, claimedProfile.id))
          .returning();
        if (!linked.length) throw new Error(`تعذر تحديث حالة البروفايل #${claimedProfile.id} للاشتراك — أعد المحاولة`);
      }

      await recordSalePayment({
        rentalId: rental.id, 
        paymentMethodId: effectivePaymentMethodId, 
        transactionRef, 
        amount, 
        receiptImageData: uploadedReceipt, 
        receiptHash: receiptHashValue,
        status: paymentStatus, 
        isCredit: paymentType === "CREDIT",
        reviewedBy: paymentType === "WALLET" ? user.id : null,
        reviewedAt: paymentType === "WALLET" ? now : null,
        durationDays: days, 
        createdBy: user.id,
      });

      await processWalletDeduction(rental.id, `شراء اشتراك: ${platform.name}`);

      await refreshAccountStatus(claimedAcc.id);
      const claimedKind = claimedAcc.deliveryKind === "INVITE_LINK" || claimedAcc.deliveryKind === "LICENSE_KEY" ? claimedAcc.deliveryKind : "CREDENTIALS";
      if (claimedAcc.type === "FULL" && claimedKind === "CREDENTIALS") await db.update(accounts).set({ status: "RENTED" }).where(eq(accounts.id, claimedAcc.id));

      // Low Stock Alert — يُطلق عند النفاد الكامل فقط (صفر متاح)
      try {
        const availableProfiles = await db.execute(sql`
          SELECT count(*)::int as count
          FROM profiles p
          JOIN accounts a ON p.account_id = a.id
          WHERE a.platform_id = ${platformId}
            AND a.is_deleted = false
            AND a.status != 'NEEDS_PASSWORD_CHANGE'
            AND p.status = 'AVAILABLE'
        `);
        const availableFull = await db.execute(sql`
          SELECT count(*)::int as count
          FROM accounts a
          WHERE a.platform_id = ${platformId}
            AND a.type = 'FULL'
            AND a.is_deleted = false
            AND a.status = 'AVAILABLE'
        `);
        const profCount = Number((availableProfiles.rows[0] as any)?.count || 0);
        const fullCount = Number((availableFull.rows[0] as any)?.count || 0);
        const totalRemaining = profCount + fullCount;
        if (totalRemaining <= 0) {
          await notifyAdmin({
            title: "🔴 نفدت الاشتراكات",
            body: `لا يوجد أي حساب أو بروفايل متاح لمنصة ${platform.name} — نفدت بالكامل`,
            kind: "LOW_STOCK",
            href: "/accounts",
          });
        }
      } catch (stockErr) {
        console.error("Low stock check error:", stockErr);
      }

      await notifySale({
        title: paymentType === "WALLET" ? "طلب جديد مدفوع بالمحفظة" : "طلب جديد",
        body: `${customer.name} / ${platform.name} — ${paymentType === "WALLET" ? "تم الاعتماد الفوري" : "بانتظار تأكيد السند"}`,
        kind: "REQUEST",
        href: "/inbox",
      });

      await audit(user, "SALE", "rentals", rental.id, `بيع ${platform.name} للعميل ${customer.name} — ${paymentType}`);
      return respondWithAccount(rental.id, claimedAcc, claimedProfile, neededEnd, false);
    } catch (err) {
      if (claimedProfile) {
        try {
          await db.execute(sql`
            UPDATE profiles
            SET is_occupied = false,
                current_rental_id = NULL,
                status = 'AVAILABLE',
                sold_at = NULL,
                sold_by = NULL
            WHERE id = ${claimedProfile.id}
          `);
        } catch {
          await db.update(profiles).set({ isOccupied: false, currentRentalId: null }).where(eq(profiles.id, claimedProfile.id));
        }
      }
      const ck = claimedAcc.deliveryKind === "INVITE_LINK" || claimedAcc.deliveryKind === "LICENSE_KEY" ? claimedAcc.deliveryKind : "CREDENTIALS";
      if (ck !== "CREDENTIALS") {
        await db.update(accounts).set({ usedCount: sql`GREATEST(${accounts.usedCount} - 1, 0)`, updatedAt: now }).where(eq(accounts.id, claimedAcc.id));
      } else if (claimedAcc.type === "FULL") {
        await db.update(accounts).set({ status: "AVAILABLE" }).where(eq(accounts.id, claimedAcc.id));
      }
      throw err;
    }
  } catch (e: any) {
    const refToCleanup = storedReceiptRef as string | null;
    if (refToCleanup && refToCleanup.startsWith("sb://")) {
      await deleteReceiptFromStorage(refToCleanup).catch(() => {});
    }
    if (walletDeducted && chargedUserId && chargedAmount > 0) {
      try {
        await refundToWallet({
          userId: chargedUserId,
          amount: chargedAmount,
          note: "استرجاع تلقائي: تعذر إتمام الطلب",
          createdBy: chargedUserId,
        });
        console.log(`[Wallet] Auto-refunded ${chargedAmount} to user ${chargedUserId}`);
      } catch (refundErr) {
        console.error("[Wallet] Auto-refund failed:", refundErr);
      }
    }
    if (e instanceof Response) return e;
    const errorMsg = e?.message || (typeof e === "string" ? e : "حدث خطأ غير متوقع أثناء حفظ العملية");
    console.error("[Sales Error Detailed]:", errorMsg, e);
    return jsonError(`خطأ أثناء حفظ العملية: ${errorMsg}`, 500);
  }
}

export async function POST(req: Request) {
  if(!smartCardEnabled())return postImpl(req);
  try {
    await requireUser();
    const b=await req.clone().json().catch(()=>({})); if(b.mode==="NEW"||(Number(b.accountId)>0&&b.renewalMode!=="MOVE"))return postImpl(req);
    return await withSmartCardLock(()=>postImpl(req));
  } catch(e) {
    if(e instanceof Response)return e;
    return Response.json({error:"تعذر تأمين عملية الاشتراك. حاول مرة أخرى."},{status:503});
  }
}
