/** Read-only inventory view derived from the existing account API. It never reserves stock. */
type Profile = { isOccupied?: boolean; status?: string | null; currentRentalId?: number | null; rental?: unknown };
type InventoryAccount = {
  id: number; platformId: number; platformName?: string | null; platformColor?: string | null; platformImage?: string | null;
  type?: string; deliveryKind?: string; status?: string; isDeleted?: boolean;
  expiryDate?: Date | string | null; maxUses?: number | null; usedCount?: number | null;
  profiles?: Profile[]; totalProfiles?: number; freeProfiles?: number; currentRentals?: unknown[];
  hasLicenseKey?: boolean; inviteLink?: string | null;
};
type InventoryPlatform = { id: number; name?: string; color?: string | null; imageUrl?: string | null; deliveryMode?: string | null };
export type AccountInventory = {
  available: number; reserved: number; used: number; blocked: number; unlimited: boolean;
  kind: "FULL" | "PROFILE" | "INVITE_LINK" | "LICENSE_KEY";
  state: "available" | "partial" | "full" | "blocked";
  capacity: number;
};
const whole = (v: number | null | undefined) => Number.isFinite(v) ? Math.max(0, Math.floor(Number(v))) : 0;
export function accountInventory(a: InventoryAccount, now = Date.now()): AccountInventory {
  const kind = a.deliveryKind === "INVITE_LINK" || a.deliveryKind === "LICENSE_KEY" ? a.deliveryKind : a.type === "PROFILE" ? "PROFILE" : "FULL";
  const expires = a.expiryDate ? new Date(a.expiryDate).getTime() : null;
  const unavailable = Boolean(a.isDeleted || a.status === "NEEDS_PASSWORD_CHANGE" || (expires !== null && (!Number.isFinite(expires) || expires <= now)));
  if (kind === "INVITE_LINK" || kind === "LICENSE_KEY") {
    const unlimitedSource = a.maxUses == null;
    const used = whole(a.usedCount);
    const capacity = unlimitedSource ? 0 : whole(a.maxUses);
    const free = unlimitedSource ? 0 : Math.max(0, capacity - used);
    const blockedSource = unavailable || a.status !== "AVAILABLE" || (kind === "LICENSE_KEY" && a.hasLicenseKey === false) || (kind === "INVITE_LINK" && !a.inviteLink);
    const exhausted = !unlimitedSource && !free;
    return { kind, capacity, used, reserved: 0, available: blockedSource ? 0 : free,
      blocked: blockedSource ? free : 0, unlimited: !blockedSource && unlimitedSource,
      state: unavailable ? "blocked" : exhausted ? "full" : blockedSource ? "blocked" : used ? "partial" : "available" };
  }
  if (kind === "PROFILE") {
    // Use actual rows, not maxProfiles (the configured maximum is not stock).
    const actual = a.profiles;
    const capacity = actual ? actual.length : whole(a.totalProfiles);
    const free = actual ? actual.filter(p => !p.isOccupied && !p.currentRentalId && !p.rental && p.status === "AVAILABLE").length : Math.min(capacity, whole(a.freeProfiles));
    const reserved = capacity - free;
    return { kind, capacity, reserved, used: 0, unlimited: false, available: unavailable ? 0 : free,
      blocked: unavailable ? free : 0,
      state: unavailable || !capacity ? "blocked" : free === 0 ? "full" : reserved ? "partial" : "available" };
  }
  const reserved = a.status === "RENTED" || Boolean(a.currentRentals?.length) ? 1 : 0;
  const available = !unavailable && !reserved && a.status === "AVAILABLE" ? 1 : 0;
  return { kind, capacity: 1, reserved, used: 0, available, blocked: 1 - reserved - available, unlimited: false,
    state: unavailable ? "blocked" : reserved ? "full" : available ? "available" : "blocked" };
}
export function stockGroups<T extends InventoryAccount>(accounts: T[], platforms: InventoryPlatform[], now = Date.now()) {
  const groups = new Map<number, { id: number; name: string; color?: string | null; image?: string | null; mode?: string | null; accounts: T[] }>();
  for (const p of platforms) groups.set(p.id, { id:p.id, name:p.name || "منصة",color:p.color,image:p.imageUrl,mode:p.deliveryMode,accounts:[] });
  for (const account of accounts) {
    if (account.isDeleted) continue;
    let group = groups.get(account.platformId);
    if (!group) { group = { id:account.platformId,name:account.platformName || "منصة",color:account.platformColor,image:account.platformImage,accounts:[] }; groups.set(account.platformId,group); }
    group.accounts.push(account);
  }
  return [...groups.values()].map(group => {
    const byKind = { FULL: 0, PROFILE: 0, INVITE_LINK: 0, LICENSE_KEY: 0 };
    let available=0, reserved=0, used=0, blocked=0, unlimited=0, fullAccounts=0, blockedAccounts=0;
    for (const a of group.accounts) {
      const x=accountInventory(a,now);
      byKind[x.kind]+=x.available; available+=x.available; reserved+=x.reserved; used+=x.used; blocked+=x.blocked;
      if(x.unlimited)unlimited++; if(x.state==="full")fullAccounts++; if(x.state==="blocked")blockedAccounts++;
    }
    const manual = group.mode==="ON_DEMAND_EMAIL" || group.mode==="LINK_ONLY";
    const warning = manual ? "manual" : unlimited ? "ok" : available===0 ? "empty" : available<=2 ? "low" : "ok";
    return {...group, byKind, available, reserved, used, blocked, unlimited, fullAccounts, blockedAccounts, warning};
  });
}
