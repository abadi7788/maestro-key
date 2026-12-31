// Store policy, not a claim about a bank's general fee schedule.
// All sales are priced in YER. Currency read from a receipt is independent of price.
export type ReceiptCurrency = "YER" | "SAR" | "UNKNOWN";
export type ReceiptOperation = "TRANSFER" | "DEPOSIT" | "UNKNOWN";
export type ReceiptEvidence = {currency:ReceiptCurrency; gross:number|null; operation:ReceiptOperation};
export type ReceiptAssessment = ReceiptEvidence & {fee:number|null; net:number|null; shortage:number|null; status:"SUFFICIENT"|"SHORT"|"REVIEW"};
export const RECEIPT_EVIDENCE_PREFIX="receipt_evidence_";

export function isKuraimi(name:string) {
  const n=name.toLowerCase().replace(/[أإآٱ]/g,"ا").replace(/[\s_-]/g,"");
  return n.includes("الكريمي")||n.includes("كريمي")||n.includes("kuraimi");
}
export function normalizeEvidence(value:unknown):ReceiptEvidence|null {
  if(!value||typeof value!=="object")return null;
  const e=value as Record<string,unknown>;
  if(!["YER","SAR","UNKNOWN"].includes(String(e.currency))||!["TRANSFER","DEPOSIT","UNKNOWN"].includes(String(e.operation)))return null;
  const currency=e.currency as ReceiptCurrency, operation=e.operation as ReceiptOperation;
  if(e.gross===null||e.gross==="")return {currency,gross:null,operation};
  if(typeof e.gross!=="number"||!Number.isFinite(e.gross)||e.gross<=0||e.gross>2147483647)return null;
  if(currency==="YER"&&!Number.isSafeInteger(e.gross))return null;
  if(Math.abs(Math.round(e.gross*100)-e.gross*100)>0.000001)return null;
  return {currency,gross:e.gross,operation};
}
export function assessReceipt(price:number,bankName:string,evidence:ReceiptEvidence):ReceiptAssessment {
  if(evidence.currency!=="YER"||evidence.gross===null||!Number.isSafeInteger(price)||price<=0)
    return {...evidence,fee:null,net:null,shortage:null,status:"REVIEW"};
  const fee=isKuraimi(bankName)?100:0;
  const net=Math.max(0,evidence.gross-fee), shortage=Math.max(0,price-net);
  return {...evidence,fee,net,shortage,status:shortage>0?"SHORT":"SUFFICIENT"};
}
export function receiptCurrencyLabel(c:ReceiptCurrency) {
  return c==="YER"?"ريال يمني":c==="SAR"?"ريال سعودي":"عملة غير مؤكدة";
}
export function receiptOperationLabel(c:ReceiptOperation) {
  return c==="TRANSFER"?"حوالة":c==="DEPOSIT"?"إيداع":"غير محدد";
}
export function parseStoredEvidence(value:string):ReceiptAssessment|null {
  try{
    const d=JSON.parse(value) as ReceiptAssessment;
    const e=normalizeEvidence(d);if(!e||!["SUFFICIENT","SHORT","REVIEW"].includes(d.status))return null;
    const finite=(n:unknown)=>n===null||typeof n==="number"&&Number.isSafeInteger(n)&&n>=0;
    if(!finite(d.fee)||!finite(d.net)||!finite(d.shortage))return null;
    return {...e,status:d.status,fee:d.fee,net:d.net,shortage:d.shortage};
  }catch{return null}
}
