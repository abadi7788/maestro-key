import { type CreditRow, collectible, creditBlocked, creditNeedsApproval, isFirstInstallment } from "./credit-contract";

export type CustomerPayment = CreditRow & {
  isExtension: boolean;
  bankName?: string | null;
  reviewedAt?: string | Date | null;
};

export function customerPaymentState(p: CustomerPayment) {
  if (p.status === "CONFIRMED") return "CONFIRMED";
  if (p.status !== "PENDING") return p.status;
  if (creditBlocked(p)) return "BLOCKED";
  if (collectible(p)) return "DEBT";
  if (creditNeedsApproval(p)) return "APPROVAL";
  if (isFirstInstallment(p)) return "FIRST_PENDING";
  return "PENDING";
}

export function customerPaymentSummary(rows: CustomerPayment[]) {
  const totals = { confirmed: 0, pendingBank: 0, approval: 0, balanceDue: 0, blockedPending: 0 };
  for (const p of rows) {
    const n = Number(p.amount);
    if (!Number.isSafeInteger(n) || n <= 0) continue;
    switch (customerPaymentState(p)) {
      case "CONFIRMED": totals.confirmed += n; break;
      case "PENDING": totals.pendingBank += n; break;
      case "APPROVAL":
      case "FIRST_PENDING": totals.approval += n; break;
      case "DEBT": totals.balanceDue += n; break;
      case "BLOCKED": totals.blockedPending += n; break;
    }
  }
  return totals;
}
