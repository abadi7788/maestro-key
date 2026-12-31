// Pure projection of a *previously authorized* delivery response. No data from finance or admin fields.
export type SmartCardKind = "FULL" | "PROFILE" | "INVITE_LINK" | "LICENSE_KEY" | "CUSTOMER_EMAIL" | "MANUAL";
export type Delivery = {
  accountDeliveryKind?: string; accountType?: string; deliveryMode?: string; deliverySource?: string; manual?: boolean;
  email?: string; password?: string; profileLabel?: string; pin?: string; link?: string; licenseKey?: string; note?: string;
  activatedOnEmail?: string; customerName?: string; platformName?: string;
};
export type RentalForCard = {
  id: number; durationDays: number; isLifetime: boolean; endDate: Date; status: string;
  deletedAt?: Date | null; refundedAt?: Date | null; activationStatus?: string | null;
};
export function cardAllowed(r: RentalForCard, now = Date.now()): boolean {
  return !r.deletedAt && !r.refundedAt && (r.status === "ACTIVE" || (r.isLifetime && r.status === "COMPLETED"))
    && r.activationStatus !== "PENDING" && (r.isLifetime || (Number.isFinite(r.endDate.getTime()) && r.endDate.getTime() > now));
}
export function projectCard(r: RentalForCard, delivery: Delivery, needsCode = false) {
  if (!cardAllowed(r)) throw new Error("الاشتراك غير متاح للمشاركة");
  const customer = delivery.customerName?.trim(), service = delivery.platformName?.trim();
  if (!customer || !service || !Number.isSafeInteger(r.id)) throw new Error("بيانات الاشتراك غير مكتملة");
  let kind: SmartCardKind = "FULL";
  if (delivery.manual || delivery.deliverySource === "MANUAL") kind = "MANUAL";
  else if (delivery.accountDeliveryKind === "INVITE_LINK" || delivery.deliveryMode === "LINK_ONLY" || delivery.accountType === "LINK_ONLY") kind = "INVITE_LINK";
  else if (delivery.accountDeliveryKind === "LICENSE_KEY") kind = "LICENSE_KEY";
  else if (delivery.deliveryMode === "ON_DEMAND_EMAIL" || delivery.accountType === "ON_DEMAND_EMAIL") kind = "CUSTOMER_EMAIL";
  else if (delivery.accountType === "PROFILE") kind = "PROFILE";
  const b: Record<string, string | number | boolean> = {
    kind, customer, service, number: String(r.id), durationDays: r.durationDays,
    lifetime: r.isLifetime, needsCode,
  };
  const put = (k: string, v?: string) => { if (typeof v === "string" && v.trim()) b[k] = v.trim(); };
  switch (kind) {
    case "FULL": put("email",delivery.email); put("password",delivery.password); break;
    case "PROFILE": put("email",delivery.email); put("password",delivery.password); put("profile",delivery.profileLabel); put("pin",delivery.pin); break;
    case "INVITE_LINK": put("activationLink",delivery.link); break;
    case "LICENSE_KEY": put("licenseKey",delivery.licenseKey); break;
    case "CUSTOMER_EMAIL": put("email",delivery.activatedOnEmail || delivery.email); break;
    case "MANUAL": put("email",delivery.email);put("password",delivery.password);put("activationLink",delivery.link);put("licenseKey",delivery.licenseKey);put("profile",delivery.profileLabel);put("pin",delivery.pin);put("note",delivery.note);break;
  }
  return b;
}
export function smartCardMessage(card: ReturnType<typeof projectCard>, url: string, expiresAt: Date | null, renewal = false) {
  const date = expiresAt ? new Intl.DateTimeFormat("ar-YE",{dateStyle:"medium",timeZone:"Asia/Aden"}).format(expiresAt) : "مدى الحياة";
  return [
    "مرحباً "+card.customer+" 👋",
    renewal ? "تم تجديد اشتراكك بنجاح" : "تم تفعيل اشتراكك بنجاح",
    "الخدمة: "+card.service,
    card.email ? "البريد الإلكتروني: "+card.email : "",
    card.profile ? "البروفايل: "+card.profile : "",
    "المدة: "+(card.lifetime ? "مدى الحياة" : card.durationDays+" يوم"),
    "الانتهاء: "+date,
    "بطاقة الاشتراك: "+url,
    "افتح الرابط لنسخ بياناتك. احتفظ بالرابط ولا تشاركه.",
    "Maestro Key",
  ].filter(Boolean).join("\n");
}
