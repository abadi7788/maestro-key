import "server-only";
import { cookies } from "next/headers";
import { CARD_PROOF_NAME, verifyProof } from "./smart-card-proof";
export async function requireSmartCardProof(user:{id:number;passwordHash:string}){
  const cookie=await cookies();
  if(!verifyProof(process.env.SMART_CARD_ADMIN_KEY,cookie.get(CARD_PROOF_NAME)?.value,cookie.get("maestro_session")?.value,user.id,user.passwordHash)){
    throw Response.json({error:"لتفعيل البطاقة سجّل الخروج والدخول بكلمة مرورك مرة واحدة.",reauthCard:true},{status:428,headers:{"cache-control":"no-store"}});
  }
}
