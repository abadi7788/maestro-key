import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { allowedPushEndpoint, receiptNotification, receiptTarget, stalePushStatus } from "../src/lib/push-contract";
import { isAdminOnlyPath, safeNextPath } from "../src/lib/roles";

test("receipt notification carries amount and exact payment destination with no credentials",()=>{
 const n=receiptNotification(99,8000);
 assert.equal(n.href,"/inbox?paymentId=99#payment-99");
 assert.match(n.title,/سند جديد بانتظار الاعتماد/);
 assert.match(n.body,/٨[٬,]٠٠٠/);
 assert.equal(receiptTarget(new URL(n.href,"https://example.test").search),99);
 for(const invalid of ["?paymentId=0","?paymentId=-1","?paymentId=1.2","?paymentId=abc","?paymentId=2147483648"])assert.equal(receiptTarget(invalid),null);
 assert.throws(()=>receiptNotification(0,8000));
 assert.equal(isAdminOnlyPath(n.href),true);
 assert.equal(safeNextPath(n.href),n.href);
 assert.equal(isAdminOnlyPath("/reports?period=month"),true);
});
test("push subscription accepts real browser hosts; only definitively stale subscriptions are deleted",()=>{
 for(const url of ["https://fcm.googleapis.com/fcm/send/demo","https://updates.push.services.mozilla.com/wpush/v2/demo","https://web.push.apple.com/Q-demo","https://example.notify.windows.com/demo"])assert.equal(allowedPushEndpoint(url),true,url);
 for(const url of ["http://fcm.googleapis.com/fcm/send/demo","https://fcm.googleapis.com.evil.test/demo","https://127.0.0.1/demo","https://admin:pass@fcm.googleapis.com/demo","https://fcm.googleapis.com:8443/demo","https://evil.test/demo"])assert.equal(allowedPushEndpoint(url),false,url);
 for(const status of [404,410])assert.equal(stalePushStatus(status),true);
 for(const status of [0,400,401,403,429,500,503])assert.equal(stalePushStatus(status),false);
});
test("service worker push displays with no open app and click opens exactly the clicked receipt",async()=>{
 const code=readFileSync("public/sw.js","utf8");
 const events:Record<string,Function>={};let shown:any;let launched:string|null=null;let cleared=0;
 const self={location:{origin:"https://example.test"},navigator:{setAppBadge:async()=>{}},registration:{showNotification:async(t:any,o:any)=>{shown={t,o}},getNotifications:async()=>[{close(){cleared++}}]},clients:{matchAll:async()=>[],openWindow:async(url:string)=>{launched=url;}},addEventListener:(kind:string,f:Function)=>{events[kind]=f;}};
 vm.runInNewContext(code,{self,URL,Date,Promise,Uint8Array,atob});
 let done:Promise<void>|undefined;
 events.push({data:{json:()=>({...receiptNotification(99,8000),tag:"mk-alert-7"})},waitUntil:(p:Promise<void>)=>{done=p;}});
 await done;assert.equal(shown.o.data.href,"/inbox?paymentId=99#payment-99");
 assert.equal(shown.o.tag,"mk-alert-7");
 let closed=false;
 events.notificationclick({notification:{data:shown.o.data,close(){closed=true;}},waitUntil:(p:Promise<void>)=>{done=p;}});
 await done;assert.equal(closed,true);assert.equal(cleared,0);assert.equal(launched,"https://example.test/inbox?paymentId=99#payment-99");
 events.notificationclick({notification:{data:{href:"https://evil.test/"},close(){}},waitUntil:(p:Promise<void>)=>{done=p;}});await done;assert.equal(launched,"https://example.test/inbox");
});
test("all five receipt sale paths notify after their persisted payment, including both renewal branches",()=>{
 const code=readFileSync("src/app/api/sales/route.ts","utf8");
 assert.equal((code.match(/await recordSalePayment\(/g)||[]).length,5);
 assert.equal((code.match(/await notifySale\(/g)||[]).length,5);
 assert.match(code,/receiptPaymentId=await db.transaction/);
 assert.match(code,/notifyAdmin\(receiptNotification\(receiptPaymentId,amount\)\)/);
});
