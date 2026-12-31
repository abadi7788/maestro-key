import { createProof, proofCookie } from "@/lib/smart-card-proof";
import crypto from "crypto";
import { db } from "@/db";
import { users, emailCodes, settings } from "@/db/schema";
import { and, desc, eq, ilike } from "drizzle-orm";
import bcrypt from "bcryptjs";
import { Resend } from "resend";
import { decryptText, signSession } from "@/lib/crypto";
import { getCurrentUser, audit } from "@/lib/auth";
import { ensureSeeded } from "@/lib/seed";
import { notifyAdmin } from "@/lib/notify";
import { isAdminRole } from "@/lib/roles";
import { sendAdminTelegramMessage } from "@/lib/telegram";

const ADMIN_EMAIL = "almaystrwbady@gmail.com";

function sessionResponse(user: { id: number; username: string; displayName: string; role: string }, passwordHash?:string) {
  const token = signSession({ userId: user.id, role: user.role, username: user.username });
  const headers=new Headers({"content-type":"application/json","Set-Cookie":`maestro_session=${token}; Path=/; HttpOnly; Max-Age=${12*3600}; SameSite=Lax`});
  // Add a separate proof cookie for the new card only, after a real password login.
  // The original login/session signature and credentials remain untouched.
  if(passwordHash){const proof=createProof(process.env.SMART_CARD_ADMIN_KEY,token,user.id,passwordHash);if(proof)headers.append("Set-Cookie",proofCookie(proof))}
  else headers.append("Set-Cookie",proofCookie(null));
  return new Response(JSON.stringify({user}),{headers});
}

// Option B: بيانات بريد الجيميل مثبتة داخل الكود حتى لا تُفقد عند تحديث .env
const FALLBACK_SMTP = {
  host: "smtp.gmail.com",
  port: 587,
  user: "almaystrwbady@gmail.com",
  pass: "xoowksnlfvinyful",
  from: "almaystrwbady@gmail.com",
};

/**
 * إرسال كود الدخول (OTP).
 * الأولوية: Resend (الإنتاج — لا يُحظر مثل Gmail) ثم SMTP/Gmail (التطوير المحلي).
 */
async function sendLoginCode(email: string, code: string) {
  const body = `كود الدخول الخاص بك هو: ${code}\nصالح لمدة 10 دقائق.\nمتجر مايسترو كي — Maestro Key`;

  // 1) Resend — الطريقة الأساسية في الإنتاج (Vercel)
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (apiKey) {
    try {
      const resend = new Resend(apiKey);
      const from = process.env.RESEND_FROM || "Maestro Key <onboarding@resend.dev>";
      const { error } = await resend.emails.send({
        from,
        to: email,
        subject: "كود دخول مايسترو كي 🔑",
        text: body,
      });
      if (!error) return true;
      console.error("Resend send error (falling back to SMTP):", error);
    } catch (e: any) {
      console.error("Resend exception (falling back to SMTP):", e?.message || e);
    }
  }

  // 2) SMTP/Gmail — احتياطي لبيئة التطوير أو عند فشل Resend
  try {
    const rows = await db.select().from(settings);
    const map: Record<string, string> = {};
    rows.forEach((r) => { map[r.key] = r.value; });
    const host = process.env.SMTP_HOST || map.smtp_host || FALLBACK_SMTP.host;
    const user = process.env.SMTP_USER || map.smtp_user || FALLBACK_SMTP.user;
    const pass = process.env.SMTP_PASS || (map.smtp_pass ? decryptText(map.smtp_pass) : "") || FALLBACK_SMTP.pass;
    if (host && user && pass) {
      const nodemailer = await import("nodemailer");
      const transporter = nodemailer.createTransport({
        host,
        port: Number(process.env.SMTP_PORT || map.smtp_port || FALLBACK_SMTP.port),
        secure: (process.env.SMTP_SECURE || map.smtp_secure) === "true",
        auth: { user, pass },
      });
      await transporter.sendMail({
        from: process.env.SMTP_FROM || map.smtp_from || FALLBACK_SMTP.from || user,
        to: email,
        subject: "كود دخول مايسترو كي",
        text: body,
      });
      return true;
    }
  } catch (smtpErr: any) {
    console.error("SMTP fallback failed:", smtpErr?.message || smtpErr);
  }

  // 3) تيليجرام الإداري الخاص (اختياري عبر TELEGRAM_ADMIN_CHAT_ID)
  if (process.env.TELEGRAM_ADMIN_CHAT_ID) {
    const tgSent = await sendAdminTelegramMessage(`🔐 ${body}`);
    if (tgSent) return true;
  }

  return false;
}

export const dynamic = "force-dynamic";

export async function GET() {
  await ensureSeeded();
  const user = await getCurrentUser();
  if (!user) {
    return Response.json(
      { user: null },
      { status: 401, headers: { "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0" } }
    );
  }
  const { walletBalances } = await import("@/db/schema");
  const [w] = await db.select().from(walletBalances).where(eq(walletBalances.userId, user.id)).limit(1);
  return Response.json(
    {
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        permissions: user.permissions,
        avatarUrl: user.avatarUrl || null,
        walletBalance: w ? w.balance : Number(user.walletBalance || 0),
        allowBankSale: user.allowBankSale !== false,
        allowWalletSale: user.allowWalletSale !== false,
        allowCreditSale: user.allowCreditSale === true,
      },
    },
    {
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
        Pragma: "no-cache",
      },
    }
  );
}


export async function POST(req: Request) {
  await ensureSeeded();
  const body = await req.json().catch(() => ({}));
  if (body.action === "logout") {
    const headers=new Headers({"content-type":"application/json","Set-Cookie":"maestro_session=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax"});
    headers.append("Set-Cookie",proofCookie(null));
    return new Response(JSON.stringify({ok:true}),{headers});
  }

  const email = String(body.email || "").trim().toLowerCase();
  if (body.action === "send-code") {
    if (email !== ADMIN_EMAIL) return Response.json({ error: "هذا البريد غير مصرح له بدخول الإدارة" }, { status: 403 });
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const codeHash = crypto.createHash("sha256").update(code).digest("hex");
    await db.insert(emailCodes).values({ email, codeHash, expiresAt: new Date(Date.now() + 10 * 60 * 1000) });
    const sent = await sendLoginCode(email, code).catch((e: any) => { console.error("sendLoginCode failed:", e?.message || e); return false; });
    if (!sent) return Response.json({ error: "تعذر إرسال الكود إلى البريد. تأكد من إعداد RESEND_API_KEY ثم أعد المحاولة." }, { status: 503 });
    return Response.json({ ok: true, message: "تم إرسال الكود إلى بريدك" });
  }
  if (body.action === "set-password") {
    if (email !== ADMIN_EMAIL) return Response.json({ error: "هذا البريد غير مصرح له" }, { status: 403 });
    const code = String(body.code || "").trim();
    const newPassword = String(body.password || "");
    if (newPassword.length < 6) return Response.json({ error: "كلمة المرور 6 أحرف على الأقل" }, { status: 400 });
    const codeHash = crypto.createHash("sha256").update(code).digest("hex");
    const [row] = await db.select().from(emailCodes).where(and(eq(emailCodes.email, email), eq(emailCodes.codeHash, codeHash), eq(emailCodes.used, false))).orderBy(desc(emailCodes.id)).limit(1);
    if (!row || new Date(row.expiresAt) < new Date()) return Response.json({ error: "الكود غير صحيح أو منتهي" }, { status: 401 });
    await db.update(emailCodes).set({ used: true }).where(eq(emailCodes.id, row.id));
    const [byEmail] = await db.select().from(users).where(ilike(users.email, email)).limit(1);
    let adminUser: typeof byEmail | undefined = byEmail;
    if (!adminUser) {
      const allUsers = await db.select().from(users);
      adminUser = allUsers.find((u) => isAdminRole(u.role));
    }
    if (!adminUser) return Response.json({ error: "لا يوجد حساب مدير" }, { status: 404 });
    await db.update(users).set({
      email,
      isActive: true,
      passwordHash: await bcrypt.hash(newPassword, 10),
      failedAttempts: 0,
      lockedUntil: null,
      lastLoginAt: new Date(),
    }).where(eq(users.id, adminUser.id));
    await audit(adminUser, "PASSWORD_SET", "users", adminUser.id, "تعيين كلمة مرور المدير بعد كود البريد");
    return sessionResponse({ id: adminUser.id, username: adminUser.username, displayName: adminUser.displayName, role: adminUser.role });
  }

  if (body.action === "change-password") {
    const user = await getCurrentUser();
    if (!user) return Response.json({ error: "غير مصرح — سجل الدخول أولاً" }, { status: 401 });
    const oldPassword = String(body.oldPassword || body.currentPassword || "");
    const newPassword = String(body.newPassword || "");
    if (!oldPassword || newPassword.length < 6) {
      return Response.json({ error: "كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل" }, { status: 400 });
    }
    const match = await bcrypt.compare(oldPassword, user.passwordHash);
    if (!match) return Response.json({ error: "كلمة المرور الحالية غير صحيحة" }, { status: 401 });

    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "Unknown IP";
    const newHash = await bcrypt.hash(newPassword, 10);
    await db.update(users).set({ passwordHash: newHash }).where(eq(users.id, user.id));

    const logDetails = `قام المستخدم [${user.displayName || user.username}] بتغيير كلمة المرور الخاصة به (IP: ${ip})`;
    await audit(user, "USER_PASSWORD_CHANGED", "users", user.id, logDetails);
    await notifyAdmin({
      title: "تغيير كلمة مرور مستخدم",
      body: logDetails,
      kind: "SECURITY",
      href: "/audit",
    });
    return Response.json({ ok: true, message: "تم تغيير كلمة المرور بنجاح" });
  }

  if (body.action === "update-profile") {
    const user = await getCurrentUser();
    if (!user) return Response.json({ error: "غير مصرح — سجل الدخول أولاً" }, { status: 401 });

    const nextDisplayName = String(body.displayName ?? user.displayName ?? "").trim();
    if (nextDisplayName.length < 2 || nextDisplayName.length > 120) {
      return Response.json({ error: "الاسم المعروض يجب أن يكون بين حرفين و120 حرفاً" }, { status: 400 });
    }

    let nextAvatarUrl: string | null | undefined = undefined;
    if (Object.prototype.hasOwnProperty.call(body, "avatarUrl")) {
      if (body.avatarUrl === null || body.avatarUrl === "") {
        nextAvatarUrl = null;
      } else if (typeof body.avatarUrl === "string") {
        const trimmedAvatar = body.avatarUrl.trim();
        const isSafeImageDataUrl = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmedAvatar);
        if (!isSafeImageDataUrl) {
          return Response.json({ error: "صيغة الصورة غير مدعومة — يرجى رفع صورة JPG أو PNG أو WebP" }, { status: 400 });
        }
        if (trimmedAvatar.length > 350_000) {
          return Response.json({ error: "حجم الصورة كبير جداً بعد الضغط — يرجى اختيار صورة أصغر" }, { status: 400 });
        }
        nextAvatarUrl = trimmedAvatar;
      } else {
        return Response.json({ error: "قيمة الصورة الشخصية غير صالحة" }, { status: 400 });
      }
    }

    const updateValues: { displayName: string; avatarUrl?: string | null } = {
      displayName: nextDisplayName,
    };
    if (nextAvatarUrl !== undefined) {
      updateValues.avatarUrl = nextAvatarUrl;
    }

    await db.update(users).set(updateValues).where(eq(users.id, user.id));

    const { walletBalances } = await import("@/db/schema");
    const [w] = await db.select().from(walletBalances).where(eq(walletBalances.userId, user.id)).limit(1);
    const resolvedAvatar = nextAvatarUrl !== undefined ? nextAvatarUrl : (user.avatarUrl || null);

    await audit(
      user,
      "PROFILE_UPDATED",
      "users",
      user.id,
      `تحديث الملف الشخصي (${nextDisplayName}${nextAvatarUrl !== undefined ? " + تحديث الصورة الشخصية" : ""})`
    );

    return Response.json(
      {
        ok: true,
        message: "تم تحديث الملف الشخصي بنجاح",
        user: {
          id: user.id,
          username: user.username,
          displayName: nextDisplayName,
          role: user.role,
          permissions: user.permissions,
          avatarUrl: resolvedAvatar,
          walletBalance: w ? w.balance : Number(user.walletBalance || 0),
          allowBankSale: user.allowBankSale !== false,
          allowWalletSale: user.allowWalletSale !== false,
          allowCreditSale: user.allowCreditSale === true,
        },
      },
      { headers: { "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0" } }
    );
  }

  const username = String(body.username || body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  if (!username || !password) return Response.json({ error: "أدخل بيانات الدخول كاملة" }, { status: 400 });

  let [user] = username.includes("@")
    ? await db.select().from(users).where(ilike(users.email, username)).limit(1)
    : await db.select().from(users).where(ilike(users.username, username)).limit(1);

  if (!user && username === ADMIN_EMAIL) {
    const allUsers = await db.select().from(users);
    user = allUsers.find((u) => isAdminRole(u.role))!;
  }

  if (!user || !user.isActive) return Response.json({ error: "اسم المستخدم أو كلمة المرور غير صحيحة" }, { status: 401 });

  if (user.lockedUntil && new Date(user.lockedUntil) > new Date()) {
    return Response.json({ error: "الحساب مقفل مؤقتاً بسبب محاولات دخول فاشلة. حاول بعد قليل أو استخدم كود البريد لإعادة التعيين." }, { status: 423 });
  }
  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) {
    const attempts = user.failedAttempts + 1;
    await db.update(users).set({ failedAttempts: attempts, lockedUntil: attempts >= 5 ? new Date(Date.now() + 15 * 60000) : null }).where(eq(users.id, user.id));
    await audit(user, "LOGIN_FAILED", "users", user.id, `محاولة دخول فاشلة رقم ${attempts}`);
    return Response.json({ error: "اسم المستخدم أو كلمة المرور غير صحيحة" }, { status: 401 });
  }
  await db.update(users).set({
    ...(username === ADMIN_EMAIL && !user.email ? { email: ADMIN_EMAIL } : {}),
    failedAttempts: 0,
    lockedUntil: null,
    lastLoginAt: new Date(),
  }).where(eq(users.id, user.id));
  await audit(user, "LOGIN", "users", user.id, "تسجيل دخول ناجح");
  return sessionResponse({ id: user.id, username: user.username, displayName: user.displayName, role: user.role },user.passwordHash);
}
