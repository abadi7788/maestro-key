export const ALLOWED_DURATIONS = [
  { days: 30, label: "شهر — 30 يوم", priceHint: 3500 },
  { days: 60, label: "شهران — 60 يوم", priceHint: 6500 },
  { days: 90, label: "3 أشهر — 90 يوم", priceHint: 9000 },
  { days: 180, label: "6 أشهر — 180 يوم", priceHint: 16500 },
  { days: 365, label: "سنة — 365 يوم", priceHint: 30000 },
];

export const ACCOUNT_STATUS: Record<string, string> = {
  AVAILABLE: "متاح للبيع",
  RENTED: "مؤجَّر بالكامل",
  NEEDS_PASSWORD_CHANGE: "بانتظار تغيير كلمة المرور",
};

export const RENTAL_STATUS: Record<string, string> = {
  ACTIVE: "نشط",
  ENDED: "منتهي — بانتظار إجراء المدير",
  CLOSED: "مغلق",
  REJECTED: "ملغي (سند مرفوض)",
};

export const PAYMENT_STATUS: Record<string, string> = {
  PENDING: "بانتظار مراجعة المدير",
  CONFIRMED: "مؤكد",
  REJECTED: "مرفوض",
};

export function addDays(date: Date, days: number) {
  const d = new Date(date); d.setDate(d.getDate() + days); return d;
}

export function formatDate(v: string | Date | null | undefined) {
  if (!v) return "—";
  const d = new Date(v);
  if (isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("ar-YE", { year: "numeric", month: "short", day: "numeric" });
}

export function formatDateTime(v: string | Date | null | undefined) {
  if (!v) return "—";
  const d = new Date(v);
  if (isNaN(d.getTime())) return "—";
  return d.toLocaleString("ar-YE", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function daysLeft(end: string | Date) {
  const ms = new Date(end).getTime() - Date.now();
  return Math.ceil(ms / (1000 * 60 * 60 * 24));
}

/**
 * تنظيف رقم هاتف دولي: يزيل المسافات والشرطات وعلامة (+) والأصفار الدولية (00) في البداية.
 * لا يفرض أي دولة — يقبل أي رقم في العالم.
 */
export function cleanPhone(phone: string): string {
  let p = String(phone || "").replace(/\D/g, "");
  if (p.startsWith("00")) p = p.slice(2);
  return p;
}

/** مرادفات الرقم للمطابقة مع سجلات قديمة مخزنة بـ + أو 00 */
export function phoneVariants(phone: string): string[] {
  const p = cleanPhone(phone);
  if (!p) return [];
  return Array.from(new Set([p, `+${p}`, `00${p}`]));
}

/**
 * تنظيف رقم الهاتف لواتساب — دولي بالكامل بدون أي دولة افتراضية:
 * يزيل المسافات والشرطات وعلامة (+) والأصفار الدولية (00) من البداية فقط.
 * يُبقي الرقم كما أدخله المستخدم مع كود الدولة (مثال: 967777123456 أو 9665xxxxxxxx).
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
  return `whatsapp://send?phone=${p}&text=${encodeURIComponent(message || "")}`;
}

/** فتح واتساب مباشرة في التطبيق (للأزرار — يتجنب target=_blank). */
export function openWhatsApp(phone: string, message: string): void {
  if (typeof window !== "undefined") {
    window.location.href = waLink(phone, message);
  }
}

export function renderTemplate(tpl: string, vars: Record<string, string>) {
  return Object.entries(vars).reduce((acc, [k, v]) => acc.split(`{{${k}}}`).join(v), tpl);
}
