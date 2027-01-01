// This metadata is covered by the existing receipt_evidence_ settings privacy filters.
// Never store credentials or image bytes; retain only a claim token and, until cleanup,
// the same temporary storage reference that was already attached to the payment.
export const RECEIPT_ARCHIVE_ATTEMPT_PREFIX = "receipt_evidence_archive_attempt_";
export type ArchiveAttempt =
  | { state: "sending" | "uncertain" | "retryable"; token: string }
  | { state: "cleanup"; token: string; messageId: number; ref: string }
  | { state: "archived"; token: string; messageId: number };

/** Financially confirmed receipts with retained source images are protected
 * from destructive cleanup until Telegram acknowledgement. */
export function hasUnarchivedConfirmedReceipt(p:{status?:string;receiptImageData?:string|null}) {
 return p.status==="CONFIRMED"&&Boolean(p.receiptImageData&&p.receiptImageData!=="tg://archived");
}

export function parseArchiveAttempt(value?: string | null): ArchiveAttempt | null {
  if (!value) return null;
  try {
    const x = JSON.parse(value);
    if (typeof x.token !== "string" || !x.token) return { state: "uncertain", token: "invalid" };
    if (["sending", "uncertain", "retryable"].includes(x.state)) return { state: x.state, token: x.token };
    if (Number.isSafeInteger(x.messageId) && x.messageId > 0) {
      if (x.state === "cleanup" && typeof x.ref === "string" && x.ref.startsWith("sb://"))
        return { state: "cleanup", token: x.token, messageId: x.messageId, ref: x.ref };
      if (x.state === "archived") return { state: "archived", token: x.token, messageId: x.messageId };
    }
  } catch {}
  return { state: "uncertain", token: "invalid" }; // malformed/legacy state must never authorize another send
}

export function canClaimArchiveAttempt(state: ArchiveAttempt | null): boolean {
  return !state || state.state === "retryable";
}

export type TelegramSend = { kind: "confirmed"; messageId: number } | { kind: "retryable" | "uncertain" };

/** A transport timeout, malformed result or gateway/server error may have delivered the image. */
export function classifyTelegramPhotoResponse(httpStatus: number, response: unknown): TelegramSend {
  const body = response as { ok?: unknown; result?: { message_id?: unknown }; error_code?: unknown } | null;
  if (httpStatus >= 200 && httpStatus < 300 && body?.ok === true &&
      Number.isSafeInteger(body.result?.message_id) && Number(body.result?.message_id) > 0) {
    return { kind: "confirmed", messageId: Number(body.result?.message_id) };
  }
  // Only Telegram's explicit, matching 4xx rejection can safely be retried.
  if (httpStatus >= 400 && httpStatus < 500 && body?.ok === false && body.error_code === httpStatus) {
    return { kind: "retryable" };
  }
  return { kind: "uncertain" };
}

export async function runReceiptArchiveAttempt(ports: {
  claim: () => Promise<boolean>;
  deliver: () => Promise<TelegramSend>;
  finish: (result: TelegramSend) => Promise<boolean>;
  cleanup: () => Promise<void>;
}): Promise<{ archived: boolean; skipped?: boolean; uncertain?: boolean }> {
  // Claim is durable and primary-verified. Nothing may contact Telegram before it.
  if (!await ports.claim()) return { archived: false, skipped: true };
  let result: TelegramSend;
  try { result = await ports.deliver(); } catch { result = { kind: "uncertain" }; }
  // After an uncertain/crashed send, keep the claim, so another worker cannot resend.
  if (!await ports.finish(result)) return { archived: false, uncertain: true };
  if (result.kind !== "confirmed") return { archived: false, uncertain: result.kind === "uncertain" };
  // The confirmed result and payment marker have already been persisted and checked.
  try { await ports.cleanup(); } catch { /* existing daily retry may clean up later */ }
  return { archived: true };
}
