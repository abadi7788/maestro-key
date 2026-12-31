import "server-only";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { db } from "@/db";
import { settings } from "@/db/schema";
import { eq, inArray } from "drizzle-orm";
const PREFIX="smart_card_otp_";
type Config={needsCode:boolean; sealedLink:string|null};
function parse(value?:string):Config{
  if(!value)return {needsCode:false,sealedLink:null};
  try{const x=JSON.parse(value);return {needsCode:x.needsCode===true,sealedLink:typeof x.sealedLink==="string"?x.sealedLink:null}}catch{return {needsCode:false,sealedLink:null}}
}
function key(){
  const s=process.env.SMART_CARD_ADMIN_KEY?.trim();
  if(!s||s.length<40)throw new Error("إعداد حماية روابط الأكواد غير مكتمل");
  return createHash("sha256").update("Maestro OTP links v1\u0000"+s).digest();
}
export function safeOtpLink(raw:unknown):string {
  const s=String(raw||"").trim();
  if(!s)return "";
  if(s.length>2048)throw new Error("الرابط طويل جداً");
  try{const u=new URL(s);if(u.protocol!=="https:"||u.username||u.password)throw Error();return u.href}catch{throw new Error("أدخل رابط HTTPS صحيحاً لاستلام الكود")}
}
async function get(accountId:number):Promise<Config>{
  const [r]=await db.select({value:settings.value}).from(settings).where(eq(settings.key,PREFIX+accountId)).limit(1);
  return parse(r?.value);
}
export async function getOtpFlags(ids:number[]){
  const out=new Map<number,{needsCode:boolean;hasOtpLink:boolean}>();
  if(!ids.length)return out;
  const rows=await db.select({key:settings.key,value:settings.value}).from(settings).where(inArray(settings.key,ids.map(id=>PREFIX+id)));
  for(const r of rows){const x=parse(r.value);out.set(Number(r.key.slice(PREFIX.length)),{needsCode:x.needsCode,hasOtpLink:Boolean(x.sealedLink)})}
  return out;
}
export async function saveOtp(accountId:number,b:{needsCode?:unknown;otpLink?:unknown;clearOtpLink?:unknown}){
  if(b.needsCode===undefined&&b.otpLink===undefined&&b.clearOtpLink!==true)return;
  const old=await get(accountId), link=b.otpLink===undefined?"":safeOtpLink(b.otpLink);
  let sealedLink=old.sealedLink;
  if(b.clearOtpLink===true)sealedLink=null;
  if(link){const iv=randomBytes(12),c=createCipheriv("aes-256-gcm",key(),iv);c.setAAD(Buffer.from(String(accountId)));const enc=Buffer.concat([c.update(link,"utf8"),c.final()]);sealedLink=[iv,c.getAuthTag(),enc].map(v=>v.toString("base64")).join(".")}
  const x={needsCode:b.needsCode===undefined?old.needsCode:b.needsCode===true,sealedLink};
  if(x.needsCode===old.needsCode&&x.sealedLink===old.sealedLink)return;
  await db.insert(settings).values({key:PREFIX+accountId,value:JSON.stringify(x),updatedAt:new Date()})
    .onConflictDoUpdate({target:settings.key,set:{value:JSON.stringify(x),updatedAt:new Date()}}).returning({id:settings.id});
}
export async function revealOtp(accountId:number){
  const x=await get(accountId);if(!x.sealedLink)return "";
  const [iv,tag,enc]=x.sealedLink.split(".").map(s=>Buffer.from(s,"base64"));
  const d=createDecipheriv("aes-256-gcm",key(),iv);d.setAAD(Buffer.from(String(accountId)));d.setAuthTag(tag);
  return Buffer.concat([d.update(enc),d.final()]).toString("utf8");
}
