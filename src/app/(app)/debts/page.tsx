"use client";
import Link from "next/link";
import { useEffect,useState } from "react";
import { ArrowRight,CheckCircle2,Clock,MessageCircle,RefreshCcw,Search,Wallet } from "lucide-react";
import { api,fmtDate, money,openWhatsApp,invalidateCache } from "@/lib/client";
import { creditReminder,validSettlement,type CreditRow,groupCreditRows } from "@/lib/credit-contract";

type Group=ReturnType<typeof groupCreditRows>[number];
type Approval=CreditRow&{firstAmount:number};
type Data={approvals:Approval[];groups:Group[];blocked:CreditRow[]};
type Receipt={customerPhone:string;message:string;received:number;remaining:number};
export default function DebtsPage(){
  const [data,setData]=useState<Data|null>(null),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const [search,setSearch]=useState(""),[selected,setSelected]=useState<CreditRow|null>(null),[input,setInput]=useState("");
  const [receipt,setReceipt]=useState<Receipt|null>(null);
  async function load(){try{const d=await api<Data>("/api/debts");setData(d);return d}catch(e:any){setError(e.message||"تعذر تحميل المستحقات");return null}}
  useEffect(()=>{void load()},[]);
  const total=data?.groups.reduce((n,g)=>n+g.total,0)||0;
  const query=search.trim().toLowerCase();
  const groups=data?.groups.filter(g=>!query||g.name.toLowerCase().includes(query)||g.phone.includes(query))||[];
  async function approve(p:Approval){
    if(!window.confirm("اعتماد البيع الآجل للعميل "+p.customerName+"؟"+(p.firstAmount?"\nتأكد أنك استلمت القسط الأول: "+money(p.firstAmount):"\nلا يوجد مبلغ مستلم الآن.")))return;
    setBusy(true);setError("");
    try{
      const r=await api<Receipt>("/api/debts",{method:"POST",body:JSON.stringify({action:"approve",paymentId:p.id,expectedAmount:p.amount,firstAmount:p.firstAmount})});
      invalidateCache("/api/rentals");invalidateCache("/api/admin-data");
      if(r.message)setReceipt(r);await load();
    }catch(e:any){setError(e.message);await load()}finally{setBusy(false)}
  }
  async function settle(){
    if(!selected||!validSettlement(Number(input),selected.amount))return;
    if(!window.confirm("تأكيد استلام "+money(Number(input))+" من "+selected.customerName+"؟"))return;
    setBusy(true);setError("");
    try{
      const r=await api<Receipt>("/api/debts",{method:"POST",body:JSON.stringify({action:"settle",paymentId:selected.id,expectedAmount:selected.amount,amount:Number(input)})});
      invalidateCache("/api/rentals");invalidateCache("/api/admin-data");
      setReceipt(r);setSelected(null);setInput("");await load();
    }catch(e:any){setError(e.message);setSelected(null);await load()}finally{setBusy(false)}
  }
  async function remind(id:number){
    setBusy(true);setError("");
    try{const fresh=await load();const group=fresh?.groups.find(g=>g.customerId===id);if(group&&group.total>0)openWhatsApp(group.phone,creditReminder(group));else if(fresh)setError("لا توجد مستحقات غير مسددة لهذا العميل.");}finally{setBusy(false)}
  }
  async function reject(p:Approval){
    if(!window.confirm("رفض البيع الآجل غير المعتمد وإلغاء الطلب؟ تأكد أن العميل لم يسدد أي مبلغ يحتاج استرجاعاً."))return;
    setBusy(true);setError("");
    try{await api("/api/actions",{method:"POST",body:JSON.stringify({action:"rejectPayment",paymentId:p.id,reason:"رفض اعتماد البيع الآجل"})});await load();}
    catch(e:any){setError(e.message);await load()}finally{setBusy(false)}
  }
  return <div className="space-y-4">
    <div className="flex items-center gap-3">
      <Link href="/dashboard" className="btn-ghost" aria-label="رجوع"><ArrowRight size={20}/></Link>
      <div className="flex-1"><h1 className="text-2xl font-black">المستحقات</h1><p className="text-xs text-slate-400">البيع الآجل والأقساط</p></div>
      <button type="button" disabled={busy} onClick={()=>void load()} className="btn-ghost" aria-label="تحديث"><RefreshCcw size={20}/></button>
    </div>
    {error&&<div role="alert" className="rounded-xl bg-red-500/10 p-3 text-sm font-bold text-red-300">{error}</div>}
    {receipt?.message&&<section className="card space-y-2 border-emerald-500/30 p-4">
      <h2 className="flex items-center gap-2 font-black text-emerald-300"><CheckCircle2 size={20}/> تم تسجيل السداد</h2>
      <p className="text-sm whitespace-pre-wrap">{receipt.message}</p>
      <button onClick={()=>openWhatsApp(receipt.customerPhone,receipt.message)} className="btn-primary w-full"><MessageCircle size={18}/> إرسال إشعار السداد</button>
      <button onClick={()=>setReceipt(null)} className="btn-ghost w-full">إغلاق</button>
    </section>}
    {data&&<><section className="card flex justify-between gap-4 p-4">
      <div><small className="text-slate-400">إجمالي المستحقات المعتمدة</small><div className="mt-1 text-2xl font-black text-amber-300">{money(total)}</div></div><Wallet size={30} className="text-amber-300"/>
    </section>
    {data.approvals.length>0&&<section className="space-y-2">
      <h2 className="flex items-center gap-2 font-black text-amber-300"><Clock size={20}/> بانتظار اعتماد المدير ({data.approvals.length})</h2>
      {data.approvals.map(p=><article key={p.id} className="card space-y-2 p-4">
        <div className="flex justify-between gap-2"><div><strong>{p.customerName}</strong><div className="text-sm text-slate-400">{p.platformName} • {fmtDate(String(p.createdAt))}</div></div><strong>{money(p.amount+p.firstAmount)}</strong></div>
        {p.firstAmount>0&&<p className="text-sm text-slate-300">القسط الأول: {money(p.firstAmount)} • المتبقي: {money(p.amount)}</p>}
        <div className="flex gap-2"><button disabled={busy} onClick={()=>void approve(p)} className="btn-primary flex-1">اعتماد البيع{p.firstAmount?" وتأكيد القسط الأول":""}</button><button disabled={busy} onClick={()=>void reject(p)} className="btn-ghost text-red-300">رفض</button></div>
      </article>)}
    </section>}
    <section className="space-y-2">
      <h2 className="font-black">الاشتراكات غير المسددة ({data.groups.length} عملاء)</h2>
      <label className="flex items-center gap-2 rounded-xl border border-white/10 p-2"><Search size={18}/><input className="field flex-1" placeholder="ابحث بالاسم أو رقم العميل" value={search} onChange={e=>setSearch(e.target.value)}/></label>
      {groups.length===0?<p className="card p-4 text-sm text-slate-400">لا توجد مستحقات.</p>:groups.map(g=><article key={g.customerId} className="card space-y-3 p-4">
        <div className="flex items-start justify-between gap-2"><div><h3 className="font-black">{g.name}</h3><span dir="ltr" className="text-xs text-slate-400">{g.phone}</span></div><strong className="text-amber-300">{money(g.total)}</strong></div>
        {g.rows.map(p=><div key={p.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 py-2.5"><div><strong className="text-sm">{p.platformName}</strong><div className="text-xs text-slate-400">{fmtDate(String(p.createdAt))} • #{p.rentalId}</div></div><div className="text-left"><div className="text-amber-300 font-black">{money(p.amount)}</div><button disabled={busy} className="btn-ghost py-1.5 text-xs" onClick={()=>{setSelected(p);setInput(String(p.amount));}}>تسجيل سداد</button></div></div>)}
        <button disabled={busy} onClick={()=>void remind(g.customerId)} className="btn-primary w-full"><MessageCircle size={18}/> تذكير بالسداد</button>
      </article>)}
    </section>
    {data.blocked.length>0&&<section className="card p-4 text-sm"><h2 className="font-bold text-amber-300">عمليات محفوظة تحتاج مراجعة ({data.blocked.length})</h2><p className="text-slate-400">اشتراكات في المحذوفات أو ملغاة. لا تُرسل بشأنها مطالبة تلقائية ولا تحذف مبالغها.</p>
      {data.blocked.map(p=><div key={p.id} className="border-t border-white/10 py-2">{p.customerName} • {p.platformName} • {money(p.amount)}</div>)}
      <Link href="/trash" className="btn-ghost">فتح المحذوفات</Link></section>}
    </>}
    {!data&&!error&&<p className="p-5 text-center text-slate-400">جاري تحميل المستحقات…</p>}
    {selected&&<div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4">
      <section role="dialog" aria-modal="true" aria-label="تسجيل سداد" className="card w-full max-w-md space-y-3 p-5">
        <h2 className="text-lg font-black">تسجيل سداد {selected.customerName}</h2><p className="text-sm text-slate-400">{selected.platformName} • المتبقي {money(selected.amount)}</p>
        <label htmlFor="paid" className="label">المبلغ المستلم</label><input id="paid" type="number" inputMode="numeric" min={1} max={selected.amount} step={1} value={input} onChange={e=>setInput(e.target.value)} className="field"/>
        <div className="rounded-xl bg-white/5 p-3">المتبقي من الاشتراك: {money(Math.max(0,selected.amount-Number(input||0)))}</div>
        <button disabled={busy||!validSettlement(Number(input),selected.amount)} onClick={()=>void settle()} className="btn-primary w-full">تأكيد السداد</button>
        <button disabled={busy} onClick={()=>setSelected(null)} className="btn-ghost w-full">إلغاء</button>
      </section>
    </div>}
  </div>;
}
