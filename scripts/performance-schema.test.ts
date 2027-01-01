import test from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { ensureSchemaOnPool } from "../src/lib/schema-check";
function mockPool(row: Record<string,unknown>, missingTrash=false) {
 const statements:string[]=[];
 const pool={
  async query(sql:string){
   statements.push(sql);
   if(sql.includes("FROM public._schema_meta"))return {rows:[row]};
   if(missingTrash&&sql.includes('SELECT deleted_at FROM public."customers"'))throw Object.assign(new Error("column missing"),{code:"42703"});
   return {rows:[]};
  },
  async connect(){throw new Error("Unexpected full schema setup in healthy test");},
 } as unknown as Pool;
 return {pool,statements};
}
// Baseline healthy sequence: meta, 2 column probes, DDL, cleanup = 5 SQL calls.
test("healthy schema has two SQL statements instead of five, and repeat is cached",async()=>{
 const {pool,statements}=mockPool({version:6,customers_deleted_at:true,rentals_deleted_at:true,queue_exists:true});
 await ensureSchemaOnPool(pool,{label:"synthetic"});
 assert.equal(statements.length,2);
 assert.match(statements[0],/pg_catalog.pg_attribute/);
 assert.match(statements[1],/UPDATE _ha_sync_queue/);
 assert.ok(!statements.some(x=>x.startsWith("CREATE TABLE")));
 await ensureSchemaOnPool(pool,{label:"synthetic"});
 assert.equal(statements.length,2);
});
test("older schema still heals missing trash column and missing queue, then advances version",async()=>{
 const {pool,statements}=mockPool({version:5,customers_deleted_at:false,rentals_deleted_at:true,queue_exists:false},true);
 await ensureSchemaOnPool(pool,{label:"synthetic"});
 assert.ok(statements.some(x=>x.includes('ALTER TABLE public."customers" ADD COLUMN IF NOT EXISTS deleted_at')));
 assert.ok(statements.some(x=>x.includes("INSERT INTO _schema_meta")));
 assert.ok(statements.some(x=>x.includes("CREATE TABLE IF NOT EXISTS _ha_sync_queue")));
 assert.ok(statements.some(x=>x.includes("UPDATE _ha_sync_queue")));
 assert.ok(!statements.some(x=>x.includes('SELECT deleted_at FROM public."rentals"')));
});
