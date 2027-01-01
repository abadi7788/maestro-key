"use client";
import { useCallback, useEffect, useState } from "react";
import { useAutoRefresh } from "@/lib/useAutoRefresh";
import { Boxes, Eye, EyeOff, KeyRound, Link2, Pencil, Plus, RotateCcw, Search, Ticket, Trash2, XOctagon } from "lucide-react";
import { api, cachedApi, fmtDate, daysLeft, getCached, invalidateCache, setCached } from "@/lib/client";
import { Badge, CopyBtn, Empty, Modal, PlatformLogo, Spinner, accountBadge } from "@/components/ui";
import { accountInventory, stockGroups } from "@/lib/inventory-overview";

interface ProfileItem {
  id?: number;
  profileNo?: number;
  name: string;
  pin: string;
}

export default function AccountsManager({ trash = false }: { trash?: boolean }) {
  const accountsUrl = `/api/accounts${trash ? "?trash=1" : ""}`;
  const [rows, setRows] = useState<any[] | null>(() => getCached<any>(accountsUrl)?.accounts ?? null);
  const [meta, setMeta] = useState<any>(() => getCached("/api/meta"));
  const [q, setQ] = useState(""); const [platFilter, setPlatFilter] = useState("");
  const [showForm, setShowForm] = useState(false); const [editing, setEditing] = useState<any>(null);

  const [reclaimTarget, setReclaimTarget] = useState<{
    type: "PROFILE" | "ACCOUNT";
    id: number;
    name: string;
    currentPin?: string;
    accountEmail?: string;
    profileNo?: number;
    customerName?: string;
    email?: string;
  } | null>(null);
  // تأكيد قبل الاسترجاع من سلة المحذوفات (لا يتم الاسترجاع مباشرة)
  const [restoreTarget, setRestoreTarget] = useState<{ id: number; email?: string; name: string } | null>(null);
  const [reclaimPin, setReclaimPin] = useState("");
  const [reclaimReason, setReclaimReason] = useState("");

  const defaultProfiles: ProfileItem[] = [
    { name: "بروفايل 1", pin: "" },
    { name: "بروفايل 2", pin: "" },
    { name: "بروفايل 3", pin: "" },
    { name: "بروفايل 4", pin: "" },
    { name: "بروفايل 5", pin: "" }
  ];

  const emptyForm = { 
    type: "PROFILE", 
    deliveryKind: "CREDENTIALS", 
    maxProfiles: 5, 
    pin: "", 
    notes: "", 
    inviteLink: "", 
    licenseKey: "", 
    needsCode: false, otpLink: "", clearOtpLink: false,
    maxUses: "", 
    email: "", 
    password: "", 
    expiryMode: "DATE",
    expiryDate: "",
    profilesList: defaultProfiles 
  };

  const [form, setForm] = useState<any>(emptyForm);
  const [revealed, setRevealed] = useState<Record<number, { password?: string; licenseKey?: string }>>({});
  const [pwFor, setPwFor] = useState<any>(null); const [newPw, setNewPw] = useState("");
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState("");

  const load = useCallback(async (force = false) => {
    const [a, m] = await Promise.all([
      cachedApi(accountsUrl, undefined, { force }).catch(() => null),
      cachedApi("/api/meta", undefined, { force }).catch(() => null)
    ]);
    if (a?.accounts) setRows(a.accounts);
    else if (!rows) setRows([]);
    if (m) setMeta(m);
  }, [accountsUrl]);

  useEffect(() => { void load(false); }, [load]);
  useAutoRefresh(() => load(true), 25000);


  async function act(body: any, okMsg: string, retryForce = false): Promise<boolean> {
    setBusy(true); setMsg("");
    const prevRows = rows ? [...rows] : null;

    if (rows) {
      let next = rows;
      if (body.action === "moveToTrash" || body.action === "restore" || body.action === "permanentDelete" || body.action === "deleteExpired") {
        next = rows.filter((a) => a.id !== body.accountId);
      } else if (body.action === "emptyTrash") {
        next = rows.filter((a) => a.totalRentals > 0);
      } else if (body.action === "confirmPasswordChange") {
        next = rows.map((a) => a.id === body.accountId ? { ...a, status: "AVAILABLE" } : a);
      } else if (body.action === "restoreAccount") {
        next = rows.map((a) => a.id === body.accountId ? { ...a, status: "AVAILABLE", currentRentals: [] } : a);
      } else if (body.action === "restoreProfile") {
        next = rows.map((a) => ({
          ...a,
          profiles: (a.profiles || []).map((p: any) => p.id === body.profileId ? { ...p, isOccupied: false, status: "AVAILABLE", pin: body.newPin ?? p.pin, rental: null } : p),
        }));
      }
      setRows(next);
      setCached(accountsUrl, { accounts: next });
    }

    try { 
      await api("/api/actions", { method: "POST", body: JSON.stringify(body) }); 
      setMsg("✓ " + okMsg);
      invalidateCache("/api/admin-data");
      invalidateCache("/api/meta");
      invalidateCache("/api/accounts");
      void load(true); 
      return true; 
    } catch (e: any) {
      if (prevRows) {
        setRows(prevRows);
        setCached(accountsUrl, { accounts: prevRows });
      }
      if (e.status === 409 && e.data?.needsConfirmation && !retryForce) {
        if (confirm(e.data.error)) return act({ ...body, force: true }, okMsg, true);
      }
      setMsg("⚠️ " + e.message); 
      return false; 
    } finally { setBusy(false); }
  }

  function addProfileSlot() {
    const nextIndex = (form.profilesList || []).length + 1;
    const updated = [...(form.profilesList || []), { name: `بروفايل ${nextIndex}`, pin: "" }];
    setForm({ ...form, profilesList: updated, maxProfiles: updated.length });
  }

  function removeProfileSlot(index: number) {
    const updated = (form.profilesList || []).filter((_: any, i: number) => i !== index);
    setForm({ ...form, profilesList: updated, maxProfiles: updated.length });
  }

  function updateProfileField(index: number, field: "name" | "pin", value: string) {
    const updated = [...(form.profilesList || [])];
    updated[index] = { ...updated[index], [field]: value };
    setForm({ ...form, profilesList: updated });
  }

  async function saveForm() {
    setBusy(true); setMsg("");
    const prevRows = rows ? [...rows] : null;
    try {
      const kind = form.deliveryKind === "INVITE_LINK" || form.deliveryKind === "LICENSE_KEY" ? form.deliveryKind : "CREDENTIALS";
      if (!editing) {
        if (kind === "INVITE_LINK" && !String(form.inviteLink || "").trim()) { setMsg("⚠️ أدخل رابط الدعوة / التفعيل"); setBusy(false); return; }
        if (kind === "LICENSE_KEY" && !String(form.licenseKey || "").trim()) { setMsg("⚠️ أدخل الكود / المفتاح الرقمي"); setBusy(false); return; }
        if (kind === "CREDENTIALS" && !String(form.email || "").trim() && !String(form.password || "")) { setMsg("⚠️ أدخل الإيميل أو كلمة المرور على الأقل"); setBusy(false); return; }
      }

      const payload = { ...form };
      if (payload.type === "FULL") {
        delete payload.pin;
        delete payload.profilesList;
      }

      if (editing && rows) {
        const next = rows.map((a) => a.id === editing.id ? {
          ...a,
          email: payload.email || null,
          inviteLink: payload.inviteLink || null,
          notes: payload.notes || null,
          salePrice: payload.salePrice ? Number(payload.salePrice) : null,
          expiryDate: payload.expiryMode === "DATE" && payload.expiryDate ? payload.expiryDate : null,
          deliveryKind: kind,
        } : a);
        setRows(next);
        setCached(accountsUrl, { accounts: next });
      }

      if (editing) await api("/api/accounts", { method: "PUT", body: JSON.stringify({ id: editing.id, ...payload }) });
      else await api("/api/accounts", { method: "POST", body: JSON.stringify(payload) });

      setMsg(editing ? "✓ تم حفظ التعديلات" : "✓ تمت إضافة الحساب للمخزون"); 
      setShowForm(false); 
      setEditing(null); 
      setForm(emptyForm);
      invalidateCache("/api/admin-data");
      invalidateCache("/api/meta");
      void load(true);
    } catch (e: any) {
      if (prevRows) {
        setRows(prevRows);
        setCached(accountsUrl, { accounts: prevRows });
      }
      setMsg("⚠️ " + e.message); 
    } finally { 
      setBusy(false); 
    }
  }

  async function reveal(id: number) {
    if (revealed[id]) { setRevealed((s) => { const n = { ...s }; delete n[id]; return n; }); return; }
    try { 
      const d = await api("/api/actions", { method: "POST", body: JSON.stringify({ action: "revealPassword", accountId: id }) }); 
      setRevealed((s) => ({ ...s, [id]: { password: d.password, licenseKey: d.licenseKey } })); 
    } catch {}
  }

  const kindOf = (a: any) => a.deliveryKind === "INVITE_LINK" || a.deliveryKind === "LICENSE_KEY" ? a.deliveryKind : "CREDENTIALS";
  const filtered = (rows || []).filter((r) => {
    if (platFilter && String(r.platformId) !== platFilter) return false;
    if (!q) return true;
    const hay = `${r.email || ""} ${r.inviteLink || ""} ${r.notes || ""} ${r.platformName || ""}`.toLowerCase();
    return hay.includes(q.toLowerCase());
  });

  // Summaries describe all stock in each service; filtering only narrows the cards below.
  const visibleIds = new Set(filtered.map(a => a.id));
  const groups = trash ? [] : stockGroups(rows || [], meta?.platforms || []).filter(g =>
    (!platFilter || String(g.id) === platFilter) && (!q || g.accounts.some(a => visibleIds.has(a.id)))
  );
  const displayGroups = trash
    ? [{ id: -1, name: "", accounts: filtered, summary: null }]
    : groups.map(g => ({ id:g.id, name:g.name, accounts:g.accounts.filter(a=>visibleIds.has(a.id)), summary:g }));

  return (
    <div>
      {msg && <div className="mb-4 rounded-2xl bg-emerald-500/10 px-4 py-3 font-bold text-emerald-300">{msg}</div>}
      <div className="card mb-4 flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
        <div className="relative flex-1"><Search size={17} className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400" /><input className="field pr-10" placeholder="بحث بالإيميل أو المنصة…" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <select className="field sm:w-52" value={platFilter} onChange={(e) => setPlatFilter(e.target.value)}>
          <option value="">كل المنصات</option>{meta?.platforms?.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {!trash ? (
          <button 
            onClick={() => { 
              setEditing(null); 
              setForm({ ...emptyForm, platformId: meta?.platforms?.[0]?.id }); 
              setShowForm(true); 
            }} 
            className="btn-gold"
          >
            <Plus size={18} /> إضافة حساب
          </button>
        ) : (
          <button
            disabled={busy || (rows || []).length === 0}
            onClick={() => {
              if (confirm("⚠️ هل تريد إفراغ سلة الحسابات المحذوفة؟ سيتم مسح الحسابات التي ليس لها سجلات إيجار نهائياً من قاعدة البيانات.")) {
                act({ action: "emptyTrash", confirmPermanentDelete: true }, "تم تنفيذ أمر إفراغ سلة الحسابات");
              }
            }}
            className="btn-danger"
          >
            <Trash2 size={16} /> إفراغ سلة الحسابات
          </button>
        )}
      </div>

      {!rows ? <Spinner /> : displayGroups.length === 0 || (trash && filtered.length===0) ? <Empty icon={<Boxes size={44} />} title={trash ? "سلة المحذوفات فارغة" : q || platFilter ? "لا توجد نتائج مطابقة" : "لا توجد حسابات"} hint={trash ? "الحسابات المحذوفة ناعماً ستظهر هنا مع سبب الحذف." : q || platFilter ? "جرّب اختيار منصة أخرى أو تعديل البحث." : "أضف أول حساب للمخزون بالزر أعلاه."} /> : (
        <div className="space-y-6">
          {displayGroups.map(group => (
            <section key={group.id} aria-label={group.name || "الحسابات المحذوفة"} className={trash ? "" : "space-y-3"}>
              {group.summary && <div className="card p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <PlatformLogo src={group.summary.image} name={group.name} color={group.summary.color || undefined} size={40}/>
                    <div><h2 className="font-black text-white">{group.name}</h2><p className="text-xs text-slate-400">{group.summary.accounts.length} حساب • {group.summary.fullAccounts} ممتلئ أو مستنفد</p></div>
                  </div>
                  {group.summary.warning==="manual" ? <Badge tone="blue">تسليم حسب الطلب</Badge> : group.summary.warning==="empty" ? <Badge tone="red">المخزون نافد</Badge> : group.summary.warning==="low" ? <Badge tone="amber">قرب نفاد المخزون</Badge> : <Badge tone="green">مخزون متاح</Badge>}
                </div>
                <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/10 p-2.5"><div className="text-xs text-emerald-300">وحدات متاحة</div><div className="text-xl font-black text-emerald-200">{group.summary.unlimited ? "بلا حد" : group.summary.available}</div></div>
                  <div className="rounded-xl bg-white/[.05] p-2.5"><div className="text-xs text-slate-400">محجوزة</div><div className="text-xl font-black text-white">{group.summary.reserved}</div></div>
                  <div className="rounded-xl bg-white/[.05] p-2.5"><div className="text-xs text-slate-400">استخدامات سابقة</div><div className="text-xl font-black text-white">{group.summary.used}</div></div>
                  <div className="rounded-xl bg-white/[.05] p-2.5"><div className="text-xs text-slate-400">حسابات غير جاهزة</div><div className="text-xl font-black text-amber-300">{group.summary.blockedAccounts}</div></div>
                </div>
                <p className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-xs font-semibold text-slate-400">
                  <span>كاملة متاحة: {group.summary.byKind.FULL}</span><span>بروفايلات متاحة: {group.summary.byKind.PROFILE}</span>
                  <span>روابط متاحة (محدودة): {group.summary.byKind.INVITE_LINK}</span><span>أكواد متاحة (محدودة): {group.summary.byKind.LICENSE_KEY}</span>
                  {group.summary.unlimited>0&&<span>{group.summary.unlimited} مصدر بلا حد</span>}
                  {group.summary.blocked>0&&<span>{group.summary.blocked} وحدة متوقفة عن البيع</span>}
                </p>
              </div>}
              {!group.accounts.length && <p className="px-3 py-2 text-sm text-slate-400">لا توجد حسابات مخزون لهذه المنصة.</p>}
              <div className="grid gap-3.5 lg:grid-cols-2">
          {group.accounts.map((a) => {
            const expDays = a.expiryDate ? daysLeft(a.expiryDate) : null;
            const stock = accountInventory(a);
            const used = stock.reserved;
            const totalProfiles = stock.capacity;
            const freeSeats = stock.available;
            const kind = kindOf(a);
            const title = kind === "INVITE_LINK" ? (a.inviteLink || "رابط دعوة") : kind === "LICENSE_KEY" ? "🎟️ كود ترخيص" : (a.email || "بدون إيميل");
            return (
              <article key={a.id} className={`card overflow-hidden w-full max-w-full min-w-0 p-4 ${a.status === "NEEDS_PASSWORD_CHANGE" && !trash ? "border-red-400 bg-red-500/10" : ""}`}>
                {/* رأس البطاقة: المنصة وشارة الحالة */}
                <div className="flex items-center justify-between gap-2 border-b border-white/10 pb-2.5 mb-2.5">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <PlatformLogo src={a.platformImage} name={a.platformName} color={a.platformColor} size={36} />
                    <div className="min-w-0">
                      <span className="font-extrabold text-sm text-white truncate block">{a.platformName}</span>
                      <span className="text-[11px] font-semibold text-slate-400">
                        {kind === "CREDENTIALS" ? (a.type === "FULL" ? "حساب كامل (عميل واحد)" : `بروفايلات: ${freeSeats} متاح · ${used}/${totalProfiles} محجوز`) : stock.unlimited ? "تسليم مباشر · بلا حد" : `تسليم مباشر · ${stock.available} استخدام متاح`}
                      </span>
                    </div>
                  </div>
                  <div className="shrink-0">
                    {trash ? <Badge tone="red">محذوف</Badge> : stock.state==="blocked" ? (a.status==="NEEDS_PASSWORD_CHANGE" ? accountBadge(a.status) : <Badge tone="amber">غير جاهز</Badge>) : stock.state==="full" ? <Badge tone="blue">{kind==="CREDENTIALS" ? "ممتلئ" : "نفدت الاستخدامات"}</Badge> : stock.state==="partial" ? <Badge tone="green">متاح جزئياً</Badge> : <Badge tone="green">متاح للبيع</Badge>}
                  </div>
                </div>

                {/* حقل الإيميل / الرابط بكامل عرض البطاقة مع كسر الكلمات وعدم تمدد الشاشة */}
                <div className="w-full min-w-0 overflow-hidden rounded-xl bg-white/[.04] p-2.5 border border-white/5">
                  <div className="flex items-center justify-between gap-1 text-[10px] font-bold text-slate-400 mb-1">
                    <span>{kind === "INVITE_LINK" ? "🔗 رابط الدعوة / التفعيل" : kind === "LICENSE_KEY" ? "🎟️ كود الترخيص" : "📧 إيميل الحساب"}</span>
                    <CopyBtn text={title} label="نسخ" />
                  </div>
                  <div dir="ltr" className="font-mono text-xs sm:text-sm font-black text-white break-all select-all leading-relaxed">
                    {title}
                  </div>
                </div>

                {/* الشارات الإضافية والصلاحية */}
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  {kind === "INVITE_LINK" ? <Badge tone="blue">🔗 رابط دعوة</Badge> : kind === "LICENSE_KEY" ? <Badge tone="gold">🎟️ كود ترخيص</Badge> : <Badge>📧 بيانات حساب</Badge>}
                  {kind !== "CREDENTIALS" && <Badge tone={a.maxUses != null && (a.usedCount ?? 0) >= a.maxUses ? "red" : "slate"}>الاستخدام: {a.usedCount ?? 0}{a.maxUses != null ? `/${a.maxUses}` : " (بلا حد)"}</Badge>}
                  {a.expiryDate ? (
                    expDays !== null && expDays < 0 ? <Badge tone="red">منتهي الصلاحية ({fmtDate(a.expiryDate)})</Badge> :
                    expDays !== null && expDays <= 30 ? <Badge tone="amber">بقي {expDays} يوم ({fmtDate(a.expiryDate)})</Badge> :
                    <span className="text-xs text-slate-400 font-semibold">حتى {fmtDate(a.expiryDate)} ({expDays} يوم)</span>
                  ) : kind === "LICENSE_KEY" ? (
                    <Badge tone="blue">⚡ بيع مباشر بدون مدة (منتج رقمي / مفتاح)</Badge>
                  ) : (
                    <Badge tone="gold">♾️ اشتراك دائم / مدى الحياة</Badge>
                  )}
                </div>


                {a.type === "PROFILE" && a.profiles?.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {a.profiles.map((p: any) => (
                      <span key={p.id} title={p.rental ? `${p.rental.customerName} حتى ${fmtDate(p.rental.endDate)}` : "فارغ"}
                        className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] font-extrabold ${p.isOccupied ? (p.rental?.status === "ENDED" ? "bg-red-100 text-red-300" : "bg-sky-100 text-sky-800") : "bg-emerald-100 text-emerald-300"}`}>
                        <span>{p.isOccupied ? "👤" : "○"} {p.name || `بروفايل ${p.profileNo}`}{p.pin ? ` (PIN: ${p.pin})` : ""}{p.rental ? `: ${p.rental.customerName.split(" ")[0]}${p.rental.status === "ENDED" ? " (انتهى)" : ""}` : " فارغ"}</span>
                        {p.isOccupied && !trash && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setReclaimTarget({
                                type: "PROFILE",
                                id: p.id,
                                name: `${a.platformName} — ${p.name || `بروفايل ${p.profileNo}`}`,
                                currentPin: p.pin || "",
                                accountEmail: a.email,
                                profileNo: p.profileNo,
                                customerName: p.rental?.customerName,
                                email: a.email,
                              });
                              setReclaimPin(p.pin || "");
                              setReclaimReason("استرجاع البروفايل للبيع وتحديث الـ PIN");
                            }}
                            className="rounded bg-black/30 px-1.5 py-0.5 text-[10px] text-amber-200 transition hover:bg-black/50"
                            title="استرجاع يدوي لهذا البروفايل وتعديل الـ PIN ليكون متاحاً للبيع مجدداً"
                          >
                            ↺ استرجاع
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                )}
                {a.type === "FULL" && a.currentRentals?.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1.5">{a.currentRentals.map((r: any) => <Badge key={r.id} tone={r.status === "ENDED" ? "red" : "blue"}>👤 {r.customerName} — حتى {fmtDate(r.endDate)}{r.status === "ENDED" ? " (انتهى)" : ""}</Badge>)}</div>
                )}

                {kind === "INVITE_LINK" && a.inviteLink && (
                  <div className="mt-3 flex items-center gap-2 rounded-xl border border-sky-500/30 bg-sky-500/10 px-3 py-2.5">
                    <div className="min-w-0 flex-1"><div className="text-[10px] font-bold text-slate-400">🔗 رابط الدعوة</div><div dir="ltr" className="truncate text-left font-mono text-[13px] font-bold text-sky-200">{a.inviteLink}</div></div>
                    <CopyBtn text={a.inviteLink} />
                  </div>
                )}

                {revealed[a.id] && (revealed[a.id].password || revealed[a.id].licenseKey) && (
                  <div className="pop-in mt-3 space-y-2">
                    {revealed[a.id].password && (
                      <div className="flex items-center gap-2 rounded-xl border-2 border-dashed border-amber-300 bg-white/[.04] px-3 py-2.5">
                        <div className="flex-1"><div className="text-[10px] font-bold text-slate-400">🔑 كلمة المرور (سُجّل عرضها في التدقيق)</div><div dir="ltr" className="text-left font-mono font-bold">{revealed[a.id].password}</div></div>
                        <CopyBtn text={revealed[a.id].password || ""} />
                      </div>
                    )}
                    {revealed[a.id].licenseKey && (
                      <div className="flex items-center gap-2 rounded-xl border-2 border-dashed border-amber-300 bg-white/[.04] px-3 py-2.5">
                        <div className="flex-1"><div className="text-[10px] font-bold text-slate-400">🎟️ الكود / المفتاح (سُجّل عرضه في التدقيق)</div><div dir="ltr" className="text-left font-mono font-bold">{revealed[a.id].licenseKey}</div></div>
                        <CopyBtn text={revealed[a.id].licenseKey || ""} />
                      </div>
                    )}
                  </div>
                )}

                {trash ? (
                  <div className="mt-3 rounded-xl bg-white/[.04] px-3 py-2 text-xs font-semibold text-slate-500">حُذف {fmtDate(a.deletedAt)} — السبب: {a.deletedReason || "—"} • سجلات إيجار سابقة: {a.totalRentals}</div>
                ) : null}

                <div className="mt-3.5 flex flex-wrap gap-2 border-t border-dashed border-white/10 pt-3">
                  {!trash ? (
                    <>
                      {(kind === "CREDENTIALS" || (kind === "LICENSE_KEY" && a.hasLicenseKey)) && (
                        <button onClick={() => reveal(a.id)} className="btn-ghost px-3 py-2 text-xs">{revealed[a.id] ? <EyeOff size={15} /> : <Eye size={15} />} {revealed[a.id] ? "إخفاء" : kind === "LICENSE_KEY" ? "عرض الكود" : "عرض كلمة المرور"}</button>
                      )}
                      {a.hasOtpLink && <><button type="button" className="btn-ghost px-3 py-2 text-xs" onClick={async()=>{try{const x=await api<{link:string}>("/api/accounts/otp",{method:"POST",body:JSON.stringify({accountId:a.id})});window.location.href=x.link}catch{setMsg("تعذر فتح رابط الكود")}}}>فتح رابط استلام الكود</button><button type="button" className="btn-ghost px-3 py-2 text-xs" onClick={async()=>{try{const x=await api<{link:string}>("/api/accounts/otp",{method:"POST",body:JSON.stringify({accountId:a.id})});await navigator.clipboard.writeText(x.link);setMsg("تم نسخ رابط الكود")}catch{setMsg("تعذر نسخ رابط الكود")}}}>نسخ رابط الكود</button></>}
                      <button onClick={() => { 
                        setEditing(a); 
                        setForm({ 
                          email: a.email || "", 
                          pin: a.pin || "", 
                          notes: a.notes || "", 
                          expiryDate: a.expiryDate ? String(a.expiryDate).slice(0, 10) : "", 
                          expiryMode: kind === "LICENSE_KEY" ? "ONETIME" : !a.expiryDate ? "LIFETIME" : "DATE",
                          noExpiry: !a.expiryDate, 
                          platformId: a.platformId, 
                          deliveryKind: kind, 
                          inviteLink: a.inviteLink || "", 
                          licenseKey: "", 
                          needsCode: a.needsCode===true, otpLink: "", clearOtpLink: false,
                          maxUses: a.maxUses ?? "", 
                          salePrice: a.salePrice ?? "",
                          type: a.type || "PROFILE",
                          profilesList: a.profiles?.length > 0 ? a.profiles.map((p: any) => ({
                            id: p.id,
                            profileNo: p.profileNo,
                            name: p.name || p.profileName || `بروفايل ${p.profileNo}`,
                            pin: p.pin || ""
                          })) : defaultProfiles
                        }); 
                        setShowForm(true); 
                      }} className="btn-ghost px-3 py-2 text-xs"><Pencil size={15} /> تعديل</button>
                      {a.type === "FULL" && (a.status !== "AVAILABLE" || (a.currentRentals?.length ?? 0) > 0) && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setReclaimTarget({
                              type: "ACCOUNT",
                              id: a.id,
                              name: `${a.platformName} — ${a.email || `حساب #${a.id}`}`,
                              accountEmail: a.email,
                              email: a.email,
                              customerName: a.currentRentals?.[0]?.customerName,
                            });
                            setReclaimPin("");
                            setReclaimReason("استرجاع الحساب بالكامل للمخزون");
                          }}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs font-bold text-amber-300 hover:bg-amber-400/20"
                          title="استرجاع الحساب بالكامل ليكون متاحاً للبيع فوراً"
                        >
                          <RotateCcw size={15} /> استرجاع الحساب
                        </button>
                      )}
                      {a.status === "NEEDS_PASSWORD_CHANGE" && <button onClick={() => setPwFor(a)} className="btn-gold px-3 py-2 text-xs"><KeyRound size={15} /> تم تغيير كلمة المرور</button>}
                      {expDays !== null && expDays < 0 && <button disabled={busy} onClick={() => { if (confirm("هذا الحساب منتهي الصلاحية. هل تريد نقله إلى سلة المحذوفات؟")) { act({ action: "deleteExpired", accountId: a.id }, "تم نقل الحساب منتهي الصلاحية إلى السلة"); } }} className="inline-flex items-center gap-1.5 rounded-xl bg-red-600 px-3 py-2 text-xs font-extrabold text-white hover:bg-red-700"><XOctagon size={15} /> حذف حساب منتهي</button>}
                      <button disabled={busy} onClick={() => { const reason = prompt("سبب نقل الحساب إلى سلة المحذوفات (إلغاء لإيقاف الطلب):"); if (reason !== null) act({ action: "moveToTrash", accountId: a.id, reason }, "تم نقل الحساب إلى سلة المحذوفات (حذف ناعم)"); }} className="inline-flex items-center gap-1.5 rounded-xl border border-red-200 bg-[#101828] px-3 py-2 text-xs font-bold text-red-300 hover:bg-red-500/10"><Trash2 size={15} /> حذف</button>
                    </>
                  ) : (
                    <>
                      <button disabled={busy} onClick={() => setRestoreTarget({ id: a.id, email: a.email, name: a.email || `حساب #${a.id}` })} className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-extrabold text-white hover:bg-emerald-700"><RotateCcw size={15} /> استرجاع للمخزون</button>
                      <button disabled={busy} onClick={() => { if (confirm("⚠️ حذف نهائي لا يمكن التراجع عنه. متأكد؟")) { act({ action: "permanentDelete", accountId: a.id, confirmPermanentDelete: true }, "تم الحذف النهائي"); } }} className="btn-danger px-3 py-2 text-xs"><XOctagon size={15} /> حذف نهائي</button>
                      {a.totalRentals > 0 && <span className="self-center text-[11px] font-bold text-slate-400">الحذف النهائي محظور لوجود سجل إيجارات مالي</span>}
                    </>
                  )}
                </div>
              </article>
            );
          })}
              </div>
            </section>
          ))}
        </div>
      )}

      {/* Add / edit Modal */}
      <Modal open={showForm} onClose={() => setShowForm(false)} title={editing ? "✏️ تعديل حساب" : "➕ إضافة حساب للمخزون"} wide>
        <div className="max-h-[75vh] overflow-y-auto overscroll-contain pr-1">
          <div>
            <label className="label">المنصة <span className="text-red-400">*</span></label>
            <select className="field" value={form.platformId || ""} onChange={(e) => setForm({ ...form, platformId: Number(e.target.value) })}>
              {meta?.platforms?.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>

          <div className="mt-4">
            <label className="label">📦 صيغة التسليم</label>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {[
                { v: "CREDENTIALS", t: "بيانات حساب", d: "إيميل + باسورد", icon: <KeyRound size={17} /> },
                { v: "INVITE_LINK", t: "رابط دعوة", d: "رابط تفعيل فقط", icon: <Link2 size={17} /> },
                { v: "LICENSE_KEY", t: "كود رقمي", d: "مفتاح ترخيص فقط", icon: <Ticket size={17} /> },
              ].map((o) => (
                <button key={o.v} type="button" onClick={() => setForm({ ...form, deliveryKind: o.v })}
                  className={`flex items-center gap-2.5 rounded-xl border-2 px-3.5 py-3 text-right transition ${form.deliveryKind === o.v ? "border-amber-400 bg-amber-400/10" : "border-white/10 bg-white/[.03] hover:border-white/25"}`}>
                  <span className="text-amber-300">{o.icon}</span>
                  <span><span className="block text-[13px] font-black text-white">{o.t}</span><span className="block text-[11px] font-semibold text-slate-400">{o.d}</span></span>
                </button>
              ))}
            </div>
          </div>

          <div className="mt-4 grid gap-5 sm:grid-cols-2">
            {form.deliveryKind === "INVITE_LINK" && (
              <>
                <div className="sm:col-span-2">
                  <label className="label">🔗 رابط الدعوة / التفعيل <span className="text-red-400">*</span></label>
                  <input className="field" dir="ltr" style={{ textAlign: "left" }} placeholder="https://..." value={form.inviteLink || ""} onChange={(e) => setForm({ ...form, inviteLink: e.target.value })} />
                </div>
                <div>
                  <label className="label">عدد مرات الاستخدام (اختياري — فارغ = بلا حد)</label>
                  <input className="field" inputMode="numeric" placeholder="مثال: 5" value={form.maxUses ?? ""} onChange={(e) => setForm({ ...form, maxUses: e.target.value.replace(/\D/g, "") })} />
                </div>
              </>
            )}

            {form.deliveryKind === "LICENSE_KEY" && (
              <div className="sm:col-span-2">
                <label className="label">🎟️ الكود / المفتاح الرقمي <span className="text-red-400">*</span></label>
                <input className="field" dir="ltr" style={{ textAlign: "left" }} placeholder="XXXX-XXXX-XXXX" value={form.licenseKey || ""} onChange={(e) => setForm({ ...form, licenseKey: e.target.value })} />
                {editing && <p className="mt-1 text-[11px] font-semibold text-slate-500">اتركه فارغاً للإبقاء على الكود الحالي.</p>}
              </div>
            )}

            {(form.deliveryKind === "CREDENTIALS" || !form.deliveryKind) && (
              <>
                {!editing && (
                  <div className="sm:col-span-2">
                    <label className="label">نوع الحساب</label>
                    <select 
                      className="field" 
                      value={form.type} 
                      onChange={(e) => setForm({ ...form, type: e.target.value, pin: e.target.value === "FULL" ? "" : form.pin })}
                    >
                      <option value="PROFILE">ببروفايلات (عدة عملاء)</option>
                      <option value="FULL">حساب كامل (عميل واحد)</option>
                    </select>
                  </div>
                )}

                <div>
                  <label className="label">📧 إيميل الحساب المشترك <span className="font-semibold text-slate-500">(اختياري)</span></label>
                  <input className="field" dir="ltr" style={{ textAlign: "left" }} value={form.email || ""} onChange={(e) => setForm({ ...form, email: e.target.value })} />
                </div>

                <div>
                  <label className="label">🔑 كلمة المرور المشتركة <span className="font-semibold text-slate-500">(اختياري{editing ? " — فارغ للإبقاء" : ""})</span></label>
                  <input className="field" dir="ltr" style={{ textAlign: "left" }} value={form.password || ""} onChange={(e) => setForm({ ...form, password: e.target.value })} />
                </div>

                {/* ديناميكية البروفايلات (تظهر فقط عند اختيار PROFILE) */}
                {form.type === "PROFILE" && (
                  <div className="rounded-2xl border border-white/10 bg-white/[.02] p-3.5 sm:col-span-2">
                    <div className="mb-3 flex items-center justify-between">
                      <div>
                        <span className="text-sm font-black text-amber-300">👥 قائمة البروفايلات والـ PIN التابع لها</span>
                        <p className="text-[11px] text-slate-400">حدد أسماء البروفايلات والرمز السري الخاص بكل ملف</p>
                      </div>
                      <button 
                        type="button" 
                        onClick={addProfileSlot} 
                        className="flex items-center gap-1 rounded-xl bg-amber-400/20 px-3 py-1.5 text-xs font-black text-amber-300 hover:bg-amber-400/30"
                      >
                        <Plus size={14} /> إضافة بروفايل
                      </button>
                    </div>

                    <div className="space-y-2.5">
                      {(form.profilesList || []).map((prof: ProfileItem, idx: number) => (
                        <div key={idx} className="flex items-center gap-2">
                          <input 
                            className="field flex-1 text-xs" 
                            placeholder={`اسم البروفايل (مثال: بروفايل ${idx + 1})`} 
                            value={prof.name} 
                            onChange={(e) => updateProfileField(idx, "name", e.target.value)} 
                          />
                          <input 
                            className="field w-28 text-center text-xs font-mono" 
                            placeholder="PIN الملف" 
                            maxLength={8}
                            value={prof.pin} 
                            onChange={(e) => updateProfileField(idx, "pin", e.target.value)} 
                          />
                          {(form.profilesList || []).length > 1 && (
                            <button 
                              type="button" 
                              onClick={() => removeProfileSlot(idx)} 
                              className="rounded-xl border border-red-500/20 bg-red-500/10 p-2 text-red-400 hover:bg-red-500/20"
                            >
                              <Trash2 size={15} />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}

            <div className="sm:col-span-2">
              <label className="label">⏳ نظام وصلاحية انتهاء الاشتراك</label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <button
                  type="button"
                  onClick={() => setForm({ ...form, expiryMode: "DATE", noExpiry: false })}
                  className={`rounded-xl border p-2.5 text-right text-xs font-bold transition ${
                    (form.expiryMode || "DATE") === "DATE"
                      ? "border-[#2f7bff] bg-[#2f7bff]/15 text-white shadow-[0_0_12px_rgba(47,123,255,.25)]"
                      : "border-white/10 bg-white/[.04] text-slate-400 hover:text-white"
                  }`}
                >
                  <div className="font-extrabold text-white">📅 محدد بتاريخ ووقت</div>
                  <div className="mt-1 text-[11px] text-slate-400">تاريخ انتهاء وعداد تنازلي</div>
                </button>
                <button
                  type="button"
                  onClick={() => setForm({ ...form, expiryMode: "LIFETIME", noExpiry: true, expiryDate: "" })}
                  className={`rounded-xl border p-2.5 text-right text-xs font-bold transition ${
                    form.expiryMode === "LIFETIME"
                      ? "border-amber-400 bg-amber-400/15 text-white shadow-[0_0_12px_rgba(251,191,36,.25)]"
                      : "border-white/10 bg-white/[.04] text-slate-400 hover:text-white"
                  }`}
                >
                  <div className="font-extrabold text-amber-300">♾️ غير محدود / مدى الحياة</div>
                  <div className="mt-1 text-[11px] text-slate-400">دائم بلا إلزامه بانتهاء</div>
                </button>
                <button
                  type="button"
                  onClick={() => setForm({ ...form, expiryMode: "ONETIME", noExpiry: true, expiryDate: "" })}
                  className={`rounded-xl border p-2.5 text-right text-xs font-bold transition ${
                    form.expiryMode === "ONETIME"
                      ? "border-emerald-400 bg-emerald-400/15 text-white shadow-[0_0_12px_rgba(52,211,153,.25)]"
                      : "border-white/10 bg-white/[.04] text-slate-400 hover:text-white"
                  }`}
                >
                  <div className="font-extrabold text-emerald-300">⚡ بيع مباشر بدون مدة</div>
                  <div className="mt-1 text-[11px] text-slate-400">منتجات رقمية ومفاتيح لمرة واحدة</div>
                </button>
              </div>

              {(form.expiryMode || "DATE") === "DATE" ? (
                <div className="mt-3">
                  <label className="mb-1 block text-xs font-semibold text-slate-300">حدد تاريخ الانتهاء بدقة:</label>
                  <input
                    type="date"
                    className="field"
                    value={form.expiryDate || ""}
                    onChange={(e) => setForm({ ...form, expiryDate: e.target.value })}
                  />
                </div>
              ) : form.expiryMode === "LIFETIME" ? (
                <p className="mt-2.5 rounded-xl border border-amber-400/20 bg-amber-400/10 p-2.5 text-xs font-semibold leading-relaxed text-amber-200">
                  ✓ خيار «اشتراك دائم / مدى الحياة»: لن يُلزم بتاريخ انتهاء ولن يظهر له عداد تنازلي، وسيظهر في البطاقة وواتساب كـ «اشتراك دائم / مدى الحياة».
                </p>
              ) : (
                <p className="mt-2.5 rounded-xl border border-emerald-400/20 bg-emerald-400/10 p-2.5 text-xs font-semibold leading-relaxed text-emerald-200">
                  ✓ خيار «بيع مباشر بدون مدة»: مخصص للمنتجات الرقمية والأكواد والمفاتيح التي تُباع لمرة واحدة فقط دون دورة تجديد مستمرة.
                </p>
              )}
            </div>

            <div>
              <label className="label">💵 سعر البيع المقترح (ر.ي) <span className="font-semibold text-slate-500">(اختياري)</span></label>
              <input className="field" inputMode="numeric" placeholder="يسجله المدير ويظهر للموظف" value={form.salePrice || ""} onChange={(e) => setForm({ ...form, salePrice: e.target.value.replace(/\D/g, "") })} />
            </div>

            <div className="sm:col-span-2 rounded-xl border border-white/10 p-3 space-y-2">
              <label className="flex gap-2 items-center text-sm font-bold"><input type="checkbox" checked={form.needsCode===true} onChange={e=>setForm({...form,needsCode:e.target.checked})}/> يحتاج العميل إلى طلب كود تسجيل الدخول</label>
              <label className="label">رابط استلام كود التحقق (خاص بالإدارة)</label>
              <input className="field" dir="ltr" type="url" placeholder={editing?.hasOtpLink?"موجود، اتركه فارغاً للاحتفاظ به":"https://..."} value={form.otpLink||""} onChange={e=>setForm({...form,otpLink:e.target.value,clearOtpLink:false})}/>
              {editing?.hasOtpLink&&<label className="flex gap-2 items-center text-xs"><input type="checkbox" checked={form.clearOtpLink===true} onChange={e=>setForm({...form,clearOtpLink:e.target.checked,otpLink:""})}/> إزالة الرابط المحفوظ</label>}
              <p className="text-xs text-slate-400">لا يظهر هذا الرابط في بطاقة العميل، ولا يتم إرساله إلى تيليجرام.</p>
            </div>

            <div className="sm:col-span-2">
              <label className="label">ملاحظات <span className="font-semibold text-slate-500">(اختياري)</span></label>
              <input className="field" value={form.notes || ""} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
            </div>
          </div>

          <p className="mt-4 text-xs font-semibold leading-relaxed text-slate-400">كلمات المرور والأكواد تُشفَّر قبل الحفظ. كل الحقول التفصيلية اختيارية — يكفي إدخال بيانات صيغة التسليم المختارة.</p>
        </div>

        <button disabled={busy} onClick={saveForm} className="btn-gold sticky bottom-0 mt-5 w-full">
          {editing ? "حفظ التعديلات" : "إضافة للمخزون"}
        </button>
      </Modal>

      {/* Password change Modal */}
      <Modal open={!!pwFor} onClose={() => setPwFor(null)} title="🔑 تأكيد تغيير كلمة المرور">
        <p className="mb-3 text-sm font-semibold text-slate-600">الحساب <b dir="ltr">{pwFor?.email || `#${pwFor?.id}`}</b> — أدخل كلمة المرور الجديدة التي وضعتها في المنصة. سيعود الحساب «متاحاً للبيع».</p>
        <input className="field" dir="ltr" style={{ textAlign: "left" }} value={newPw} onChange={(e) => setNewPw(e.target.value)} placeholder="NewPassword#2026" />
        <button disabled={busy || !newPw.trim()} onClick={async () => { if (await act({ action: "confirmPasswordChange", accountId: pwFor.id, newPassword: newPw.trim() }, "تم تحديث كلمة المرور وإعادة الحساب للمخزون")) { setPwFor(null); setNewPw(""); } }} className="btn-gold mt-4 w-full">تأكيد وإعادة للمخزون</button>
      </Modal>

      {/* Reclaim Modal with new PIN and reason */}
      <Modal 
        open={!!reclaimTarget} 
        onClose={() => setReclaimTarget(null)} 
        title={reclaimTarget?.type === "PROFILE" ? "↺ استرجاع البروفايل للبيع وتعديل الـ PIN" : "↺ استرجاع الحساب بالكامل للمخزون"}
      >
        <div className="space-y-4">
          <div className="rounded-2xl border border-amber-400/20 bg-amber-400/10 p-3.5 text-xs font-semibold leading-relaxed text-amber-200">
            <div className="mb-2 space-y-1">
              <div>الملف / الحساب: <b className="text-white">{reclaimTarget?.name}</b></div>
              {reclaimTarget?.profileNo != null && (
                <div>رقم الملف: <b className="text-white">#{reclaimTarget.profileNo}</b></div>
              )}
              {(reclaimTarget?.email || reclaimTarget?.accountEmail) && (
                <div dir="ltr" className="text-left">الإيميل: <b className="text-white">{reclaimTarget?.email || reclaimTarget?.accountEmail}</b></div>
              )}
              {reclaimTarget?.customerName && (
                <div>المشترك الحالي: <b className="text-white">{reclaimTarget.customerName}</b></div>
              )}
            </div>
            <b className="text-white">هل أنت متأكد من استرجاع هذا الملف وتحريره؟</b>
            <br />
            سيُحرَّر إلى حالة <b className="text-emerald-300">«متاح للبيع»</b> فوراً، ويُغلق أي اشتراك سابق مرتبط به، ويُوثَّق السبب في سجل التدقيق.
          </div>

          {reclaimTarget?.type === "PROFILE" && (
            <div>
              <label className="label">🔒 رمز الدخول (PIN) الجديد للملف <span className="text-xs text-slate-400">(يمكنك تعديله لحفظه مباشرة في قاعدة البيانات)</span></label>
              <input 
                className="field font-mono text-center text-sm font-bold tracking-widest" 
                placeholder="أدخل رمز الـ PIN الجديد أو اتركه كما هو"
                maxLength={8}
                value={reclaimPin} 
                onChange={(e) => setReclaimPin(e.target.value)} 
              />
              <p className="mt-1 text-[11px] text-slate-400">سيتم حفظ هذا الـ PIN الجديد مباشرة في قاعدة البيانات عند تأكيد الاسترجاع وتعيين حالته متاحاً للبيع.</p>
            </div>
          )}

          <div>
            <label className="label">📝 سبب الاسترجاع <span className="text-red-400">* (إلزامي للتدقيق)</span></label>
            <textarea 
              rows={3} 
              className="field text-xs leading-relaxed" 
              placeholder="مثال: انتهاء الاشتراك / طلب العميل استبدال / تغيير بيانات الدخول"
              value={reclaimReason} 
              onChange={(e) => setReclaimReason(e.target.value)} 
            />
          </div>

          <div className="flex gap-2 pt-2">
            <button 
              type="button"
              disabled={busy || !reclaimReason.trim()}
              onClick={async () => {
                if (!reclaimTarget) return;
                const ok = await act({
                  action: reclaimTarget.type === "PROFILE" ? "restoreProfile" : "restoreAccount",
                  profileId: reclaimTarget.id,
                  accountId: reclaimTarget.id,
                  newPin: reclaimPin,
                  reason: reclaimReason.trim(),
                }, `تم استرجاع ${reclaimTarget.name} وتحديث بياناته بنجاح`);
                if (ok) setReclaimTarget(null);
              }}
              className="btn-gold flex-1"
            >
              {busy ? "جارِ الاسترجاع..." : "تأكيد الاسترجاع"}
            </button>
            <button
              type="button"
              onClick={() => setReclaimTarget(null)}
              className="btn-ghost"
            >
              إلغاء
            </button>
          </div>
        </div>
      </Modal>

      {/* مودال تأكيد الاسترجاع من سلة المحذوفات — لا يتم الاسترجاع مباشرة */}
      <Modal
        open={!!restoreTarget}
        onClose={() => setRestoreTarget(null)}
        title="↩️ استرجاع الحساب إلى المخزون"
      >
        {restoreTarget && (
          <div className="space-y-4">
            <div className="rounded-2xl border border-amber-400/20 bg-amber-400/10 p-3.5 text-xs font-semibold leading-relaxed text-amber-200">
              <div className="mb-2 space-y-1">
                <div>الملف / الحساب: <b className="text-white">{restoreTarget.name}</b></div>
                {restoreTarget.email && (
                  <div dir="ltr" className="text-left">الإيميل: <b className="text-white">{restoreTarget.email}</b></div>
                )}
              </div>
              <b className="text-white">هل أنت متأكد من استرجاع هذا الملف وتحريره؟</b>
              <br />
              سيُعاد الحساب إلى المخزون بحالة <b className="text-emerald-300">«متاح للبيع»</b> فوراً ويُوثَّق في سجل التدقيق.
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  const ok = await act({ action: "restore", accountId: restoreTarget.id }, "تم استرجاع الحساب إلى المخزون");
                  if (ok) setRestoreTarget(null);
                }}
                className="btn-gold flex-1"
              >
                {busy ? "جارِ الاسترجاع..." : "تأكيد الاسترجاع"}
              </button>
              <button type="button" onClick={() => setRestoreTarget(null)} className="btn-ghost">
                إلغاء
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
