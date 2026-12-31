import "server-only";
import { smartCardMessage, type projectCard } from "./smart-card-contract";
const exactHost = "maestro-key-card.maestro-key-cards.workers.dev";
// Administrative synchronization stays on Cloudflare; only customer links use the sealed gateway.
const publicCardUrl = "https://maestro-key-card.netlify.app/";
function config() {
  if (process.env.SMART_CARD_ENABLED !== "true") return null;
  const secret = process.env.SMART_CARD_ADMIN_KEY?.trim();
  const raw = process.env.SMART_CARD_URL?.trim();
  if (!raw || !secret || secret.length < 40) throw new Error("إعداد البطاقة غير مكتمل");
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.host !== exactHost || url.pathname !== "/" || url.username || url.password || url.search || url.hash) throw new Error("عنوان البطاقة غير صالح");
  return { url, secret };
}
export function smartCardEnabled(): boolean { return process.env.SMART_CARD_ENABLED === "true"; }
export function smartCardConfigured(): boolean {
  try { return Boolean(config()); } catch { return false; }
}
export async function syncSmartCard(payload: {action:"publish"|"revoke"; subscriptionId:string; version:number; card?:ReturnType<typeof projectCard>; expiresAt?:number|null; serviceImage?:string|null},renewal=false,sameAccountRenewal=false) {
  const c=config();
  if(!c) throw new Error("البطاقة غير مفعلة");
  const response=await fetch(new URL("/api/sync",c.url),{
    method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+c.secret},
    body:JSON.stringify(payload),signal:AbortSignal.timeout(8000),cache:"no-store",redirect:"error",
  });
  if (!response.ok) throw new Error("تعذر تأكيد مزامنة البطاقة");
  const data=await response.json() as {ok?:boolean;token?:string;version?:number};
  if(data.ok!==true||data.version!==payload.version)throw new Error("تعذر تأكيد مزامنة البطاقة");
  if(payload.action==="revoke")return {ok:true as const};
  if(!payload.card||!data.token||!/^[A-Za-z0-9_-]{43}$/.test(data.token))throw new Error("نتيجة البطاقة غير صالحة");
  const link=new URL(renewal?"/renew/":"/card/",publicCardUrl);link.hash=data.token;
  return {ok:true as const,link:link.href,message:smartCardMessage(payload.card,link.href,payload.expiresAt?new Date(payload.expiresAt):null,renewal,sameAccountRenewal)};
}
