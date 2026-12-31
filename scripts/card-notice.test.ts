import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {askCardNotice,registerCardNoticeHandler} from "../src/lib/card-notice";
import {cardAllowed} from "../src/lib/smart-card-contract";
test("card dialog waits for an in-app decision and never sends a fallback without a mounted app",async()=>{
  assert.equal(await askCardNotice({title:"تنبيه",message:"اختبار",actionLabel:"إرسال"}),false);
  let seen=false;
  const unregister=registerCardNoticeHandler(async notice=>{seen=notice.actionLabel==="إرسال";return true});
  assert.equal(await askCardNotice({title:"تنبيه",message:"اختبار",actionLabel:"إرسال"}),true);assert.equal(seen,true);
  unregister();assert.equal(await askCardNotice({title:"تنبيه",message:"اختبار"}),false);
});
test("card issuance uses customer subscription expiry, not provider account expiry, and still blocks deleted accounts",()=>{
  const route=readFileSync(new URL("../src/app/api/smart-card/route.ts",import.meta.url),"utf8");
  assert.doesNotMatch(route,/acc\.expiryDate/);
  assert.match(route,/!acc\|\|acc\.isDeleted/);
  assert.match(route,/cardAllowed\(r\)/);
  const now=Date.parse("2027-01-01T00:00:00Z");
  const active={id:1,durationDays:30,status:"ACTIVE",isLifetime:false,endDate:new Date("2027-01-31T00:00:00Z")};
  assert.equal(cardAllowed(active,now),true);
  assert.equal(cardAllowed({...active,endDate:new Date("2026-12-31")},now),false);
  assert.equal(cardAllowed({...active,status:"REJECTED"},now),false);
  assert.equal(cardAllowed({...active,deletedAt:new Date(now)},now),false);
});
test("client uses app notice instead of browser alert and keeps authorization blocks",()=>{
  const source=readFileSync(new URL("../src/lib/client.ts",import.meta.url),"utf8");
  const body=source.slice(source.indexOf("export async function openSubscriptionWhatsApp"));
  assert.doesNotMatch(body,/window\.(alert|confirm)\(/);
  assert.match(body,/askCardNotice/);
  assert.match(body,/400,401,403,404,409,410,422/);
});
