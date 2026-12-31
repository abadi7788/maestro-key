import type { ReceiptCurrency, ReceiptOperation } from "./receipt-validation";
/** Extract only explicitly labelled, unambiguous fields from local OCR text.
 * This is a suggestion, never a substitute for checking the receipt. */
export type ReceiptBank = { id: number; name: string };
export type ReceiptScan = { transactionRef?: string; amount?: number; bankId?: number; bankName?: string; currency?: ReceiptCurrency; operation?: ReceiptOperation };

function digits(text: string) {
  return text.replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 0x6f0))
    .replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\u0640\u064b-\u065f\u0670]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي");
}

const REF_LABEL = /(?:رقم\s+(?:مرجع(?:\s+(?:العمليه|العملية|الحوالة))?|المرجع|العمليه|العملية|الحواله|الحوالة|التحويل|المعامله|المعاملة|السند|الايصال|الاشعار)|(?:transfer|transaction)\s*(?:reference|ref\.?|id|number|no\.?|#)|(?:reference|ref\.?)\s*(?:number|no\.?|id|#)?)/gi;
const AMOUNT_LABEL = /(?:قيمة\s+(?:الحوالة|الحواله|التحويل|العملية|العمليه)|اجمالي\s+(?:المبلغ|الحوالة|الحواله)|(?:^|\s)المبلغ(?:\s+(?:المحول|المدفوع|المستلم|الاجمالي))?|\b(?:(?:transfer(?:red)?|transaction|total|paid|received)\s+amount|amount\s+(?:paid|transferred|received)|amount)\b)/gi;
const AMBIGUOUS_MONEY = /(?:عموله|عمولة|رسوم|رصيد|باقي|متبقي|الباقي|المتبقي|ضريبه|ضريبة|خصم|مصاريف|\b(?:fee|fees|balance|remaining|tax|vat|discount|commission)\b)/i;
const OTHER_CURRENCY = /(?:دولار|درهم|يورو|\b(?:usd|aed|eur|gbp|egp|omr|qar|kwd|bhd|jod|cny)\b|\$|€|£)/i;
const YER=/\bYER\b|ريال\s*يمني|(?:^|\s)ر\.?\s*ي(?=\s|$|[،.,:])/i;
const SAR=/\bSAR\b|ريال\s*سعودي|(?:^|\s)ر\.?\s*س(?=\s|$|[،.,:])/i;
function currencyOf(text:string):ReceiptCurrency{
  if(OTHER_CURRENCY.test(text))return "UNKNOWN";
  const y=YER.test(text),r=SAR.test(text);
  return y===r?"UNKNOWN":y?"YER":"SAR";
}
const SEP = /^\s*[:：=\-–—#]?\s*/;
const REF_VALUE = /^[a-z0-9][a-z0-9/-]{4,39}(?![a-z0-9/-])/i;
const AMOUNT_VALUE = /^([0-9][0-9,٬٫.\u00a0\u202f ]*)(?![a-z0-9/])/i;

function parseRef(value: string) {
  const match = value.replace(SEP, "").match(REF_VALUE)?.[0];
  if (!match || (match.match(/\d/g)?.length ?? 0) < 4 || /[\/]\d{2}[\/]\d{2,4}$/.test(match) ||
      /^\d{4}-\d{1,2}-\d{1,2}$/.test(match) || /^\d{1,2}-\d{1,2}-\d{2,4}$/.test(match)) return undefined;
  return match;
}

function parseAmount(value: string, fallback:ReceiptCurrency) {
  if (OTHER_CURRENCY.test(value)) return undefined;
  const explicit=currencyOf(value);
  if(YER.test(value)&&SAR.test(value))return undefined;
  const currency=explicit==="UNKNOWN"?fallback:explicit;
  // Accept a prefix or suffix currency without interpreting an unqualified rial as YER.
  const afterLabel = value.replace(/^\s*[:：=]?\s*/, "").replace(/^(?:YER|SAR)\s+/i,"");
  const token = afterLabel.match(AMOUNT_VALUE)?.[1]?.trim();
  if (!token || /^[0-9]+[/:-]/.test(afterLabel) || /^0+[,٬]/.test(token)) return undefined;
  const parts = token.replace(/٫/g, ".").split(".");
  if (parts.length>2 || (parts.length===2 && !(currency==="SAR"?/^\d{1,2}$/:/^0{1,2}$/).test(parts[1])))return undefined;
  const int=parts[0].replace(/[,٬\u00a0\u202f]/g," ");
  if(!/^(?:\d+|\d{1,3}(?: \d{3})+)$/.test(int))return undefined;
  const amount=Number(int.replace(/ /g,"")+(parts[1]?"."+parts[1]:""));
  return Number.isFinite(amount)&&amount>0&&amount<=2147483647?JSON.stringify({amount,currency}):undefined;
}

function findLabelled<T>(lines: string[], label: RegExp, parse: (value: string) => T | undefined, skip?: RegExp) {
  const candidates = new Set<T>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (skip?.test(line)) continue;
    for (const match of line.matchAll(label)) {
      const start = match.index ?? 0;
      const before = line.slice(0, start).trim();
      const tail = line.slice(start + match[0].length).trim();
      // Some Arabic layouts put the value before its label. Accept only a numeric value
      // immediately before the label and never scan arbitrary words/accounts for numbers.
      const values = [tail, ...(tail.replace(SEP, "") ? [] : [lines[i + 1] ?? ""]), ...(before ? [before] : [])];
      const parsed = values.map(v => parse(v)).filter((x): x is T => x !== undefined);
      for (const x of parsed) candidates.add(x);
    }
  }
  return candidates.size === 1 ? [...candidates][0] : undefined;
}

// A transfer screenshot can lose the Arabic label during OCR while retaining a
// clearly printed amount + currency. Only use this fallback on receipt-like text
// and when exactly one unambiguous monetary value survives.
function findCurrencyAmount(lines:string[]) {
  const matches=new Set<string>();
  const currencyToken="(?:YER|SAR|ريال\\s*يمني|ريال\\s*سعودي)";
  const numberToken="(?:[0-9]+(?:[,٬][0-9]{3})*(?:[.٫][0-9]{1,2})?)";
  const suffix=new RegExp("(?<![0-9,٬.٫/−-])("+numberToken+")\\s*("+currencyToken+")(?![a-z0-9])","gi");
  const prefix=new RegExp("("+currencyToken+")\\s*("+numberToken+")(?![a-z0-9,٬.٫/])","gi");
  for(const line of lines){
    if(AMBIGUOUS_MONEY.test(line)||OTHER_CURRENCY.test(line)||[...line.matchAll(REF_LABEL)].length)continue;
    for(const m of line.matchAll(suffix)){
      if(/[0-9,٬.٫/−-]\s*$/.test(line.slice(0,m.index)))continue;
      const c=currencyOf(m[2]);if(c==="UNKNOWN")continue;
      const candidate=parseAmount(m[1]+" "+m[2],c);if(candidate)matches.add(candidate);
    }
    for(const m of line.matchAll(prefix)){
      if(/^\s*[0-9,٬.٫/]/.test(line.slice((m.index??0)+m[0].length)))continue;
      const c=currencyOf(m[1]);if(c==="UNKNOWN")continue;
      const candidate=parseAmount(m[2]+" "+m[1],c);if(candidate)matches.add(candidate);
    }
  }
  return matches.size===1?[...matches][0]:undefined;
}

const BANK_ALIASES = [
  ["الكريمي", "kuraimi", "al kuraimi", "alkuraimi", "kuraimi bank"],
  ["القطيبي", "qutaibi", "al qutaibi", "alqutaibi", "qutaibi bank"],
  ["جيب", "jaib", "jeeb"],
  ["ون كاش", "onecash", "one cash"],
  ["جوالي", "jawali"],
  ["بنك اليمن والكويت", "اليمن والكويت", "yemen kuwait bank", "ykb"],
  ["بنك التضامن", "التضامن", "tadhamon", "tadhamon bank"],
  ["بنك سبا", "سبا", "saba bank"],
  ["الراجحي", "alrajhi", "al rajhi"],
  ["الاهلي", "alahli", "al ahli"],
];
function bankText(s: string) {
  return digits(s).toLowerCase().replace(/ة/g, "ه").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
function hasPhrase(haystack: string, phrase: string) {
  return phrase.length > 2 && (" " + haystack + " ").includes(" " + phrase + " ");
}
function parseBank(text: string, banks: ReceiptBank[]): Pick<ReceiptScan, "bankId" | "bankName"> {
  const haystack = bankText(text);
  const matches = banks.filter(bank => {
    if (!Number.isSafeInteger(bank.id) || bank.id <= 0 || !bank.name.trim()) return false;
    const name = bankText(bank.name);
    if (hasPhrase(haystack, name)) return true;
    // Alias only known banks actually configured in the store; never pick an arbitrary method.
    return BANK_ALIASES.some(group => {
      const terms = group.map(bankText);
      return terms.some(term => hasPhrase(name, term)) && terms.some(term => hasPhrase(haystack, term));
    });
  });
  return matches.length === 1 ? { bankId: matches[0].id, bankName: matches[0].name } : {};
}
export function parseReceiptText(text: string, banks: ReceiptBank[]): ReceiptScan {
  const lines = digits(text).split(/\r?\n/).map(line => line.replace(/^[\s|│¦]+|[\s|│¦]+$/g,"").trim()).filter(Boolean);
  const all=lines.join("\n");
  const fallback=currencyOf(all);
  const labelled=findLabelled(lines,AMOUNT_LABEL,v=>parseAmount(v,fallback),AMBIGUOUS_MONEY);
  const reference=findLabelled(lines,REF_LABEL,parseRef);
  const operationText=all.toLowerCase();
  const transfer=/fund\s+transfer|(?:type|نوع\s+العمليه|نوع\s+العملية)\s*[:：-]?\s*(?:transfer|حواله|حوالة|تحويل)|تحويل\s+من\s+حساب/i.test(operationText);
  const deposit=/cash\s+deposit|(?:type|نوع\s+العمليه|نوع\s+العملية)\s*[:：-]?\s*(?:deposit|ايداع)|ايداع\s+نقدي/i.test(operationText);
  const operation:ReceiptOperation|undefined=transfer===deposit?undefined:transfer?"TRANSFER":"DEPOSIT";
  const amountLabels=lines.filter(line=>!AMBIGUOUS_MONEY.test(line)&&[...line.matchAll(AMOUNT_LABEL)].length>0).length;
  const candidate=labelled??((reference||operation)&&amountLabels<2?findCurrencyAmount(lines):undefined);
  const money=candidate?JSON.parse(candidate) as Pick<ReceiptScan,"amount"|"currency">:{};
  return {...parseBank(all,banks),transactionRef:reference,...money,currency:money.currency??(fallback==="UNKNOWN"?undefined:fallback),operation};
}


// Reconcile independent OCR passes without guessing when two explicit values disagree.
export function mergeReceiptReads(reads:ReceiptScan[],banks:ReceiptBank[]):ReceiptScan {
  const unique=<T>(values:(T|undefined)[])=>{
    const set=new Set(values.filter((v):v is T=>v!==undefined));
    return set.size===1?[...set][0]:undefined;
  };
  const amount=unique(reads.map(r=>r.amount));
  const moneyReads=reads.filter(r=>r.amount!==undefined);
  const amountConflict=new Set(moneyReads.map(r=>r.amount)).size>1;
  const currencyReads=(moneyReads.length?moneyReads:reads).map(r=>r.currency==="UNKNOWN"?undefined:r.currency);
  const currency=unique(currencyReads);
  const currencyConflict=new Set(currencyReads.filter(Boolean)).size>1;
  const bankId=unique(reads.map(r=>r.bankId));
  return {transactionRef:unique(reads.map(r=>r.transactionRef)),amount:amountConflict||currencyConflict?undefined:amount,
    currency:currencyConflict?undefined:currency,operation:unique(reads.map(r=>r.operation)),
    bankId,bankName:banks.find(b=>b.id===bankId)?.name};
}
