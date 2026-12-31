/** The main system stores only a non-secret version and keyed fingerprint.
 * This contract is independent of the UI/database so timeout handling is testable. */
export type CardState = {
  version:number; fingerprint:string; state:"issuing"|"active"|"revoked"; expiresAt:number|null;
};
type StateStore = { read: (id:number)=>Promise<CardState|null>; write:(id:number,s:CardState)=>Promise<void> };
export function cardLifecycle(store:StateStore, remote:{
  publish:(id:number,version:number)=>Promise<{link:string;message:string}>;
  revoke:(id:number,version:number)=>Promise<void>;
}, clock:()=>number=Date.now) {
  const next=(v=0)=>Math.max(clock(),v+1);
  async function revoke(id:number){
    const old=await store.read(id);
    if(!old||old.state==="revoked")return;
    if(old.expiresAt!==null&&old.expiresAt<=clock()){
      await store.write(id,{...old,state:"revoked",fingerprint:""});return;
    }
    const version=next(old.version);
    await remote.revoke(id,version); // errors intentionally propagate before the state changes
    await store.write(id,{version,fingerprint:"",state:"revoked",expiresAt:null});
  }
  async function publish(id:number,fingerprint:string,expiresAt:number|null){
    const old=await store.read(id);
    if(old&&old.state!=="revoked"&&old.fingerprint!==fingerprint)await revoke(id);
    const latest=await store.read(id);
    const same=latest&&latest.state!=="revoked"&&latest.fingerprint===fingerprint;
    const version=same?latest.version:next(latest?.version);
    const pending:CardState={version,fingerprint,state:"issuing",expiresAt};
    if(!same)await store.write(id,pending); // durable before remote call; uncertain success is still tracked
    const result=await remote.publish(id,version);
    await store.write(id,{...pending,state:"active"});
    return result;
  }
  return {publish,revoke};
}
