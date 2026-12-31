/** Extract only explicitly labelled, unambiguous fields from local OCR text.
 * This is a suggestion, never a substitute for checking the receipt. */
export type ReceiptBank = { id: number; name: string };
export type ReceiptScan = { transactionRef?: string; amount?: number; bankId?: number; bankName?: string };

function digits(text: string) {
  return text.replace(/[٠-٩]/g, c => String(c.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, c => String(c.charCodeAt(0) - 0x6f0))
    .replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\u0640\u064b-\u065f\u0670]/g, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي");
}

const REF_LABEL = /(?:رقم\s+(?:مرجع(?:\s+(?:العمليه|العملية|الحوالة))?|المرجع|العمليه|العملية|الحواله|الحوالة|التحويل|المعامله|المعاملة|السند|الايصال|الاشعار)|(?:transfer|transaction)\s*(?:reference|ref\.?|id|number|no\.?|#)|(?:reference|ref\.?)\s*(?:number|no\.?|id|#)?)/gi;
const AMOUNT_LABEL = /(?:قيمة\s+(?:الحوالة|الحواله|التحويل|العملية|العمليه)|اجمالي\s+(?:المبلغ|الحوالة|الحواله)|(?:^|\s)المبلغ(?:\s+(?:المحول|المدفوع|المستلم|الاجمالي))?|\b(?:(?:transfer(?:red)?|transaction|total|paid|received)\s+amount|amount\s+(?:paid|transferred|received)|amount)\b)/gi;
const AMBIGUOUS_MONEY = /(?:عموله|عمولة|رسوم|رصيد|باقي|متبقي|الباقي|المتبقي|ضريبه|ضريبة|خصم|مصاريف|\b(?:fee|fees|balance|remaining|tax|vat|discount|commission)\b)/i;
const OTHER_CURRENCY = /(?:دولار|سعودي|سعودى|درهم|يورو|\b(?:usd|sar|aed|eur|gbp|egp|omr|qar|kwd|bhd|jod|cny|rs)\b|\$|€|£)/i;
const SEP = /^\s*[:：=\-–—#]?\s*/;
const REF_VALUE = /^[a-z0-9][a-z0-9/-]{4,39}(?![a-z0-9/-])/i;
const AMOUNT_VALUE = /^([0-9][0-9,٬٫.\u00a0\u202f ]*)(?![a-z0-9/])/i;

function parseRef(value: string) {
  const match = value.replace(SEP, "").match(REF_VALUE)?.[0];
  if (!match || (match.match(/\d/g)?.length ?? 0) < 4 || /[\/]\d{2}[\/]\d{2,4}$/.test(match) ||
      /^\d{4}-\d{1,2}-\d{1,2}$/.test(match) || /^\d{1,2}-\d{1,2}-\d{2,4}$/.test(match)) return undefined;
  return match;
}

function parseAmount(value: string) {
  // Don't convert decimal cents, unidentified currencies or balances into YER.
  if (OTHER_CURRENCY.test(value)) return undefined;
  const afterLabel = value.replace(/^\s*[:：=]?\s*/, "");
  const token = afterLabel.match(AMOUNT_VALUE)?.[1]?.trim();
  if (!token || /^[0-9]+[/:-]/.test(afterLabel) || /^0+[,٬]/.test(token)) return undefined;
  // A dot or Arabic decimal point may denote .00 only; the remaining groups must be true thousands groups.
  const decimal = token.replace(/٫/g, ".");
  const parts = decimal.split(".");
  if (parts.length > 2 || (parts.length === 2 && !/^0{1,2}$/.test(parts[1]))) return undefined;
  const int = parts[0].replace(/[,٬\u00a0\u202f]/g, " ");
  if (!/^(?:\d+|\d{1,3}(?: \d{3})+)$/.test(int)) return undefined;
  const amount = Number(int.replace(/ /g, ""));
  return Number.isSafeInteger(amount) && amount > 0 && amount <= 2147483647 ? amount : undefined;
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
  const lines = digits(text).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return {
    ...parseBank(lines.join("\n"), banks),
    transactionRef: findLabelled(lines, REF_LABEL, parseRef),
    amount: findLabelled(lines, AMOUNT_LABEL, parseAmount, AMBIGUOUS_MONEY),
  };
}
