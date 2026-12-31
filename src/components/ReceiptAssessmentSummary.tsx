import { receiptCurrencyLabel, receiptOperationLabel, type ReceiptAssessment } from "@/lib/receipt-validation";
import {money} from "@/lib/client";
export default function ReceiptAssessmentSummary({assessment,price}:{assessment:ReceiptAssessment|null|undefined;price:number}){
  if(!assessment)return null;
  return <div className="rounded-lg border border-white/10 bg-white/[.04] p-2 text-xs font-semibold text-slate-300">
    <div>سعر الاشتراك: <strong>{money(price)}</strong></div>
    <div>مبلغ السند: <strong>{assessment.gross!==null?assessment.gross.toLocaleString("ar-YE")+" "+receiptCurrencyLabel(assessment.currency):"غير مقروء"}</strong></div>
    {assessment.operation!=="UNKNOWN"&&<div>نوع العملية: {receiptOperationLabel(assessment.operation)}</div>}
    {assessment.net!==null&&<div>العمولة: {money(assessment.fee||0)} • الصافي: <strong>{money(assessment.net)}</strong></div>}
    {assessment.currency==="SAR"?<div className="text-amber-300">بالريال السعودي؛ تحقق من القيمة المقابلة قبل الاعتماد.</div>:assessment.status==="REVIEW"?<div className="text-amber-300">تحقق من المبلغ والعملة قبل الاعتماد.</div>:<div className="text-emerald-300">المبلغ المقروء يكفي؛ تحقق من التحويل الفعلي.</div>}
  </div>;
}
