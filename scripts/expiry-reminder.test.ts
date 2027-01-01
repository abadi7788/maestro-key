import test from "node:test";
import assert from "node:assert/strict";
import { EXPIRY_REMINDER_DAYS, EXPIRY_REMINDER_WINDOW_MS, EXPIRY_REMINDER_TEMPLATE, expiryReminderEligible, expiryReminderMessage } from "../src/lib/expiry-reminder";

const now=Date.parse("2027-01-01T12:00:00Z");
const active=(remaining:number)=>({status:"ACTIVE",isLifetime:false,endDate:new Date(now+remaining)});
test("exactly three days through expiry are eligible, not before window",()=>{
  assert.equal(EXPIRY_REMINDER_DAYS,3);
  for(const remaining of [0,1,86400000,2*86400000,EXPIRY_REMINDER_WINDOW_MS])assert.equal(expiryReminderEligible(active(remaining),now),true);
  for(const remaining of [-1,EXPIRY_REMINDER_WINDOW_MS+1])assert.equal(expiryReminderEligible(active(remaining),now),false);
});
test("lifetime, deleted, ended, rejected, and invalid subscriptions cannot be reminded",()=>{
  const r=active(3600000);
  for(const x of [{...r,isLifetime:true},{...r,deletedAt:new Date(now)},{...r,status:"ENDED"},{...r,status:"REJECTED"},{...r,endDate:"invalid"}])assert.equal(expiryReminderEligible(x,now),false);
});
test("message uses the actual customer, service, days and date, requests confirmation and warns about loss of viewing history",()=>{
  const msg=expiryReminderMessage(EXPIRY_REMINDER_TEMPLATE,"عميل تجريبي","Netflix",active(EXPIRY_REMINDER_WINDOW_MS).endDate,now);
  assert.match(msg,/عميل تجريبي/);assert.match(msg,/Netflix/);assert.match(msg,/المتبقي 3 يوم/);
  assert.match(msg,/يرجى تأكيد رغبتك بالتجديد/);assert.match(msg,/سجل المشاهدة/);assert.doesNotMatch(msg,/\{\{/);
});
test("custom editable template is retained and dates are calculated at 72/48/24 hour boundaries",()=>{
  for(const d of [0,1,2,3])assert.equal(expiryReminderMessage("{{name}} {{platform}} {{days}}","عميل","خدمة",active(d*86400000).endDate,now),"عميل خدمة "+d);
});
