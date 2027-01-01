export function receiptNotification(paymentId:number, amount:number) {
  if(!Number.isSafeInteger(paymentId)||paymentId<=0||!Number.isFinite(amount)||amount<=0)throw new Error("Invalid receipt alert");
  return {
    title:"🔔 سند جديد بانتظار الاعتماد",
    body:`المبلغ: ${amount.toLocaleString("ar-YE",{numberingSystem:"arab"})} ريال يمني`,
    kind:"RECEIPT",
    href:`/inbox?paymentId=${paymentId}#payment-${paymentId}`,
  };
}
export function receiptTarget(search:string):number|null {
  const raw=new URLSearchParams(search).get("paymentId");
  if(!raw||!/^\d+$/.test(raw))return null;
  const id=Number(raw);
  return Number.isSafeInteger(id)&&id>0&&id<=2147483647?id:null;
}
export function allowedPushEndpoint(value:string):boolean {
  try{
    const url=new URL(value);
    if(url.protocol!=="https:"||url.username||url.password||url.port||url.hash||url.pathname==="/"||value.length>4096)return false;
    const host=url.hostname.toLowerCase();
    return host==="fcm.googleapis.com"||host==="android.googleapis.com"||
      host==="updates.push.services.mozilla.com"||host.endsWith(".push.services.mozilla.com")||
      host==="web.push.apple.com"||host.endsWith(".push.apple.com")||
      host.endsWith(".notify.windows.com")||host==="notify.windows.com";
  }catch{return false;}
}
export function stalePushStatus(status:number):boolean{return status===404||status===410;}
