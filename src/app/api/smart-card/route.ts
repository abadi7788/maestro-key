import { CREDIT_PAID_PREFIX, CREDIT_DOWN_PREFIX } from "@/lib/credit-contract";
import { requireSmartCardProof } from "@/lib/smart-card-auth";
import { getOtpFlags } from "@/lib/smart-card-otp";
import { db } from "@/db";
import { rentals, customers, accounts, profiles, payments, platforms, auditLogs } from "@/db/schema";
import { eq, desc, and, or, notLike, inArray } from "drizzle-orm";
import { requireUser, jsonError } from "@/lib/auth";
import { isAdminRole } from "@/lib/roles";
import { smartCardEnabled } from "@/lib/smart-card-client";
import { withSmartCardLock, publishCard } from "@/lib/smart-card-guard";
import { prepareSmartCardLogo } from "@/lib/smart-card-logo";
import { cardAllowed, projectCard, sameRenewalFromAudit } from "@/lib/smart-card-contract";
import { GET as credentials } from "@/app/api/sales/credentials/route";
export const dynamic="force-dynamic";
export async function POST(req:Request) {
  try {
    const user=await requireUser();
    if(!smartCardEnabled())return Response.json({enabled:false},{status:503});
    await requireSmartCardProof(user);
    const b=await req.json().catch(()=>({}));
    const id=Number(b.rentalId);
    if(!Number.isSafeInteger(id)||id<=0)return jsonError("رقم الاشتراك غير صالح");
    return await withSmartCardLock(async()=>{
      const [r]=await db.select().from(rentals).where(eq(rentals.id,id)).limit(1);
      if(!r)return jsonError("اشتراك غير موجود",404);
      if(!isAdminRole(user.role)&&r.createdBy!==user.id)return jsonError("غير مصرح",403);
      if(!cardAllowed(r))return jsonError("الاشتراك غير متاح للمشاركة",409);
      const [cust]=await db.select().from(customers).where(eq(customers.id,r.customerId)).limit(1);
      if(!cust||cust.deletedAt)return jsonError("العميل غير متاح",409);
      let needsCode=false;let passwordSame=false;
      if(r.accountId){
        const [acc]=await db.select().from(accounts).where(eq(accounts.id,r.accountId)).limit(1);
        // Customer access follows the subscription's own end date, not the
        // inventory provider's expiry (the manager may renew that account later).
        // Deleted/missing accounts and inactive/refunded customer subscriptions
        // remain blocked, including via cardAllowed above.
        if(!acc||acc.isDeleted)return jsonError("الحساب غير متاح",409);
        needsCode=(await getOtpFlags([r.accountId])).get(r.accountId)?.needsCode===true;
        passwordSame=Boolean(r.passwordUsedEncrypted&&acc.passwordEncrypted&&r.passwordUsedEncrypted===acc.passwordEncrypted);
      }
      const [latestPay]=await db.select({status:payments.status,isCredit:payments.isCredit,isExtension:payments.isExtension,createdAt:payments.createdAt}).from(payments).where(and(eq(payments.rentalId,id),or(eq(payments.isCredit,false),and(notLike(payments.transactionRef,CREDIT_PAID_PREFIX+"%"),notLike(payments.transactionRef,CREDIT_DOWN_PREFIX+"%"))))).orderBy(desc(payments.id)).limit(1);
      if(latestPay?.status==="PENDING"&&!latestPay.isCredit&&r.deliverySource!=="MANUAL"&&r.accountId!==null)return jsonError("السند بانتظار تأكيد المدير",409);
      const old=await credentials(new Request(new URL("/api/sales/credentials?rentalId="+id,req.url)));
      if(!old.ok)return old;
      const delivery=await old.json();
      if(r.profileId){const [profile]=await db.select({profileNo:profiles.profileNo}).from(profiles).where(eq(profiles.id,r.profileId)).limit(1);if(profile)delivery.profileLabel=String(profile.profileNo)}
      const card=projectCard(r,delivery,needsCode);
      const [platform]=await db.select({imageUrl:platforms.imageUrl}).from(platforms).where(eq(platforms.id,r.platformId)).limit(1);
      const serviceImage=await prepareSmartCardLogo(platform?.imageUrl);
      const renewal=b.renewal===true||r.rentalType==="RENEWAL"||latestPay?.isExtension===true;
      let sameAccountRenewal=false;
      if(renewal&&latestPay?.isExtension&&passwordSame&&r.accountId&&(card.kind==="FULL"||card.kind==="PROFILE")) {
        // Prefer a verified SAME renewal audit. Any later account/profile edit or
        // rental move means the message must not promise unchanged credentials.
        const entities=[and(eq(auditLogs.entityType,"rentals"),eq(auditLogs.entityId,r.id)),and(eq(auditLogs.entityType,"accounts"),eq(auditLogs.entityId,r.accountId))];
        if(r.profileId)entities.push(and(eq(auditLogs.entityType,"profiles"),eq(auditLogs.entityId,r.profileId)));
        const [event]=await db.select({action:auditLogs.action,createdAt:auditLogs.createdAt}).from(auditLogs)
          .where(and(or(...entities),inArray(auditLogs.action,["RENEWAL_SAME","RENEWAL_MOVED","RENTAL_EDITED","RENTAL_REPLACEMENT","RENTAL_ACTIVATED","RENTAL_ROLLBACK","ACCOUNT_UPDATED","PASSWORD_CHANGED","ACCOUNT_RESTORED","PROFILE_RESTORED"])))
          .orderBy(desc(auditLogs.id)).limit(1);
        sameAccountRenewal=sameRenewalFromAudit(true,passwordSame,latestPay.createdAt,event);
      }
      const result=await publishCard(id,card,r.isLifetime?null:r.endDate.getTime(),renewal,serviceImage,sameAccountRenewal);
      return Response.json({ok:true,phone:cust.phone,message:result.message,link:result.link},{headers:{"cache-control":"no-store, private"}});
    });
  } catch(e) {
    if(e instanceof Response)return e;
    return jsonError("تعذر تجهيز بطاقة الاشتراك. يمكنك استخدام الرسالة النصية السابقة.",503);
  }
}
