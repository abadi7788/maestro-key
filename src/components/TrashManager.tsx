"use client";

import { useCallback, useEffect, useState } from "react";
import { Boxes, RotateCcw, Trash2, Users, ReceiptText } from "lucide-react";
import AccountsManager from "@/components/AccountsManager";
import { Badge, Empty, Modal, Spinner, rentalBadge } from "@/components/ui";
import { api, fmtDateTime, invalidateCache } from "@/lib/client";

type TrashedCustomer = { id: number; name: string; phone: string; deletedAt: string; rentalCount: number };
type TrashedRental = { id: number; customerName: string; customerPhone: string; platformName: string; status: string; deletedAt: string; paymentCount: number };
type TrashData = { customers: TrashedCustomer[]; rentals: TrashedRental[] };
type Pending =
  | { kind: "customer"; operation: "restore" | "permanent"; row: TrashedCustomer }
  | { kind: "rental"; operation: "restore" | "permanent"; row: TrashedRental };

export default function TrashManager() {
  const [tab, setTab] = useState<"accounts" | "customers" | "rentals">("accounts");
  const [data, setData] = useState<TrashData | null>(null);
  const [loadError, setLoadError] = useState("");
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoadError("");
    try { setData(await api<TrashData>("/api/admin-data?view=trash")); }
    catch (e: any) { setLoadError(e.message || "تعذر تحميل المحذوفات"); }
  }, []);
  useEffect(() => {
    const selected = new URLSearchParams(window.location.search).get("tab");
    if (selected === "customers" || selected === "rentals" || selected === "accounts") setTab(selected);
    void load();
  }, [load]);
  useEffect(() => {
    const refresh = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", refresh);
    const interval = setInterval(refresh, 25000);
    return () => { clearInterval(interval); document.removeEventListener("visibilitychange", refresh); };
  }, [load]);

  function choose(item: Pending) {
    setError("");
    setMessage("");
    setPending(item);
  }

  async function confirmAction() {
    if (!pending || busy) return;
    const { kind, operation, row } = pending;
    setBusy(true);
    setError("");
    try {
      const isCustomer = kind === "customer";
      const body = isCustomer
        ? { action: operation === "restore" ? "restoreCustomer" : "permanentDeleteCustomer", id: row.id, confirmPermanentDelete: operation === "permanent" }
        : { action: operation === "restore" ? "restoreRental" : "hardDeleteRental", rentalId: row.id, confirmPermanentDelete: operation === "permanent" };
      await api(isCustomer ? "/api/manage" : "/api/actions", { method: "POST", body: JSON.stringify(body) });
      setData((old) => old ? {
        customers: isCustomer ? old.customers.filter((c) => c.id !== row.id) : old.customers,
        rentals: isCustomer ? old.rentals : old.rentals.filter((r) => r.id !== row.id),
      } : old);
      for (const url of ["/api/admin-data", "/api/rentals", "/api/accounts", "/api/meta"]) invalidateCache(url);
      setPending(null);
      setMessage(operation === "restore" ? "تم الاسترجاع بنجاح." : "تم الحذف النهائي بنجاح مع إبقاء حركات المحفظة والأرصدة.");
      await load();
    } catch (e: any) {
      setError(e.message || "تعذر تنفيذ العملية");
    } finally { setBusy(false); }
  }

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-black">🗑️ سلة المحذوفات</h1>
        <p className="mt-1 text-sm font-semibold text-slate-400">الحذف العادي ينقل السجل للسلة فقط دون تغيير الأرصدة أو المخزون. استرجع السجل أو احذفه نهائياً بعد التأكيد.</p>
      </div>
      <div className="grid grid-cols-3 gap-1 rounded-xl border border-white/10 bg-white/[.04] p-1" role="tablist" aria-label="أقسام سلة المحذوفات">
        {([
          ["accounts", "الحسابات", Boxes],
          ["rentals", `الاشتراكات${data ? ` (${data.rentals.length})` : ""}`, ReceiptText],
          ["customers", `العملاء${data ? ` (${data.customers.length})` : ""}`, Users],
        ] as const).map(([key, label, Icon]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key}
            onClick={() => { setTab(key); setMessage(""); void load(); }}
            className={`flex min-h-12 flex-wrap items-center justify-center gap-1 rounded-lg px-2 py-2 text-xs font-black sm:text-sm ${tab === key ? "bg-[#174ea6] text-white" : "text-slate-300 hover:bg-white/10"}`}>
            <Icon size={16} />{label}
          </button>
        ))}
      </div>

      {message && <div role="status" className="rounded-xl bg-emerald-500/10 p-3 text-sm font-bold text-emerald-300">{message}</div>}
      {tab === "accounts" ? <AccountsManager trash={true} /> : loadError ? (
        <div className="card space-y-2 p-4 text-sm text-red-300">
          {loadError}<button className="btn-ghost" onClick={() => void load()}>إعادة المحاولة</button>
        </div>
      ) : !data ? <Spinner /> : tab === "customers" ? (
        data.customers.length === 0 ? <Empty icon={<Users size={36} />} title="لا يوجد عملاء في المحذوفات" hint="عند حذف عميل سيظهر هنا." /> : (
          <div className="space-y-3">
            {data.customers.map((c) => (
              <article key={c.id} className="card space-y-3 p-4">
                <div><h2 className="font-black">{c.name}</h2><p className="text-xs text-slate-400" dir="ltr">{c.phone}</p>
                  <p className="mt-1 text-xs text-slate-400">نُقل للسلة: {fmtDateTime(c.deletedAt)}</p>
                </div>
                <Badge tone={c.rentalCount > 0 ? "gold" : "slate"}>{c.rentalCount} اشتراك مرتبط</Badge>
                {c.rentalCount > 0 && <p className="text-xs font-semibold text-amber-200">الاشتراكات والسندات محفوظة. يلزم إزالة الاشتراكات المرتبطة بشكل مستقل قبل حذف العميل نهائياً.</p>}
                <div className="flex flex-wrap gap-2">
                  <button disabled={busy} className="btn-primary" onClick={() => choose({ kind: "customer", operation: "restore", row: c })}><RotateCcw size={15} /> استرجاع</button>
                  <button disabled={busy || c.rentalCount > 0} className="btn-danger disabled:opacity-40" onClick={() => choose({ kind: "customer", operation: "permanent", row: c })}><Trash2 size={15} /> حذف نهائي</button>
                </div>
              </article>
            ))}
          </div>
        )
      ) : (
        data.rentals.length === 0 ? <Empty icon={<ReceiptText size={36} />} title="لا توجد اشتراكات في المحذوفات" hint="عند حذف اشتراك سيظهر هنا مع خيارات الاسترجاع والحذف النهائي." /> : (
          <div className="space-y-3">
            {data.rentals.map((r) => (
              <article key={r.id} className="card space-y-3 p-4">
                <div className="flex flex-wrap items-center gap-2"><h2 className="font-black">{r.customerName} • {r.platformName} #{r.id}</h2>{rentalBadge(r.status)}</div>
                <p className="text-xs text-slate-400" dir="ltr">{r.customerPhone}</p>
                <p className="text-xs text-slate-400">نُقل للسلة: {fmtDateTime(r.deletedAt)} • السندات: {r.paymentCount}</p>
                <div className="flex flex-wrap gap-2">
                  <button disabled={busy} className="btn-primary" onClick={() => choose({ kind: "rental", operation: "restore", row: r })}><RotateCcw size={15} /> استرجاع</button>
                  <button disabled={busy} className="btn-danger" onClick={() => choose({ kind: "rental", operation: "permanent", row: r })}><Trash2 size={15} /> حذف نهائي</button>
                </div>
              </article>
            ))}
          </div>
        )
      )}

      <Modal open={!!pending} onClose={() => !busy && setPending(null)} title={pending?.operation === "permanent" ? "⚠️ تأكيد الحذف النهائي" : "تأكيد الاسترجاع"}>
        {pending && (
          <div className="space-y-4">
            <div className="font-black">{pending.kind === "customer" ? pending.row.name : `${pending.row.customerName} • ${pending.row.platformName} #${pending.row.id}`}</div>
            {pending.operation === "restore" ? (
              <p className="text-sm text-slate-300">سيعود السجل إلى القائمة المعتادة دون تغيير السندات أو الأرصدة أو المخزون.</p>
            ) : (
              <p className="rounded-lg bg-red-500/10 p-3 text-xs font-bold text-red-200">{pending.kind === "rental" ? "حذف الاشتراك وسنداته ورسائله نهائياً. تُحفظ حركات المحفظة والأرصدة؛ لا يُسترجع أي مبلغ، ويُحرر المخزون عند عدم وجود اشتراك آخر يحجزه." : "حذف العميل نهائياً فقط إذا لم يكن له أي اشتراكات مرتبطة. لن تُحذف الاشتراكات أو الأرصدة تلقائياً."} هذه العملية لا يمكن التراجع عنها.</p>
            )}
            {error && <div role="alert" className="rounded-lg bg-red-500/10 p-3 text-sm font-bold text-red-300">{error}</div>}
            <div className="flex gap-2">
              <button disabled={busy} className={pending.operation === "permanent" ? "btn-danger flex-1" : "btn-primary flex-1"} onClick={() => void confirmAction()}>{busy ? "جارٍ التنفيذ..." : pending.operation === "permanent" ? "تأكيد الحذف النهائي" : "استرجاع السجل"}</button>
              <button disabled={busy} className="btn-ghost" onClick={() => setPending(null)}>إلغاء</button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
