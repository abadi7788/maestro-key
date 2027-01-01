/** Pure policy/operation helpers; no database/network calls on import. */
export const READ_EXPIRY_MS = 60_000;
export const PAGE_MAINTENANCE_MS = 30 * 60_000;
export const RECENT_PROFILE_CLAIM_MS = 30 * 60_000;

/** Probe before writing; avoids triggering HA replication for the empty case. */
export async function refreshDueExpiry<T extends { accountId: number | null }>(
  probe: () => Promise<boolean>, mark: () => Promise<T[]>, refreshAccount: (id: number) => Promise<unknown>,
) {
  if (!(await probe())) return 0;
  const ended = await mark();
  const ids = [...new Set(ended.map(r=>r.accountId).filter((id): id is number => typeof id==="number" && id>0))];
  await Promise.all(ids.map(refreshAccount));
  return ended.length;
}

/** Coalesce simultaneous warm GETs; retry on a later request after failure.
 * Null denotes a successfully throttled check, not skipped sale validation. */
export function createExpiryReadGate<T extends { success: boolean }>(
  read: (nowMs: number) => Promise<T>, intervalMs = READ_EXPIRY_MS,
) {
  let lastSuccess: number | null = null;
  let pending: Promise<T> | null = null;
  return (nowMs: number): Promise<T | null> => {
    if (pending) return pending;
    if (lastSuccess !== null && nowMs - lastSuccess < intervalMs) return Promise.resolve(null);
    pending = Promise.resolve().then(()=>read(nowMs)).then(result=>{
      if(result.success)lastSuccess=nowMs;
      return result;
    }).finally(()=>{pending=null;});
    return pending;
  };
}
