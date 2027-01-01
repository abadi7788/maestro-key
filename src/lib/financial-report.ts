import { CREDIT_DOWN_PREFIX, CREDIT_ORDER_PREFIX, CREDIT_PAID_PREFIX, creditNeedsApproval, collectible, creditBlocked, isFirstInstallment } from "./credit-contract";

type DateLike = Date | string;
export type ReportPeriodKind = "day" | "month";
export type ReportPeriod = { kind: ReportPeriodKind; date: string; start: string; end: string };
export type ReportPayment = {
  id: number; rentalId: number; customerId: number; amount: number; status: string;
  isCredit: boolean; transactionRef: string; createdAt: DateLike; reviewedAt?: DateLike | null;
  sellerId: number | null; sellerName: string | null;
  paymentMethodId: number | null; paymentMethodName: string | null;
  rentalStatus: string; rentalDeletedAt?: DateLike | null; customerDeletedAt?: DateLike | null; refundedAt?: DateLike | null;
};
export type ReportSeller = { id: number; name: string };
export type ReportTotals = {
  saleCount: number; sold: number; receiptReceived: number; creditReceived: number; walletPaid: number;
  waitingCount: number; waitingAmount: number; outstandingCount: number; outstanding: number;
  blockedOutstanding: number; unknownSaleLinks: number;
};
export type FinancialReport = {
  period: ReportPeriod; totals: ReportTotals; sellers: (ReportTotals & { id: number | null; name: string })[];
  generatedAt: string;
};
const HOUR = 3600000;
export function yemenToday(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Aden", calendar: "gregory", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const find = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value;
  return [find("year"), find("month"), find("day")].join("-");
}
export function reportPeriod(kind: ReportPeriodKind, date?: string | null, now = new Date()): ReportPeriod {
  const key = date ?? yemenToday(now).slice(0, kind === "day" ? 10 : 7);
  const match = (kind === "day" ? /^(\d{4})-(\d{2})-(\d{2})$/ : /^(\d{4})-(\d{2})$/).exec(key);
  if (!match) throw new RangeError("invalid date");
  const y = Number(match[1]), m = Number(match[2]), d = kind === "day" ? Number(match[3]) : 1;
  const local = new Date(Date.UTC(y, m - 1, d));
  if (y < 2000 || y > 2100 || local.getUTCFullYear() !== y || local.getUTCMonth() !== m - 1 || local.getUTCDate() !== d) throw new RangeError("invalid date");
  // Asia/Aden is UTC+03:00; exclusive end avoids midnight double counting.
  const start = new Date(local.getTime() - 3 * HOUR);
  const end = new Date(Date.UTC(y, kind === "month" ? m : m - 1, kind === "month" ? 1 : d + 1) - 3 * HOUR);
  return { kind, date: key, start: start.toISOString(), end: end.toISOString() };
}
export function isReportWallet(p: Pick<ReportPayment, "isCredit" | "transactionRef" | "paymentMethodId" | "paymentMethodName">) {
  return !p.isCredit && (p.transactionRef.startsWith("WALLET-") || p.paymentMethodName === "المحفظة" || !p.paymentMethodId);
}
function settlementParentId(p: ReportPayment) {
  if (!p.isCredit || !p.transactionRef.startsWith(CREDIT_PAID_PREFIX)) return null;
  const match = /^CREDIT-PAID-(\d+)-/.exec(p.transactionRef);
  return match ? Number(match[1]) : null;
}
function isSettlement(p: ReportPayment) {
  return p.isCredit && p.transactionRef.startsWith(CREDIT_PAID_PREFIX);
}
const amountOf = (p: ReportPayment) => Number.isSafeInteger(p.amount) && p.amount > 0 ? p.amount : 0;
const activeFinancial = (p: ReportPayment) => !p.refundedAt && !["REJECTED", "REFUNDED"].includes(p.rentalStatus) && !["REJECTED", "REFUNDED"].includes(p.status);
const emptyTotals = (): ReportTotals => ({
  saleCount: 0, sold: 0, receiptReceived: 0, creditReceived: 0, walletPaid: 0,
  waitingCount: 0, waitingAmount: 0, outstandingCount: 0, outstanding: 0,
  blockedOutstanding: 0, unknownSaleLinks: 0,
});
const creditShape = (p: ReportPayment) => ({ ...p, customerName: "", customerPhone: "", platformName: "" });

export function buildFinancialReport(rows: ReportPayment[], roster: ReportSeller[], period: ReportPeriod, now = new Date()): FinancialReport {
  const totals = emptyTotals();
  const bySeller = new Map<number | null, ReportTotals & { id: number | null; name: string }>();
  for (const seller of roster) bySeller.set(seller.id, { ...emptyTotals(), ...seller });
  const start = Date.parse(period.start), end = Date.parse(period.end);
  const inPeriod = (d: DateLike) => {
    const t = new Date(d).getTime();
    return t >= start && t < end && t <= now.getTime();
  };
  const add = (p: ReportPayment, key: keyof ReportTotals, n: number) => {
    totals[key] += n;
    if (!bySeller.has(p.sellerId)) bySeller.set(p.sellerId, { ...emptyTotals(), id: p.sellerId, name: p.sellerName || "غير محدد" });
    bySeller.get(p.sellerId)![key] += n;
  };
  const validRows = rows.filter(activeFinancial);
  const principals = validRows.filter(p => !isFirstInstallment(p) && !isSettlement(p));
  const principalById = new Map(principals.filter(p => p.isCredit).map(p => [p.id, p]));
  const principalByRef = new Map(principals.filter(p => p.isCredit && p.transactionRef.startsWith(CREDIT_ORDER_PREFIX)).map(p => [p.rentalId + ":" + p.transactionRef.slice(CREDIT_ORDER_PREFIX.length), p]));
  const children = new Map<number, ReportPayment[]>();
  const parentFor = new Map<number, ReportPayment>();
  for (const p of validRows) {
    if (!isFirstInstallment(p) && !isSettlement(p)) continue;
    const parent = isFirstInstallment(p)
      ? principalByRef.get(p.rentalId + ":" + p.transactionRef.slice(CREDIT_DOWN_PREFIX.length))
      : principalById.get(settlementParentId(p) ?? -1);
    if (parent && parent.rentalId === p.rentalId) {
      parentFor.set(p.id, parent);
      const arr = children.get(parent.id) || [];
      arr.push(p);
      children.set(parent.id, arr);
    } else if (inPeriod(p.createdAt)) add(p, "unknownSaleLinks", 1);
  }

  // The principal is the remainder after partial payments; recover original sale
  // by adding the first installment and linked settled pieces, not by counting
  // those receipts as extra new sales.
  for (const p of principals) {
    if (!inPeriod(p.createdAt) || !amountOf(p)) continue;
    const parts = children.get(p.id) || [];
    const approved = p.status === "CONFIRMED" || (p.isCredit && p.status === "PENDING" && !creditNeedsApproval(p));
    if (approved) {
      add(p, "saleCount", 1);
      add(p, "sold", amountOf(p) + parts.filter(c => c.status === "CONFIRMED").reduce((n, c) => n + amountOf(c), 0));
    } else if (p.status === "PENDING") {
      add(p, "waitingCount", 1);
      add(p, "waitingAmount", amountOf(p) + parts.filter(c => isFirstInstallment(c) && c.status === "PENDING").reduce((n, c) => n + amountOf(c), 0));
    }
  }

  for (const p of validRows) {
    const owner = parentFor.get(p.id) || p;
    // Confirmation time (creation is a documented fallback for legacy confirmed rows).
    if (p.status === "CONFIRMED" && amountOf(p) && inPeriod(p.reviewedAt || p.createdAt)) {
      add(owner, p.isCredit ? "creditReceived" : isReportWallet(p) ? "walletPaid" : "receiptReceived", amountOf(p));
    }
    if (collectible(creditShape(p)) && !isSettlement(p)) {
      add(owner, "outstandingCount", 1);
      add(owner, "outstanding", amountOf(p));
    } else if (p.isCredit && p.status === "PENDING" && !isFirstInstallment(p) && !isSettlement(p) && creditBlocked(creditShape(p))) {
      add(owner, "blockedOutstanding", amountOf(p));
    }
  }
  // Refunded/rejected rows don't count as revenue, but preserved pending credit
  // needing review should not disappear merely because its rental was canceled.
  for (const p of rows) {
    if (!activeFinancial(p) && p.isCredit && p.status === "PENDING" && !isFirstInstallment(p) && !isSettlement(p) && creditBlocked(creditShape(p))) {
      add(p, "blockedOutstanding", amountOf(p));
    }
  }
  return { period, totals, sellers: [...bySeller.values()].sort((a,b) => b.sold-a.sold || b.receiptReceived+b.creditReceived-a.receiptReceived-a.creditReceived || a.name.localeCompare(b.name, "ar")), generatedAt: now.toISOString() };
}
