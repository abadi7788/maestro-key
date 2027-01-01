import { formatDate, renderTemplate } from "./constants";

export const EXPIRY_REMINDER_DAYS = 3;
export const EXPIRY_REMINDER_WINDOW_MS = EXPIRY_REMINDER_DAYS * 86400000;
export const EXPIRY_REMINDER_TEMPLATE = "مرحباً {{name}} 👋\nتذكير من متجر مايسترو كي 🔑\nاشتراكك في {{platform}} ينتهي بتاريخ {{end_date}} (المتبقي {{days}} يوم).\nيرجى تأكيد رغبتك بالتجديد قبل انتهاء الاشتراك، لتجنب انقطاع الخدمة وحذف بيانات البروفايل وسجل المشاهدة إن وُجد.\nشكراً لثقتك بنا ❤️";

export function expiryReminderEligible(r: { status: string; isLifetime?: boolean | null; deletedAt?: Date | string | null; endDate: Date | string }, now = Date.now()) {
  const remaining = new Date(r.endDate).getTime() - now;
  return r.status === "ACTIVE" && !r.isLifetime && !r.deletedAt && Number.isFinite(remaining) && remaining >= 0 && remaining <= EXPIRY_REMINDER_WINDOW_MS;
}

export function expiryReminderMessage(template: string | null | undefined, name: string, platform: string, endDate: Date | string, now = Date.now()) {
  const days = String(Math.max(0, Math.ceil((new Date(endDate).getTime() - now) / 86400000)));
  return renderTemplate(template?.trim() || EXPIRY_REMINDER_TEMPLATE, { name, platform, end_date: formatDate(endDate), days });
}
