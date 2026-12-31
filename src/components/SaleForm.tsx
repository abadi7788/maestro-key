"use client";
import { assessReceipt, normalizeEvidence, receiptCurrencyLabel, receiptOperationLabel, type ReceiptCurrency, type ReceiptOperation } from "@/lib/receipt-validation";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  Camera, CheckCircle2, ChevronLeft, Clock, ImagePlus, Landmark, Loader2, Lock,
  Phone, Search, ShoppingCart, Sparkles, Trash2, User, Wallet, XCircle, RefreshCcw, RefreshCw, ArrowRightLeft, Plus,
  Crown, UserRound, ScanLine, ArrowLeft, Zap, Hand, Coins,
} from "lucide-react";
import { api, cachedApi, fileToDataUrl, fmtDate, daysLeft, openWhatsApp, openSubscriptionWhatsApp, fetchMe, getCached, getCachedMe, invalidateCache, formatSeatsCount, subscribeMe, updateCachedMe } from "@/lib/client";
import { Badge, CopyBtn, PlatformLogo, Spinner, rentalBadge } from "@/components/ui";
import { normalizeDeliveryMode } from "@/lib/delivery";

type Meta = any;

export default function SaleForm() {
  const initialMeta = getCached("/api/meta");
  const [meta, setMeta] = useState<Meta>(() => initialMeta);
  const [me, setMe] = useState<any>(() => getCachedMe());
  const [platformId, setPlatformId] = useState<number>(() => initialMeta?.platforms?.[0]?.id || 0);
  const [phone, setPhone] = useState(""); const [name, setName] = useState("");
  const [lookup, setLookup] = useState<any>(null); const [looking, setLooking] = useState(false);
  const [duration, setDuration] = useState(0); const [amount, setAmount] = useState("");
  const [accountType, setAccountType] = useState<"FULL" | "PROFILE">("PROFILE");
  const [selectedAccountId, setSelectedAccountId] = useState<number>(0);
  // الاختيار اليدوي للبروفايل (بدون سحب تلقائي) + وضع التجديد
  const [selectedProfileId, setSelectedProfileId] = useState<number>(0);
  const [renewalMode, setRenewalMode] = useState<"SAME" | "MOVE">("SAME");
  
  // Payment Type: RECEIPT (Bank Transfer) | WALLET | CREDIT (بيع آجل — الدفع لاحقاً)
  const [paymentType, setPaymentType] = useState<"RECEIPT" | "WALLET" | "CREDIT">("RECEIPT");
  // صلاحيات طرق البيع لكل موظف (المدير يرى كل الطرق دائماً)
  const isAdminSale = me?.role === "ADMIN";
  const canBank = !me || isAdminSale || me.allowBankSale !== false;
  const canWallet = !me || isAdminSale || me.allowWalletSale !== false;
  const canCredit = !!me && (isAdminSale || me.allowCreditSale === true);

  useEffect(() => {
    // إن أُغلقت الطريقة المختارة لصلاحية الموظف، انتقل تلقائياً لأول طريقة متاحة
    if (paymentType === "RECEIPT" && !canBank) {
      if (canWallet) setPaymentType("WALLET");
      else if (canCredit) setPaymentType("CREDIT");
    } else if (paymentType === "WALLET" && !canWallet) {
      if (canBank) setPaymentType("RECEIPT");
      else if (canCredit) setPaymentType("CREDIT");
    } else if (paymentType === "CREDIT" && !canCredit) {
      if (canBank) setPaymentType("RECEIPT");
      else if (canWallet) setPaymentType("WALLET");
    }
  }, [paymentType, canBank, canWallet, canCredit]);
  const [bankId, setBankId] = useState<number>(() => initialMeta?.paymentMethods?.[0]?.id || 0); const [ref, setRef] = useState("");
  const [creditMode,setCreditMode]=useState<"FULL"|"INSTALLMENTS">("FULL");
  const [creditPaidNow,setCreditPaidNow]=useState("");
  const [receipt, setReceipt] = useState(""); const [forceNew, setForceNew] = useState(false);
  const [customerEmail, setCustomerEmail] = useState(""); const [customerExtra, setCustomerExtra] = useState("");
  const [deliverySource, setDeliverySource] = useState<"AUTO" | "MANUAL">("AUTO");
  const [manualEmail, setManualEmail] = useState(""); const [manualPassword, setManualPassword] = useState("");
  const [manualLink, setManualLink] = useState(""); const [manualCode, setManualCode] = useState("");
  const [manualNote, setManualNote] = useState("");
  const [manualProfileName, setManualProfileName] = useState("");
  const [manualPin, setManualPin] = useState("");
  const [busy, setBusy] = useState(false); const [err, setErr] = useState("");
  const [result, setResult] = useState<any>(null);
  const [scan, setScan] = useState<"idle" | "reading" | "ok" | "fail">("idle");
  const [scanNote, setScanNote] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const scanSequence=useRef(0);
  const scanController=useRef<AbortController|null>(null);
  const receiptSource=useRef<File|null>(null);
  const [receiptCorrection,setReceiptCorrection]=useState(false);
  const [receiptAmount,setReceiptAmount]=useState("");
  const [receiptCurrency,setReceiptCurrency]=useState<ReceiptCurrency>("UNKNOWN");
  const [receiptOperation,setReceiptOperation]=useState<ReceiptOperation>("UNKNOWN");
  useEffect(()=>()=>{scanSequence.current++;scanController.current?.abort()},[]);
  useEffect(()=>{if(paymentType!=="RECEIPT"){scanSequence.current++;scanController.current?.abort();scanController.current=null;setScan("idle");setScanNote("");}},[paymentType]);
  const submittingRef = useRef(false);

  // تنظيف رقم هاتف أي دولة: يزيل المسافات والشرطات و + و00 في البداية — بدون أي قيود على دولة
  function formatPhoneInput(val: string): string {
    let p = val.replace(/\D/g, "");
    if (p.startsWith("00")) p = p.slice(2);
    return p;
  }

  useEffect(() => {
    fetchMe().then((u) => { if (u) setMe(u); }).catch(() => {});
    cachedApi("/api/meta").then((m) => {
      setMeta(m);
      const q = new URLSearchParams(window.location.search);
      const qp = q.get("phone"); const qplat = Number(q.get("platformId") || 0);
      if (qp) setPhone(qp);
      if (qplat) setPlatformId(qplat);
      else if (m.platforms?.[0] && !platformId) setPlatformId(m.platforms[0].id);
      if (m.paymentMethods?.[0] && !bankId) setBankId(m.paymentMethods[0].id);
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const unsub = subscribeMe((u) => {
      if (u) setMe(u);
    });
    const onSync = async () => {
      const [m, u] = await Promise.all([
        cachedApi("/api/meta", undefined, { force: true }).catch(() => null),
        fetchMe(true).catch(() => null)
      ]);
      if (m) setMeta(m);
      if (u) setMe(u);
    };
    window.addEventListener("maestro-sync", onSync);
    return () => {
      unsub();
      window.removeEventListener("maestro-sync", onSync);
    };
  }, []);

  useEffect(() => {
    let clean = phone.replace(/\D/g, "");
    if (clean.startsWith("00")) clean = clean.slice(2);
    setLookup(null);
    if (clean.length < 7) { setLooking(false); return; }
    setLooking(true);
    let cancelled = false;
    const t = setTimeout(async () => {
      try {
        const d = await api(`/api/sales?phone=${encodeURIComponent(clean)}`);
        if (!cancelled) { setLookup(d); if (d.customer) setName(d.customer.name); }
      } catch {} finally { if (!cancelled) setLooking(false); }
    }, 450);
    return () => { cancelled = true; clearTimeout(t); };
  }, [phone]);

  const renewable = useMemo(() => {
    if (!lookup?.rentals || !platformId) return null;
    return lookup.rentals.find((r: any) => r.platformId === platformId && r.status === "ACTIVE")
      || lookup.rentals.find((r: any) => r.platformId === platformId && r.status === "ENDED") || null;
  }, [lookup, platformId]);
  const archivedHeld = !!platformId && !renewable && !!lookup?.archivedHeldPlatformIds?.includes(platformId);
  // التصنيف الجديد: التصنيف نفسه لا يُجبر البيع أبداً على NEW — يُنشأ وضع تجديد صريح (SAME/MOVE)
  const renewalActive = !!renewable && deliverySource === "AUTO";
  // SAME فعّال فقط لاشتراك مرتبط بحساب (التسليم اليدوي بلا حساب يُجدَّد بإنشاء جديد مع اختيار يدوي)
  const sameRenewalOk = renewalActive && renewalMode === "SAME" && !!renewable?.accountId;
  const effectiveForceNew = deliverySource === "MANUAL" || forceNew || (!!renewable && !renewalActive && !!renewable.accountType && renewable.accountType !== accountType);

  // قفل نوع الاشتراك على نوع الاشتراك الحالي عند التجديد على نفس الحساب (SAME)
  useEffect(() => {
    const lockType = renewalActive && renewalMode === "SAME" && renewable?.accountType ? renewable.accountType : null;
    if (lockType && accountType !== lockType) setAccountType(lockType);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renewalActive, renewalMode, renewable]);

  useEffect(() => {
    const hinted = meta?.priceByType?.[platformId]?.[accountType];
    if (hinted) setAmount(String(hinted));
  }, [platformId, accountType, meta]);

  useEffect(() => {
    if (!meta || !platformId) return;
    // في وضع التجديد على نفس الحساب لا يُبدَّل النوع تلقائياً — النوع مقفل على الاشتراك الحالي
    if (sameRenewalOk) return;
    const cur = meta.availabilityByType?.[platformId]?.[accountType]?.slots ?? 0;
    const otherType = accountType === "FULL" ? "PROFILE" : "FULL";
    const other = meta.availabilityByType?.[platformId]?.[otherType]?.slots ?? 0;
    if (cur === 0 && other > 0) setAccountType(otherType);
  }, [meta, platformId, accountType, renewalActive, renewalMode]);

  const plat = meta?.platforms?.find((p: any) => p.id === platformId) || null;
  const deliveryMode = normalizeDeliveryMode(plat?.deliveryMode);
  const isInstant = deliveryMode === "INSTANT_INVENTORY";
  const isEmailMode = deliveryMode === "ON_DEMAND_EMAIL";
  const isLinkMode = deliveryMode === "LINK_ONLY" || (deliverySource === "MANUAL" && !!manualLink.trim());
  const isLifetime = !!plat?.isLifetime;
  const emailRequired = isEmailMode || (isInstant && !!plat?.requiresCustomerEmail);

  if (!meta) return <Spinner text="جارٍ تجهيز نقطة البيع…" />;
  const evidence=normalizeEvidence({currency:receiptCurrency,gross:receiptAmount.trim()?Number(receiptAmount):null,operation:receiptOperation});
  const bankName=meta.paymentMethods?.find((b:any)=>b.id===bankId)?.name||"";
  const receiptAssessment=evidence?assessReceipt(Number(amount||0),bankName,evidence):null;

  function stopReceiptScan() {
    scanSequence.current++;
    scanController.current?.abort();
    scanController.current=null;
  }
  async function onFile(file: File | undefined) {
    if (!file) return;
    if (!file.type.startsWith("image/")) { setErr("الملف يجب أن يكون صورة سند"); return; }
    stopReceiptScan();receiptSource.current=file;setReceiptCorrection(false);
    const seq=scanSequence.current;
    const controller=new AbortController();scanController.current=controller;
    setErr("");setRef("");
    setReceiptAmount("");setReceiptCurrency("UNKNOWN");setReceiptOperation("UNKNOWN");
    setScan("reading");setScanNote("جارٍ قراءة السند محلياً…");
    try {
      const dataUrl=await fileToDataUrl(file);
      if(seq!==scanSequence.current)return;
      setReceipt(dataUrl);
      const {scanReceiptLocally}=await import("@/lib/receipt-ocr");
      const d=await scanReceiptLocally(file,(meta?.paymentMethods||[]).map((x:any)=>({id:x.id,name:x.name})),{signal:controller.signal,onProgress:n=>{if(seq===scanSequence.current)setScanNote("جارٍ قراءة السند: "+n+"%")}});
      if(seq!==scanSequence.current)return;
      if(d.transactionRef)setRef(d.transactionRef);
      if(d.amount&&Number.isFinite(d.amount))setReceiptAmount(String(d.amount));
      if(d.currency)setReceiptCurrency(d.currency);
      if(d.operation)setReceiptOperation(d.operation);
      if(d.bankId)setBankId(Number(d.bankId));
      const complete=Boolean(d.amount&&d.currency&&d.currency!=="UNKNOWN"&&d.transactionRef);
      setScan(complete?"ok":"fail");
      setScanNote(complete?"تمت القراءة تلقائياً — راجع البيانات قبل التأكيد.":!d.amount?"لم تُقرأ قيمة السند بوضوح، أعد القراءة أو صححها.":!d.currency||d.currency==="UNKNOWN"?"العملة غير مؤكدة — راجعها.":"رقم الحوالة غير مكتمل — راجعه.");
    } catch (e:any) {
      if(seq!==scanSequence.current)return;
      setScan("fail");setScanNote(e.message||"تعذر قراءة السند — أكمل البيانات يدوياً");
    } finally {if(seq===scanSequence.current)scanController.current=null;}
  }

  async function submit() {
    if (submittingRef.current || busy) return;
    setErr("");
    const numericAmount = Number(amount || 0);
    if (!platformId) return setErr("اختر المنصة");
    if (phone.replace(/\D/g, "").length < 7) return setErr("أدخل رقم واتساب العميل");
    if (lookup?.archivedCustomer) return setErr("هذا العميل في سلة المحذوفات؛ استعده أولاً.");
    if (archivedHeld) return setErr("اشتراك العميل لهذه المنصة موجود في المحذوفات؛ استعده أولاً.");
    if (!lookup?.customer && !name.trim()) return setErr("أدخل اسم العميل الجديد");

    if (paymentType === "WALLET") {
      const walletBal = Number(me?.walletBalance || 0);
      if (numericAmount <= 0) return setErr("حدد مبلغ الطلب أولاً للخصم من المحفظة");
      if (walletBal < numericAmount) return setErr(`رصيد محفظتك غير كافٍ (${walletBal.toLocaleString()} ر.ي) والمطلوب (${numericAmount.toLocaleString()} ر.ي)`);
    } else if (paymentType === "CREDIT") {
      // البيع الآجل: القسط الأول لا يعتبر مدفوعاً قبل اعتماد المدير.
      if (!Number.isSafeInteger(numericAmount) || numericAmount <= 0) return setErr("حدد مبلغ البيع الآجل");
      if (creditMode === "INSTALLMENTS" && (!Number.isSafeInteger(Number(creditPaidNow)) || Number(creditPaidNow)<=0 || Number(creditPaidNow)>=numericAmount)) return setErr("حدد مبلغ القسط الأول، أقل من إجمالي الاشتراك");
    } else {
      if(scan==="reading")return setErr("انتظر قراءة السند أو اختر الإدخال اليدوي");
      if (!bankId || !ref.trim()) return setErr("اختر البنك وأدخل رقم العملية");
      if (!receipt) return setErr("📸 إرفاق صورة السند إلزامي قبل سحب الاشتراك");
      if(!Number.isSafeInteger(numericAmount)||numericAmount<=0)return setErr("حدد سعر الاشتراك بالريال اليمني");
      if(!evidence)return setErr("مبلغ السند أو عملته غير صالح");
      if(receiptAssessment?.status==="SHORT")return setErr("المبلغ ناقص "+receiptAssessment.shortage+" ريال يمني");
    }

    if (emailRequired && !customerEmail.trim()) return setErr("هذا الاشتراك يتطلب إيميل العميل للتفعيل — اطلبه من العميل وأدخله");
    if (!isLifetime && !isLinkMode && (!duration || duration < 1)) return setErr("أدخل مدة الاشتراك بالأيام");
    if (deliverySource === "MANUAL" && !manualEmail.trim() && !manualPassword && !manualLink.trim() && !manualCode.trim()) {
      return setErr("أدخل بيانات التسليم اليدوي (إيميل أو كلمة مرور أو رابط أو كود على الأقل)");
    }
    if (deliverySource === "AUTO" && isInstant && (effectiveForceNew || !renewable)) {
      const availableForType = meta?.availabilityByType?.[platformId]?.[accountType]?.slots ?? 0;
      if (availableForType <= 0) return setErr(accountType === "PROFILE" ? "لا يوجد ملف / بروفايل متاح لهذه المنصة حالياً" : "لا يوجد حساب كامل متاح لهذه المنصة حالياً");
    }
    // الاختيار اليدوي إلزامي: بيع/تجديد ببروفايل يتطلب تحديد البروفايل من القائمة (لا سحب تلقائي)
    const isSameRenewal = sameRenewalOk;
    const isMoveRenewal = renewalActive && renewalMode === "MOVE" && !!renewable;
    if (accountType === "PROFILE" && deliverySource === "AUTO" && isInstant && !isSameRenewal) {
      if (!selectedProfileId) return setErr("اختر البروفايل يدوياً من القائمة المتاحة أولاً (لا يوجد سحب تلقائي)");
      if (isMoveRenewal && renewable?.profileId === selectedProfileId) return setErr("البروفايل المحدد هو نفس القديم — اختر بروفايلاً مختلفاً للنقل");
    }
    if (isMoveRenewal && accountType === "FULL") {
      const fullAccounts: Array<{ id: number }> = meta?.availableAccountsByType?.[platformId]?.["FULL"] || [];
      if (!fullAccounts.length) return setErr("لا يوجد حساب كامل متاح للنقل إليه حالياً");
      if (!selectedAccountId && fullAccounts.length > 1) return setErr("اختر الحساب الجديد الذي سينتقل إليه الاشتراك");
    }
    if (isMoveRenewal && accountType === "PROFILE" && !selectedProfileId) {
      return setErr("اختر البروفايل الجديد الذي سينتقل إليه الاشتراك");
    }

    submittingRef.current = true;
    setBusy(true);
    try {
      // في نقل التجديد (MOVE) يُحدَّد الحساب الهدف تلقائياً إن وُجد حساب واحد فقط متاح
      const moveFullAccounts: Array<{ id: number }> = meta?.availableAccountsByType?.[platformId]?.["FULL"] || [];
      const moveAccountId = selectedAccountId > 0 ? selectedAccountId : (isMoveRenewal && accountType === "FULL" && moveFullAccounts.length === 1 ? moveFullAccounts[0].id : 0);
      const d = await api("/api/sales", {
        method: "POST",
        body: JSON.stringify({
          platformId, durationDays: (isLinkMode && (!duration || duration < 1)) ? 0 : duration, customerName: name, customerPhone: phone,
          paymentType, creditPaidNow: paymentType==="CREDIT"&&creditMode==="INSTALLMENTS"?Number(creditPaidNow):0,
          paymentMethodId: paymentType === "WALLET" || paymentType === "CREDIT" ? null : bankId,
          transactionRef: paymentType === "WALLET" ? `WALLET-${Date.now().toString().slice(-6)}` : paymentType === "CREDIT" ? "" : ref.trim(),
          amount: numericAmount,
          receiptImageData: paymentType === "WALLET" || paymentType === "CREDIT" ? null : receipt,
          receiptEvidence: paymentType==="RECEIPT"?evidence:undefined,
          mode: effectiveForceNew ? "NEW" : "AUTO",
          accountType,
          accountId: deliverySource === "AUTO" && selectedAccountId > 0 && !renewalActive ? selectedAccountId : undefined,
          // الاختيار اليدوي للبروفايل + وضع التجديد (SAME = تمديد على نفس البروفايل، MOVE = نقل لبروفايل/حساب آخر)
          profileId: accountType === "PROFILE" && deliverySource === "AUTO" && selectedProfileId > 0 && !isSameRenewal ? selectedProfileId : undefined,
          renewalMode: isMoveRenewal ? "MOVE" : (isSameRenewal ? "SAME" : undefined),
          newProfileId: isMoveRenewal && accountType === "PROFILE" && selectedProfileId > 0 ? selectedProfileId : undefined,
          newAccountId: isMoveRenewal && accountType === "FULL" && moveAccountId > 0 ? moveAccountId : undefined,
          customerEmail: customerEmail.trim(), customerExtra: customerExtra.trim(),
          deliverySource,
          manualEmail: manualEmail.trim(), manualPassword, manualLink: manualLink.trim(),
          manualCode: manualCode.trim(), manualNote: manualNote.trim(),
          manualProfileName: accountType === "PROFILE" ? manualProfileName.trim() : null,
          manualPin: accountType === "PROFILE" ? manualPin.trim() : null,
        }),
      });
      setResult(d);
      if (typeof d?.walletBalance === "number") {
        updateCachedMe({ walletBalance: d.walletBalance });
      }
      invalidateCache("/api/rentals");
      invalidateCache("/api/accounts");
      invalidateCache("/api/admin-data");
      invalidateCache("/api/meta");
      void fetchMe(true).then((u) => { if (u) setMe(u); });
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (e: any) { 
      setErr(e.message); 
    } finally { 
      submittingRef.current = false;
      setBusy(false); 
    }
  }

  function reset() {
    stopReceiptScan();receiptSource.current=null;setReceiptCorrection(false);setReceiptAmount("");setReceiptCurrency("UNKNOWN");setReceiptOperation("UNKNOWN");
    setResult(null); setPhone(""); setName(""); setLookup(null); setRef(""); setReceipt(""); 
    setForceNew(false); setSelectedAccountId(0); setSelectedProfileId(0); setRenewalMode("SAME"); setCustomerEmail(""); setCustomerExtra(""); setDeliverySource("AUTO");
    setManualEmail(""); setManualPassword(""); setManualLink(""); setManualCode(""); setManualNote(""); 
    setManualProfileName(""); setManualPin("");
    setCreditMode("FULL"); setCreditPaidNow(""); setAmount(""); setDuration(0); setErr(""); setScan("idle"); setScanNote("");
  }

  // ---------------- SUBMITTED VIEW ----------------
  if (result) {
    if (result.manual && result.delivered) {
      const d = result.delivered;
      const isFull = result.accountType === "FULL" || accountType === "FULL";
      const rows = [
        { l: "📧 الإيميل", v: d.email },
        { l: "🔑 كلمة المرور", v: d.password },
        (!isFull && d.profileName) ? { l: "👤 الملف / البروفايل", v: d.profileName } : null,
        (!isFull && d.pin) ? { l: "🔒 رمز PIN", v: d.pin } : null,
        { l: "🔗 الرابط", v: d.link },
        { l: "🎟️ الكود", v: d.code },
        { l: "📝 ملاحظة", v: d.note },
      ].filter(Boolean) as { l: string; v: string }[];

      return (
        <div className="pop-in mx-auto max-w-2xl">
          <div className="card-deep overflow-hidden">
            <div className="relative px-7 py-10 text-center">
              <div className="mx-auto flex h-20 w-20 items-center justify-center rounded-3xl bg-gradient-to-br from-[#26c281] to-[#0b6e4f] shadow-[0_16px_40px_rgba(38,194,129,.4)]">
                <CheckCircle2 size={44} strokeWidth={2.2} className="text-white" />
              </div>
              <h2 className="mt-5 text-3xl font-black tracking-tight text-white">تم التسليم اليدوي بنجاح</h2>
              <p className="mx-auto mt-2 max-w-md text-sm font-semibold leading-relaxed text-slate-300">{result.message}</p>
            </div>
            <div className="space-y-4 px-6 pb-7">
              <div className="rounded-2xl border border-white/10 bg-white/[.04] p-4">
                <div className="flex items-center justify-between gap-3 py-1.5">
                  <span className="text-xs font-bold text-slate-400">العميل</span>
                  <span className="text-sm font-extrabold text-white">{result.customer.name} • <span dir="ltr" className="font-mono">{result.customer.phone}</span></span>
                </div>
                <div className="my-2 h-px bg-white/10" />
                <div className="flex items-center justify-between gap-3 py-1.5">
                  <span className="text-xs font-bold text-slate-400">الطلب</span>
                  <span className="text-sm font-extrabold text-white">{result.platformName} — {isFull ? "حساب كامل" : "بروفايل مستقل"} — {result.isLifetime ? "دائم ♾️" : `${result.durationDays} يوم`}</span>
                </div>
              </div>
              <div className="space-y-2">
                {rows.map((row) => (
                  <div key={row.l} className="flex items-center gap-2 rounded-xl bg-white/[.04] px-3 py-2.5">
                    <div className="min-w-0 flex-1"><div className="text-[11px] font-bold text-slate-400">{row.l}</div><div dir="ltr" className="truncate text-left font-mono text-[15px] font-bold text-white">{row.v}</div></div>
                    <CopyBtn text={row.v} />
                  </div>
                ))}
              </div>
              <button type="button" onClick={() => void openSubscriptionWhatsApp(result.rentalId, result.customer.phone, result.whatsappMessage, Boolean(result.isRenewal))} className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#1fa855] px-5 py-3.5 font-extrabold text-white transition hover:bg-[#178a45]">
                إرسال البيانات للعميل عبر واتساب
              </button>
              <div className="flex justify-center"><CopyBtn text={result.whatsappMessage} label="نسخ رسالة الواتساب كاملة" /></div>
              <button onClick={reset} className="btn-primary w-full"><Plus size={18} /> عملية بيع جديدة</button>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="pop-in mx-auto max-w-2xl">
        <div className="card-deep hero-lock overflow-hidden">
          <div className="relative px-7 py-10 text-center">
            <div className="relative">
              <div className="mx-auto flex h-20 w-20 items-center justify-center rounded-3xl bg-gradient-to-br from-[#2f7bff] to-[#174ea6] shadow-[0_16px_40px_rgba(47,123,255,.4)]">
                <CheckCircle2 size={44} strokeWidth={2.2} className="text-white" />
              </div>
            </div>
            <h2 className="mt-5 text-3xl font-black tracking-tight text-white">
              {paymentType === "WALLET" ? "تم تأكيد وسحب الطلب بنجاح" : paymentType === "CREDIT" ? "تم تسجيل البيع الآجل — بانتظار اعتماد المدير" : "تم إرسال الطلب إلى المدير"}
            </h2>
            <p className="mx-auto mt-2 max-w-md text-sm font-semibold leading-relaxed text-slate-300">{result.message}</p>
            {result.renewalNote && (
              <div className="mx-auto mt-3 inline-flex max-w-md items-center justify-center gap-2 rounded-xl border border-emerald-400/30 bg-emerald-500/10 px-4 py-2.5 text-sm font-black text-emerald-300">
                {result.renewalNote}
              </div>
            )}
          </div>

          <div className="space-y-4 px-6 pb-7">
            <div className="rounded-2xl border border-white/10 bg-white/[.04] p-4">
              <div className="flex items-center justify-between gap-3 py-1.5">
                <span className="text-xs font-bold text-slate-400">العميل</span>
                <span className="text-sm font-extrabold text-white">{result.customer.name} • <span dir="ltr" className="font-mono">{result.customer.phone}</span></span>
              </div>
              <div className="my-2 h-px bg-white/10" />
                <div className="flex items-center justify-between gap-3 py-1.5">
                  <span className="text-xs font-bold text-slate-400">الطلب</span>
                  <span className="text-sm font-extrabold text-white">{result.platformName} — {result.accountType === "FULL" ? "حساب كامل" : "ملف / بروفايل"} — {result.isLifetime ? "دائم ♾️" : `${result.durationDays} يوم`}</span>
                </div>
                {result.endDate && (
                  <>
                    <div className="my-2 h-px bg-white/10" />
                    <div className="flex items-center justify-between gap-3 py-1.5">
                      <span className="text-xs font-bold text-slate-400">ينتهي في</span>
                      <span className="text-sm font-extrabold text-white">
                        {fmtDate(result.endDate)}
                        {!result.isLifetime && ` (بقي ${daysLeft(result.endDate)} يوم)`}
                      </span>
                    </div>
                  </>
                )}
              </div>

            <div className="relative rounded-2xl border border-white/15 bg-gradient-to-br from-white/[.06] to-white/[.02] p-6 text-center">
              {paymentType === "WALLET" ? (
                <div className="space-y-4 text-right">
                  <div className="flex items-center gap-3 rounded-2xl bg-emerald-500/10 p-3 text-emerald-300 border border-emerald-500/20">
                    <CheckCircle2 size={24} className="shrink-0 text-emerald-400" />
                    <div>
                      <div className="text-sm font-black text-white">
                        تم الخصم المباشر من المحفظة واعتماد الاشتراك فوراً
                      </div>
                      <div className="text-xs text-slate-300">
                        تم سحب الحساب بنجاح. يمكنك إرسال البيانات للعميل مباشرة أو نسخها.
                      </div>
                    </div>
                  </div>

                  {result.delivered && (
                    <div className="space-y-2">
                      {result.delivered.email && (
                        <div className="flex items-center gap-2 rounded-xl bg-white/[.04] px-3 py-2.5">
                          <div className="min-w-0 flex-1"><div className="text-[11px] font-bold text-slate-400">📧 الإيميل</div><div dir="ltr" className="truncate text-left font-mono text-[14px] font-bold text-white">{result.delivered.email}</div></div>
                          <CopyBtn text={result.delivered.email} />
                        </div>
                      )}
                      {result.delivered.password && (
                        <div className="flex items-center gap-2 rounded-xl bg-white/[.04] px-3 py-2.5">
                          <div className="min-w-0 flex-1"><div className="text-[11px] font-bold text-slate-400">🔑 كلمة المرور</div><div dir="ltr" className="truncate text-left font-mono text-[14px] font-bold text-white">{result.delivered.password}</div></div>
                          <CopyBtn text={result.delivered.password} />
                        </div>
                      )}
                      {result.delivered.profileName && result.accountType !== "FULL" && (
                        <div className="flex items-center gap-2 rounded-xl bg-white/[.04] px-3 py-2.5">
                          <div className="min-w-0 flex-1"><div className="text-[11px] font-bold text-slate-400">👤 البروفايل</div><div className="truncate text-right text-[14px] font-black text-amber-300">{result.delivered.profileName}</div></div>
                        </div>
                      )}
                      {result.delivered.pin && result.accountType !== "FULL" && (
                        <div className="flex items-center gap-2 rounded-xl bg-white/[.04] px-3 py-2.5">
                          <div className="min-w-0 flex-1"><div className="text-[11px] font-bold text-slate-400">🔒 رمز الدخول PIN</div><div dir="ltr" className="truncate text-left font-mono text-[14px] font-bold text-white">{result.delivered.pin}</div></div>
                          <CopyBtn text={result.delivered.pin} />
                        </div>
                      )}
                      {result.delivered.link && (
                        <div className="flex items-center gap-2 rounded-xl bg-white/[.04] px-3 py-2.5">
                          <div className="min-w-0 flex-1"><div className="text-[11px] font-bold text-slate-400">🔗 الرابط</div><div dir="ltr" className="truncate text-left font-mono text-[14px] font-bold text-sky-200">{result.delivered.link}</div></div>
                          <CopyBtn text={result.delivered.link} />
                        </div>
                      )}
                      {result.delivered.code && (
                        <div className="flex items-center gap-2 rounded-xl bg-white/[.04] px-3 py-2.5">
                          <div className="min-w-0 flex-1"><div className="text-[11px] font-bold text-slate-400">🎟️ الكود</div><div dir="ltr" className="truncate text-left font-mono text-[14px] font-bold text-white">{result.delivered.code}</div></div>
                          <CopyBtn text={result.delivered.code} />
                        </div>
                      )}
                    </div>
                  )}

                  {result.whatsappMessage && (
                    <div className="space-y-2 pt-1">
                      <button type="button" onClick={() => void openSubscriptionWhatsApp(result.rentalId, result.customer.phone, result.whatsappMessage, Boolean(result.isRenewal))} className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#1fa855] px-5 py-3.5 font-extrabold text-white transition hover:bg-[#178a45]">
                        إرسال البيانات للعميل عبر واتساب
                      </button>
                      <div className="flex justify-center"><CopyBtn text={result.whatsappMessage} label="نسخ رسالة الواتساب كاملة" /></div>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-white/10 backdrop-blur">
                    <Lock size={28} className="text-[#5ba2ff]" />
                  </div>
                  <p className="mt-3 text-base font-black text-white">{paymentType === "CREDIT" ? "بيانات الاشتراك مقفلة بانتظار اعتماد البيع الآجل" : "بيانات الحساب مقفلة بانتظار السند"}</p>
                  <p className="mx-auto mt-2 max-w-md text-[13px] font-semibold leading-[1.9] text-slate-300">
                    لن تظهر البيانات قبل <b className="text-white">{paymentType==="CREDIT"?"اعتماد المدير للبيع الآجل":"تأكيد المدير للسند"}</b>.
                    بعد التأكيد افتح <b className="text-white">«مبيعاتي»</b> واضغط «عرض بيانات الحساب» لإرسالها للعميل.
                  </p>
                </>
              )}
            </div>

            <div className="flex flex-col gap-2 sm:flex-row">
              <Link href="/my-sales" className="btn-gold flex-1">
                متابعة حالة الطلب في مبيعاتي <ArrowLeft size={18} />
              </Link>
              <button onClick={reset} className="btn-primary flex-1">
                <Plus size={18} /> عملية بيع جديدة
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ---------------- MAIN FORM ----------------
  const slots = (pid: number) => meta.availability?.[pid]?.slots ?? 0;
  const availableAccountsForChoice: Array<{
    id: number;
    slots: number;
    expiryDate: string | null;
    remainingDays: number | null;
    salePrice?: number | null;
    deliveryKind?: string;
  }> = meta.availableAccountsByType?.[platformId]?.[accountType] || [];
  const chosenAccount = availableAccountsForChoice.find((a) => a.id === selectedAccountId) || availableAccountsForChoice[0] || null;
  const typeMeta = meta.availabilityByType?.[platformId]?.[accountType];
  const emailRemainingDays: number | null = chosenAccount ? chosenAccount.remainingDays : (typeMeta?.nextRemainingDays ?? null);
  const emailExpiryDate: string | null = chosenAccount ? chosenAccount.expiryDate : (typeMeta?.nextExpiryDate ?? null);

  return (
    <div className="mx-auto max-w-4xl space-y-5 stagger">
      {/* Step 1: platform */}
      <section className="card card-hover overflow-hidden">
        <div className="border-b border-white/10 bg-white/[.03] px-6 py-5">
          <div className="section-head">
            <span className="step-num">١</span>
            <div>
              <h3 className="section-title">اختر المنصة ونوع الحساب</h3>
              <p className="section-sub">يظهر عدد المقاعد المتاحة — يتم حجب كلمة المرور حتى إتمام الدفع والتأكيد.</p>
            </div>
          </div>
        </div>

        <div className="space-y-6 p-6">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {meta.platforms.map((p: any) => {
              const s = slots(p.id); const active = platformId === p.id;
              const pm = normalizeDeliveryMode(p.deliveryMode);
              return (
                <button key={p.id} type="button" onClick={() => { setPlatformId(p.id); setSelectedAccountId(0); setSelectedProfileId(0); }}
                  className={`choice ${active ? "choice-selected-blue" : ""} ${pm === "INSTANT_INVENTORY" && s === 0 ? "opacity-50" : ""}`}>
                  <div className="flex items-start justify-between gap-2">
                    <PlatformLogo src={p.imageUrl} name={p.name} color={p.color} size={64} />
                    {active && <CheckCircle2 size={18} className="text-white" />}
                  </div>
                  <div className="mt-3 text-[13px] font-extrabold leading-tight">{p.name}</div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {pm === "LINK_ONLY"
                      ? <span className={`pill ${active ? "bg-white/15 text-white" : "pill-blue"}`}>🔗 تسليم برابط</span>
                      : pm === "ON_DEMAND_EMAIL"
                        ? <span className={`pill ${active ? "bg-white/15 text-white" : "pill-amber"}`}>📧 تفعيل على الإيميل</span>
                        : s > 0
                          ? <span className={`pill ${active ? "bg-white/15 text-white" : "pill-green"}`}>متاح: {formatSeatsCount(s)}</span>
                          : <span className={`pill ${active ? "bg-white/15 text-white/70" : "pill-red"}`}>غير متاح حالياً</span>}
                    {p.isLifetime && <span className="pill pill-gold">♾️ دائم</span>}
                  </div>
                </button>
              );
            })}
          </div>

          {isInstant && <div className="divider" />}

          {isInstant && (
          <div>
            <h4 className="flex items-center gap-2 text-sm font-black text-white">
              <Sparkles size={16} className="text-[#1e5eff]" />
              اختر نوع الاشتراك
            </h4>
            <p className="mt-1 text-xs font-semibold text-slate-400">حدد هل الاشتراك حساب كامل بدون PIN أو ملف بروفايل مشترك بـ PIN.</p>

            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              {([
                { type: "FULL", icon: <Crown size={22} />, title: "حساب كامل", desc: "إيميل + باسورد بدون رمز PIN للعميل الواحد" },
                { type: "PROFILE", icon: <UserRound size={22} />, title: "ملف / بروفايل", desc: "ملف مخصص مع PIN مستقل داخل حساب مشترك" },
              ] as const).map((opt) => {
                const info = meta.availabilityByType?.[platformId]?.[opt.type];
                const count = info?.slots ?? 0;
                const remDays = info?.nextRemainingDays;
                const active = accountType === opt.type;
                return (
                  <button key={opt.type} type="button" disabled={count <= 0} onClick={() => { setAccountType(opt.type); setSelectedAccountId(0); setSelectedProfileId(0); }}
                    className={`choice ${active ? "choice-selected" : ""}`}>
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <div className={`flex h-11 w-11 items-center justify-center rounded-2xl ${active ? "bg-white/15 text-white" : "bg-[#2f7bff]/15 text-[#63a8ff]"}`}>
                          {opt.icon}
                        </div>
                        <div>
                          <div className="text-[15px] font-black">{opt.title}</div>
                          <p className={`mt-1 max-w-[220px] text-[12px] font-semibold leading-relaxed ${active ? "text-slate-300" : "text-slate-400"}`}>{opt.desc}</p>
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1.5">
                        {count > 0
                          ? <span className={`pill ${active ? "bg-[#5ba2ff] text-white" : "pill-green"}`}>متاح: {formatSeatsCount(count)}</span>
                          : <span className="pill pill-red">غير متاح</span>}
                        {count > 0 && (
                          <span className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[10px] font-extrabold ${active ? "bg-white/15 text-amber-200" : "bg-sky-500/10 text-sky-300"}`}>
                            <Clock size={11} />
                            {typeof remDays === "number" ? `متبقي في الإيميل: ${remDays} يوم` : "صلاحية مفتوحة"}
                          </span>
                        )}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* ===== وضع التجديد: بنفس الحساب/البروفايل أو نقل لآخر ===== */}
            {renewalActive && (
              <div className="mt-4 space-y-2">
                <div className="flex items-center gap-2 text-sm font-black text-white">
                  <RefreshCw size={15} className="text-amber-300" />
                  هذا العميل لديه اشتراك سابق على نفس المنصة — اختر نوع التجديد
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <button type="button" onClick={() => setRenewalMode("SAME")}
                    className={`choice ${renewalMode === "SAME" ? "choice-selected" : ""}`}>
                    <div className="flex items-center gap-3">
                      <div className={`flex h-10 w-10 items-center justify-center rounded-xl ${renewalMode === "SAME" ? "bg-white/15" : "bg-amber-500/15 text-amber-300"}`}><RefreshCw size={19} /></div>
                      <div className="text-right">
                        <div className="text-sm font-black">تجديد على نفس الحساب والبروفايل</div>
                        <p className="mt-0.5 text-[11px] font-semibold text-slate-400">تمديد المدة فقط — لا يُسحب أي بروفايل جديد</p>
                      </div>
                    </div>
                  </button>
                  <button type="button" onClick={() => setRenewalMode("MOVE")}
                    className={`choice ${renewalMode === "MOVE" ? "choice-selected" : ""}`}>
                    <div className="flex items-center gap-3">
                      <div className={`flex h-10 w-10 items-center justify-center rounded-xl ${renewalMode === "MOVE" ? "bg-white/15" : "bg-sky-500/15 text-sky-300"}`}><ArrowRightLeft size={19} /></div>
                      <div className="text-right">
                        <div className="text-sm font-black">تجديد على حساب/بروفايل آخر</div>
                        <p className="mt-0.5 text-[11px] font-semibold text-slate-400">يُحرَّر القديم تلقائياً ويُحجز الجديد للاشتراك نفسه</p>
                      </div>
                    </div>
                  </button>
                </div>
                {renewalMode === "MOVE" && (
                  <p className="rounded-xl border border-amber-400/30 bg-amber-500/10 px-3.5 py-2 text-[11px] font-bold text-amber-200">
                    ⚠️ سيتم تحرير {renewable?.profileId ? `البروفايل ${renewable.profileNo ?? ""}` : "الحساب الحالي"} القديم وحجز ما تختاره من القائمة بالأسفل للاشتراك نفسه.
                  </p>
                )}
              </div>
            )}

            {/* ===== الاختيار اليدوي للبروفايل (بدون أي سحب تلقائي) ===== */}
            {deliverySource === "AUTO" && accountType === "PROFILE" && !sameRenewalOk && (
              <div className="mt-4 space-y-2">
                <div className="flex items-center gap-2 text-sm font-black text-white">
                  <UserRound size={15} className="text-[#63a8ff]" />
                  اختر البروفايل يدوياً من القائمة المتاحة
                </div>
                <p className="text-[11px] font-semibold text-slate-400">لا يوجد سحب تلقائي — اختر البروفايل ومالكه قبل تأكيد العملية.</p>
                {(() => {
                  const opts = meta.availableProfilesByType?.[platformId] || [];
                  if (!opts.length) {
                    return <div className="rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-3 text-xs font-bold text-red-300">لا توجد بروفايلات فارغة متاحة لهذه المنصة حالياً.</div>;
                  }
                  return (
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {opts.map((pf: any) => {
                        const active = selectedProfileId === pf.profileId;
                        return (
                          <button key={pf.profileId} type="button" onClick={() => setSelectedProfileId(pf.profileId)}
                            className={`choice ${active ? "choice-selected" : ""} !px-3.5 !py-2.5`}>
                            <div className="flex items-center justify-between gap-2">
                              <div className="text-right">
                                <div className="text-[13px] font-black">
                                  {pf.profileName ? `${pf.profileName} — ` : ""}بروفايل {pf.profileNo}
                                </div>
                                <div dir="ltr" className="mt-0.5 text-[11px] font-bold text-slate-400 text-left">{pf.accountLabel}</div>
                              </div>
                              {active && <CheckCircle2 size={17} className="shrink-0 text-emerald-400" />}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>
            )}

            {deliverySource === "AUTO" && availableAccountsForChoice.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-sky-400/20 bg-sky-500/[.06] px-4 py-3 text-xs">
                <div className="flex items-center gap-2 font-extrabold text-sky-200">
                  <Clock size={15} className="shrink-0 text-sky-400" />
                  <span>
                    {emailRemainingDays !== null
                      ? <>متبقي في الإيميل: <b className="text-white">{emailRemainingDays} يوم</b>{emailExpiryDate ? <span className="mr-1.5 text-slate-400">(حتى {fmtDate(emailExpiryDate)})</span> : null}</>
                      : <>صلاحية الإيميل: <b className="text-white">مفتوحة بدون تاريخ انتهاء</b></>}
                  </span>
                </div>
                {availableAccountsForChoice.length > 1 && (
                  <select
                    className="rounded-xl border border-white/15 bg-[#0e1526] px-3 py-1.5 text-xs font-bold text-slate-200 outline-none focus:border-sky-400"
                    value={selectedAccountId}
                    onChange={(e) => setSelectedAccountId(Number(e.target.value) || 0)}
                  >
                    <option value={0}>تلقائي من المخزون ({availableAccountsForChoice.length} حسابات متاحة)</option>
                    {availableAccountsForChoice.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        حساب #{acc.id} • {formatSeatsCount(acc.slots)} — {acc.remainingDays !== null ? `متبقي في الإيميل: ${acc.remainingDays} يوم` : "صلاحية مفتوحة"}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}
          </div>
          )}

          <div className="divider" />

          <div>
            <h4 className="flex items-center gap-2 text-sm font-black text-white">
              <Zap size={16} className="text-[#f5d67b]" />
              طريقة الصرف
            </h4>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <button type="button" onClick={() => setDeliverySource("AUTO")}
                className={`choice ${deliverySource === "AUTO" ? "choice-selected-blue" : ""}`}>
                <div className="flex items-center gap-3">
                  <div className={`flex h-11 w-11 items-center justify-center rounded-2xl ${deliverySource === "AUTO" ? "bg-white/15 text-white" : "bg-[#2f7bff]/15 text-[#63a8ff]"}`}>
                    <Zap size={22} />
                  </div>
                  <div>
                    <div className="text-[15px] font-black">صرف تلقائي من المخزون</div>
                    <p className="mt-1 max-w-[240px] text-[12px] font-semibold text-slate-400">يسحب النظام الحساب المتاح تلقائياً.</p>
                  </div>
                </div>
              </button>
              <button type="button" onClick={() => setDeliverySource("MANUAL")}
                className={`choice ${deliverySource === "MANUAL" ? "choice-selected" : ""}`}>
                <div className="flex items-center gap-3">
                  <div className={`flex h-11 w-11 items-center justify-center rounded-2xl ${deliverySource === "MANUAL" ? "bg-white/15 text-white" : "bg-[#c99327]/15 text-[#f5d67b]"}`}>
                    <Hand size={22} />
                  </div>
                  <div>
                    <div className="text-[15px] font-black">تسليم يدوي فوري</div>
                    <p className="mt-1 max-w-[240px] text-[12px] font-semibold text-slate-400">تدخل بيانات الحساب بنفسك للعميل.</p>
                  </div>
                </div>
              </button>
            </div>

            {deliverySource === "MANUAL" && (
              <div className="pop-in mt-3 grid gap-3 rounded-2xl border border-amber-300/30 bg-amber-400/5 p-4 sm:grid-cols-2">
                <div className="sm:col-span-2 text-[12px] font-bold text-amber-200">أدخل بيانات التسليم اليدوي:</div>
                <div><label className="label">📧 الإيميل</label><input className="field" dir="ltr" style={{ textAlign: "left" }} value={manualEmail} onChange={(e) => setManualEmail(e.target.value)} /></div>
                <div><label className="label">🔑 كلمة المرور</label><input className="field" dir="ltr" style={{ textAlign: "left" }} value={manualPassword} onChange={(e) => setManualPassword(e.target.value)} /></div>
                
                {accountType === "PROFILE" && (
                  <>
                    <div><label className="label">👤 اسم البروفايل</label><input className="field" placeholder="بروفايل 1" value={manualProfileName} onChange={(e) => setManualProfileName(e.target.value)} /></div>
                    <div><label className="label">🔒 رمز PIN الخاص بالبروفايل</label><input className="field" dir="ltr" style={{ textAlign: "left" }} placeholder="1234" value={manualPin} onChange={(e) => setManualPin(e.target.value)} /></div>
                  </>
                )}

                <div><label className="label">🔗 الرابط (إن وجد)</label><input className="field" dir="ltr" style={{ textAlign: "left" }} placeholder="https://..." value={manualLink} onChange={(e) => setManualLink(e.target.value)} /></div>
                <div><label className="label">🎟️ الكود (إن وجد)</label><input className="field" dir="ltr" style={{ textAlign: "left" }} value={manualCode} onChange={(e) => setManualCode(e.target.value)} /></div>
                <div className="sm:col-span-2"><label className="label">📝 ملاحظة (اختياري)</label><input className="field" value={manualNote} onChange={(e) => setManualNote(e.target.value)} /></div>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Step 2: customer */}
      <section className="card card-hover overflow-hidden">
        <div className="border-b border-white/10 bg-white/[.03] px-6 py-5">
          <div className="section-head">
            <span className="step-num">٢</span>
            <div>
              <h3 className="section-title">بيانات المشترك</h3>
              <p className="section-sub">رقم واتساب العميل للتحقق من الاشتراكات السابقة والتجديد.</p>
            </div>
          </div>
        </div>

        <div className="space-y-4 p-6">
          <div>
            <label className="label">📱 رقم واتساب العميل</label>
            <input
              className="field font-mono"
              dir="ltr"
              style={{ textAlign: "left" }}
              inputMode="tel"
              placeholder="777 123 456"
              value={phone}
              onChange={(e) => setPhone(formatPhoneInput(e.target.value))}
            />
            {looking && <p className="mt-2 text-xs font-bold text-[#63a8ff]">جارٍ البحث عن الرقم وتصنيف العميل…</p>}
          </div>

          {lookup?.archivedCustomer ? (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm font-bold text-amber-200">
              رقم العميل موجود في سلة المحذوفات. اطلب من المدير استرجاع العميل قبل البيع أو التجديد؛ لا تنشئ عميلاً جديداً بنفس الرقم.
              {isAdminSale && <Link href="/trash?tab=customers" className="mt-2 block underline">فتح سلة المحذوفات</Link>}
            </div>
          ) : lookup?.customer ? (
            <div className="pop-in overflow-hidden rounded-2xl border border-emerald-500/25 bg-gradient-to-br from-emerald-500/10 to-transparent">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/25 px-5 py-3">
                <span className="text-[15px] font-black text-white">{lookup.customer.name}</span>
                <div>
                  {(lookup.orderCount >= 3 || (lookup.rentals?.length ?? 0) >= 3) ? (
                    <span className="inline-flex items-center gap-1 rounded-full border border-amber-400/40 bg-amber-400/20 px-3 py-1 text-xs font-black text-amber-300 shadow-[0_0_12px_rgba(251,191,36,.25)]">
                      ⭐ عميل دائم ({lookup.orderCount ?? lookup.rentals?.length} عمليات سابقة)
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/20 px-3 py-1 text-xs font-black text-emerald-300">
                      ✓ عميل نشط ({lookup.orderCount ?? lookup.rentals?.length} عملية سابقة)
                    </span>
                  )}
                </div>
              </div>
              <div className="space-y-3 px-5 py-4">
                {lookup.rentals.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-xs font-extrabold text-slate-400">اشتراكاته السابقة</p>
                    {lookup.rentals.slice(0, 4).map((r: any) => (
                      <div key={r.id} className="flex flex-wrap items-center gap-2 rounded-xl bg-white/[.04] px-3.5 py-2.5 text-xs font-bold">
                        <span className="font-black text-white">{r.platformName}</span>
                        {r.accountType && <span className={`pill ${r.accountType === "FULL" ? "pill-amber" : "pill-blue"}`}>{r.accountType === "FULL" ? "حساب كامل" : "ملف / بروفايل"}</span>}
                        {rentalBadge(r.status)}
                        <span className="text-slate-400">حتى {fmtDate(r.endDate)}{r.status === "ACTIVE" && ` (بقي ${daysLeft(r.endDate)} يوم)`}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : phone.replace(/\D/g, "").length >= 7 && !looking ? (
            <div className="pop-in rounded-2xl border border-white/10 bg-gradient-to-br from-white/[.04] to-transparent px-5 py-4">
              <div className="mb-2">
                <span className="inline-flex items-center gap-1 rounded-full border border-blue-400/40 bg-blue-500/20 px-3 py-1 text-xs font-black text-blue-300">
                  ✨ عميل جديد (أول عملية شراء له)
                </span>
              </div>
              <div className="mt-2">
                <label className="label">👤 اسم العميل</label>
                <div className="relative">
                  <User size={18} className="absolute right-4 top-1/2 -translate-y-1/2 text-slate-500" />
                  <input className="field pr-11" placeholder="مثال: محمد عبدالله" value={name} onChange={(e) => setName(e.target.value)} />
                </div>
              </div>
            </div>
          ) : null}

          {archivedHeld && <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs font-bold text-amber-200">
            اشتراك العميل لهذه المنصة موجود في المحذوفات وما زال يحجز المخزون. استعده أولاً قبل البيع أو التجديد.
            {isAdminSale && <Link href="/trash?tab=rentals" className="mt-2 block underline">فتح سلة الاشتراكات</Link>}
          </div>}

          {(emailRequired || (plat?.extraFieldLabel && !isLinkMode)) && (
            <div className="pop-in space-y-3 rounded-2xl border border-[#5ba2ff]/30 bg-gradient-to-br from-[#2c6dff]/10 to-transparent px-5 py-4">
              {emailRequired && (
                <div>
                  <label className="label">📧 إيميل العميل (للتفعيل) <span className="text-[#ff5769]">إلزامي</span></label>
                  <input className="field" dir="ltr" style={{ textAlign: "left" }} type="email" placeholder="customer@gmail.com" value={customerEmail} onChange={(e) => setCustomerEmail(e.target.value)} />
                </div>
              )}
              {plat?.extraFieldLabel && !isLinkMode && (
                <div>
                  <label className="label">{plat.extraFieldLabel}</label>
                  <input className="field" placeholder={plat.extraFieldLabel} value={customerExtra} onChange={(e) => setCustomerExtra(e.target.value)} />
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Step 3: duration */}
      <section className="card card-hover overflow-hidden">
        <div className="border-b border-white/10 bg-white/[.03] px-6 py-5">
          <div className="section-head">
            <span className="step-num">٣</span>
            <div>
              <h3 className="section-title">المدة والمبلغ</h3>
              <p className="section-sub">حدد مدة الاشتراك بالأيام وسعر العملية بالريال اليمني.</p>
            </div>
          </div>
        </div>

        <div className="grid gap-4 p-6 sm:grid-cols-2">
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="label mb-0">⏳ مدة الاشتراك (أيام) {isLinkMode && <span className="text-[#5ba2ff] font-bold">(اختياري للروابط)</span>}</label>
              {isInstant && deliverySource === "AUTO" && !isLifetime && emailRemainingDays !== null && (
                <span className="inline-flex items-center gap-1 rounded-lg border border-sky-400/25 bg-sky-500/10 px-2 py-0.5 text-[11px] font-extrabold text-sky-300">
                  <Clock size={11} /> متبقي في الإيميل: {emailRemainingDays} يوم
                </span>
              )}
            </div>
            <div className="mt-1.5">
              {isLifetime ? (
                <div className="flex items-center gap-2 rounded-xl border border-[#c99327]/40 bg-[#c99327]/10 px-4 py-3.5 text-sm font-black text-[#f5d67b]">♾️ اشتراك دائم</div>
              ) : isLinkMode ? (
                <div className="space-y-1.5">
                  <input className="field" inputMode="numeric" min={1} placeholder="اختياري (أو اتركه فارغاً لاشتراكات الروابط)" value={duration || ""} onChange={(e) => setDuration(Number(e.target.value.replace(/\D/g, "")) || 0)} />
                  <p className="text-[11px] font-bold text-slate-400">🔗 اختياري: اشتراكات الروابط لا تتطلب تحديد عدد الأيام إجبارياً.</p>
                </div>
              ) : (
                <div className="space-y-2">
                  <input className="field" inputMode="numeric" min={1} placeholder="اكتب أي عدد أيام بحرية (مثال: 30)" value={duration || ""} onChange={(e) => setDuration(Number(e.target.value.replace(/\D/g, "")) || 0)} />
                  <div className="flex flex-wrap gap-1.5">
                    {[7, 15, 30, 60, 90, 365].map((d) => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => setDuration(d)}
                        className={`rounded-lg border px-2.5 py-1 text-[11px] font-black transition ${
                          duration === d
                            ? "border-[#5ba2ff] bg-[#2f7bff] text-white"
                            : "border-white/10 bg-white/[.04] text-slate-300 hover:border-white/25 hover:text-white"
                        }`}
                      >
                        {d} يوم
                      </button>
                    ))}
                  </div>
                  {isInstant && deliverySource === "AUTO" && emailRemainingDays !== null && (
                    <p className="text-[11px] font-bold leading-relaxed text-slate-400">
                      متبقي في الإيميل الأساسي <b className="text-sky-300">{emailRemainingDays} يوم</b> — يمكنك اختيار أو كتابة أي مدة للعميل بحرية دون أي تقييد.
                      {duration > 0 && duration > emailRemainingDays && (
                        <span className="mt-0.5 block text-amber-300">
                          ملاحظة: مدة العميل ({duration} يوم) أكبر من المتبقي في الإيميل الحالي ({emailRemainingDays} يوم) وسيتم تنفيذ الطلب بشكل طبيعي.
                        </span>
                      )}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
          <div>
            <label className="label">💵 سعر الاشتراك (ريال يمني)</label>
            <input className="field" inputMode="numeric" placeholder="المبلغ" value={amount} onChange={(e) => setAmount(e.target.value.replace(/\D/g, ""))} />
          </div>
        </div>
      </section>

      {/* Step 4: Payment Method (Receipt vs Wallet) */}
      <section className="card card-hover overflow-hidden border-[#2f7bff]/25">
        <div className="border-b border-[#2f7bff]/30 bg-[#2f7bff]/10 px-6 py-5">
          <div className="section-head">
            <span className="step-num step-num-dark">٤</span>
            <div>
              <h3 className="section-title">طريقة الدفع والتأكيد</h3>
              <p className="section-sub">اختر الخصم المباشر من المحفظة أو إرفاق سند بنكي للمدير.</p>
            </div>
          </div>
        </div>

        <div className="space-y-5 p-6">
          {/* تبديل طريقة الدفع — يظهر فقط حسب صلاحيات الموظف المفعلة */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {canBank && (
            <button
              type="button"
              onClick={() => setPaymentType("RECEIPT")}
              className={`choice ${paymentType === "RECEIPT" ? "choice-selected-blue" : ""}`}
            >
              <div className="flex items-center gap-2.5">
                <Camera size={20} className={paymentType === "RECEIPT" ? "text-white" : "text-[#5ba2ff]"} />
                <div className="text-right">
                  <div className="text-[13px] font-black">سند بنكي / تحويل</div>
                  <div className="text-[11px] text-slate-400">إرفاق صورة السند ورقم الحوالة</div>
                </div>
              </div>
            </button>
            )}

            {canWallet && (
            <button
              type="button"
              onClick={() => setPaymentType("WALLET")}
              className={`choice ${paymentType === "WALLET" ? "choice-selected" : ""}`}
            >
              <div className="flex items-center gap-2.5">
                <Wallet size={20} className={paymentType === "WALLET" ? "text-white" : "text-amber-400"} />
                <div className="text-right">
                  <div className="text-[13px] font-black">خصم من المحفظة</div>
                  <div className="text-[11px] text-amber-300 font-mono">
                    المتاح: {Number(me?.walletBalance || 0).toLocaleString()} ر.ي
                  </div>
                </div>
              </div>
            </button>
            )}

            {canCredit && (
            <button
              type="button"
              onClick={() => setPaymentType("CREDIT")}
              className={`choice ${paymentType === "CREDIT" ? "choice-selected" : ""}`}
            >
              <div className="flex items-center gap-2.5">
                <Clock size={20} className={paymentType === "CREDIT" ? "text-white" : "text-purple-400"} />
                <div className="text-right">
                  <div className="text-[13px] font-black">بيع آجل (الدفع لاحقاً)</div>
                  <div className="text-[11px] text-purple-300">تسليم فوري — بانتظار سداد المدير</div>
                </div>
              </div>
            </button>
            )}
          </div>

          {paymentType === "WALLET" ? (
            <div className="pop-in rounded-2xl border border-amber-400/30 bg-amber-400/10 p-4">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-black text-amber-300">الدفع عبر رصيد المحفظة المسبق</div>
                  <div className="text-xs text-slate-300 mt-0.5">سيتم خصم {Number(amount || 0).toLocaleString()} ر.ي فوراً واعتماد الحساب تلقائياً.</div>
                </div>
                <Coins size={28} className="text-amber-400" />
              </div>
            </div>
          ) : paymentType === "CREDIT" ? (
            <div className="pop-in rounded-2xl border border-purple-400/30 bg-purple-500/10 p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-sm font-black text-purple-200">البيع الآجل (الدفع لاحقاً)</div>
                  <div className="text-xs text-slate-300 mt-0.5">
                    بعد اعتماد المدير يُسلَّم الاشتراك ويُسجَّل المتبقي في المستحقات.
                  </div>
                </div>
                <Clock size={28} className="text-purple-300" />
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <button type="button" onClick={()=>{setCreditMode("FULL");setCreditPaidNow("");}} className={`choice ${creditMode==="FULL"?"choice-selected":""}`}>كامل المبلغ مؤجل</button>
                <button type="button" onClick={()=>setCreditMode("INSTALLMENTS")} className={`choice ${creditMode==="INSTALLMENTS"?"choice-selected":""}`}>دفع على قسطين</button>
              </div>
              {creditMode==="INSTALLMENTS" && <div className="mt-3 space-y-2">
                <label className="label" htmlFor="credit-paid">المبلغ المستلم الآن (القسط الأول)</label>
                <input id="credit-paid" className="field" type="number" min="1" step="1" inputMode="numeric" value={creditPaidNow} onChange={e=>setCreditPaidNow(e.target.value)} placeholder="مثال: 5000"/>
                <div className="flex justify-between rounded-xl bg-white/5 px-3 py-2 text-sm"><span>المبلغ المتبقي</span><strong>{Math.max(0,Number(amount||0)-Number(creditPaidNow||0)).toLocaleString("ar-YE")} ر.ي</strong></div>
              </div>}
            </div>
          ) : (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="label">📸 أرفق السند أولاً (قراءة تلقائية)</label>
                  <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} />
                  {receipt ? (
                    <div className="group relative overflow-hidden rounded-xl border-2 border-[#26c281]">
                      <img src={receipt} alt="السند" className="h-[110px] w-full object-cover" />
                      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent px-3 pb-2 pt-8">
                        <span className="inline-flex items-center gap-1 rounded-full bg-[#26c281] px-2.5 py-1 text-[11px] font-black text-white">
                          {scan === "reading" ? "جارٍ القراءة…" : "تم إرفاق السند ✓"}
                        </span>
                      </div>
                      <button type="button" onClick={() => { stopReceiptScan();receiptSource.current=null;setReceiptCorrection(false);setReceipt("");setRef("");setReceiptAmount("");setReceiptCurrency("UNKNOWN");setReceiptOperation("UNKNOWN");setScan("idle");setScanNote("");if(fileRef.current)fileRef.current.value=""; }}
                        className="absolute left-2 top-2 rounded-full bg-red-500 p-1.5 text-white shadow-lg transition hover:scale-110">
                        <Trash2 size={15} />
                      </button>
                    </div>
                  ) : (
                    <button type="button" onClick={() => fileRef.current?.click()}
                      className="flex h-[110px] w-full flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed border-[#b9c8e2] bg-gradient-to-b from-white/[.03] to-[#2f7bff]/10 text-[#174ea6] transition hover:border-[#1e5eff] hover:from-[#2f7bff]/15 active:scale-[.99]">
                      <div className="flex items-center gap-1.5">
                        <Camera size={20} />
                        <ImagePlus size={16} className="opacity-60" />
                      </div>
                      <div className="text-[12px] font-extrabold">تصوير / رفع صورة السند</div>
                    </button>
                  )}
                </div>

                <div>
                  <label className="label"><Wallet size={14} className="ml-1 inline text-[#1e5eff]" /> رقم الحوالة / العملية</label>
                  <input className="field" dir="ltr" style={{ textAlign: "left" }} placeholder="مثال: KRM-884120" value={ref} onChange={(e) => setRef(e.target.value)} />
                </div>
              </div>

              <div>
                <label className="label"><Landmark size={14} className="ml-1 inline text-[#1e5eff]" /> البنك / وسيلة الدفع</label>
                <div className="flex flex-wrap gap-2">
                  {meta.paymentMethods.map((b: any) => {
                    const active = bankId === b.id;
                    return (
                      <button key={b.id} type="button" onClick={() => setBankId(b.id)}
                        className={`rounded-xl border-2 px-4 py-2.5 text-[13px] font-extrabold transition active:scale-[.98] ${
                          active ? "border-[#63a8ff] bg-[#2f7bff] text-white shadow-lg shadow-[#2f7bff]/30" : "border-white/10 bg-white/[.04] text-slate-300 hover:border-[#63a8ff]/50 hover:text-white"
                        }`}>{b.name}</button>
                    );
                  })}
                </div>
              </div>

              {receipt&&<div className="rounded-2xl border border-white/10 bg-white/[.03] p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-slate-400">قراءة السند تلقائياً</span>
                  {scan==="reading"?<Loader2 size={16} className="animate-spin text-blue-300"/>:<span className="text-xs text-slate-400">{receiptOperation!=="UNKNOWN"?receiptOperationLabel(receiptOperation):""}</span>}
                </div>
                {scan==="reading"?<div className="flex items-center justify-between gap-2"><p className="text-sm text-slate-300">{scanNote}</p><button type="button" className="text-xs text-blue-300 underline" onClick={()=>{stopReceiptScan();setScan("fail");setScanNote("أكمل بيانات السند يدوياً.");setReceiptCorrection(true);}}>إدخال يدوي</button></div>:<>
                  <div className="flex items-baseline justify-between gap-2">
                    <strong className="text-lg font-black text-white">{evidence?.gross!=null?evidence.gross.toLocaleString("ar-YE"):"المبلغ غير مقروء"}</strong>
                    <span className="rounded-full bg-blue-500/10 px-2 py-1 text-xs font-bold text-blue-300">{receiptCurrencyLabel(receiptCurrency)}</span>
                  </div>
                  {receiptAssessment?.net!=null&&<div className="flex flex-wrap justify-between gap-1 text-xs text-slate-300"><span>العمولة: {receiptAssessment.fee?.toLocaleString("ar-YE")} ريال</span><strong className="text-white">الصافي: {receiptAssessment.net.toLocaleString("ar-YE")} ريال</strong></div>}
                  {receiptAssessment?.status==="SHORT"&&<p role="alert" className="rounded-lg bg-red-500/10 p-2 text-sm font-black text-red-300">المبلغ ناقص {receiptAssessment.shortage?.toLocaleString("ar-YE")} ريال — لا يمكن إرسال السند.</p>}
                  {receiptAssessment?.status==="SUFFICIENT"&&<p className="text-xs font-bold text-emerald-300">المبلغ يكفي — بانتظار اعتماد المدير.</p>}
                  {receiptAssessment?.status==="REVIEW"&&<p className="text-xs text-amber-300">{receiptCurrency==="SAR"?"سند سعودي — مراجعة المدير.":scanNote||"المبلغ أو العملة غير مؤكدين — مراجعة المدير."}</p>}
                  {scan==="fail"&&receiptAssessment?.status==="SUFFICIENT"&&!ref.trim()&&<p className="text-xs text-amber-300">{scanNote}</p>}
                  <div className="flex items-center gap-4 text-xs">
                    {receiptSource.current&&scan==="fail"&&<button type="button" className="text-blue-300 font-bold underline" onClick={()=>{const f=receiptSource.current;if(f)void onFile(f);}}>إعادة القراءة</button>}
                    <button type="button" className="text-slate-400 underline" onClick={()=>setReceiptCorrection(v=>!v)}>{receiptCorrection?"إخفاء التصحيح":"تصحيح القراءة"}</button>
                  </div>
                  {receiptCorrection&&<div className="space-y-2 border-t border-white/10 pt-2">
                    <div className="grid grid-cols-2 gap-2">
                      <div><label className="label" htmlFor="receipt-gross">مبلغ السند</label><input id="receipt-gross" className="field" type="number" min="0.01" step="0.01" inputMode="decimal" placeholder="المبلغ الظاهر" value={receiptAmount} onChange={e=>setReceiptAmount(e.target.value)}/></div>
                      <div><label className="label" htmlFor="receipt-currency">العملة</label><select id="receipt-currency" className="field" value={receiptCurrency} onChange={e=>setReceiptCurrency(e.target.value as ReceiptCurrency)}><option value="UNKNOWN">غير مؤكدة</option><option value="YER">يمني (YER)</option><option value="SAR">سعودي (SAR)</option></select></div>
                    </div>
                    <div><label className="label" htmlFor="receipt-op">نوع العملية</label><select className="field" id="receipt-op" value={receiptOperation} onChange={e=>setReceiptOperation(e.target.value as ReceiptOperation)}><option value="UNKNOWN">غير محدد</option><option value="TRANSFER">حوالة / تحويل</option><option value="DEPOSIT">إيداع</option></select></div>
                  </div>}
                </>}
              </div>}
              {!receipt&&scan==="reading"&&<p className="text-sm text-slate-400">{scanNote}</p>}
              {!receipt&&scan==="fail"&&<p className="text-xs text-amber-300">{scanNote}</p>}

            </>
          )}
        </div>
      </section>

      {/* Error display */}
      {err && (
        <div className="pop-in flex items-start gap-3 rounded-2xl border border-red-500/30 bg-red-500/10 px-5 py-4">
          <XCircle size={20} className="mt-0.5 shrink-0 text-[#c11231]" />
          <div>
            <div className="text-[13px] font-black text-[#c11231]">تعذر إتمام الطلب</div>
            <div className="mt-1 text-[12.5px] font-semibold leading-relaxed text-red-200">{err}</div>
          </div>
        </div>
      )}

      {/* Submit button */}
      <div className="relative overflow-hidden rounded-2xl bg-gradient-to-l from-[#0a1224] via-[#050914] to-[#0b1226] p-2">
        <button onClick={submit} disabled={busy || (paymentType==="RECEIPT" && receiptAssessment?.status==="SHORT")}
          className="relative flex w-full items-center justify-center gap-3 rounded-[14px] bg-gradient-to-l from-[#63a8ff] to-[#2f7bff] px-6 py-5 text-lg font-black text-white shadow-[0_8px_28px_rgba(255,255,255,.15)] transition hover:brightness-110 active:scale-[.99] disabled:opacity-60 disabled:cursor-not-allowed">
          {busy ? <Loader2 size={22} className="animate-spin text-white" /> : <ShoppingCart size={22} className="text-white" />}
          <span>
            {busy ? "جارٍ تأكيد الطلب وحفظ العملية فوراً…" : paymentType === "WALLET" ? "خصم من المحفظة وتأكيد الطلب فوراً" : paymentType === "CREDIT" ? "إرسال البيع الآجل لاعتماد المدير" : (renewable && !effectiveForceNew ? "إرسال طلب التجديد والسند للمدير" : "إرسال الطلب والسند للمدير")}
          </span>
          {!busy && <ChevronLeft size={22} className="text-white" />}
        </button>
      </div>
    </div>
  );
}
