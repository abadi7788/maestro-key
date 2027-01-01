"use client";
import ReceiptAssessmentSummary from "@/components/ReceiptAssessmentSummary";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import { AlarmClock, BellRing, Check, CheckCheck, ChevronDown, KeyRound, MessageCircle, Play, ReceiptText, ScanLine, UserMinus, X } from "lucide-react";
import { api, cachedApi, fmtDate, getCached, invalidateCache, setCached, openWhatsApp, openSubscriptionWhatsApp, daysLeft } from "@/lib/client";
import { Badge, Empty, Modal, ReceiptButton, RenewalReminderButton, Spinner } from "@/components/ui";

import { expiryReminderEligible } from "@/lib/expiry-reminder";
import { receiptTarget } from "@/lib/push-contract";

const RENTALS_URL = "/api/rentals?view=all";
const ACCOUNTS_URL = "/api/accounts";

export default function InboxPage() {
  const [rentals, setRentals] = useState<any[] | null>(() => getCached<any>(RENTALS_URL)?.rentals ?? null);
  const [accounts, setAccounts] = useState<any[]>(() => getCached<any>(ACCOUNTS_URL)?.accounts ?? []);
  const [pwFor, setPwFor] = useState<any>(null); const [newPw, setNewPw] = useState("");
  const [rejectFor, setRejectFor] = useState<any>(null); const [rejectReason, setRejectReason] = useState("");
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState("");
  const [activating, setActivating] = useState<number | null>(null);
  const [actForm, setActForm] = useState({ email: "", password: "", link: "", pin: "", note: "" });
  const [lastActivation, setLastActivation] = useState<any>(null);
  const [targetPayment,setTargetPayment]=useState<number|null>(null);
  const [targetReady,setTargetReady]=useState(false);
  useEffect(()=>{setTargetPayment(receiptTarget(window.location.search));},[]);

  const load = useCallback(async (force = false) => {
    const target=receiptTarget(window.location.search);
    const [r, a] = await Promise.all([
      cachedApi(RENTALS_URL, undefined, { force:force||target!==null }).catch(() => null),
      cachedApi(ACCOUNTS_URL, undefined, { force }).catch(() => null),
    ]);
    if (r?.rentals) {
      let rows:any[]=r.rentals;
      if(target!==null&&!rows.some(x=>x.payments?.some((p:any)=>p.id===target))){
        const exact=await api(RENTALS_URL+"&paymentId="+target).catch(()=>null);
        if(exact?.rentals)rows=[...exact.rentals,...rows.filter(x=>!exact.rentals.some((e:any)=>e.id===x.id))];
      }
      setRentals(rows);
      if(target!==null)setTargetReady(true);
    }else if (!rentals)setRentals([]);
    if (a?.accounts) setAccounts(a.accounts);
  }, []);
  useEffect(() => { void load(false); }, [load]);
  useAutoRefresh(() => load(true), 25000);
  useEffect(()=>{
    if(!targetReady||targetPayment===null)return;
    const t=setTimeout(()=>document.getElementById("payment-"+targetPayment)?.scrollIntoView({block:"center",behavior:"smooth"}),100);
    return ()=>clearTimeout(t);
  },[targetReady,targetPayment]);

  // تصفير العداد وتزامن الحالة فور الدخول لصفحة التنبيهات
  useEffect(() => {
    window.dispatchEvent(new CustomEvent("maestro-inbox-read", { detail: { count: 0 } }));
    try {
      localStorage.setItem("mk_inbox_viewed_at", String(Date.now()));
    } catch {}
  }, []);

  async function act(body: any, okMsg: string) {
    setBusy(true); setMsg("");
    const prevRentals = rentals ? [...rentals] : null;
    const prevAccounts = [...accounts];

    // Optimistic updates per action
    if (body.action === "freeProfile" && rentals) {
      const next = rentals.map((r) => r.id === body.rentalId ? { ...r, status: "CLOSED" } : r);
      setRentals(next);
      setCached(RENTALS_URL, { rentals: next });
    } else if (body.action === "confirmPayment" && rentals) {
      const next = rentals.map((r) => ({
        ...r,
        payments: (r.payments || []).map((p: any) => p.id === body.paymentId ? { ...p, status: "CONFIRMED" } : p),
      }));
      setRentals(next);
      setCached(RENTALS_URL, { rentals: next });
    } else if (body.action === "rejectPayment" && rentals) {
      const next = rentals.map((r) => {
        const hasPay = (r.payments || []).some((p: any) => p.id === body.paymentId);
        if (!hasPay) return r;
        return {
          ...r,
          status: "REJECTED",
          payments: (r.payments || []).map((p: any) => p.id === body.paymentId ? { ...p, status: "REJECTED", rejectionReason: body.reason } : p),
        };
      });
      setRentals(next);
      setCached(RENTALS_URL, { rentals: next });
    } else if (body.action === "confirmPasswordChange") {
      const nextAccs = accounts.map((a) => a.id === body.accountId ? { ...a, status: "AVAILABLE" } : a);
      setAccounts(nextAccs);
      setCached(ACCOUNTS_URL, { accounts: nextAccs });
      setPwFor(null); setNewPw("");
    }

    try {
      const d = await api("/api/actions", { method: "POST", body: JSON.stringify(body) });
      setMsg("✓ " + okMsg);
      setPwFor(null); setNewPw("");
      invalidateCache("/api/admin-data");
      invalidateCache("/api/meta");
      void load(true);
      return d;
    } catch (e: any) {
      if (prevRentals) {
        setRentals(prevRentals);
        setCached(RENTALS_URL, { rentals: prevRentals });
      }
      setAccounts(prevAccounts);
      setCached(ACCOUNTS_URL, { accounts: prevAccounts });
      setMsg("⚠️ " + e.message);
    } finally {
      setBusy(false);
    }
  }
  async function runJob() {
    const d = await act({ action: "runDailyJob" }, "");
    if (d) setMsg(`✓ المهمة اليومية: انتهى ${d.endedCount} اشتراك، وجهّز ${d.alertsSent} تنبيه انتهاء قبل ثلاثة أيام (يُرسل تلقائياً عبر Meta إن كان مضبوطاً، وإلا يظهر زر واتساب ثم تأكيد الإرسال).`);
  }

  async function handleMarkAllRead() {
    setBusy(true);
    setMsg("");
    const prevRentals = rentals ? [...rentals] : null;
    if (rentals) {
      const next = rentals.map((r) => r.status === "ENDED" ? { ...r, status: "CLOSED" } : r);
      setRentals(next);
      setCached(RENTALS_URL, { rentals: next });
    }
    window.dispatchEvent(new CustomEvent("maestro-inbox-read", { detail: { count: 0 } }));
    try {
      await api("/api/actions", {
        method: "POST",
        body: JSON.stringify({ action: "markAllInboxRead" }),
      });
      setMsg("✓ تم تحديد كافة التنبيهات كمقروءة وتصفير عداد الشارة بنجاح.");
      invalidateCache("/api/admin-data");
      void load(true);
    } catch (e: any) {
      if (prevRentals) {
        setRentals(prevRentals);
        setCached(RENTALS_URL, { rentals: prevRentals });
      }
      setMsg("⚠️ " + (e.message || "فشل تصفير التنبيهات"));
    } finally {
      setBusy(false);
    }
  }

  const modeOf = (r: any) => r.deliveryMode === "LINK_ONLY" ? "LINK_ONLY" : (r.deliveryMode === "ON_DEMAND_EMAIL" || !r.accountType) ? "ON_DEMAND_EMAIL" : "INSTANT_INVENTORY";

  async function doActivate(r: any) {
    if (modeOf(r) === "LINK_ONLY" && !actForm.link.trim()) {
      setMsg("⚠️ ضع رابط الاشتراك / الدعوة أولاً ثم أكّد الإرسال");
      return;
    }
    setBusy(true);
    setMsg("");
    const prevRentals = rentals ? [...rentals] : null;
    const formSnapshot = { ...actForm };

    // Optimistic update: mark rental activated immediately
    if (rentals) {
      const next = rentals.map((x) => x.id === r.id ? { ...x, activationStatus: "ACTIVATED", activatedAt: new Date().toISOString() } : x);
      setRentals(next);
      setCached(RENTALS_URL, { rentals: next });
    }
    setActivating(null);

    try {
      const d = await api("/api/actions", {
        method: "POST",
        body: JSON.stringify({ action: "activateRental", rentalId: r.id, ...formSnapshot }),
      });
      setMsg(modeOf(r) === "LINK_ONLY" || formSnapshot.link.trim()
        ? `✓ تم إرسال رابط اشتراك ${r.customerName} — وصله إشعار واتساب بالرابط، وأُشعر الموظف.`
        : `✓ تم تفعيل اشتراك ${r.customerName} — وصل إشعار واتساب، وأُشعر الموظف.`);
      setLastActivation({ rentalId: d.rentalId, customerPhone: d.customerPhone, whatsappMessage: d.whatsappMessage });
      setActForm({ email: "", password: "", link: "", pin: "", note: "" });
      invalidateCache("/api/admin-data");
      void load(true);
    } catch (e: any) {
      if (prevRentals) {
        setRentals(prevRentals);
        setCached(RENTALS_URL, { rentals: prevRentals });
      }
      setActivating(r.id);
      setMsg("⚠️ " + e.message);
    } finally {
      setBusy(false);
    }
  }

  if (!rentals) return <Spinner />;
  const pendingActivation = rentals.filter((r) => r.activationStatus === "PENDING" && r.status !== "REJECTED" && r.status !== "CLOSED");
  const endedProfile = rentals.filter((r) => r.status === "ENDED" && r.accountType === "PROFILE");
  const endedFull = rentals.filter((r) => r.status === "ENDED" && r.accountType === "FULL");
  const endedOther = rentals.filter((r) => r.status === "ENDED" && r.accountType !== "PROFILE" && r.accountType !== "FULL");
  const needsPw = accounts.filter((a) => a.status === "NEEDS_PASSWORD_CHANGE");
  const pendingPays = rentals.flatMap((r) => r.payments.filter((p: any) => p.status === "PENDING" && !p.isCredit).map((p: any) => ({ ...p, rental: r })));
  const endingSoon = rentals.filter((r) => expiryReminderEligible(r));
  // إجمالي الإجراءات المعلقة التي تتطلب تدخل يدوي فقط (لا تشمل الاشتراكات الاسترشادية)
  const total = pendingActivation.length + endedProfile.length + endedFull.length + endedOther.length + pendingPays.length + needsPw.filter((a) => !endedFull.some((r) => r.accountId === a.id)).length;

  return (
    <div className="space-y-7">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex-1">
          <h1 className="flex items-center gap-2 text-2xl font-black"><BellRing className="text-red-300" /> التنبيهات والإجراءات المطلوبة {total > 0 && <Badge tone="red">{total}</Badge>}</h1>
          <p className="mt-1 text-sm font-semibold text-slate-500">كل اشتراك منتهٍ يظهر باسم عميله — حتى لو كان الحساب نفسه مؤجَّراً لعملاء آخرين في بروفايلات أخرى.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button onClick={handleMarkAllRead} disabled={busy} className="btn-ghost flex items-center gap-1.5 border-emerald-500/30 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20 text-xs py-2.5 px-4 font-bold">
            <CheckCheck size={16} /> تحديد الكل كمقروء (تصفير العداد)
          </button>
          <button onClick={runJob} disabled={busy} className="btn-primary text-xs py-2.5 px-4">
            <Play size={16} /> تشغيل المهمة اليومية
          </button>
        </div>
      </div>
      {msg && <div className="rounded-2xl bg-emerald-500/10 px-4 py-3 font-bold text-emerald-300">{msg}</div>}

      {lastActivation && (
        <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-[#1fa855]/40 bg-[#1fa855]/10 px-5 py-4">
          <div className="flex-1 text-[13px] font-bold text-emerald-200">
            ✓ رسالة التفعيل جاهزة. أرسلها للعميل الآن عبر واتساب (أو عبر «مبيعاتي» → عرض بيانات الحساب).
          </div>
          <button type="button" onClick={() => void openSubscriptionWhatsApp(Number(lastActivation.rentalId), lastActivation.customerPhone, lastActivation.whatsappMessage)} className="btn-ghost text-xs border-[#1fa855]/40 bg-[#1fa855]/20 text-emerald-100">
            <MessageCircle size={15} /> إرسال عبر واتساب
          </button>
          <button onClick={() => setLastActivation(null)} className="text-slate-400 hover:text-white"><X size={16} /></button>
        </div>
      )}

      {/* Pending activation (on-demand orders) */}
      <section id="pending-activation" className="scroll-mt-24">
        <h2 className="mb-3 flex items-center gap-2 font-black"><ScanLine className="text-[#fbbf24]" size={20} /> طلبات بانتظار التفعيل ({pendingActivation.length})</h2>
        {pendingActivation.length === 0 ? <p className="card p-4 font-bold text-slate-500">لا يوجد.</p> : (
          <div className="space-y-3">
            {pendingActivation.map((r: any) => (
              <div key={r.id} className="card overflow-hidden border-[#fbbf24]/30">
                <div className="flex flex-wrap items-center gap-3 p-4">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#f59e0b]/15">
                    <ScanLine size={20} className="text-[#fbbf24]" />
                  </div>
                  <div className="min-w-[180px] flex-1">
                    <div className="font-extrabold text-white">فعّل اشتراك «{r.customerName}» على {r.platformName}</div>
                    <div className="mt-1 text-[13px] font-semibold text-slate-400" dir="rtl">
                      <span dir="ltr">{r.customerPhone}</span> • {r.durationDays} يوم • باع: {r.sellerName}
                    </div>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {r.customerEmail && <span className="pill pill-blue">📧 <span dir="ltr">{r.customerEmail}</span></span>}
                      {r.customerExtra && <span className="pill pill-gold">📝 {r.customerExtra}</span>}
                      {r.payments?.map((p: any) => (
                        <span key={p.id} className="pill pill-neutral">🏦 {p.bankName} <span dir="ltr">{p.transactionRef}</span> — {p.amount.toLocaleString("ar-YE")} ر.ي</span>
                      ))}
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-2">
                    {r.payments?.[0]?.hasReceipt && <ReceiptButton paymentId={r.payments[0].id} />}
                    <button onClick={() => setActivating(activating === r.id ? null : r.id)} className={`btn-ghost text-xs ${activating === r.id ? "border-[#fbbf24]/50" : ""}`}>
                      <ChevronDown size={14} className={activating === r.id ? "rotate-180 transition" : "transition"} /> {activating === r.id ? "إغلاق" : "بيانات التفعيل"}
                    </button>
                  </div>
                </div>

                {activating === r.id && (
                  <div className="space-y-3 border-t border-white/10 bg-white/[.02] p-4">
                    {modeOf(r) === "LINK_ONLY" ? (
                      <>
                        <p className="text-[12.5px] font-bold text-slate-400">
                          الصق <b className="text-white">رابط الاشتراك / الدعوة</b> هنا ثم اضغط تأكيد — سيصل العميل إشعار واتساب بالرابط فوراً.
                        </p>
                        <div>
                          <label className="label">🔗 رابط الاشتراك / الدعوة <span className="text-[#ff5769]">إلزامي</span></label>
                          <input className="field" dir="ltr" style={{ textAlign: "left" }} placeholder="https://…" value={actForm.link} onChange={(e) => setActForm({ ...actForm, link: e.target.value })} />
                        </div>
                        <div>
                          <label className="label">📝 ملاحظة تصل للعميل (اختياري)</label>
                          <input className="field" value={actForm.note} onChange={(e) => setActForm({ ...actForm, note: e.target.value })} />
                        </div>
                        <button disabled={busy} onClick={() => doActivate(r)} className="btn-gold w-full sm:w-auto sm:min-w-[280px]">
                          <Check size={17} /> {busy ? "جارِ الإرسال والإشعار..." : "تأكيد الإرسال — إشعار العميل"}
                        </button>
                      </>
                    ) : modeOf(r) === "ON_DEMAND_EMAIL" ? (
                      <>
                        <p className="text-[12.5px] font-bold text-slate-400">
                          فعّل الاشتراك خارجياً على إيميل العميل {r.customerEmail && <b className="text-white" dir="ltr">{r.customerEmail}</b>}،
                          أو الصق رابط التفعيل / الدعوة إن وُجد ثم اضغط تأكيد — سيصل العميل إشعار بالبيانات كاملة.
                        </p>
                        <div>
                          <label className="label">🔗 رابط الاشتراك / التفعيل (اختياري)</label>
                          <input className="field" dir="ltr" style={{ textAlign: "left" }} placeholder="https://…" value={actForm.link} onChange={(e) => setActForm({ ...actForm, link: e.target.value })} />
                        </div>
                        <div>
                          <label className="label">📝 ملاحظة تصل للعميل (اختياري)</label>
                          <input className="field" value={actForm.note} onChange={(e) => setActForm({ ...actForm, note: e.target.value })} placeholder="مثال: تحقق من صندوق الوارد والرسائل المزعجة" />
                        </div>
                        <button disabled={busy} onClick={() => doActivate(r)} className="btn-gold w-full sm:w-auto sm:min-w-[280px]">
                          <Check size={17} /> {busy ? "جارِ التفعيل والإشعار..." : "تأكيد التفعيل — إشعار العميل"}
                        </button>
                      </>
                    ) : (
                      <>
                        <p className="text-[12.5px] font-bold text-slate-400">
                          راجع بيانات العميل الإضافية أعلاه ثم أكّد — بيانات الحساب نفسها تُسلَّم من المخزون بعد تأكيد السند.
                          {r.accountEmail && <> الحساب المرجعي: <span dir="ltr" className="font-mono text-[#63a8ff]">{r.accountEmail}</span></>}
                        </p>
                        <div>
                          <label className="label">📝 ملاحظة تصل للعميل (اختياري)</label>
                          <input className="field" value={actForm.note} onChange={(e) => setActForm({ ...actForm, note: e.target.value })} />
                        </div>
                        <button disabled={busy} onClick={() => doActivate(r)} className="btn-gold w-full sm:w-auto sm:min-w-[280px]">
                          <Check size={17} /> تأكيد — إشعار العميل
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Ended - profile removals */}
      <section id="expired-actions" className="scroll-mt-24">
        <h2 className="mb-3 flex items-center gap-2 font-black"><UserMinus className="text-red-300" size={20} /> انتهت فترتهم — أزلهم من البروفايل يدوياً ({endedProfile.length})</h2>
        {endedProfile.length === 0 ? <p className="card p-4 font-bold text-slate-500">لا يوجد.</p> : (
          <div className="space-y-2.5">{endedProfile.map((r) => (
            <div key={r.id} className="card flex flex-wrap items-center gap-3 border-red-100 p-4">
              <div className="min-w-[180px] flex-1">
                <div className="font-extrabold">انتهى اشتراك «{r.customerName}» على {r.platformName}</div>
                <div className="text-[13px] font-semibold text-slate-500">الحساب <span dir="ltr" className="font-mono">{r.accountEmail}</span> — بروفايل {r.profileNo} • انتهى {fmtDate(r.endDate)}</div>
                <div className="text-xs font-semibold text-slate-400">اذهب للمنصة واحذف بروفايل العميل يدوياً، ثم اضغط الزر. لا تغيّر كلمة المرور — بقية البروفايلات تعمل.</div>
              </div>
              <button type="button" onClick={() => openWhatsApp(r.customerPhone, `مرحباً ${r.customerName} 👋\nانتهى اشتراكك في ${r.platformName} لدى متجر مايسترو كي 🔑\nسيتم إزالة البروفايل السابق وبيانات المشاهدة الخاصة به إن وُجدت.\nإذا رغبت بالاشتراك مجدداً، تواصل معنا وسنفعّل لك اشتراكاً جديداً على حساب آخر.\nشكراً لتعاملك معنا ❤️`)} className="btn-ghost text-xs"><MessageCircle size={15} className="text-[#1fa855]" /> إشعار العميل</button>
              <button disabled={busy} onClick={() => act({ action: "freeProfile", rentalId: r.id }, `تم تحرير بروفايل ${r.customerName} وإعادته للبيع`)} className="btn-danger text-xs"><UserMinus size={15} /> تمت إزالة العميل من البروفايل ✓</button>
            </div>
          ))}</div>
        )}
      </section>

      {/* Ended other subscriptions (on-demand or links) */}
      {endedOther.length > 0 && (
        <section>
          <h2 className="mb-3 flex items-center gap-2 font-black text-rose-300"><UserMinus className="text-red-300" size={20} /> اشتراكات أخرى انتهت مدتها ({endedOther.length})</h2>
          <div className="space-y-2.5">
            {endedOther.map((r) => (
              <div key={r.id} className="card flex flex-wrap items-center gap-3 border-red-200/40 p-4">
                <div className="min-w-[180px] flex-1">
                  <div className="font-extrabold text-white">انتهى اشتراك «{r.customerName}» على {r.platformName}</div>
                  <div className="text-[13px] font-semibold text-slate-400">
                    {r.customerEmail ? <>إيميل العميل: <span dir="ltr" className="font-mono text-[#63a8ff]">{r.customerEmail}</span> • </> : null}
                    انتهى: {fmtDate(r.endDate)}
                  </div>
                </div>
                <button type="button" onClick={() => openWhatsApp(r.customerPhone, `مرحباً ${r.customerName}، انتهى اشتراكك في ${r.platformName}. للتجديد تواصل معنا — مايسترو كي`)} className="btn-ghost text-xs">
                  <MessageCircle size={15} className="text-[#1fa855]" /> إشعار العميل
                </button>
                <button disabled={busy} onClick={() => act({ action: "freeProfile", rentalId: r.id }, `تمت أرشفة اشتراك ${r.customerName}`)} className="btn-danger text-xs">
                  <Check size={15} /> أرشفة وإغلاق الاشتراك ✓
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Ended - full / password changes */}
      <section id="password-actions" className="scroll-mt-24">
        <h2 className="mb-3 flex items-center gap-2 font-black"><KeyRound className="text-[#2563eb]" size={20} /> حسابات بانتظار تغيير كلمة المرور ({needsPw.length})</h2>
        {needsPw.length === 0 ? <p className="card p-4 font-bold text-slate-500">لا يوجد.</p> : (
          <div className="space-y-2.5">{needsPw.map((a) => {
            const rel = endedFull.filter((r) => r.accountId === a.id);
            return (
              <div key={a.id} className="card flex flex-wrap items-center gap-3 border-amber-200 bg-white/[.04] p-4">
                <div className="min-w-[180px] flex-1">
                  <div className="font-extrabold" dir="ltr" style={{ textAlign: "right" }}>{a.email}</div>
                  <div className="text-[13px] font-semibold text-slate-500">{a.platformName} — {a.type === "FULL" ? "حساب كامل" : "أُفرغت كل بروفايلاته"}{rel.length ? ` • آخر عميل: ${rel.map((r) => r.customerName).join("، ")}` : ""}</div>
                  <div className="text-xs font-semibold text-slate-400">غيّر كلمة المرور في المنصة بنفسك أولاً لقطع وصول العميل السابق، ثم أكّد هنا ليعود الحساب للبيع.</div>
                </div>
                <button disabled={busy} onClick={() => setPwFor(a)} className="btn-gold text-sm"><KeyRound size={16} /> تم تغيير كلمة المرور</button>
              </div>
            );
          })}</div>
        )}
      </section>

      {/* Ending soon - whatsapp */}
      <section>
        <h2 className="mb-3 flex items-center gap-2 font-black"><AlarmClock className="text-amber-600" size={20} /> ينتهون خلال ٣ أيام — تنبيه العميل ({endingSoon.length})</h2>
        {endingSoon.length === 0 ? <p className="card p-4 font-bold text-slate-500">لا يوجد.</p> : (
          <div className="space-y-2.5">{endingSoon.map((r) => (
            <div key={r.id} className="card flex flex-wrap items-center gap-3 p-4">
              <div className="min-w-[180px] flex-1">
                <div className="font-extrabold">{r.customerName} — {r.platformName}</div>
                <div className="text-[13px] font-semibold text-slate-500">ينتهي {fmtDate(r.endDate)} (بقي {daysLeft(r.endDate)} يوم) • <span dir="ltr">{r.customerPhone}</span></div>
              </div>
              <RenewalReminderButton r={r} onConfirmed={()=>void load(true)}/>
            </div>
          ))}</div>
        )}
      </section>

      {rentals.some(r=>r.payments.some((p:any)=>p.creditNeedsApproval)) && <Link href="/debts" className="card flex items-center gap-3 p-4 font-black text-amber-300"><ReceiptText size={20}/> طلبات بيع آجل تنتظر اعتمادك</Link>}
      {/* Pending receipts */}
      <section id="pending-receipts" className="scroll-mt-24">
        {targetPayment!==null&&targetReady&&!pendingPays.some(p=>p.id===targetPayment)&&<div className="mb-3 rounded-xl border border-slate-500/30 bg-white/5 p-3 text-sm text-slate-300">السند المطلوب لم يعد بانتظار الاعتماد أو غير متاح. راجع سجل المبيعات للتأكد.</div>}
        <h2 className="mb-3 flex items-center gap-2 font-black"><ReceiptText className="text-[#174ea6]" size={20} /> سندات تنتظر مراجعتك ({pendingPays.length})</h2>
        {pendingPays.length === 0 ? <p className="card p-4 font-bold text-slate-500">لا يوجد.</p> : (
          <div className="space-y-2.5">{pendingPays.map((p: any) => (
            <div key={p.id} id={"payment-"+p.id} className={`card scroll-mt-24 flex flex-wrap items-center gap-3 p-4 text-sm ${targetPayment===p.id?"ring-2 ring-[#2f7bff]":""}`}>
              <div className="min-w-[180px] flex-1">
                <span className="font-extrabold">{p.rental.customerName}</span> — {p.rental.platformName}
                <div className="text-[13px] font-semibold text-slate-500">🏦 {p.bankName} • <span dir="ltr" className="font-mono">{p.transactionRef}</span> • باع: {p.rental.sellerName}</div>
                <ReceiptAssessmentSummary assessment={p.receiptAssessment} price={p.amount}/>
              </div>
              <ReceiptButton paymentId={p.id} autoOpen={targetReady&&targetPayment===p.id} />
              <button disabled={busy} onClick={() => act({ action: "confirmPayment", paymentId: p.id }, "تم تأكيد السند")} className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-extrabold text-white"><Check size={14} /> تأكيد</button>
              <button disabled={busy} onClick={() => { setRejectFor(p); setRejectReason(""); }} className="inline-flex items-center gap-1 rounded-lg bg-red-600 px-3 py-2 text-xs font-extrabold text-white hover:bg-red-700"><X size={14} /> رفض</button>
            </div>
          ))}</div>
        )}
      </section>

      {total === 0 && endingSoon.length === 0 && <Empty icon={<BellRing size={44} />} title="لا إجراءات مطلوبة 🎉" hint="كل الاشتراكات سليمة والسندات معتمدة." />}

      <Modal open={!!pwFor} onClose={() => setPwFor(null)} title="🔑 تأكيد تغيير كلمة المرور">
        <p className="mb-3 text-sm font-semibold leading-relaxed text-slate-600">الحساب: <b dir="ltr">{pwFor?.email}</b><br />أدخل كلمة المرور الجديدة التي وضعتها فعلاً في المنصة. ستُشفَّر وتُحفظ، وسيعود الحساب «متاحاً للبيع» وتُغلق اشتراكات العملاء السابقين.</p>
        <label className="label">كلمة المرور الجديدة</label>
        <input className="field" dir="ltr" style={{ textAlign: "left" }} value={newPw} onChange={(e) => setNewPw(e.target.value)} placeholder="NewPassword#2026" />
        <button disabled={busy || !newPw.trim()} onClick={() => act({ action: "confirmPasswordChange", accountId: pwFor.id, newPassword: newPw.trim() }, "تم تحديث كلمة المرور وإعادة الحساب للمخزون")} className="btn-gold mt-4 w-full">تأكيد وإعادة الحساب للمخزون</button>
      </Modal>

      <Modal open={!!rejectFor} onClose={() => setRejectFor(null)} title="✖️ رفض السند">
        <p className="mb-3 text-sm font-semibold leading-relaxed text-slate-600">
          العميل: <b>{rejectFor?.rental?.customerName}</b> — {rejectFor?.rental?.platformName}<br />
          🏦 {rejectFor?.bankName} • <span dir="ltr" className="font-mono">{rejectFor?.transactionRef}</span><br />
          عند الرفض يُلغى الاشتراك ويُحرَّر الحساب/البروفايل تلقائياً، ويُسجَّل السبب في سجل التدقيق.
        </p>
        <label className="label">سبب الرفض</label>
        <input className="field" value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} placeholder="مثال: السند غير واضح / لم يصل التحويل / رقم عملية مكرر" />
        <div className="mt-2 flex flex-wrap gap-2">
          {["السند غير واضح", "لم يصل التحويل", "المبلغ غير مطابق", "رقم عملية مكرر"].map((r) => (
            <button key={r} type="button" onClick={() => setRejectReason(r)} className="rounded-full bg-white/[.06] px-3 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-200">{r}</button>
          ))}
        </div>
        <button disabled={busy || !rejectReason.trim()} onClick={() => { act({ action: "rejectPayment", paymentId: rejectFor.id, reason: rejectReason.trim() }, `تم رفض سند ${rejectFor?.rental?.customerName} وإلغاء الاشتراك`); setRejectFor(null); }} className="btn-danger mt-4 w-full py-3">تأكيد الرفض وإلغاء الاشتراك</button>
      </Modal>
    </div>
  );
}
