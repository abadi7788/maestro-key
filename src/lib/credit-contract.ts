// Payment records remain the financial source of truth. A new deferred sale uses
// a pending principal payment and, if applicable, a separate first installment.
// The reference identifies the pair without a database/schema migration.
export const CREDIT_ORDER_PREFIX = "CREDIT-ORDER-";
export const CREDIT_DOWN_PREFIX = "CREDIT-DOWN-";
export const CREDIT_PAID_PREFIX = "CREDIT-PAID-";
type CreditPayment = { isCredit: boolean; status: string; transactionRef: string; reviewedAt?: Date | string | null };
export function creditNeedsApproval(p: CreditPayment): boolean {
  return p.isCredit && p.status === "PENDING" && p.transactionRef.startsWith(CREDIT_ORDER_PREFIX) && !p.reviewedAt;
}
export const isFirstInstallment = (p: Pick<CreditPayment, "isCredit" | "transactionRef">) =>
  p.isCredit && p.transactionRef.startsWith(CREDIT_DOWN_PREFIX);
export function firstInstallmentRef(ref: string) {
  return ref.startsWith(CREDIT_ORDER_PREFIX) ? CREDIT_DOWN_PREFIX + ref.slice(CREDIT_ORDER_PREFIX.length) : null;
}
export function validCreditAmounts(total: number, paid: number) {
  return Number.isSafeInteger(total) && total > 0 && total <= 2147483647 &&
    Number.isSafeInteger(paid) && paid >= 0 && paid < total;
}
export function validSettlement(amount: number, remaining: number) {
  return Number.isSafeInteger(amount) && amount > 0 && amount <= remaining;
}
export type CreditRow = CreditPayment & {
  id: number; rentalId: number; amount: number; createdAt: string | Date;
  customerId: number; customerName: string; customerPhone: string;
  platformName: string; rentalDeletedAt?: string | Date | null;
  customerDeletedAt?: string | Date | null; rentalStatus: string; refundedAt?: string | Date | null;
};
export function creditBlocked(p: CreditRow) {
  return Boolean(p.rentalDeletedAt || p.customerDeletedAt || p.refundedAt || ["REJECTED","REFUNDED"].includes(p.rentalStatus));
}
export function collectible(p: CreditRow) {
  return p.isCredit && p.status === "PENDING" && !isFirstInstallment(p) &&
    !creditNeedsApproval(p) && !creditBlocked(p) && p.amount > 0;
}
export function groupCreditRows(rows: CreditRow[]) {
  const groups = new Map<number,{ customerId: number; name: string; phone: string; rows: CreditRow[]; total: number }>();
  for (const p of rows) {
    if (!collectible(p)) continue;
    let group = groups.get(p.customerId);
    if (!group) {
      group = { customerId:p.customerId, name:p.customerName, phone:p.customerPhone, rows:[], total:0 };
      groups.set(p.customerId, group);
    }
    group.rows.push(p);
    group.total += p.amount;
  }
  return [...groups.values()];
}
const arMoney = (n:number) => n.toLocaleString("ar-YE",{numberingSystem:"arab"}) + " ريال";
const arDate = (d:Date|string) => new Intl.DateTimeFormat("ar-YE",{day:"numeric",month:"long",year:"numeric",calendar:"gregory",numberingSystem:"arab",timeZone:"Asia/Aden"}).format(new Date(d));
export function creditReminder(group: ReturnType<typeof groupCreditRows>[number]) {
  return ["السلام عليكم "+group.name+" 👋","تذكير بالمبالغ المتبقية لديكم لدى متجر مايسترو كي 🔑","",...group.rows.map(p=>"• "+p.platformName+" | "+arDate(p.createdAt)+" | "+arMoney(p.amount)),"","💰 إجمالي المتبقي: "+arMoney(group.total),"نرجو دفع المبلغ، وشكراً لتعاملكم معنا ❤️"].join("\n");
}
export function creditReceipt(name:string, amount:number, remaining:number) {
  return ["مرحباً "+name+" 👋","تم استلام مبلغ "+arMoney(amount)+" لدى متجر مايسترو كي بنجاح ✅","المبلغ المتبقي: "+arMoney(remaining),"شكراً لتعاملك معنا ❤️"].join("\n");
}
export function splitCredit(total:number, first:number) {
  if (!validCreditAmounts(total,first)) throw new RangeError("invalid credit");
  return { first, remaining:total-first };
}
export function splitSettlement(remaining:number,received:number) {
  if (!validSettlement(received,remaining)) throw new RangeError("invalid settlement");
  return {received,remaining:remaining-received};
}
