import {safeCustomerMessage} from "./smart-card-contract";
import {askCardNotice} from "./card-notice";
import { DATA_CHANGED_EVENT } from "./polling-policy";
let dataRevision = 0;
let cacheGeneration = 0;
let meRevision = 0;
const inflightRevisions = new Map<string, number>();
export async function api<T = any>(url: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    cache: "no-store",
    headers: { "content-type": "application/json" },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "حدث خطأ"), { status: res.status, data });
  if (typeof window !== "undefined" && opts?.method && opts.method.toUpperCase() !== "GET") {
    const appMutation = !url.startsWith("/api/alerts") && !url.startsWith("/api/push") && !url.startsWith("/api/auth");
    let readOnlyAction=false;
    if(url.startsWith("/api/actions")&&typeof opts.body==="string"){
      try{readOnlyAction=["receipt","revealPassword"].includes(JSON.parse(opts.body).action);}catch{}
    }
    if(appMutation&&!readOnlyAction){
      dataRevision++;
      if(url.startsWith("/api/sales")||url.startsWith("/api/manage")||url.startsWith("/api/actions")||url.startsWith("/api/debts"))meRevision++;
      try{window.dispatchEvent(new Event("maestro-alert-ping"));window.dispatchEvent(new Event(DATA_CHANGED_EVENT));}catch{}
      if(url.startsWith("/api/sales")||url.startsWith("/api/manage")||url.startsWith("/api/actions"))void fetchMe(true).catch(()=>null);
    }
  }
  return data as T;
}

export type Me = {
  id: number;
  username: string;
  displayName: string;
  avatarUrl?: string | null;
  role: "ADMIN" | "EMPLOYEE" | string;
  permissions?: string | null;
  walletBalance?: number;
  allowBankSale?: boolean;
  allowWalletSale?: boolean;
  allowCreditSale?: boolean;
};

/* ---------------- Client SWR Cache + Request Deduplication ---------------- */
type CacheEntry<T = any> = { data: T; ts: number };
const memCache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<any>>();
const STORAGE_PREFIX = "mk_swr_v1:";
const DEFAULT_STORAGE_TTL = 10 * 60 * 1000; // 10 min
const ME_EVENT = "maestro-me-updated";

function canUseStorage() {
  return typeof window !== "undefined" && typeof window.sessionStorage !== "undefined";
}

export function getCached<T = any>(key: string, maxAgeMs = DEFAULT_STORAGE_TTL): T | null {
  const hit = memCache.get(key);
  if (hit) {
    if (Date.now() - hit.ts <= maxAgeMs) return hit.data as T;
  }
  if (!canUseStorage()) return null;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CacheEntry<T>;
    if (!parsed || typeof parsed.ts !== "number") return null;
    if (Date.now() - parsed.ts > maxAgeMs) {
      window.sessionStorage.removeItem(STORAGE_PREFIX + key);
      return null;
    }
    memCache.set(key, parsed);
    return parsed.data;
  } catch {
    return null;
  }
}

export function setCached<T = any>(key: string, data: T): void {
  const entry: CacheEntry<T> = { data, ts: Date.now() };
  memCache.set(key, entry);
  if (!canUseStorage()) return;
  try {
    const serialized = JSON.stringify(entry);
    // Avoid exceeding sessionStorage quota on massive payloads
    if (serialized.length < 400_000) {
      window.sessionStorage.setItem(STORAGE_PREFIX + key, serialized);
    }
  } catch {
    // Ignore quota errors cleanly
  }
}

export function mutateCache<T = any>(keyOrPrefix: string, updater: (prev: T) => T): void {
  const matchedKeys = new Set<string>();
  for (const k of memCache.keys()) {
    if (k === keyOrPrefix || k.startsWith(keyOrPrefix)) matchedKeys.add(k);
  }
  if (canUseStorage()) {
    try {
      for (let i = 0; i < window.sessionStorage.length; i++) {
        const sk = window.sessionStorage.key(i);
        if (sk && sk.startsWith(STORAGE_PREFIX)) {
          const rawKey = sk.slice(STORAGE_PREFIX.length);
          if (rawKey === keyOrPrefix || rawKey.startsWith(keyOrPrefix)) matchedKeys.add(rawKey);
        }
      }
    } catch {}
  }
  for (const k of matchedKeys) {
    const prev = getCached<T>(k);
    if (prev !== null) setCached(k, updater(prev));
  }
}

export function invalidateCache(prefix?: string): void {
  if (!prefix) {
    clearClientCache();
    return;
  }
  for (const k of Array.from(memCache.keys())) {
    if (k === prefix || k.startsWith(prefix)) memCache.delete(k);
  }
  if (canUseStorage()) {
    try {
      const toRemove: string[] = [];
      for (let i = 0; i < window.sessionStorage.length; i++) {
        const sk = window.sessionStorage.key(i);
        if (sk && sk.startsWith(STORAGE_PREFIX)) {
          const rawKey = sk.slice(STORAGE_PREFIX.length);
          if (rawKey === prefix || rawKey.startsWith(prefix)) toRemove.push(sk);
        }
      }
      for (const sk of toRemove) window.sessionStorage.removeItem(sk);
    } catch {}
  }
}

export function clearClientCache(): void {
  memCache.clear();
  inFlight.clear();
  inflightRevisions.clear();
  cacheGeneration++;dataRevision++;meRevision++;
  if (!canUseStorage()) return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i++) {
      const sk = window.sessionStorage.key(i);
      if (sk && sk.startsWith(STORAGE_PREFIX)) toRemove.push(sk);
    }
    for (const sk of toRemove) window.sessionStorage.removeItem(sk);
  } catch {}
}

/**
 * Stale-While-Revalidate fetch with in-flight request deduplication.
 * Immediately returns fresh network data and updates cache, while optionally invoking onData synchronously if cached.
 */
export async function cachedApi<T = any>(
  url: string,
  onData?: (data: T, fromCache: boolean) => void,
  opts?: { force?: boolean; staleTimeMs?: number }
): Promise<T> {
  const cached = getCached<T>(url);
  if (cached !== null && onData) {
    onData(cached, true);
  }

  // If fresh enough and not forced, avoid redundant burst calls within 1.5s
  const entry = memCache.get(url);
  const staleTimeMs = opts?.staleTimeMs ?? 1500;
  if (!opts?.force && entry && Date.now() - entry.ts < staleTimeMs) {
    return entry.data as T;
  }

  let req = inFlight.get(url);
  const revision=dataRevision,generation=cacheGeneration;
  if(req&&inflightRevisions.get(url)!==revision){
    try{await req;}catch{}
    if(generation!==cacheGeneration)throw new Error("تم تغيير الجلسة");
    return cachedApi<T>(url,onData,{...opts,force:true});
  }
  if(!req){
    req=api<T>(url).then(fresh=>{
      if(revision===dataRevision&&inFlight.get(url)===req)setCached(url,fresh);
      return fresh;
    }).finally(()=>{
      if(inFlight.get(url)===req){inFlight.delete(url);inflightRevisions.delete(url);}
    });
    inFlight.set(url,req);inflightRevisions.set(url,revision);
  }
  const fresh=await req;
  if(generation!==cacheGeneration)throw new Error("تم تغيير الجلسة");
  if(revision!==dataRevision)return cachedApi<T>(url,onData,{...opts,force:true});
  if(onData)onData(fresh,false);
  return fresh;
}

export function broadcastMeUpdate(user: Me): void {
  setCached("/api/auth", user);
  if (typeof window !== "undefined") {
    try {
      window.dispatchEvent(new CustomEvent<Me>(ME_EVENT, { detail: user }));
    } catch {}
  }
}

export function updateCachedMe(patch: Partial<Me>): Me | null {
  const cur = getCachedMe();
  if (!cur) return null;
  const next: Me = { ...cur, ...patch };
  broadcastMeUpdate(next);
  return next;
}

export function subscribeMe(listener: (user: Me) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (e: Event) => {
    const detail = (e as CustomEvent<Me>).detail;
    if (detail) listener(detail);
  };
  window.addEventListener(ME_EVENT, handler);
  return () => window.removeEventListener(ME_EVENT, handler);
}

export function getCachedMe(): Me | null {
  return getCached<Me>("/api/auth", 15 * 60 * 1000);
}

/** Strict verification shares the same GET with concurrent profile/wallet refreshes. */
export async function verifyMe():Promise<Me>{
  const key="__me_fetch__",revision=meRevision,generation=cacheGeneration;
  let req=inFlight.get(key) as Promise<Me>|undefined;
  if(req&&inflightRevisions.get(key)!==revision){
    try{await req;}catch{}
    if(generation!==cacheGeneration)throw new Error("تم تغيير الجلسة");
    return verifyMe();
  }
  if(!req){
    req=api<{user?:Me|null}>("/api/auth").then(response=>{
      const user=response.user;
      if(!user)throw new Error("تعذر التحقق من الجلسة");
      if(revision===meRevision&&inFlight.get(key)===req)broadcastMeUpdate(user);
      return user;
    }).finally(()=>{
      if(inFlight.get(key)===req){inFlight.delete(key);inflightRevisions.delete(key);}
    });
    inFlight.set(key,req);inflightRevisions.set(key,revision);
  }
  const user=await req;
  if(generation!==cacheGeneration)throw new Error("تم تغيير الجلسة");
  if(revision!==meRevision)return verifyMe();
  return user;
}
export async function fetchMe(force=false):Promise<Me|null>{
  const entry=memCache.get("/api/auth");
  if(!force&&entry&&Date.now()-entry.ts<8000)return entry.data as Me;
  return verifyMe().catch(()=>null);
}

export function formatSeatsCount(n: number, withAvailable = false): string {
  if (n <= 0) return "لا يوجد متاح";
  if (n === 1) return withAvailable ? "مقعد متاح" : "1 مقعد";
  if (n >= 2 && n <= 10) return withAvailable ? `${n} مقاعد متاحة` : `${n} مقاعد`;
  return withAvailable ? `${n} مقعد متاح` : `${n} مقعد`;
}

export function fmtDate(v: string | null | undefined) {
  if (!v) return "—";
  const d = new Date(v); if (isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("ar-YE", { year: "numeric", month: "short", day: "numeric" });
}
export function fmtDateTime(v: string | null | undefined) {
  if (!v) return "—";
  const d = new Date(v); if (isNaN(d.getTime())) return "—";
  return d.toLocaleString("ar-YE", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
export function daysLeft(end: string) { return Math.ceil((new Date(end).getTime() - Date.now()) / 86400000); }
export function money(n: number) { return (n || 0).toLocaleString("ar-YE") + " ر.ي"; }
/**
 * تنظيف رقم الهاتف لواتساب — دولي بالكامل بدون دولة افتراضية:
 * يزيل المسافات والشرطات وعلامة (+) والأصفار الدولية (00) من البداية فقط.
 */
export function cleanPhoneForWhatsApp(phone: string): string {
  let p = String(phone || "").replace(/\D/g, "");
  if (p.startsWith("00")) p = p.slice(2);
  return p;
}

/**
 * رابط واتساب المباشر — يفتح التطبيق مباشرة دون صفحة وسيطة:
 * whatsapp://send?phone=<رقم منظف>&text=<نص مشفر>
 * يُستخدم مع window.location.href في الأزرار.
 */
export function waLink(phone: string, message: string) {
  const p = cleanPhoneForWhatsApp(phone);
  return `whatsapp://send?phone=${p}&text=${encodeURIComponent(safeCustomerMessage(message || ""))}`;
}

/** فتح واتساب مباشرة في التطبيق (للأزرار — يتجنب target=_blank). */
export function openWhatsApp(phone: string, message: string): void {
  if (typeof window !== "undefined") {
    window.location.href = waLink(phone, message);
  }
}

/** Compress an image file to a JPEG data URL (max 1100px) to keep receipts light. */
export function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const max = 1100; const scale = Math.min(1, max / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale); canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext("2d"); if (!ctx) return resolve(String(reader.result));
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", 0.78));
      };
      img.onerror = () => resolve(String(reader.result));
      img.src = String(reader.result);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/** Center-crop and compress a user avatar image (256x256 JPEG) for fast DB storage and instant rendering. */
export function avatarFileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const size = 256;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        if (!ctx) return resolve(String(reader.result));
        const side = Math.min(img.width, img.height);
        const sx = Math.floor((img.width - side) / 2);
        const sy = Math.floor((img.height - side) / 2);
        ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
        let out = canvas.toDataURL("image/jpeg", 0.82);
        if (out.length > 180_000) {
          out = canvas.toDataURL("image/jpeg", 0.65);
        }
        resolve(out);
      };
      img.onerror = () => reject(new Error("تعذر قراءة ملف الصورة"));
      img.src = String(reader.result);
    };
    reader.onerror = () => reject(new Error("تعذر تحميل الصورة"));
    reader.readAsDataURL(file);
  });
}

const cardSending=new Set<number>();
/** Sends via the existing manual WhatsApp flow. No automatic external messages. */
export async function openSubscriptionWhatsApp(rentalId:number,phone:string,fallback:string,renewal=false,strictValidity=false):Promise<void>{
  if(!Number.isSafeInteger(rentalId)||rentalId<=0){openWhatsApp(phone,fallback);return}
  if(cardSending.has(rentalId))return;cardSending.add(rentalId);
  try{
    try{
      const r=await fetch("/api/smart-card",{method:"POST",headers:{"content-type":"application/json"},cache:"no-store",body:JSON.stringify({rentalId,renewal})});
      const d=await r.json().catch(()=>null);
      if(r.ok&&d?.ok&&d.message&&d.phone){openWhatsApp(d.phone,d.message);return}
      if(d?.enabled===false){openWhatsApp(phone,fallback);return}
      if(d?.reauthCard){
        if(await askCardNotice({title:"تسجيل الدخول مطلوب",message:"سجّل خروج ودخول بكلمة مرورك مرة واحدة لتفعيل البطاقة. يمكنك إرسال الرسالة النصية السابقة الآن.",actionLabel:"إرسال الرسالة النصية"}))openWhatsApp(phone,fallback);
        return;
      }
      if([400,401,403,404,409,410,422].includes(r.status)){
        await askCardNotice({title:strictValidity?"تعذر إرسال التجديد":"تعذر إصدار البطاقة",message:d?.error||"حدّث القائمة وتحقق من الاشتراك قبل المحاولة مجدداً."});
        return;
      }
    }catch{}
    if(await askCardNotice({title:"تعذر تجهيز رابط البطاقة",message:"هل تريد فتح رسالة واتساب النصية السابقة بدلاً من الرابط؟",actionLabel:"إرسال الرسالة النصية"}))openWhatsApp(phone,fallback);
  }finally{cardSending.delete(rentalId)}
}
