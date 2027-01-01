"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AlarmClock, CalendarClock, CheckCircle2, Clock3, RefreshCcw } from "lucide-react";
import { cachedApi, getCached } from "@/lib/client";
import { Badge, Empty, PlatformLogo, RenewalReminderButton, Spinner, rentalBadge } from "@/components/ui";
import { classifyRenewals, matchReminderFilter, renewalDaysLeft, renewalReminderSent, type RenewalEntry, type RenewalReminderFilter, type RenewalTiming, type RenewalTimingFilter } from "@/lib/renewal-groups";

const DUE_URL = "/api/rentals?view=due";
type Rental = RenewalEntry & {
  customerName: string; customerPhone: string; platformId: number;
  platformName: string; platformImage?: string | null; platformColor?: string | null;
  endDate: string;
};
const timingGroups = [
  { key: "today", label: "ينتهي اليوم", icon: AlarmClock, tone: "text-amber-300" },
  { key: "expired", label: "منتهي", icon: Clock3, tone: "text-rose-300" },
  { key: "soon", label: "خلال ٣ أيام", icon: CalendarClock, tone: "text-[#63a8ff]" },
] as const;
const timingFilters = [{ key: "all", label: "الكل" }, ...timingGroups] as const;
const reminderFilters = [
  { key: "all", label: "كل التذكيرات" },
  { key: "sent", label: "تم الإرسال" },
  { key: "unsent", label: "لم يُؤكد الإرسال" },
] as const;
const filterStyle = (selected: boolean) => "flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-xl border px-2.5 py-2.5 text-xs font-extrabold transition sm:text-sm " + (selected ? "border-[#2f7bff]/60 bg-[#2f7bff]/15 text-[#a5caff]" : "border-white/10 bg-white/[.04] text-slate-300 hover:bg-white/10");

function RenewalListCard({ r, group, now, onConfirmed }: { r: Rental; group: RenewalTiming; now: number; onConfirmed: () => void }) {
  const sent = renewalReminderSent(r);
  const date = Number.isFinite(new Date(r.endDate).getTime()) ? new Date(r.endDate).toLocaleDateString("ar-YE", { year: "numeric", month: "short", day: "numeric", timeZone: "Asia/Aden" }) : "—";
  const days = renewalDaysLeft(r.endDate, now);
  return <article className="card min-w-0 p-4">
    <div className="flex items-start gap-3">
      <PlatformLogo src={r.platformImage} name={r.platformName} color={r.platformColor ?? undefined} size={44}/>
      <div className="min-w-0 flex-1">
        <div className="break-words font-extrabold text-white">{r.customerName}</div>
        <div className="break-words text-xs font-semibold text-slate-400">{r.platformName}</div>
        <div dir="ltr" className="mt-0.5 break-all text-right text-xs text-slate-400">{r.customerPhone}</div>
      </div>
      {group === "today" ? <Badge tone="amber">ينتهي اليوم</Badge> : group === "expired" ? <Badge tone="red">منتهي</Badge> : <Badge tone="blue">{days === 1 ? "بقي يوم أو أقل" : days === 2 ? "بقي يومان" : "بقي ٣ أيام"}</Badge>}
    </div>
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-3 text-xs text-slate-400">
      <span>الانتهاء: <span className="font-bold text-slate-200">{date}</span></span>
      {r.status === "ACTIVE" && group === "expired" ? <Badge tone="red">انتهت المدة</Badge> : rentalBadge(r.status)}
    </div>
    {group === "expired" && <div className="mt-2">{sent ? <Badge tone="blue">تم إرسال التذكير ✓</Badge> : <Badge tone="amber">{r.reminderRecorded ? "تنبيه سابق غير مؤكد" : "لم يُرسل بعد"}</Badge>}</div>}
    <RenewalReminderButton r={{ ...r, whatsappAlertSent: sent }} onConfirmed={onConfirmed}/>
    <Link href={`/sale?phone=${encodeURIComponent(r.customerPhone)}&platformId=${r.platformId}`} className="btn-primary mt-3.5 w-full py-2.5 text-sm"><RefreshCcw size={16}/> تسجيل تجديد — اربط السند وفعّل</Link>
  </article>;
}

export default function RenewalsPage() {
  const [due, setDue] = useState<Rental[] | null>(() => getCached<{ rentals: Rental[] }>(DUE_URL)?.rentals ?? null);
  const [timingFilter, setTimingFilter] = useState<RenewalTimingFilter>("all");
  const [reminderFilter, setReminderFilter] = useState<RenewalReminderFilter>("all");
  const [now, setNow] = useState(() => Date.now());
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async (force = false) => {
    setRefreshing(true);
    setError("");
    try {
      const d = await cachedApi<{ rentals: Rental[] }>(DUE_URL, undefined, { force });
      if (!Array.isArray(d?.rentals)) throw new Error("تعذر تحميل التجديدات");
      setDue(d.rentals);
      setNow(Date.now());
    } catch {
      setError("تعذر تحديث التجديدات. تأكد من الاتصال وحاول مرة أخرى.");
    } finally {
      setRefreshing(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // Reclassify locally as time passes; no extra server requests or notification jobs.
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 60000);
    const onFocus = () => setNow(Date.now());
    window.addEventListener("focus", onFocus);
    return () => { window.clearInterval(tick); window.removeEventListener("focus", onFocus); };
  }, []);

  const groups = classifyRenewals(due ?? [], now);
  const all = [...groups.today, ...groups.expired, ...groups.soon];
  const timingRows = timingFilter === "all" ? all : groups[timingFilter];
  const visible = timingRows.filter((r) => matchReminderFilter(r, reminderFilter));
  const sentCount = timingRows.filter(renewalReminderSent).length;
  const reminderCounts = { all: timingRows.length, sent: sentCount, unsent: timingRows.length - sentCount };

  function confirmed(r: Rental) {
    // The existing button calls this only after explicit confirmation succeeds.
    setDue((old) => old?.map((item) => item.id === r.id && item.endDate === r.endDate ? { ...item, whatsappAlertSent: true, reminderConfirmed: true, reminderRecorded: true } : item) ?? null);
  }
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="mb-1 flex items-center gap-2 text-2xl font-black"><RefreshCcw className="shrink-0 text-[#2563eb]"/> تجديدات مستحقة</h1>
          <p className="text-sm font-semibold text-slate-400">تابع الاشتراكات خلال ٣ أيام أو التي انتهت ولم تُغلق بعد.</p>
        </div>
        <button type="button" className="btn-ghost gap-2 text-sm" onClick={() => void load(true)} disabled={refreshing}><RefreshCcw size={16} className={refreshing ? "animate-spin" : ""}/> تحديث</button>
      </div>
      {error && <div role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm font-semibold text-rose-300">{error}{due !== null && " تظهر آخر بيانات متاحة."}</div>}
      {due === null ? !error && <Spinner/> : <>
        <div className="card space-y-3 p-3 sm:p-4">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label="موعد انتهاء الاشتراك">
            {timingFilters.map((f) => <button type="button" key={f.key} aria-pressed={timingFilter === f.key} className={filterStyle(timingFilter === f.key)} onClick={() => setTimingFilter(f.key)}><span className="min-w-0">{f.label}</span><span className="shrink-0 rounded-lg bg-white/10 px-2 py-0.5 tabular-nums">{f.key === "all" ? all.length : groups[f.key].length}</span></button>)}
          </div>
          <div className="flex flex-wrap items-center gap-2 border-t border-white/10 pt-3" aria-label="حالة إرسال التذكير">
            <CheckCircle2 className="text-[#63a8ff]" size={16}/><span className="text-xs font-bold text-slate-400">التذكير</span>
            <div className="flex w-full flex-wrap gap-1.5 sm:w-auto sm:flex-1">
              {reminderFilters.map((f) => <button type="button" key={f.key} aria-pressed={reminderFilter === f.key} className={filterStyle(reminderFilter === f.key)} onClick={() => setReminderFilter(f.key)}>{f.label}<span className="shrink-0 rounded-lg bg-white/10 px-1.5 py-0.5 tabular-nums">{reminderCounts[f.key]}</span></button>)}
            </div>
          </div>
        </div>
        {all.length === 0 ? <Empty icon={<RefreshCcw size={44}/>} title="لا توجد تجديدات مستحقة 🎉" hint="كل الاشتراكات النشطة بعيدة عن الانتهاء."/> : visible.length === 0 ? <div className="card p-6 text-center text-sm font-bold text-slate-300">لا توجد اشتراكات تطابق الفلاتر المحددة.</div> : <div className="space-y-6">
          {timingGroups.map(({ key, label, icon: Icon, tone }) => {
            if (timingFilter !== "all" && timingFilter !== key) return null;
            const rows = groups[key].filter((r) => matchReminderFilter(r, reminderFilter));
            if (!rows.length) return null;
            return <section key={key}>
              <h2 className="mb-3 flex items-center gap-2 text-base font-black"><Icon size={20} className={tone}/>{label}<span className="rounded-lg bg-white/10 px-2 py-0.5 text-xs text-slate-300 tabular-nums">{rows.length}</span></h2>
              <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">{rows.map((r) => <RenewalListCard key={r.id} r={r} group={key} now={now} onConfirmed={() => confirmed(r)}/>)}</div>
            </section>;
          })}
        </div>}
      </>}
    </div>
  );
}
