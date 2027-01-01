import webpush from "web-push";
import { createECDH } from "node:crypto";
import { allowedPushEndpoint, stalePushStatus } from "./push-contract";
import { db } from "@/db";
import { pushSubscriptions, settings, users } from "@/db/schema";
import { eq, inArray, or } from "drizzle-orm";

let ready = false;
let cachedPublicKey = "";
let cachedPrivateKey = "";
let configuredSubject = "";

function isValidVapidPair(pub: string | undefined, priv: string | undefined): boolean {
  if (!pub || !priv || pub === priv) return false;
  try {
    const pubBuf = Buffer.from(pub.trim(), "base64url");
    const privBuf = Buffer.from(priv.trim(), "base64url");
    if(pubBuf.length!==65||privBuf.length!==32)return false;
    const ecdh=createECDH("prime256v1");ecdh.setPrivateKey(privBuf);
    return ecdh.getPublicKey().equals(pubBuf);
  } catch {
    return false;
  }
}

let initializing:Promise<{publicKey:string;privateKey:string}>|undefined;
async function readVapidPair(query:Pick<typeof db,"select">=db){
  const rows=await query.select({key:settings.key,value:settings.value}).from(settings)
    .where(or(eq(settings.key,"vapid_public_key"),eq(settings.key,"vapid_private_key")));
  return {publicKey:rows.find(r=>r.key==="vapid_public_key")?.value?.trim()||"",privateKey:rows.find(r=>r.key==="vapid_private_key")?.value?.trim()||""};
}
export async function getOrInitVapidKeys(): Promise<{ publicKey: string; privateKey: string }> {
  if(isValidVapidPair(cachedPublicKey,cachedPrivateKey))return {publicKey:cachedPublicKey,privateKey:cachedPrivateKey};
  if(!initializing){
    initializing=(async()=>{
      const envPub=process.env.VAPID_PUBLIC_KEY?.trim(),envPriv=process.env.VAPID_PRIVATE_KEY?.trim();
      let pair=isValidVapidPair(envPub,envPriv)?{publicKey:envPub!,privateKey:envPriv!}:await readVapidPair();
      if(!isValidVapidPair(pair.publicKey,pair.privateKey)){
        // Existing invalid or partial keys require an explicit repair, not an
        // unannounced rotation which would invalidate every registered device.
        if(pair.publicKey||pair.privateKey)throw new Error("Existing VAPID configuration is invalid");
        const generated=webpush.generateVAPIDKeys();
        await db.transaction(async tx=>{
          await tx.insert(settings).values([
            {key:"vapid_public_key",value:generated.publicKey},
            {key:"vapid_private_key",value:generated.privateKey},
          ]).onConflictDoNothing().returning({id:settings.id});
        });
        pair=await readVapidPair();
      }
      if(!isValidVapidPair(pair.publicKey,pair.privateKey))throw new Error("VAPID configuration is unavailable");
      cachedPublicKey=pair.publicKey;cachedPrivateKey=pair.privateKey;ready=false;
      return pair;
    })().finally(()=>{initializing=undefined;});
  }
  return initializing;
}

async function ensure(): Promise<boolean> {
  const subject = process.env.VAPID_SUBJECT || "mailto:admin@maestrokey.app";
  if (ready && configuredSubject === subject && isValidVapidPair(cachedPublicKey, cachedPrivateKey)) {
    return true;
  }
  try {
    const { publicKey, privateKey } = await getOrInitVapidKeys();
    if (!isValidVapidPair(publicKey, privateKey)) return false;
    webpush.setVapidDetails(subject, publicKey, privateKey);
    configuredSubject = subject;
    ready = true;
    return true;
  } catch (err) {
    ready = false;
    console.error("Failed to configure Web Push credentials");
    return false;
  }
}

export type PushSendSummary = {
  total: number;
  sent: number;
  failed: number;
  errors: string[];
};

export async function sendPushToUsers(
  userIds: number[],
  payload: { title: string; body: string; href?: string; tag?: string; alertId?: number }
): Promise<PushSendSummary> {
  const ok = await ensure();
  if (!ok || !userIds.length) {
    return { total: 0, sent: 0, failed: 0, errors: ok ? [] : ["VAPID غير مهيأ"] };
  }

  const uniqueIds = Array.from(new Set(userIds.filter((id) => Number.isInteger(id) && id > 0)));
  if (!uniqueIds.length) return { total: 0, sent: 0, failed: 0, errors: [] };

  const subs = await db
    .select()
    .from(pushSubscriptions)
    .where(inArray(pushSubscriptions.userId, uniqueIds));

  if (!subs.length) return { total: 0, sent: 0, failed: 0, errors: [] };

  let sent = 0;
  let failed = 0;
  const errors: string[] = [];

  await Promise.all(
    subs.map(async (sub) => {
      try {
        if(!allowedPushEndpoint(sub.endpoint)){failed++;errors.push("عنوان إشعارات غير مدعوم");return;}
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          JSON.stringify(payload),
          {
            urgency: "high", // ضروري جداً لإيقاظ هواتف أندرويد وآيفون وإظهار الإشعار الفوري في الخلفية
            TTL: 60 * 60 * 24,
            timeout: 8000,
            topic: payload.tag ? String(payload.tag).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) : undefined,
          }
        );
        sent++;
      } catch (err: any) {
        failed++;
        const status = Number(err?.statusCode || 0);
        errors.push(`HTTP ${status || "?"}: تعذر تسليم الإشعار`);
        // Only definitive gone/invalid subscription responses warrant deletion.
        // Authentication/temporary provider errors must not drop registered phones.
        if (stalePushStatus(status)) {
          await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, sub.id)).catch(() => {});
        } else {
          console.warn("[webpush] send error:", status || "network");
        }
      }
    })
  );

  return { total: subs.length, sent, failed, errors };
}

export async function adminUserIds() {
  const rows = await db.select({ id: users.id, role: users.role, isActive: users.isActive }).from(users);
  const { isAdminRole } = await import("./roles");
  return rows.filter((r) => r.isActive && isAdminRole(r.role)).map((r) => r.id);
}

export async function employeeUserIds() {
  const rows = await db
    .select({ id: users.id, role: users.role, isActive: users.isActive })
    .from(users);
  const { isEmployeeRole } = await import("./roles");
  return rows.filter((r) => r.isActive && isEmployeeRole(r.role)).map((r) => r.id);
}

export { or };
