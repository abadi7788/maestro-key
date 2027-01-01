import { expiryReminderEligible, EXPIRY_REMINDER_WINDOW_MS } from "./expiry-reminder";

export type RenewalTiming = "today" | "soon" | "expired";
export type RenewalTimingFilter = "all" | RenewalTiming;
export type RenewalReminderFilter = "all" | "sent" | "unsent";
export type RenewalEntry = {
  id: number;
  status: string;
  endDate: string | Date;
  isLifetime?: boolean | null;
  deletedAt?: string | Date | null;
  whatsappAlertSent?: boolean | null;
  reminderConfirmed?: boolean | null;
  reminderRecorded?: boolean | null;
};

const adenDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Aden", year: "numeric", month: "2-digit", day: "2-digit",
});

/** Presentation only: the server's existing rolling 72-hour reminder window stays unchanged. */
export function renewalTiming(r: RenewalEntry, now: number): RenewalTiming | null {
  if (r.isLifetime || r.deletedAt) return null;
  if (r.status === "ENDED") return "expired";
  const end = new Date(r.endDate).getTime();
  if (r.status !== "ACTIVE" || !Number.isFinite(end)) return null;
  // Cached ACTIVE records can pass their expiry while the page is open.
  if (end < now) return "expired";
  if (!expiryReminderEligible(r, now)) return null;
  return adenDate.format(end) === adenDate.format(now) ? "today" : "soon";
}

/** Only the confirmed marker returned by the API qualifies as sent. */
export function renewalReminderSent(r: RenewalEntry): boolean {
  return r.reminderConfirmed === true;
}

export function classifyRenewals<T extends RenewalEntry>(entries: readonly T[], now: number) {
  const groups: Record<RenewalTiming, T[]> = { today: [], expired: [], soon: [] };
  for (const r of entries) {
    const group = renewalTiming(r, now);
    if (group) groups[group].push(r);
  }
  // Earliest expiry first within each group; inconsistent invalid dates stay at the end.
  const sortKey = (r: T) => {
    const time = new Date(r.endDate).getTime();
    return Number.isFinite(time) ? time : Infinity;
  };
  for (const rows of Object.values(groups)) rows.sort((a, b) => sortKey(a) - sortKey(b) || a.id - b.id);
  return groups;
}

export function matchReminderFilter(r: RenewalEntry, filter: RenewalReminderFilter) {
  if (filter === "all") return true;
  return renewalReminderSent(r) === (filter === "sent");
}

export function renewalDaysLeft(endDate: string | Date, now: number) {
  return Math.ceil(Math.max(0, Math.min(EXPIRY_REMINDER_WINDOW_MS, new Date(endDate).getTime() - now)) / 86400000);
}
