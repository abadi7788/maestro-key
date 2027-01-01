"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { ArrowRight, CalendarDays, ChartColumn, RefreshCcw, ReceiptText, Wallet } from "lucide-react";
import { api, money } from "@/lib/client";
import { yemenToday, type FinancialReport, type ReportPeriodKind } from "@/lib/financial-report";

export default function ReportsView() {
  const [kind,setKind]=useState<ReportPeriodKind>("day");
  const [day,setDay]=useState(()=>yemenToday()), [month,setMonth]=useState(()=>yemenToday().slice(0,7));
  const [data,setData]=useState<FinancialReport|null>(null);
  const [busy,setBusy]=useState(true), [error,setError]=useState("");
  const [revision,setRevision]=useState(0);
  const date=kind==="day"?day:month;
  const refresh=useCallback(()=>setRevision(n=>n+1),[]);
  useEffect(()=>{
    if(!date){setData(null);setBusy(false);setError("اختر تاريخ التقرير");return}
    const controller=new AbortController();
    setBusy(true);setError("");setData(null);
    api<FinancialReport>("/api/reports?"+new URLSearchParams({period:kind,date}),{signal:controller.signal})
      .then(d=>{if(!controller.signal.aborted)setData(d)})
      .catch(e=>{if(!controller.signal.aborted)setError(e.message||"تعذر تحميل التقرير")})
      .finally(()=>{if(!controller.signal.aborted)setBusy(false)});
    return ()=>controller.abort();
  },[kind,date,revision]);
  const totals=data?.totals;
  return <main dir="rtl" className="space-y-4">
    <header className="flex items-center gap-3">
      <Link href="/dashboard" className="btn-ghost" aria-label="رجوع"><ArrowRight size={20}/></Link>
      <div className="min-w-0 flex-1"><h1 className="text-2xl font-black">التقارير المالية</h1><p className="text-xs text-slate-400">المبيعات والتحصيل وأداء الموظفين</p></div>
      <button onClick={refresh} disabled={busy} className="btn-ghost" aria-label="تحديث التقرير"><RefreshCcw size={19}/></button>
    </header>
    <section className="card space-y-3 p-4">
      <div className="grid grid-cols-2 gap-2">
        <button type="button" aria-pressed={kind==="day"} onClick={()=>setKind("day")} className={kind==="day"?"btn-primary":"btn-ghost"}>يومي</button>
        <button type="button" aria-pressed={kind==="month"} onClick={()=>setKind("month")} className={kind==="month"?"btn-primary":"btn-ghost"}>شهري</button>
      </div>
      <label className="flex flex-wrap items-center gap-2"><CalendarDays size={18} className="text-slate-400"/><span className="text-sm font-bold">الفترة (توقيت اليمن)</span><input aria-label="اختر تاريخ التقرير" type={kind==="day"?"date":"month"} dir="ltr" value={date} max={kind==="day"?yemenToday():yemenToday().slice(0,7)} onChange={e=>kind==="day"?setDay(e.target.value):setMonth(e.target.value)} className="field min-w-0 flex-1"/></label>
    </section>
    {error&&<p role="alert" className="card border-red-500/40 p-4 text-sm text-red-300">{error}</p>}
    {busy&&<p role="status" className="p-4 text-center text-slate-400">جاري تحميل التقرير…</p>}
    {totals&&<>
      <section className="grid grid-cols-1 gap-3 min-[380px]:grid-cols-2">
        <article className="card min-w-0 p-4"><ChartColumn size={23} className="mb-2 text-[#63a8ff]"/><p className="text-sm text-slate-400">المبيعات المعتمدة</p><p className="mt-1 break-words text-xl font-black">{money(totals.sold)}</p><p className="mt-1 text-xs text-slate-400">{totals.saleCount} بيع أو تجديد بالفترة</p></article>
        <article className="card min-w-0 border-emerald-500/30 p-4"><ReceiptText size={23} className="mb-2 text-emerald-300"/><p className="text-sm text-slate-400">التحصيل المثبت</p><p className="mt-1 break-words text-xl font-black text-emerald-300">{money(totals.receiptReceived+totals.creditReceived)}</p><p className="mt-1 text-xs text-slate-400">سندات معتمدة + سداد آجل</p></article>
        <article className="card min-w-0 p-4"><Wallet size={23} className="mb-2 text-[#63a8ff]"/><p className="text-sm text-slate-400">خصم المحفظة</p><p className="mt-1 break-words text-xl font-black">{money(totals.walletPaid)}</p><p className="mt-1 text-xs text-slate-400">من رصيد مشحون مسبقاً، ليس تحصيلاً جديداً</p></article>
        <article className="card min-w-0 border-amber-500/30 p-4"><p className="text-sm text-slate-400">بانتظار الاعتماد</p><p className="mt-2 break-words text-xl font-black text-amber-300">{money(totals.waitingAmount)}</p><p className="mt-1 text-xs text-slate-400">{totals.waitingCount} عمليات بالفترة • غير مستلمة</p></article>
      </section>
      <section className="card space-y-3 p-4">
        <h2 className="font-black">تفصيل التحصيل خلال الفترة</h2>
        <div className="flex flex-wrap justify-between gap-2 border-b border-white/10 pb-2 text-sm"><span>السندات المؤكدة</span><strong>{money(totals.receiptReceived)}</strong></div>
        <div className="flex flex-wrap justify-between gap-2 text-sm"><span>سداد البيع الآجل</span><strong>{money(totals.creditReceived)}</strong></div>
        <p className="text-xs leading-relaxed text-slate-400">القيم حسب سعر البيع المسجل بالريال اليمني، وليست كشفاً بنكياً أو تحويلاً من عملة السند. يُحتسب التحصيل عند التأكيد، وعند غياب تاريخ التأكيد في السجلات القديمة يُستخدم تاريخ إنشائها. ولا نضيف شحن المحفظة إلى التحصيل.</p>
      </section>
      <section className="card space-y-2 border-amber-500/20 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2"><div><p className="text-sm text-slate-400">إجمالي الديون المعتمدة المتبقية الآن</p><strong className="mt-1 block text-2xl text-amber-300">{money(totals.outstanding)}</strong><span className="text-xs text-slate-400">{totals.outstandingCount} مستحقات • لجميع الفترات</span></div><Link href="/debts" className="btn-ghost text-xs">عرض المستحقات</Link></div>
        {totals.blockedOutstanding>0&&<p className="border-t border-white/10 pt-2 text-xs text-amber-300">مبالغ محفوظة خارج المستحقات المتاحة تحتاج مراجعة: {money(totals.blockedOutstanding)}</p>}
      </section>
      <section className="space-y-2">
        <h2 className="font-black">أداء الموظفين بالفترة</h2>
        {data!.sellers.length===0?<p className="card p-4 text-sm text-slate-400">لا توجد بيانات.</p>:<div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
          {data!.sellers.map(u=><article key={u.id??"unknown"} className="card space-y-2 p-4">
            <div className="flex flex-wrap items-center justify-between gap-1"><h3 className="min-w-0 break-words font-black">{u.name}</h3><span className="text-xs text-slate-400">{u.saleCount} بيع أو تجديد</span></div>
            <dl className="grid grid-cols-2 gap-2 text-sm">
              {[[ "المبيعات المعتمدة",u.sold],["التحصيل المثبت",u.receiptReceived+u.creditReceived],["خصم المحفظة",u.walletPaid],["بانتظار الاعتماد",u.waitingAmount],["الديون المتبقية الآن",u.outstanding]].map(([label,val])=><div key={String(label)} className="min-w-0 rounded-xl bg-white/5 p-2"><dt className="text-xs text-slate-400">{label}</dt><dd className="mt-1 break-words font-bold">{money(Number(val))}</dd></div>)}
            </dl>
          </article>)}
        </div>}
        <p className="text-xs leading-relaxed text-slate-400">المبيعات بتاريخ الطلب المعتمد؛ التجديد بيع مستقل، وسداد القسط لا يُعاد احتسابه كبيع. يظهر التحصيل للموظف صاحب البيع. العمليات الملغاة والمرفوضة غير محسوبة، والسجلات المؤرشفة المؤكدة محفوظة في التقرير. الديون المتبقية حسب وضعها الحالي وليست محصورة بتاريخ التقرير.</p>
        {totals.unknownSaleLinks>0&&<p className="text-xs text-amber-300">هناك {totals.unknownSaleLinks} دفعة بلا مرجع بيع مطابق؛ تظهر في التحصيل عند التأكيد ولا تُحتسب مبيعات إضافية.</p>}
      </section>
    </>}
  </main>;
}
