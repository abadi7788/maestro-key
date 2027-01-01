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
// A provider's code-receipt URL stored as a legacy password is internal only.
export function privateCodeField(service:string,field:string,value:unknown):boolean {
  if(typeof value!=="string")return false;
  if(/(?:^|[\s/:])(?:www\.)?code\.ostories\.me(?=$|[/:?#\s])/i.test(value))return true;
  return field==="password"&&/(netflix|نتفليكس|نتفلكس)/i.test(service)&&/^\s*(?:https?:\/\/|www\.)\S+/i.test(value);
}
export function safeCustomerMessage(message:string,service=""):string {
  const candidate=service||message;
  return message.split("\n").filter(line=>{
    if(privateCodeField(candidate,"text",line))return false;
    const match=line.match(/(?:كلمة المرور|كلمة السر|password)\s*[:：]\s*(.*)/i);
    return !match||!privateCodeField(candidate,"password",match[1]);
  }).join("\n");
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
  const put = (k: string, v?: string) => { if(privateCodeField(service,k,v)){b.needsCode=true;return;} if (typeof v === "string" && v.trim()) b[k] = v.trim(); };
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
// Only announce unchanged login details when the stored renewal action confirms
// the same account/profile and the password snapshot still matches.
export function sameRenewalFromAudit(isExtension:boolean,passwordSame:boolean,purchasedAt:Date|null|undefined,event?:{action:string;createdAt:Date|string}|null) {
  return Boolean(isExtension&&passwordSame&&purchasedAt&&event?.action==="RENEWAL_SAME"&&new Date(event.createdAt).getTime()>=purchasedAt.getTime());
}
export function smartCardMessage(card: ReturnType<typeof projectCard>, url: string, expiresAt: Date | null, renewal = false, sameAccountRenewal=false) {
  const date = expiresAt ? new Intl.DateTimeFormat("ar-YE", {
    day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Aden", numberingSystem: "arab", calendar: "gregory",
  }).format(expiresAt) : "مدى الحياة";
  if(renewal) {
    const expiry=expiresAt?" حتى "+date+".":" بصلاحية مدى الحياة.";
    return [
      "مرحباً "+card.customer+" ✅",
      "تم تجديد اشتراك "+card.service+" بنجاح"+expiry,
      sameAccountRenewal?"نفس بيانات الدخول السابقة تعمل بدون تغيير.":"بيانات الدخول متاحة في بطاقة الاشتراك المحدثة.",
      "متجر مايسترو كي 🔑",
      "",
      "🔗 بطاقة اشتراكك:",
      url,
    ].join("\n");
  }
  const duration = Number(card.durationDays).toLocaleString("ar-YE", { numberingSystem: "arab", useGrouping: false });
  const typeLine = card.kind === "FULL" ? "👤 حساب كامل خاص"
    : card.kind === "PROFILE" ? (card.profile ? "👤 البروفايل: " + card.profile : "👤 اشتراك بروفايل")
    : card.kind === "INVITE_LINK" ? "🔗 رابط دعوة أو تفعيل"
    : card.kind === "LICENSE_KEY" ? "🎟️ مفتاح تفعيل رقمي"
    : card.kind === "CUSTOMER_EMAIL" ? "✅ تم التفعيل على إيميلك"
    : card.kind === "MANUAL" ? "👤 تسليم خاص" : "";
  const intro = [
    "مرحباً " + card.customer + " 🎉",
    "تم تفعيل اشتراك " + card.service + " بنجاح من متجر مايسترو كي 🔑",
  ];
  const details = [
    card.email ? "📧 الإيميل: " + card.email : "",
    typeLine,
    card.lifetime ? "" : "🗓️ المدة: " + duration + " يوم",
    card.lifetime ? "⏳ الصلاحية: مدى الحياة" : "⏳ صالح حتى: " + date,
  ].filter(Boolean);
  const delivery = [
    "🔗 بطاقة اشتراكك:",
    url,
    "افتح الرابط لنسخ بيانات اشتراكك.",
    "استمتع باشتراكك! لا تشارك الرابط أو البيانات مع أحد.",
  ];
  return [intro.join("\n"), details.join("\n"), delivery.join("\n")].join("\n\n");
}
