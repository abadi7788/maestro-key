import test from "node:test";
import assert from "node:assert/strict";
import { uploadTempReceipt, isStorageRef } from "../src/lib/supabase-storage.ts";
const sample="data:image/png;base64,iVBORw0KGgo=";
test("receipt storage never returns an inline data URL when not configured or invalid", async () => {
  const before={url:process.env.SUPABASE_URL,key:process.env.SUPABASE_SERVICE_ROLE_KEY}, fetchBefore=globalThis.fetch;
  try {
    delete process.env.SUPABASE_URL;delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    globalThis.fetch=()=>{throw Error("must not call network")};
    await assert.rejects(uploadTempReceipt(sample));
    process.env.SUPABASE_URL="https://storage.example.invalid";process.env.SUPABASE_SERVICE_ROLE_KEY="synthetic-key";
    await assert.rejects(uploadTempReceipt("data:image/png;broken"),/غير صالحة/);
    let calls=0;globalThis.fetch=async()=>{calls++;return new Response("",{status:200})};
    const ref=await uploadTempReceipt(sample,"test");
    assert.ok(isStorageRef(ref));assert.doesNotMatch(ref,/data:image/);assert.equal(calls,2);
    globalThis.fetch=async()=>new Response("fake error",{status:503});
    await assert.rejects(uploadTempReceipt(sample),/فشل رفع السند/);
  }finally {
    if(before.url===undefined)delete process.env.SUPABASE_URL;else process.env.SUPABASE_URL=before.url;
    if(before.key===undefined)delete process.env.SUPABASE_SERVICE_ROLE_KEY;else process.env.SUPABASE_SERVICE_ROLE_KEY=before.key;
    globalThis.fetch=fetchBefore;
  }
});
