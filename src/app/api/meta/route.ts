import { db } from "@/db";
import { platforms, paymentMethods, accounts, profiles } from "@/db/schema";
import { and, asc, eq } from "drizzle-orm";
import { requireUser } from "@/lib/auth";
import { isAdminRole } from "@/lib/roles";
import { ensureSeeded } from "@/lib/seed";
import { ALLOWED_DURATIONS } from "@/lib/constants";

export const dynamic = "force-dynamic";

export type SafeInventoryAccountOption = {
  id: number;
  slots: number;
  expiryDate: string | null;
  remainingDays: number | null;
  salePrice: number | null;
  deliveryKind: string;
  /** الإيميل يظهر للمدير فقط لاختيار البروفايل يدوياً — لا كلمات مرور أبداً هنا */
  email?: string | null;
};

export type AvailableProfileOption = {
  profileId: number;
  accountId: number;
  platformId: number;
  profileNo: number;
  profileName: string | null;
  /** الإيميل يظهر للمدير فقط — الموظف يرى رقم الحساب بدلاً منه */
  accountEmail: string | null;
  accountLabel: string;
};

/** Platforms + banks + durations + availability COUNTS & remaining days only (safe for employees: no passwords; emails for admin manual selection only). */
export async function GET() {
  try {
    await ensureSeeded();
    const user = await requireUser();
    const isAdmin = isAdminRole(user.role);

    const [plats, banks, accs, availProfs, availProfileRows] = await Promise.all([
      db.select().from(platforms).where(eq(platforms.isActive, true)).orderBy(platforms.id),
      db.select().from(paymentMethods).where(eq(paymentMethods.isActive, true)).orderBy(paymentMethods.id),
      db
        .select({
          id: accounts.id,
          platformId: accounts.platformId,
          type: accounts.type,
          deliveryKind: accounts.deliveryKind,
          status: accounts.status,
          expiryDate: accounts.expiryDate,
          maxUses: accounts.maxUses,
          usedCount: accounts.usedCount,
          salePrice: accounts.salePrice,
          email: accounts.email,
        })
        .from(accounts)
        .where(eq(accounts.isDeleted, false))
        .orderBy(asc(accounts.expiryDate), asc(accounts.id)),
      db.select({ accountId: profiles.accountId }).from(profiles).where(eq(profiles.status, "AVAILABLE")),
      db
        .select({
          profileId: profiles.id,
          accountId: profiles.accountId,
          profileNo: profiles.profileNo,
          profileName: profiles.profileName,
          platformId: accounts.platformId,
          accountEmail: accounts.email,
          accountStatus: accounts.status,
          accountExpiry: accounts.expiryDate,
          accountDeleted: accounts.isDeleted,
        })
        .from(profiles)
        .innerJoin(accounts, eq(profiles.accountId, accounts.id))
        .where(and(eq(profiles.status, "AVAILABLE"), eq(profiles.isOccupied, false)))
        .orderBy(asc(accounts.platformId), asc(accounts.id), asc(profiles.profileNo)),
    ]);

    const availCountByAcc = new Map<number, number>();
    for (const p of availProfs) {
      availCountByAcc.set(p.accountId, (availCountByAcc.get(p.accountId) || 0) + 1);
    }

    type Slots = {
      slots: number;
      accounts: number;
      nextRemainingDays: number | null;
      nextExpiryDate: string | null;
      maxRemainingDays: number | null;
    };
    const availability: Record<number, { slots: number; accounts: number }> = {};
    const availabilityByType: Record<number, { FULL: Slots; PROFILE: Slots }> = {};
    const availableAccountsByType: Record<
      number,
      { FULL: SafeInventoryAccountOption[]; PROFILE: SafeInventoryAccountOption[] }
    > = {};
    const priceByType: Record<number, { FULL: number | null; PROFILE: number | null }> = {};
    const now = new Date();
    const nowMs = now.getTime();

    const ensure = (pid: number, type: "FULL" | "PROFILE") => {
      if (!availabilityByType[pid]) {
        availabilityByType[pid] = {
          FULL: { slots: 0, accounts: 0, nextRemainingDays: null, nextExpiryDate: null, maxRemainingDays: null },
          PROFILE: { slots: 0, accounts: 0, nextRemainingDays: null, nextExpiryDate: null, maxRemainingDays: null },
        };
      }
      if (!availableAccountsByType[pid]) {
        availableAccountsByType[pid] = { FULL: [], PROFILE: [] };
      }
      return availabilityByType[pid][type];
    };

    for (const acc of accs) {
      if (acc.status === "NEEDS_PASSWORD_CHANGE") continue;
      if (acc.expiryDate && new Date(acc.expiryDate).getTime() <= nowMs) continue;
      if (acc.maxUses != null && (acc.usedCount ?? 0) >= acc.maxUses) continue;

      const slots =
        acc.type === "FULL"
          ? acc.status === "AVAILABLE"
            ? 1
            : 0
          : availCountByAcc.get(acc.id) || 0;

      if (slots > 0) {
        const key: "FULL" | "PROFILE" = acc.type === "FULL" ? "FULL" : "PROFILE";
        const expDate = acc.expiryDate ? new Date(acc.expiryDate) : null;
        const remainingDays = expDate
          ? Math.max(0, Math.ceil((expDate.getTime() - nowMs) / 86400000))
          : null;

        availability[acc.platformId] = availability[acc.platformId] || { slots: 0, accounts: 0 };
        availability[acc.platformId].slots += slots;
        availability[acc.platformId].accounts += 1;

        const bucket = ensure(acc.platformId, key);
        bucket.slots += slots;
        bucket.accounts += 1;
        if (bucket.accounts === 1) {
          bucket.nextRemainingDays = remainingDays;
          bucket.nextExpiryDate = expDate ? expDate.toISOString() : null;
        }
        if (remainingDays !== null) {
          if (bucket.maxRemainingDays === null || remainingDays > bucket.maxRemainingDays) {
            bucket.maxRemainingDays = remainingDays;
          }
        }

        availableAccountsByType[acc.platformId][key].push({
          id: acc.id,
          slots,
          expiryDate: expDate ? expDate.toISOString() : null,
          remainingDays,
          salePrice: acc.salePrice ?? null,
          deliveryKind: acc.deliveryKind || "CREDENTIALS",
          email: isAdmin ? (acc.email ?? null) : null,
        });

        if (!priceByType[acc.platformId]) priceByType[acc.platformId] = { FULL: null, PROFILE: null };
        if (acc.salePrice && !priceByType[acc.platformId][key]) priceByType[acc.platformId][key] = acc.salePrice;
      }
    }

    // قائمة البروفايلات المتاحة يدوياً (فارغة فقط) لاختيار المدير في نموذج البيع/التجديد
    const availableProfilesByType: Record<number, AvailableProfileOption[]> = {};
    const accMetaById = new Map(accs.map((a) => [a.id, a]));
    for (const p of availProfileRows) {
      const acc = accMetaById.get(p.accountId);
      if (!acc) continue;
      if (p.accountDeleted) continue;
      if (acc.status === "NEEDS_PASSWORD_CHANGE") continue;
      if (acc.expiryDate && new Date(acc.expiryDate).getTime() <= nowMs) continue;
      if (acc.maxUses != null && (acc.usedCount ?? 0) >= acc.maxUses) continue;

      const option: AvailableProfileOption = {
        profileId: p.profileId,
        accountId: p.accountId,
        platformId: p.platformId,
        profileNo: p.profileNo,
        profileName: p.profileName,
        accountEmail: isAdmin ? (p.accountEmail ?? null) : null,
        accountLabel: isAdmin ? (p.accountEmail || `حساب #${p.accountId}`) : `حساب #${p.accountId}`,
      };
      if (!availableProfilesByType[p.platformId]) availableProfilesByType[p.platformId] = [];
      availableProfilesByType[p.platformId].push(option);
    }

    return Response.json(
      {
        platforms: plats,
        paymentMethods: banks,
        durations: ALLOWED_DURATIONS,
        availability,
        availabilityByType,
        availableAccountsByType,
        availableProfilesByType,
        priceByType,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (e) {
    if (e instanceof Response) return e;
    console.error("[api/meta] failed:", e instanceof Error ? e.message : e);
    return Response.json({ error: "خطأ في الخادم" }, { status: 500 });
  }
}
