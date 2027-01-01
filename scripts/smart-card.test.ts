import { test } from "node:test";
import assert from "node:assert/strict";
import { cardAllowed, projectCard, smartCardMessage, sameRenewalFromAudit, safeCustomerMessage } from "../src/lib/smart-card-contract";
import { readFileSync } from "node:fs";
const now=Date.now();
const r={id:4,durationDays:30,isLifetime:false,endDate:new Date(now+86400000),status:"ACTIVE",deletedAt:null,refundedAt:null,activationStatus:"NOT_REQUIRED"};
const d={customerName:"عميل وهمي",platformName:"Netflix",email:"demo@example.test",password:"demo-only",profileLabel:"3",pin:"1234",link:"https://example.test/invite",licenseKey:"TEST-KEY",note:"demo",debt:444,adminOtpLink:"https://private.example.test",walletBalance:5};
test("all seven card modes and field filtering",()=>{
 const samples=[
  [{accountType:"FULL"},["email","password"],["pin","profile","licenseKey","activationLink"]],
  [{accountType:"PROFILE"},["email","password","pin","profile"],["licenseKey","activationLink"]],
  [{accountDeliveryKind:"INVITE_LINK"},["activationLink"],["password","pin","email"]],
  [{accountDeliveryKind:"LICENSE_KEY"},["licenseKey"],["password","pin","email"]],
  [{deliveryMode:"ON_DEMAND_EMAIL"},["email"],["password","pin","licenseKey"]],
  [{manual:true},["email","password","licenseKey","activationLink","note"],[]],
 ] as const;
 for(const [change,include,exclude] of samples){
  const c=projectCard(r,{...d,...change},true);
  for(const f of include)assert(c[f],f);
  for(const f of exclude)assert(!(f in c),f);
  for(const f of ["debt","walletBalance","adminOtpLink"])assert(!(f in c),f);
  assert.equal(c.needsCode,true);
 }
 const life=projectCard({...r,isLifetime:true,status:"COMPLETED",durationDays:0,endDate:new Date(0)},d);assert.equal(life.lifetime,true);
});
test("private OTP URLs stay in inventory; real passwords and legitimate invitations remain deliverable",()=>{
 const fake="https://code.ostories.me/?account=synthetic";
 const privateCard=projectCard(r,{...d,accountType:"PROFILE",password:fake});
 assert(!("password" in privateCard));assert.equal(privateCard.needsCode,true);assert.equal(privateCard.pin,d.pin);
 const normal=projectCard(r,{...d,accountType:"PROFILE",password:"normal-password"});
 assert.equal(normal.password,"normal-password");assert.equal(normal.needsCode,false);
 const url=projectCard(r,{...d,accountType:"FULL",password:"https://example.invalid/code"});
 assert(!("password" in url));assert.equal(url.needsCode,true);
 const invite=projectCard(r,{...d,accountDeliveryKind:"INVITE_LINK",link:"https://example.invalid/invite"});
 assert.equal(invite.activationLink,"https://example.invalid/invite");
 assert.equal(safeCustomerMessage("Netflix\n🔑 كلمة المرور: "+fake+"\nتم التفعيل"),"Netflix\nتم التفعيل");
 assert.equal(safeCustomerMessage("Netflix\n🔑 كلمة المرور: normal-password"),"Netflix\n🔑 كلمة المرور: normal-password");
});
test("expired, deleted, refunded, rejected, pending and closed never issue a card",()=>{
 for(const patch of [{endDate:new Date(now-1000)},{deletedAt:new Date()},{refundedAt:new Date()},{status:"REJECTED"},{status:"CLOSED"},{activationStatus:"PENDING"}]){
  assert.equal(cardAllowed({...r,...patch}),false);
  assert.throws(()=>projectCard({...r,...patch},d));
 }
});
test("new and renewal messages never include credentials or administration link",()=>{
 const card=projectCard(r,{...d,accountType:"PROFILE"},true);
 for(const renewal of [false,true]){
  const msg=smartCardMessage(card,"https://card.example.test/#opaque",r.endDate,renewal);
  for(const secret of [d.password,d.pin,d.licenseKey,d.adminOtpLink,"walletBalance"])assert(!msg.includes(secret),secret);
  assert(msg.includes("https://card.example.test/#opaque"));assert.equal(msg.includes(d.email),!renewal);
  assert(!msg.includes("رمز البطاقة"));
  if(renewal)assert(msg.includes("تجديد"));
 }
});
test("renewal uses the short store template and only verified same credentials",()=>{
 const expiry=new Date("2027-01-28T12:00:00+03:00");
 const card=projectCard(r,{...d,accountType:"FULL"});
 const link="https://card.example.test/renew/#opaque";
 const same=smartCardMessage(card,link,expiry,true,true);
 assert.equal(same,["مرحباً عميل وهمي ✅","تم تجديد اشتراك Netflix بنجاح حتى ٢٨ يناير ٢٠٢٧.","نفس بيانات الدخول السابقة تعمل بدون تغيير.","متجر مايسترو كي 🔑","","🔗 بطاقة اشتراكك:",link].join("\n"));
 const moved=smartCardMessage(card,link,expiry,true,false);
 assert(!moved.includes("نفس بيانات الدخول السابقة"));
 assert(moved.includes("بطاقة الاشتراك المحدثة"));
 assert(moved.includes(link));
 const paid=new Date("2027-01-01T00:00:00Z"), after=new Date(paid.getTime()+1000);
 assert(sameRenewalFromAudit(true,true,paid,{action:"RENEWAL_SAME",createdAt:after}));
 for(const action of ["RENEWAL_MOVED","ACCOUNT_UPDATED","PASSWORD_CHANGED"])assert(!sameRenewalFromAudit(true,true,paid,{action,createdAt:after}));
 assert(!sameRenewalFromAudit(true,false,paid,{action:"RENEWAL_SAME",createdAt:after}));
 assert(!sameRenewalFromAudit(true,true,paid,{action:"RENEWAL_SAME",createdAt:new Date(paid.getTime()-1)}));
 assert(!sameRenewalFromAudit(true,true,paid,null));
});
test("WhatsApp activation keeps the store style and clear delivery type without sensitive fields",()=>{
 const expiry=new Date("2027-03-31T12:00:00+03:00");
 const full=projectCard(r,{...d,accountType:"FULL"});
 const msg=smartCardMessage(full,"https://card.example.test/card/#opaque",expiry);
 assert(msg.includes("مرحباً عميل وهمي 🎉"));
 assert(msg.includes("تم تفعيل اشتراك Netflix بنجاح من متجر مايسترو كي 🔑"));
 assert(msg.includes("👤 حساب كامل خاص"));
 assert(msg.includes("⏳ صالح حتى: ٣١ مارس ٢٠٢٧"));
 assert(!msg.includes(d.password));
 const other=projectCard(r,{...d,accountType:"PROFILE"});
 assert(smartCardMessage(other,"https://card.example.test/card/#opaque",expiry).includes("👤 البروفايل: 3"));
 assert(!smartCardMessage(other,"https://card.example.test/card/#opaque",expiry).includes("حساب كامل خاص"));
});
test("source-level coverage for guarded rental lifecycle, credential permission and external backup filtering",()=>{
 const act=readFileSync("src/app/api/actions/route.ts","utf8");
 for(const action of ["rejectPayment","editRental","rollbackRental","archiveRental","hardDeleteRental","freeProfile","activateRental","cancelAndRefundToWallet","compensateReplacement"])assert(act.includes('action === "'+action+'"'));
 assert(act.includes("withSmartCardLock(()=>postImpl(req))"));
 const route=readFileSync("src/app/api/smart-card/route.ts","utf8");assert(route.includes("r.createdBy!==user.id"));assert(route.includes("await credentials("));assert(route.includes("cardAllowed(r)"));
 for(const f of ["src/lib/backup.ts","scripts/daily-backup-and-sync.mjs"])assert(readFileSync(f,"utf8").includes("smart_card_otp_"));
});
import { cardLifecycle, type CardState } from "../src/lib/smart-card-lifecycle";
test("issuer records pending before sending; uncertain remote result retries same version",async()=>{
 let state:CardState|null=null, versions:number[]=[], fail=true;
 const client=cardLifecycle({read:async()=>state,write:async(_id,s)=>{state=s}},{
  publish:async(_id,v)=>{assert.equal(state?.state,"issuing");versions.push(v);if(fail)throw Error("timeout");return {link:"https://cards.example/#x",message:"demo"}},revoke:async()=>{},
 },()=>100);
 await assert.rejects(client.publish(1,"fingerprint",500));
 assert.equal((state as CardState|null)?.state,"issuing");
 fail=false;await client.publish(1,"fingerprint",500);
 assert.deepEqual(versions,[100,100]);assert.equal((state as CardState|null)?.state,"active");
});
test("revocation error cannot clear active state; changed delivery revokes before reissue",async()=>{
 let state:CardState|null={version:10,fingerprint:"old",state:"active",expiresAt:500},fail=true;const events:string[]=[];
 const client=cardLifecycle({read:async()=>state,write:async(_id,s)=>{state=s;events.push("state:"+s.state)}},{
  publish:async(_id,v)=>{events.push("publish:"+v);return {link:"https://cards.example/#x",message:"demo"}},
  revoke:async(_id,v)=>{events.push("revoke:"+v);if(fail)throw Error("timeout")}
 },()=>100);
 await assert.rejects(client.publish(1,"new",600));assert.equal((state as CardState|null)?.state,"active");
 fail=false;events.length=0;await client.publish(1,"new",600);
 assert.deepEqual(events,["revoke:100","state:revoked","state:issuing","publish:101","state:active"]);
});
import { createProof,verifyProof } from "../src/lib/smart-card-proof";
test("card-only proof: a legacy session signature alone cannot issue cards",()=>{
 const key="a".repeat(44), token="legacy-session-fixture", hash="bcrypt-hash-fixture",now=Date.now();
 const proof=createProof(key,token,1,hash,now)!;assert(verifyProof(key,proof,token,1,hash,now));
 for(const args of [[undefined,token,1,hash],[proof,"forged-token",1,hash],[proof,token,2,hash],[proof,token,1,"changed-password-hash"]] as const)assert(!verifyProof(key,args[0],args[1],args[2],args[3],now));
 assert(!verifyProof("wrong".repeat(9),proof,token,1,hash,now));
 assert(!verifyProof(key,proof,token,1,hash,now+13*3600000));
 assert.equal(createProof("",token,1,hash,now),null);
});
