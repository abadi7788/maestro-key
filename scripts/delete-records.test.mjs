import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { hasUnarchivedConfirmedReceipt } from "../src/lib/receipt-archive-attempt.ts";

// Test the actual deletion branches with isolated in-memory fixtures.
// No production database, credentials or storage calls are used.
const actions = await readFile(new URL("../src/app/api/actions/route.ts", import.meta.url), "utf8");
const manage = await readFile(new URL("../src/app/api/manage/route.ts", import.meta.url), "utf8");
const rentalBranch = actions.slice(actions.indexOf('    if (action === "archiveRental" || action === "restoreRental")'), actions.indexOf('    // ---------- Free a profile'));
const customerBranch = manage.slice(manage.indexOf('    if (action === "deleteCustomer" || action === "restoreCustomer")'), manage.indexOf('    if (action === "deleteAudit")'));

const eq = (column, value) => (r) => r[column] === value;
const and = (...terms) => (r) => terms.every((t) => t(r));
const inArray = (column, values) => (r) => values.includes(r[column]);
const tableNames = ["customers","rentals","payments","whatsappLogs","walletTransactions","walletBalances","profiles","accounts","auditLogs","settings"];
const tables = Object.fromEntries(tableNames.map((name) => [name, new Proxy({name}, { get: (o, k) => k === "name" ? o.name : k })]));

function fixture() {
  return {
    customers: [{id:1,deletedAt:null},{id:2,deletedAt:null}],
    rentals: [{id:10,customerId:1,profileId:30,accountId:40,status:"ACTIVE",deletedAt:null},{id:11,customerId:1,profileId:null,accountId:null,status:"ACTIVE",deletedAt:null}],
    payments: [{id:20,rentalId:10,receiptImageData:"storage:one"},{id:21,rentalId:11,receiptImageData:"storage:other"}],
    whatsappLogs: [{id:50,rentalId:10,customerId:1},{id:51,rentalId:null,customerId:2}],
    walletTransactions: [{id:60,rentalId:10,amount:500,balanceBefore:800,balanceAfter:300},{id:61,rentalId:11,amount:100,balanceBefore:300,balanceAfter:200}],
    walletBalances: [{userId:1,balance:200}],
    profiles: [{id:30,currentRentalId:10,isOccupied:true,status:"SOLD",customerName:"fixture",endDate:"future"}],
    accounts: [{id:40,deliveryKind:"CREDENTIALS",type:"PROFILE",status:"RENTED"}],
    auditLogs: [],
    settings:[{id:70,key:"receipt_evidence_20",value:"synthetic"},{id:71,key:"receipt_evidence_21",value:"other receipt"},{id:72,key:"unrelated",value:"keep"}],
  };
}
function setup(initial = fixture(), { failAudit = false, failRevoke = false, role = "ADMIN" } = {}) {
  let records = structuredClone(initial);
  const deletedObjects = [];
  const revoked = [];
  const dbFor = (read, write) => {
    const db = {};
    db.select = (fields) => ({ from: (t) => {
      let filter = () => true, limit = Infinity;
      const run = () => read()[t.name].filter(filter).slice(0,limit).map((r) =>
        fields ? Object.fromEntries(Object.entries(fields).map(([k,c]) => [k,r[c]])) : structuredClone(r));
      const chain = { where: (f) => (filter=f,chain), limit: (n) => (limit=n,chain), for: () => chain, then: (ok,err) => Promise.resolve(run()).then(ok,err), catch: (err) => Promise.resolve(run()).catch(err) };
      return chain;
    }});
    db.update = (t) => ({set: (values) => ({where: (filter) => {
      let done;
      const run = () => {
        if (!done) { done = read()[t.name].filter(filter); done.forEach((r)=>Object.assign(r,values)); }
        return done;
      };
      return {returning: (fields) => Promise.resolve(run().map((r)=>Object.fromEntries(Object.entries(fields).map(([k,c])=>[k,r[c]])))),then: (ok,err) => Promise.resolve(run()).then(ok,err)};
    }})});
    db.delete = (t) => ({where: async (filter) => {
      const state = read();
      if (t.name === "rentals") {
        for (const r of state.rentals.filter(filter)) {
          if (["payments","whatsappLogs","walletTransactions"].some((name)=>state[name].some((x)=>x.rentalId===r.id))) throw new Error("foreign key");
        }
      }
      if (t.name === "customers") {
        for (const c of state.customers.filter(filter)) {
          if (["rentals","whatsappLogs"].some((name)=>state[name].some((x)=>x.customerId===c.id))) throw new Error("foreign key");
        }
      }
      state[t.name] = state[t.name].filter((r)=>!filter(r));
    }});
    db.insert = (t) => ({values: (row) => ({returning: async () => {
      if (failAudit && t.name === "auditLogs") throw new Error("audit failure");
      const next={...row,id:read()[t.name].length+1};read()[t.name].push(next);return [{id:next.id}];
    }})});
    db.transaction = async (fn) => {
      let draft = structuredClone(read());
      const result = await fn(dbFor(()=>draft,(v)=>{draft=v;}));
      write(draft);
      return result;
    };
    return db;
  };
  const db=dbFor(()=>records,(v)=>{records=v;});
  const common = {
    db,eq,and,inArray,...tables,RECEIPT_EVIDENCE_PREFIX:"receipt_evidence_",hasUnarchivedConfirmedReceipt,
    user:{id:1,username:"fixture",role},admin:{id:1,username:"fixture"},
    now:new Date(),isAdminRole:(r)=>r==="ADMIN",jsonError:(error,status)=>({error,status}),
    revokeCard:async(id)=>{if(failRevoke)throw {status:503,error:"revocation failure"};revoked.push(id)},
    revokeCardsForCustomer:async(id)=>{if(failRevoke)throw {status:503,error:"revocation failure"};revoked.push("customer:"+id)},
    Response:{json:data=>data},sql:()=>"synthetic expression",
    isStorageRef:(ref)=>typeof ref==="string"&&ref.startsWith("storage:"),
    deleteReceiptFromStorage:async(ref)=>{deletedObjects.push(ref);},
    refreshAccountStatus:async(accountId,tx)=>{
      const active=await tx.select({id:tables.rentals.id}).from(tables.rentals).where((r)=>r.accountId===accountId&&r.status==="ACTIVE");
      await tx.update(tables.accounts).set({status:active.length?"RENTED":"AVAILABLE"}).where(eq(tables.accounts.id,accountId));
    }
  };
  const run = async (branch, action, b) => {
    const context={...common,action,b};
    try { return await new (Object.getPrototypeOf(async function(){}).constructor)(...Object.keys(context),branch)(...Object.values(context)); }
    catch (err) { if (err?.status && err?.error) return err; throw err; }
  };
  return {
    rental:(id, confirmPermanentDelete=true)=>run(rentalBranch,"hardDeleteRental",{rentalId:id,confirmPermanentDelete}),
    archiveRental:(id)=>run(rentalBranch,"archiveRental",{rentalId:id}),
    restoreRental:(id)=>run(rentalBranch,"restoreRental",{rentalId:id}),
    customer:(id, confirmPermanentDelete=true)=>run(customerBranch,"permanentDeleteCustomer",{id,confirmPermanentDelete}),
    archiveCustomer:(id)=>run(customerBranch,"deleteCustomer",{id}),
    restoreCustomer:(id)=>run(customerBranch,"restoreCustomer",{id}),
    records:()=>records,deletedObjects,revoked
  };
}

test("confirmed rental delete clears FK while preserving balances/ledger and unrelated rows", async () => {
  const s=setup();
  assert.equal((await s.rental(10)).status,409);
  assert.equal((await s.archiveRental(10)).ok,true);
  assert.equal((await s.rental(10,false)).status,400);
  assert.equal((await s.rental(10)).ok,true);
  const r=s.records();
  assert.deepEqual(r.rentals.map(x=>x.id),[11]);
  assert.deepEqual(r.payments.map(x=>x.id),[21]);
  assert.deepEqual(r.settings.map(x=>x.key),["receipt_evidence_21","unrelated"]);
  assert.deepEqual(r.walletTransactions,[{...fixture().walletTransactions[0],rentalId:null},fixture().walletTransactions[1]]);
  assert.deepEqual(r.walletBalances,fixture().walletBalances);
  assert.match(r.auditLogs.find(x=>x.action==="RENTAL_HARD_DELETED").details,/60/);
  assert.equal(r.profiles[0].currentRentalId,null);
  assert.deepEqual(s.deletedObjects,["storage:one"]);
});

test("failure rolls back database changes and does not remove receipt objects", async () => {
  const initial=fixture();
  initial.rentals[0].deletedAt=new Date();
  const s=setup(initial,{failAudit:true});
  await assert.rejects(s.rental(10),/audit failure/);
  assert.deepEqual(s.records(),initial);
  assert.deepEqual(s.deletedObjects,[]);
});

test("customer archive and restore are reversible, linked subscriptions are preserved and permanent cascade is blocked",async()=>{
  const s=setup();
  assert.equal((await s.customer(1)).status,409);
  assert.equal((await s.archiveCustomer(1)).ok,true);
  assert.ok(s.records().customers[0].deletedAt);
  assert.deepEqual(s.records().rentals,fixture().rentals);
  assert.deepEqual(s.records().payments,fixture().payments);
  assert.deepEqual(s.records().walletBalances,fixture().walletBalances);
  assert.equal((await s.customer(1)).status,409);
  assert.equal((await s.restoreCustomer(1)).ok,true);
  assert.deepEqual(s.records().customers,fixture().customers);
  assert.equal((await s.archiveCustomer(2)).ok,true);
  assert.equal((await s.customer(2,false)).status,400);
  assert.equal((await s.customer(2)).ok,true);
  assert.deepEqual(s.records().customers,[{id:1,deletedAt:null}]);
  assert.equal(s.records().whatsappLogs.find(x=>x.id===51).customerId,null);
});

test("subscription archive preserves all operational state, ledger, receipts, and inventory; restore exact",async()=>{
  const s=setup();
  const before=fixture();
  assert.equal((await s.archiveRental(10)).ok,true);
  const archived=s.records();
  assert.ok(archived.rentals[0].deletedAt);
  assert.deepEqual({...archived.rentals[0],deletedAt:null},before.rentals[0]);
  for (const key of ["payments","whatsappLogs","walletTransactions","walletBalances","profiles","accounts","customers"]) assert.deepEqual(archived[key],before[key]);
  assert.deepEqual(s.deletedObjects,[]);
  assert.equal((await s.restoreRental(10)).ok,true);
  assert.deepEqual(s.records().rentals,before.rentals);
});

test("deleting a stale rental cannot release a profile assigned to another active rental",async()=>{
  const initial=fixture();
  initial.rentals[1].profileId=30;initial.rentals[1].accountId=40;initial.profiles[0].currentRentalId=11;
  const s=setup(initial);
  assert.equal((await s.archiveRental(10)).ok,true);
  assert.equal((await s.rental(10)).ok,true);
  assert.equal(s.records().profiles[0].currentRentalId,11);
  assert.equal(s.records().accounts[0].status,"RENTED");
});

test("non-admin and invalid rental ID are rejected without changes",async()=>{
  const s=setup(fixture(),{role:"EMPLOYEE"});
  assert.equal((await s.rental(10)).status,403);
  const a=setup();
  assert.equal((await a.rental(-1)).status,400);
  assert.deepEqual(a.records(),fixture());
});

test("archive-aware sales, operational filters and financial reporting remain separate", async () => {
  const sales = await readFile(new URL("../src/app/api/sales/route.ts", import.meta.url), "utf8");
  const dashboard = await readFile(new URL("../src/app/api/admin-data/route.ts", import.meta.url), "utf8");
  const daily = await readFile(new URL("../src/lib/engine.ts", import.meta.url), "utf8");
  assert.ok(sales.indexOf("existingCustomer?.deletedAt") < sales.indexOf("async function processWalletDeduction"));
  assert.match(sales,/eq\(rentals\.customerId, customer\.id\), eq\(rentals\.platformId, platformId\), isNull\(rentals\.deletedAt\)/);
  assert.match(dashboard,/revenueConfirmed \+= amt/);
  assert.match(dashboard,/if \(!archivedRentalIds\.has\(p\.rentalId\)\) pendingPaymentsCount\+\+/);
  assert.match(actions,/\["confirmPayment", "rejectPayment"\].*includes\(action\)/);
  assert.match(actions,/target\?\.deletedAt/);
  assert.match(daily,/lt\(rentals\.endDate, now\), isNull\(rentals\.deletedAt\)/);
});

test("revocation failure blocks archive without changing real or synthetic records",async()=>{
 const s=setup(undefined,{failRevoke:true});
 assert.equal((await s.archiveRental(10)).status,503);
 assert.equal((await s.archiveCustomer(1)).status,503);
 assert.deepEqual(s.records(),fixture());
 assert.deepEqual(s.deletedObjects,[]);
});


test("a confirmed unarchived image cannot be deleted even through permanent subscription deletion",async()=>{
  const initial=fixture();
  initial.rentals[0].deletedAt=new Date();
  initial.payments[0].status="CONFIRMED";
  const s=setup(initial);
  assert.equal((await s.rental(10)).status,409);
  assert.deepEqual(s.records(),initial);
  assert.deepEqual(s.deletedObjects,[]);
  const acknowledged=structuredClone(initial);
  acknowledged.payments[0].receiptImageData="tg://archived";
  const archived=setup(acknowledged);
  assert.equal((await archived.rental(10)).ok,true);
  assert.deepEqual(archived.deletedObjects,[]);
  assert.deepEqual(archived.records().walletBalances,initial.walletBalances);
});
