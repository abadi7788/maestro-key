import assert from "node:assert/strict";
import test from "node:test";
import { accountInventory, stockGroups } from "../src/lib/inventory-overview";

const now=Date.parse("2027-01-02T00:00:00Z");
const full={id:1,platformId:1,type:"FULL",status:"AVAILABLE",deliveryKind:"CREDENTIALS"};
const profile={...full,id:2,type:"PROFILE",profiles:[{status:"AVAILABLE",isOccupied:false},{status:"SOLD",isOccupied:true},{status:"AVAILABLE",isOccupied:false,currentRentalId:99}]};
test("full account can be used for exactly one sale, held and password change are not sellable",()=>{
  assert.equal(accountInventory(full,now).available,1);
  assert.equal(accountInventory({...full,status:"RENTED"},now).state,"full");
  assert.equal(accountInventory({...full,status:"AVAILABLE",currentRentals:[{}]},now).reserved,1);
  assert.equal(accountInventory({...full,status:"NEEDS_PASSWORD_CHANGE"},now).available,0);
});
test("only real profile rows count; active or assigned profile is reserved",()=>{
  const r=accountInventory(profile,now);assert.equal(r.available,1);assert.equal(r.reserved,2);assert.equal(r.capacity,3);assert.equal(r.state,"partial");
  assert.equal(accountInventory({...profile,profiles:[]},now).available,0);
  assert.equal(accountInventory({...profile,expiryDate:new Date(now)},now).available,0);
  assert.equal(accountInventory({...profile,status:"NEEDS_PASSWORD_CHANGE"},now).blocked,1);
  assert.equal(accountInventory({...profile,profiles:[{status:"AVAILABLE",isOccupied:false,rental:{status:"ENDED"}}]},now).reserved,1);
});
test("direct finite links count remaining uses, unlimited sources never show low stock",()=>{
  const link={...full,id:3,deliveryKind:"INVITE_LINK",inviteLink:"example",maxUses:4,usedCount:3};
  assert.equal(accountInventory(link,now).available,1);
  assert.equal(accountInventory({...link,maxUses:null},now).unlimited,true);
  assert.equal(accountInventory({...link,usedCount:4},now).state,"full");
  assert.equal(accountInventory({...link,status:"RENTED",maxUses:null},now).unlimited,false);
  assert.equal(accountInventory({...link,inviteLink:null},now).available,0);
});
test("digital keys respect max uses and missing key flag",()=>{
  const code={...full,id:4,deliveryKind:"LICENSE_KEY",hasLicenseKey:true,maxUses:1,usedCount:0};
  assert.equal(accountInventory(code,now).available,1);
  assert.equal(accountInventory({...code,hasLicenseKey:false},now).available,0);
  assert.equal(accountInventory({...code,usedCount:1},now).state,"full");
});
test("service groups include empty inventory services but never mark manual services out of stock",()=>{
  const groups=stockGroups([full,profile,{...full,id:5,platformId:2,isDeleted:true}],[
    {id:1,name:"demo"},{id:2,name:"empty"},{id:3,name:"manual",deliveryMode:"ON_DEMAND_EMAIL"},
  ],now);
  assert.equal(groups[0].warning,"low");assert.equal(groups[0].available,2);assert.equal(groups[0].reserved,2);
  assert.equal(groups[1].warning,"empty");assert.equal(groups[1].accounts.length,0);
  assert.equal(groups[2].warning,"manual");
});
