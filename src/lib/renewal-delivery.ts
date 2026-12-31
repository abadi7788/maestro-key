import { CREDIT_PAID_PREFIX, CREDIT_DOWN_PREFIX, creditNeedsApproval } from "./credit-contract";
type SalePayment = {
  id:number;status:string;isCredit?:boolean;transactionRef?:string;reviewedAt?:string|Date|null;
  isExtension?:boolean;firstInstallment?:boolean;creditNeedsApproval?:boolean;
};
type RenewalRental = {
  id:number;rentalType?:string;status:string;activationStatus?:string|null;isLifetime?:boolean;
  endDate?:string|Date|null;customerName?:string;customerPhone?:string;platformName?:string;
  deletedAt?:string|Date|null;refundedAt?:string|Date|null;payments?:SalePayment[];
};
export function latestPurchase(rows:SalePayment[]=[]):SalePayment|undefined {
  return rows.filter(p=>!p.firstInstallment&&(!p.isCredit||(!p.transactionRef?.startsWith(CREDIT_PAID_PREFIX)&&!p.transactionRef?.startsWith(CREDIT_DOWN_PREFIX))))
    .reduce<SalePayment|undefined>((a,p)=>!a||p.id>a.id?p:a,undefined);
}
function waitingCredit(p:SalePayment){
  return Boolean(p.creditNeedsApproval || (p.isCredit&&creditNeedsApproval({isCredit:true,status:p.status,transactionRef:p.transactionRef||"",reviewedAt:p.reviewedAt})));
}
export function isRenewalRental(r:Pick<RenewalRental,"rentalType"|"payments">|null|undefined) {
  return Boolean(r&&(r.rentalType==="RENEWAL"||latestPurchase(r.payments)?.isExtension));
}
export function canSendRenewal(r:RenewalRental,now=Date.now()){
  if(!isRenewalRental(r)||!r.customerPhone||r.deletedAt||r.refundedAt||r.activationStatus==="PENDING")return false;
  if(r.status!=="ACTIVE"&&!(r.isLifetime&&r.status==="COMPLETED"))return false;
  if(!r.isLifetime&&(!(new Date(r.endDate||"").getTime()>now)))return false;
  const latest=latestPurchase(r.payments);
  if(!latest||r.payments?.some(waitingCredit))return false;
  return latest.status==="CONFIRMED"||(latest.status==="PENDING"&&latest.isCredit===true&&!waitingCredit(latest));
}
export function renewalText(r:RenewalRental){
  const expiry=r.isLifetime?"مدى الحياة":new Intl.DateTimeFormat("ar-YE",{day:"numeric",month:"long",year:"numeric",timeZone:"Asia/Aden",numberingSystem:"arab",calendar:"gregory"}).format(new Date(r.endDate||""));
  return ["مرحباً "+(r.customerName||"")+" ✅","تم تجديد اشتراك "+(r.platformName||"")+" بنجاح"+(r.isLifetime?" بصلاحية مدى الحياة.":" حتى "+expiry+"."),"متجر مايسترو كي 🔑"].join("\n");
}
