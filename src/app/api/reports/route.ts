import { db } from "@/db";
import { customers, payments, rentals, paymentMethods, users } from "@/db/schema";
import { eq, sql } from "drizzle-orm";
import { requireAdmin, jsonError } from "@/lib/auth";
import { isEmployeeRole, isAdminRole } from "@/lib/roles";
import { buildFinancialReport, reportPeriod, type ReportPeriodKind } from "@/lib/financial-report";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    await requireAdmin();
    const params = new URL(req.url).searchParams;
    const kind = params.get("period") || "day";
    if (kind !== "day" && kind !== "month") return jsonError("اختر تقرير اليوم أو الشهر");
    const now = new Date();
    let period;
    try { period = reportPeriod(kind as ReportPeriodKind, params.get("date"), now); }
    catch { return jsonError("تاريخ التقرير غير صالح"); }

    // Read only. Do not call ensureSeeded, daily jobs, backups or any mutation here.
    // Select no customer contacts, images, secret settings, or account credentials.
    const [rows, sellers] = await Promise.all([
      db.select({
        id: payments.id, rentalId: payments.rentalId, customerId: rentals.customerId,
        amount: payments.amount, status: payments.status, isCredit: payments.isCredit,
        transactionRef: payments.transactionRef, createdAt: payments.createdAt, reviewedAt: payments.reviewedAt,
        sellerId: sql<number>`coalesce(${payments.createdBy}, ${rentals.createdBy})`,
        sellerName: users.displayName, paymentMethodId: payments.paymentMethodId, paymentMethodName: paymentMethods.name,
        rentalStatus: rentals.status, rentalDeletedAt: rentals.deletedAt, customerDeletedAt: customers.deletedAt, refundedAt: rentals.refundedAt,
      }).from(payments).innerJoin(rentals, eq(payments.rentalId, rentals.id))
        .innerJoin(customers, eq(rentals.customerId, customers.id))
        .leftJoin(paymentMethods, eq(payments.paymentMethodId, paymentMethods.id))
        .leftJoin(users, eq(users.id, sql<number>`coalesce(${payments.createdBy}, ${rentals.createdBy})`)),
      db.select({ id: users.id, name: users.displayName, role: users.role, active: users.isActive }).from(users),
    ]);
    return Response.json(buildFinancialReport(rows, sellers.filter(s=>s.active&&(isAdminRole(s.role)||isEmployeeRole(s.role))).map(({id,name})=>({id,name})), period, now), {
      headers: { "cache-control": "no-store, private" },
    });
  } catch (e) { if (e instanceof Response) return e; return jsonError("تعذر تحميل التقرير المالي", 500); }
}
