import { randomUUID } from "node:crypto";
import { db } from "@/db";
import { payments, rentals, customers, platforms, auditLogs } from "@/db/schema";
import { and, desc, eq } from "drizzle-orm";
import { requireAdmin, jsonError } from "@/lib/auth";
import { notifyAdmin } from "@/lib/notify";
import { smartCardEnabled } from "@/lib/smart-card-client";
import { withSmartCardLock } from "@/lib/smart-card-guard";
import { CREDIT_PAID_PREFIX, creditNeedsApproval, firstInstallmentRef, isFirstInstallment, creditBlocked, collectible, groupCreditRows, creditReceipt, validSettlement, splitSettlement } from "@/lib/credit-contract";
export const dynamic = "force-dynamic";

const fields = {
  id: payments.id, rentalId: payments.rentalId, amount: payments.amount, status: payments.status,
  isCredit: payments.isCredit, transactionRef: payments.transactionRef, reviewedAt: payments.reviewedAt, createdAt: payments.createdAt,
  customerId: customers.id, customerName: customers.name, customerPhone: customers.phone, customerDeletedAt: customers.deletedAt,
  platformName: platforms.name, rentalStatus: rentals.status, rentalDeletedAt: rentals.deletedAt, refundedAt: rentals.refundedAt,
};

export async function GET() {
  try {
    await requireAdmin();
    const rows = await db.select(fields).from(payments)
      .innerJoin(rentals, eq(payments.rentalId,rentals.id)).innerJoin(customers,eq(rentals.customerId,customers.id))
      .innerJoin(platforms,eq(rentals.platformId,platforms.id))
      .where(and(eq(payments.isCredit,true),eq(payments.status,"PENDING"))).orderBy(desc(payments.createdAt),desc(payments.id));
    const first = new Map(rows.filter(isFirstInstallment).map(p=>[p.transactionRef,p.amount]));
    const approvals = rows.filter(p=>creditNeedsApproval(p)&&!creditBlocked(p)).map(p=>({
      ...p, firstAmount: first.get(firstInstallmentRef(p.transactionRef) || "") || 0,
    }));
    return Response.json({ approvals, groups:groupCreditRows(rows), blocked:rows.filter(p=>!isFirstInstallment(p)&&creditBlocked(p)) },{headers:{"cache-control":"no-store, private"}});
  } catch(e) { if(e instanceof Response)return e; return jsonError("تعذر تحميل المستحقات",500); }
}

async function post(req:Request,user:Awaited<ReturnType<typeof requireAdmin>>) {
  const input=await req.json().catch(()=>({}));
  const id=Number(input.paymentId), expected=Number(input.expectedAmount);
  if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(expected)||expected<1||!["approve","settle"].includes(input.action))return jsonError("طلب غير صالح");
  const now=new Date();
  const result=await db.transaction(async tx=>{
    // Same customer is locked before payments: concurrent settlements cannot report a stale total.
    const [target]=await tx.select({customerId:rentals.customerId}).from(payments).innerJoin(rentals,eq(payments.rentalId,rentals.id)).where(eq(payments.id,id)).limit(1);
    if(!target)throw jsonError("العملية غير موجودة",404);
    const [customer]=await tx.select().from(customers).where(eq(customers.id,target.customerId)).for("update");
    if(!customer||customer.deletedAt)throw jsonError("العميل غير متاح",409);
    const [pay]=await tx.select().from(payments).where(eq(payments.id,id)).for("update");
    if(!pay||!pay.isCredit||pay.status!=="PENDING"||isFirstInstallment(pay)||pay.amount!==expected)throw jsonError("تغيرت العملية، حدّث القائمة أولاً",409);
    const [rental]=await tx.select().from(rentals).where(eq(rentals.id,pay.rentalId)).for("update");
    if(!rental||rental.customerId!==customer.id||rental.deletedAt||rental.refundedAt||["REJECTED","REFUNDED"].includes(rental.status))throw jsonError("الاشتراك غير متاح",409);
    let received=0;
    if(input.action==="approve") {
      if(!creditNeedsApproval(pay))throw jsonError("العملية معتمدة مسبقاً",409);
      const ref=firstInstallmentRef(pay.transactionRef);
      const [down]=ref?await tx.select().from(payments).where(and(eq(payments.transactionRef,ref),eq(payments.rentalId,pay.rentalId),eq(payments.isCredit,true))).for("update"):[];
      if(down&&(down.status!=="PENDING"||down.amount<=0))throw jsonError("القسط الأول يحتاج مراجعة",409);
      received=down?.amount||0;
      if(Number(input.firstAmount ?? 0)!==received)throw jsonError("تغير مبلغ القسط الأول، حدّث القائمة",409);
      if(down)await tx.update(payments).set({status:"CONFIRMED",reviewedAt:now,reviewedBy:user.id}).where(eq(payments.id,down.id));
      // Authorization is not a payment: principal remains pending and no wallet is touched.
      await tx.update(payments).set({reviewedAt:now,reviewedBy:user.id}).where(eq(payments.id,id));
    } else {
      if(creditNeedsApproval(pay))throw jsonError("اعتمد البيع الآجل أولاً",409);
      received=Number(input.amount);
      if(!validSettlement(received,pay.amount))throw jsonError("المبلغ المدفوع لا يتجاوز المتبقي");
      const parts=splitSettlement(pay.amount,received);
      if(parts.remaining===0) {
        await tx.update(payments).set({status:"CONFIRMED",reviewedBy:user.id,reviewedAt:now}).where(eq(payments.id,id));
      } else {
        await tx.update(payments).set({amount:parts.remaining}).where(eq(payments.id,id));
        // Split the original balance: sum of confirmed and pending remains the original sale total.
        await tx.insert(payments).values({
          rentalId:pay.rentalId, paymentMethodId:null, transactionRef:CREDIT_PAID_PREFIX+id+"-"+randomUUID(),
          amount:received,status:"CONFIRMED",isCredit:true,reviewedBy:user.id,reviewedAt:now,createdBy:pay.createdBy,
          durationDays:0,isExtension:false,createdAt:now,
        }).returning({id:payments.id});
      }
    }
    const outstanding=await tx.select(fields).from(payments)
      .innerJoin(rentals,eq(payments.rentalId,rentals.id)).innerJoin(customers,eq(rentals.customerId,customers.id))
      .innerJoin(platforms,eq(rentals.platformId,platforms.id))
      .where(and(eq(customers.id,customer.id),eq(payments.isCredit,true),eq(payments.status,"PENDING")));
    const remaining=outstanding.filter(collectible).reduce((n,p)=>n+p.amount,0);
    await tx.insert(auditLogs).values({
      userId:user.id, username:user.username, action:input.action==="approve"?"CREDIT_APPROVED":"CREDIT_SETTLED",
      entityType:"payments",entityId:id,createdAt:now,details:input.action==="approve"
        ? "اعتماد بيع آجل "+pay.transactionRef+"؛ القسط المستلم "+received+"؛ الدين "+pay.amount
        : "استلام "+received+" من "+pay.amount+"؛ المتبقي من العملية "+(pay.amount-received)+"؛ إجمالي مستحقات العميل "+remaining,
    }).returning({id:auditLogs.id});
    return {ok:true,received,remaining,customerPhone:customer.phone,message:received?creditReceipt(customer.name,received,remaining):"",sellerId:rental.createdBy};
  });
  if(input.action==="approve")await notifyAdmin({title:"تم اعتماد البيع الآجل",body:"تم اعتماد البيع الآجل ويمكن تسليم الاشتراك عند جاهزيته. المبلغ المتبقي محفوظ في المستحقات.",kind:"CONFIRMED",href:"/my-sales",forUserId:result.sellerId}).catch(()=>{});
  return Response.json(result,{headers:{"cache-control":"no-store, private"}});
}
export async function POST(req:Request) {
  try {
    const user=await requireAdmin();
    return smartCardEnabled()?await withSmartCardLock(()=>post(req,user)):await post(req,user);
  } catch(e) {
    if(e instanceof Response)return e;
    return jsonError("تعذر تسجيل العملية؛ حدّث المستحقات وتحقق من الحالة قبل إعادة المحاولة",500);
  }
}
