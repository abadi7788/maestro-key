"use client";
import { useState } from "react";
import Link from "next/link";
import { CalendarDays, CreditCard, MessageCircle, Wallet } from "lucide-react";
import { api, fmtDate, money, openWhatsApp } from "@/lib/client";
import { creditReminder, groupCreditRows } from "@/lib/credit-contract";
import { Badge, rentalBadge, RenewalReminderButton } from "@/components/ui";
import { expiryReminderEligible } from "@/lib/expiry-reminder";

const LOG_LABELS: Record<string,string> = {
  EXPIRY_WARNING:"تذكير قبل الانتهاء", SALE_DETAILS:"تسليم بيانات الاشتراك", ACTIVATION:"تفعيل",
  RENEWAL:"تجديد", EXPIRY:"انتهاء الاشتراك",
};
const LOG_STATUS: Record<string,string> = {
  SENT:"مؤكد الإرسال", PREPARED:"مجهّز ولم يؤكد", SIMULATED:"غير مؤكد", QUEUED:"مجهّز",
  FAILED:"تعذر الإرسال",
};
function PaymentState({state}:{state:string}) {
  if(state==="CONFIRMED")return <Badge tone="green">مؤكد ✓</Badge>;
  if(state==="DEBT")return <Badge tone="amber">مستحق غير مسدد</Badge>;
  if(state==="PENDING")return <Badge tone="amber">بانتظار مراجعة السند</Badge>;
  if(state==="APPROVAL")return <Badge tone="amber">بيع آجل بانتظار الاعتماد</Badge>;
  if(state==="FIRST_PENDING")return <Badge tone="amber">قسط أول بانتظار الاعتماد</Badge>;
  if(state==="BLOCKED")return <Badge tone="slate">محفوظ للمراجعة</Badge>;
  if(state==="REJECTED")return <Badge tone="red">مرفوض</Badge>;
  if(state==="REFUNDED")return <Badge tone="slate">مسترجع</Badge>;
  return <Badge>{state}</Badge>;
}
type Tab="subscriptions"|"payments"|"whatsapp";

export default function CustomerOverview({c,onRefresh}:{c:any;onRefresh:()=>void}) {
  const [tab,setTab]=useState<Tab>("subscriptions");
  const [all,setAll]=useState(false);
  const [reminding,setReminding]=useState(false);
  const [error,setError]=useState("");
  const summary=c.paymentSummary;
  const payments=Array.isArray(c.payments)?c.payments:[];
  const rentals=Array.isArray(c.rentals)?c.rentals:[];
  const recent=Array.isArray(c.whatsapp)?c.whatsapp:[];
  const active=rentals.filter((r:any)=>r.status==="ACTIVE"&&!r.deletedAt&&!r.refundedAt);
  const saleLink="/sale?phone="+encodeURIComponent(c.phone);
  async function remind(){
    setReminding(true);setError("");
    try {
      // Refresh approved collectible debts before composing a reminder, just like the debt page.
      const fresh=await api<{groups:ReturnType<typeof groupCreditRows>}>("/api/debts");
      const group=fresh.groups.find(g=>g.customerId===c.id);
      if(group&&group.total>0)openWhatsApp(group.phone,creditReminder(group));
      else setError("لا توجد مستحقات غير مسددة لهذا العميل الآن.");
      onRefresh();
    }catch(e:any){setError(e.message||"تعذر تحميل المستحقات");}
    finally{setReminding(false);}
  }
  const tabs:{id:Tab;label:string;icon:typeof CalendarDays}[]=[
    {id:"subscriptions",label:"الاشتراكات",icon:CalendarDays},
    {id:"payments",label:"المدفوعات",icon:CreditCard},
    {id:"whatsapp",label:"التنبيهات",icon:MessageCircle},
  ];
  const changeTab=(next:Tab)=>{setTab(next);setAll(false);};
  return <div className="pop-in space-y-4 border-t border-white/10 bg-white/[.025] p-3 sm:p-4">
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      <div className="rounded-xl bg-[#101828] p-3"><div className="text-xs font-semibold text-slate-400">اشتراكات نشطة</div><div className="mt-1 font-black text-emerald-300 text-lg">{active.length}</div></div>
      <div className="rounded-xl bg-[#101828] p-3"><div className="text-xs font-semibold text-slate-400">مدفوعات مؤكدة (سجل)</div><div className="mt-1 font-black text-emerald-300 text-base break-words">{summary?money(summary.confirmed):"—"}</div></div>
      <div className="rounded-xl bg-[#101828] p-3"><div className="text-xs font-semibold text-slate-400">مستحقات معتمدة</div><div className="mt-1 font-black text-amber-300 text-base break-words">{summary?money(summary.balanceDue):"—"}</div></div>
      <div className="rounded-xl bg-[#101828] p-3"><div className="text-xs font-semibold text-slate-400">بانتظار المراجعة</div><div className="mt-1 font-black text-sky-300 text-base break-words">{summary?money(summary.pendingBank+summary.approval):"—"}</div></div>
    </div>
    {c.notes&&<div className="rounded-xl border border-sky-500/20 bg-sky-500/10 px-3 py-2 text-sm text-sky-200">📝 {c.notes}</div>}
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      <button type="button" onClick={()=>openWhatsApp(c.phone,`مرحباً ${c.name} 👋 معك متجر مايسترو كي.`)} className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#1fa855] px-4 py-2.5 text-sm font-extrabold text-white"><MessageCircle size={16}/> واتساب العميل</button>
      <Link href={saleLink} className="btn-primary justify-center px-4 py-2.5 text-sm">بيع / تجديد لهذا العميل</Link>
      {summary?.balanceDue>0&&<button type="button" disabled={reminding} onClick={()=>void remind()} className="btn-ghost justify-center border border-amber-500/30 text-amber-300 px-4 py-2.5 text-sm"><Wallet size={16}/>{reminding?"جاري التحقق…":"تذكير بالمستحقات"}</button>}
      {(summary?.balanceDue>0||summary?.approval>0||summary?.blockedPending>0)&&<Link href="/debts" className="btn-ghost justify-center px-4 py-2.5 text-sm">إدارة المستحقات</Link>}
    </div>
    {error&&<p role="alert" className="rounded-xl bg-red-500/10 p-2 text-sm text-red-300">{error}</p>}
    <div className="flex overflow-x-auto gap-1 rounded-xl border border-white/10 bg-[#101828] p-1" role="tablist" aria-label="أقسام ملف العميل">
      {tabs.map(t=><button key={t.id} type="button" role="tab" aria-selected={tab===t.id} onClick={()=>changeTab(t.id)} className={`flex flex-1 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-bold sm:text-sm ${tab===t.id?"bg-blue-500/20 text-blue-200":"text-slate-400"}`}><t.icon size={15}/>{t.label}</button>)}
    </div>
    {tab==="subscriptions"&&<section role="tabpanel" className="space-y-2">
      <h4 className="font-black text-sm">سجل الاشتراكات ({rentals.length})</h4>
      {rentals.length===0?<p className="text-sm text-slate-400">لا اشتراكات.</p>:rentals.slice(0,all?undefined:8).map((r:any)=><article key={r.id} className="rounded-xl border border-white/10 bg-[#101828] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2"><strong>{r.platformName}</strong><div className="flex gap-1 flex-wrap">{rentalBadge(r.status)}{r.rentalType==="RENEWAL"&&<Badge tone="blue">تجديد</Badge>}{r.deletedAt&&<Badge tone="red">في المحذوفات</Badge>}{r.refundedAt&&<Badge tone="slate">استرجاع</Badge>}</div></div>
        <div className="mt-2 text-xs text-slate-400">{r.isLifetime?"اشتراك دائم":`${fmtDate(r.startDate)} ← ${fmtDate(r.endDate)} (${r.durationDays} يوم)`}</div>
        {r.accountEmail&&<div dir="ltr" className="mt-1 break-all text-right text-xs text-slate-400">{r.accountEmail}</div>}
        {r.activationStatus==="PENDING"&&<span className="text-xs text-amber-300">بانتظار التفعيل</span>}
        {!r.deletedAt&&!r.refundedAt&&!r.isLifetime&&["ACTIVE","ENDED"].includes(r.status)&&r.platformId&&<Link href={saleLink+"&platformId="+encodeURIComponent(r.platformId)} className="mt-2 btn-ghost px-3 py-1.5 text-xs">بيع / تجديد الاشتراك</Link>}
        {!r.refundedAt&&expiryReminderEligible(r)&&<RenewalReminderButton r={r} onConfirmed={onRefresh}/>}
      </article>)}
      {rentals.length>8&&<button type="button" onClick={()=>setAll(v=>!v)} className="btn-ghost w-full text-sm">{all?"عرض أقل":"عرض كل الاشتراكات"}</button>}
    </section>}
    {tab==="payments"&&<section role="tabpanel" className="space-y-2">
      <h4 className="font-black text-sm">سجل المدفوعات والتجديدات ({payments.length})</h4>
      <p className="text-xs text-slate-400">المؤكد هو سجل المدفوعات وليس صافي الأرباح؛ العمليات المسترجعة والمؤرشفة محفوظة للرجوع إليها.</p>
      {summary&&<div className="flex flex-wrap gap-2 text-xs">
        <Badge tone="amber">سندات للمراجعة: {money(summary.pendingBank)}</Badge><Badge tone="amber">آجل قبل الاعتماد: {money(summary.approval)}</Badge>
        {summary.blockedPending>0&&<Badge tone="slate">مبالغ محفوظة للمراجعة: {money(summary.blockedPending)}</Badge>}
      </div>}
      {!summary?<p className="text-sm text-slate-400">جاري تحديث سجل المدفوعات…</p>:payments.length===0?<p className="text-sm text-slate-400">لا مدفوعات مسجلة.</p>:payments.slice(0,all?undefined:8).map((p:any)=><article key={p.id} className="rounded-xl border border-white/10 bg-[#101828] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2"><strong>{p.platformName}</strong><strong className="font-black">{money(p.amount)}</strong></div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5"><PaymentState state={p.state}/>{p.isExtension&&!String(p.transactionRef).startsWith("CREDIT-DOWN-")&&<Badge tone="blue">تجديد</Badge>}{p.rentalDeletedAt&&<Badge tone="slate">اشتراك في المحذوفات</Badge>}{p.refundedAt&&<Badge tone="slate">اشتراك مسترجع</Badge>}</div>
        <div className="mt-2 text-xs font-semibold text-slate-400">{fmtDate(String(p.createdAt))} • {p.isCredit?"بيع آجل / سداد":p.bankName||"وسيلة دفع مسجلة"} • سند #{p.id}</div>
        {!p.isCredit&&p.transactionRef&&<div dir="ltr" className="break-all text-right text-xs text-slate-400">{p.transactionRef}</div>}
        {p.reviewedAt&&p.state==="CONFIRMED"&&<div className="mt-1 text-xs text-slate-400">تاريخ التأكيد: {fmtDate(String(p.reviewedAt))}</div>}
      </article>)}
      {payments.length>8&&<button type="button" onClick={()=>setAll(v=>!v)} className="btn-ghost w-full text-sm">{all?"عرض أقل":"عرض كل المدفوعات"}</button>}
    </section>}
    {tab==="whatsapp"&&<section role="tabpanel" className="space-y-2">
      <h4 className="font-black text-sm">التنبيهات المسجلة للعميل ({recent.length})</h4>
      <p className="text-xs text-slate-400">يعرض حالة التسجيل والإرسال للرسائل الأخيرة في النظام دون بيانات الدخول الخاصة بالاشتراكات.</p>
      {recent.length===0?<p className="text-sm text-slate-400">لا تنبيهات مسجلة.</p>:recent.slice(0,all?undefined:8).map((w:any)=><article key={w.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-[#101828] p-3 text-sm"><div><strong>{LOG_LABELS[w.kind]||"رسالة واتساب"}</strong><div className="mt-1 text-xs text-slate-400">{fmtDate(String(w.createdAt))}</div></div><Badge tone={w.status==="SENT"?"green":w.status==="FAILED"?"red":"slate"}>{LOG_STATUS[w.status]||w.status}</Badge></article>)}
      {recent.length>8&&<button type="button" onClick={()=>setAll(v=>!v)} className="btn-ghost w-full text-sm">{all?"عرض أقل":"عرض التنبيهات المسجلة"}</button>}
    </section>}
  </div>;
}
