"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import { ChevronDown, Pencil, Plus, Search, Trash2, Users } from "lucide-react";
import { api, cachedApi, fmtDate, getCached, invalidateCache, money, setCached } from "@/lib/client";
import { Badge, Empty, Modal, Spinner } from "@/components/ui";

import CustomerOverview from "@/components/CustomerOverview";

const CUSTOMERS_URL = "/api/admin-data?view=customers";

export default function CustomersPage() {
  const [rows, setRows] = useState<any[] | null>(() => getCached<any>(CUSTOMERS_URL)?.customers ?? null);
  const [q, setQ] = useState(""); const [open, setOpen] = useState<number | null>(null);
  // Add / edit modal
  const [editing, setEditing] = useState<any | null>(null); // null = closed, {} = add new, {id,...} = edit
  const [fName, setFName] = useState(""); const [fPhone, setFPhone] = useState(""); const [fNotes, setFNotes] = useState("");
  const [busy, setBusy] = useState(false); const [err, setErr] = useState(""); const [ok, setOk] = useState("");

  const load = useCallback((force = false) => {
    return cachedApi<{ customers: any[] }>(CUSTOMERS_URL, undefined, { force })
      .then((d) => { if (d?.customers) setRows(d.customers); })
      .catch(() => { if (!rows) setRows([]); });
  }, []);
  useEffect(() => { void load(false); }, [load]);
  useAutoRefresh(() => load(true), 25000);
  const filtered = (rows || []).filter((c) => !q.trim() || `${c.name} ${c.phone}`.toLowerCase().includes(q.trim().toLowerCase()));

  function openAdd() { setEditing({}); setFName(""); setFPhone(""); setFNotes(""); setErr(""); setOk(""); }
  function openEdit(c: any) { setEditing(c); setFName(c.name); setFPhone(c.phone); setFNotes(c.notes || ""); setErr(""); setOk(""); }

  // تنظيف رقم هاتف أي دولة: مسافات/شرطات/+ و00 في البداية — بدون قيود على الدولة
  function cleanPhoneInput(val: string): string {
    let p = val.replace(/\D/g, "");
    if (p.startsWith("00")) p = p.slice(2);
    return p;
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    const snapshot = rows ? [...rows] : null;
    const isEdit = Boolean(editing?.id);
    const trimmedName = fName.trim();
    const trimmedPhone = cleanPhoneInput(fPhone);
    const trimmedNotes = fNotes.trim();
    if (!trimmedName || !trimmedPhone) { setErr("اسم العميل ورقم هاتفه مطلوبان"); return; }
    if (trimmedPhone.length < 7 || trimmedPhone.length > 15) { setErr("رقم الهاتف غير صالح (7-15 رقماً)"); return; }
    const tempId = -Date.now();

    // Optimistic update
    const nextRows = isEdit
      ? (rows || []).map((c) => c.id === editing.id ? { ...c, name: trimmedName, phone: trimmedPhone, notes: trimmedNotes } : c)
      : [{ id: tempId, name: trimmedName, phone: trimmedPhone, notes: trimmedNotes, rentals: [], totalPaid: 0, payments: [], paymentSummary: {confirmed:0,pendingBank:0,approval:0,balanceDue:0,blockedPending:0}, whatsapp: [] }, ...(rows || [])];
    setRows(nextRows);
    setCached(CUSTOMERS_URL, { customers: nextRows });
    setEditing(null);

    try {
      await api("/api/manage", {
        method: "POST",
        body: JSON.stringify({ action: "upsertCustomer", id: isEdit ? editing.id : undefined, name: trimmedName, phone: trimmedPhone, notes: trimmedNotes }),
      });
      invalidateCache("/api/admin-data?view=dashboard");
      void load(true);
    } catch (e: any) {
      if (snapshot) {
        setRows(snapshot);
        setCached(CUSTOMERS_URL, { customers: snapshot });
      }
      setErr(e.message || "حدث خطأ");
    }
  }

  return (
    <div>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-black">👥 العملاء</h1>
          <p className="mt-1 text-sm font-semibold text-slate-500">ملف موحّد لكل عميل برقم واتسابه: كل اشتراكاته وتجديداته ومدفوعاته ورسائل التنبيه. يمكنك إضافة عميل وتعديل اسمه ورقمه.</p>
        </div>
        <button onClick={openAdd} className="btn-gold"><Plus size={18} /> إضافة عميل</button>
      </div>
      {err && !editing && <div className="mb-4 rounded-xl bg-red-500/10 p-3 text-sm font-bold text-red-300">{err} <Link href="/trash?tab=customers" className="underline">سلة المحذوفات</Link></div>}
      {ok && <div className="mb-4 rounded-xl bg-emerald-500/10 p-3 text-sm font-bold text-emerald-300">{ok} <Link href="/trash?tab=customers" className="underline">فتح السلة</Link></div>}
      <div className="card relative mb-4 p-4"><Search size={17} className="absolute right-7 top-1/2 -translate-y-1/2 text-slate-400" /><input className="field pr-10" placeholder="بحث بالاسم أو الرقم…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      {!rows ? <Spinner /> : filtered.length === 0 ? <Empty icon={<Users size={44} />} title="لا يوجد عملاء بعد" hint="أضف عميلاً يدوياً بالزر أعلاه، أو يُضاف تلقائياً عند أول عملية بيع." /> : (
        <div className="space-y-3">
          {filtered.map((c) => {
            const active = c.rentals.filter((r: any) => r.status === "ACTIVE" && !r.deletedAt);
            const isOpen = open === c.id;
            return (
              <article key={c.id} className="card overflow-hidden">
                <div className="flex items-center gap-1 px-2 sm:pr-4">
                  <button onClick={() => setOpen(isOpen ? null : c.id)} aria-expanded={isOpen} className="flex min-w-0 flex-1 flex-wrap items-center gap-2 p-2 text-right sm:gap-3 sm:p-4">
                    <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[#0e1526] font-black text-[#174ea6]">{c.name.slice(0, 1)}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block break-words font-black">{c.name}</span>
                      <span className="text-xs font-bold text-slate-500" dir="ltr">{c.phone}</span>
                    </span>
                    <span className="flex min-w-0 w-full flex-wrap gap-1.5 sm:w-auto">
                      {active.length ? active.map((r: any) => <Badge key={r.id} tone="green">{r.isLifetime ? `${r.platformName} — دائم ♾️` : `${r.platformName} حتى ${fmtDate(r.endDate)}`}</Badge>) : <Badge>لا اشتراك نشط</Badge>}
                      {c.paymentSummary&&<Badge tone="gold">مؤكد: {money(c.paymentSummary.confirmed)}</Badge>}
                      {c.paymentSummary?.balanceDue>0&&<Badge tone="amber">مستحق: {money(c.paymentSummary.balanceDue)}</Badge>}
                    </span>
                  </button>
                  <button onClick={() => openEdit(c)} title="تعديل بيانات العميل" className="mr-1 rounded-lg bg-white/[.06] p-2 text-slate-200 transition hover:bg-[#eaf3ff] hover:text-[#174ea6]"><Pencil size={16} /></button>
                  <button onClick={async () => {
                    if (!confirm(`نقل العميل ${c.name} إلى سلة المحذوفات؟ تبقى اشتراكاته وسنداته وأرصدته كما هي، ويمكن استرجاعه من السلة.`)) return;
                    setBusy(true);
                    try {
                      await api("/api/manage", { method: "POST", body: JSON.stringify({ action: "deleteCustomer", id: c.id }) });
                      setRows((prev) => prev?.filter((x) => x.id !== c.id) ?? null);
                      invalidateCache("/api/admin-data");
                      setOk("تم نقل العميل إلى سلة المحذوفات.");
                      void load(true);
                    } catch (e: any) {
                      alert(e.message || "تعذر حذف العميل");
                      void load(true);
                    } finally {
                      setBusy(false);
                    }
                  }} disabled={busy} title="نقل العميل إلى سلة المحذوفات" className="rounded-lg bg-red-500/15 p-2 text-red-300"><Trash2 size={16} /></button>
                  <button onClick={() => setOpen(isOpen ? null : c.id)} aria-label={isOpen?"إغلاق ملف العميل":"فتح ملف العميل"} aria-expanded={isOpen} className="shrink-0 rounded-lg p-2 text-slate-400"><ChevronDown size={19} className={`transition ${isOpen ? "rotate-180" : ""}`} /></button>
                </div>
                {isOpen && <CustomerOverview key={c.id} c={c} onRefresh={()=>void load(true)}/>}
              </article>
            );
          })}
        </div>
      )}

      <Modal open={!!editing} onClose={() => setEditing(null)} title={editing?.id ? "✏️ تعديل بيانات العميل" : "➕ إضافة عميل جديد"}>
        <form onSubmit={save} className="space-y-4">
          <div>
            <label className="label">اسم العميل</label>
            <input className="field" value={fName} onChange={(e) => setFName(e.target.value)} placeholder="الاسم الكامل" required />
          </div>
          <div>
            <label className="label">رقم الواتساب</label>
            <input className="field" dir="ltr" style={{ textAlign: "left" }} value={fPhone} onChange={(e) => setFPhone(cleanPhoneInput(e.target.value))} placeholder="أي رقم دولي — يُنظَّف تلقائياً (بدون + أو 00)" required />
            <p className="mt-1 text-xs font-semibold text-slate-400">بالأرقام فقط مع مفتاح الدولة (967) إن وُجد — يُستخدم لرسائل الواتساب وربط التجديدات.</p>
          </div>
          <div>
            <label className="label">ملاحظات (اختياري)</label>
            <textarea className="field" rows={2} value={fNotes} onChange={(e) => setFNotes(e.target.value)} placeholder="عميل مميز / ملاحظات داخلية…" />
          </div>
          {err && <div className="rounded-xl bg-red-500/10 px-4 py-3 text-sm font-bold text-red-300">⚠️ {err}</div>}
          {ok && <div className="rounded-xl bg-emerald-500/10 px-4 py-3 text-sm font-bold text-emerald-300">{ok}</div>}
          <div className="flex gap-2">
            <button disabled={busy} className="btn-gold flex-1">{busy ? "جارٍ الحفظ…" : editing?.id ? "حفظ التعديلات" : "إضافة العميل"}</button>
            <button type="button" onClick={() => setEditing(null)} className="btn-ghost">إلغاء</button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
