import "server-only";
import { createHmac } from "node:crypto";
import { getRawPools, getDbStatus, db } from "@/db";
import { settings, rentals } from "@/db/schema";
import { eq, like } from "drizzle-orm";
import { syncSmartCard, smartCardEnabled } from "./smart-card-client";
import type { projectCard } from "./smart-card-contract";
import { cardLifecycle, type CardState as State } from "./smart-card-lifecycle";
const PREFIX = "smart_card_state_";
const LOCK = 736254181;
const ERR = "تعذر تأمين بطاقة الاشتراك. أعد المحاولة دون تغيير البيانات.";
function failure(msg=ERR, status=503): Response {
  return Response.json({error:msg}, {status, headers:{"cache-control":"no-store"}});
}
function primary() {
  if (getDbStatus().mode !== "primary" || !getRawPools().primaryPool) throw failure();
}
export async function withSmartCardLock<T>(fn:()=>Promise<T>):Promise<T> {
  if (!smartCardEnabled()) return fn();
  primary();
  // An xact-level advisory lock works with transaction-pooling and serializes card issuance
  // and the existing administrative mutations. No real card data is written on this connection.
  const pool=getRawPools().primaryPool!;
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const r=await client.query("SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired",[LOCK]);
    if (!r.rows[0]?.acquired) throw failure("عملية اشتراك أخرى جارية؛ أعد المحاولة.",409);
    return await fn();
  } finally {
    await client.query("ROLLBACK").catch(()=>{});
    client.release();
  }
}
function parse(v:string|undefined):State|null {
  if(!v)return null;
  try{const x=JSON.parse(v) as State;if(!Number.isSafeInteger(x.version)||!["issuing","active","revoked"].includes(x.state))throw Error();return x}catch{throw failure()}
}
async function state(id:number) {
  primary();
  const [r]=await db.select({value:settings.value}).from(settings).where(eq(settings.key,PREFIX+id)).limit(1);
  primary();
  return parse(r?.value);
}
async function save(id:number, s:State) {
  primary();
  await db.insert(settings).values({key:PREFIX+id,value:JSON.stringify(s),updatedAt:new Date()})
    .onConflictDoUpdate({target:settings.key,set:{value:JSON.stringify(s),updatedAt:new Date()}}).returning({id:settings.id});
  primary();
}
function lifecycle(card?:ReturnType<typeof projectCard>,expiresAt?:number|null,renewal=false,serviceImage?:string|null,sameAccountRenewal=false){
  return cardLifecycle({read:state,write:save},{
    async publish(id,version){
      if(!card)throw failure();
      const result=await syncSmartCard({action:"publish",subscriptionId:String(id),version,card,expiresAt,serviceImage},renewal,sameAccountRenewal);
      if(!result.link||!result.message)throw failure();
      return {link:result.link,message:result.message}
    },
    async revoke(id,version){
      try{await syncSmartCard({action:"revoke",subscriptionId:String(id),version})}
      catch{throw failure("تعذر إبطال رابط البطاقة. لم تُنفّذ العملية؛ حاول مجدداً.")}
    },
  });
}
export async function publishCard(id:number,card:ReturnType<typeof projectCard>,expiresAt:number|null,renewal=false,serviceImage?:string|null,sameAccountRenewal=false) {
  primary();
  const secret=process.env.SMART_CARD_ADMIN_KEY?.trim();
  if(!secret)throw failure();
  const fingerprint=createHmac("sha256",secret).update(JSON.stringify([card,expiresAt])).digest("hex");
  return lifecycle(card,expiresAt,renewal,serviceImage,sameAccountRenewal).publish(id,fingerprint,expiresAt);
}
export async function revokeCard(id:number) {
  if(!smartCardEnabled()||!Number.isSafeInteger(id)||id<=0)return;
  await lifecycle().revoke(id);
}
export async function revokeCardsForAccount(accountId:number) {
  if(!smartCardEnabled()||!accountId)return;
  const rows=await db.select({id:rentals.id}).from(rentals).where(eq(rentals.accountId,accountId));
  for(const row of rows)await revokeCard(row.id);
}
export async function revokeCardsForCustomer(customerId:number) {
  if(!smartCardEnabled()||!customerId)return;
  const rows=await db.select({id:rentals.id}).from(rentals).where(eq(rentals.customerId,customerId));
  for(const row of rows)await revokeCard(row.id);
}
export async function revokeCardsForProfile(profileId:number) {
  if(!smartCardEnabled()||!profileId)return;
  const rows=await db.select({id:rentals.id}).from(rentals).where(eq(rentals.profileId,profileId));
  for(const row of rows)await revokeCard(row.id);
}
export async function revokeCardsForPlatform(platformId:number) {
  if(!smartCardEnabled()||!platformId)return;
  const rows=await db.select({id:rentals.id}).from(rentals).where(eq(rentals.platformId,platformId));
  for(const row of rows)await revokeCard(row.id);
}
export async function revokeAllCards() {
  if(!smartCardEnabled())return;
  const rows=await db.select({key:settings.key}).from(settings).where(like(settings.key,PREFIX+"%"));
  for(const row of rows)await revokeCard(Number(row.key.slice(PREFIX.length)));
}
