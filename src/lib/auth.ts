import { cookies } from "next/headers";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import { db } from "@/db";
import { users, auditLogs } from "@/db/schema";
import { eq } from "drizzle-orm";
import { decryptText, verifySession } from "./crypto";
import { isAdminRole } from "./roles";

export type CurrentUser = typeof users.$inferSelect;

export async function getCurrentUser(): Promise<CurrentUser | null> {
  const store = await cookies();
  const token = store.get("maestro_session")?.value;
  const session = verifySession(token);
  if (!session) return null;
  const [user] = await db.select().from(users).where(eq(users.id, session.userId)).limit(1);
  if (!user || !user.isActive) return null;
  return user;
}

export async function requireUser() {
  const user = await getCurrentUser();
  if (!user) throw new Response(JSON.stringify({ error: "غير مصرح — سجل الدخول أولاً" }), { status: 401, headers: { "content-type": "application/json" } });
  return user;
}

export async function requireAdmin() {
  const user = await requireUser();
  // فحص موحّد غير حساس لحالة الأحرف (ADMIN/admin) — أي دور غير مدير يُرفض
  if (!isAdminRole(user.role)) throw new Response(JSON.stringify({ error: "هذه الصلاحية للمدير فقط" }), { status: 403, headers: { "content-type": "application/json" } });
  return user;
}

export async function audit(user: { id?: number | null; username?: string | null } | null, action: string, entityType?: string, entityId?: number | null, details?: string) {
  try {
    await db.insert(auditLogs).values({
      userId: user?.id ?? null, username: user?.username ?? null, action, entityType: entityType ?? null, entityId: entityId ?? null, details: details ?? null,
    });
  } catch { /* audit must never break main flow */ }
}

export function jsonError(message: string, status = 400) {
  return Response.json({ error: message }, { status });
}

/**
 * التحقق من كلمة مرور المدير الحالي للحذف النهائي.
 * يتحقق فعلياً من `passwordHash` المخزنة لحساب المدير المسجل للدخول حالياً،
 * ويدعم: bcrypt ($2a$/$2b$/$2y$) + نص صريح قديم + قيمة مشفرة بـ encryptText (v1:).
 * لا يرمي استثناءً أبداً — يعيد false عند أي خطأ حتى لا يتحول الفشل إلى 500.
 */
export async function verifyAdminPassword(
  user: { passwordHash?: string | null } | null | undefined,
  candidate: unknown
): Promise<boolean> {
  const plain = String(candidate ?? "").trim();
  if (!plain || !user?.passwordHash) return false;
  const stored = String(user.passwordHash).trim();
  if (!stored) return false;

  // 1) bcrypt — الطريقة القياسية الحالية
  if (/^\$2[aby]\$/.test(stored)) {
    try {
      return await bcrypt.compare(plain, stored);
    } catch {
      return false;
    }
  }

  // 2) قيمة مشفرة بـ encryptText (v1:...) — فك التشفير ثم مقارنة
  if (stored.startsWith("v1:")) {
    try {
      const decrypted = decryptText(stored);
      if (!decrypted) return false;
      return timingSafeEqualStr(decrypted, plain);
    } catch {
      return false;
    }
  }

  // 3) نص صريح قديم (حسابات قديمة قبل bcrypt) — مقارنة آمنة زمنياً
  return timingSafeEqualStr(stored, plain);
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}
