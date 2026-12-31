import { requireSmartCardProof } from "@/lib/smart-card-auth";
import { requireUser, audit, jsonError } from "@/lib/auth";
import { db } from "@/db";
import { accounts } from "@/db/schema";
import { eq } from "drizzle-orm";
import { hasPermission } from "@/lib/permissions";
import { revealOtp } from "@/lib/smart-card-otp";
export async function POST(req:Request){
  try{
    const user=await requireUser();if(!hasPermission(user,"INVENTORY_MANAGE"))return jsonError("غير مصرح",403);await requireSmartCardProof(user);
    const b=await req.json().catch(()=>({})),id=Number(b.accountId);
    if(!Number.isSafeInteger(id)||id<=0)return jsonError("حساب غير صالح");
    const [a]=await db.select({id:accounts.id,isDeleted:accounts.isDeleted}).from(accounts).where(eq(accounts.id,id)).limit(1);
    if(!a||a.isDeleted)return jsonError("الحساب غير موجود",404);
    const link=await revealOtp(id);
    if(!link)return jsonError("لا يوجد رابط استلام كود",404);
    await audit(user,"OTP_LINK_OPENED","accounts",id,"عرض رابط استلام كود التحقق الخاص بالإدارة");
    return Response.json({link},{headers:{"cache-control":"no-store, private"}});
  }catch(e){if(e instanceof Response)return e;return jsonError("تعذر فتح الرابط",503)}
}
