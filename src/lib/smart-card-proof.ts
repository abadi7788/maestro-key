import { createHmac, timingSafeEqual } from "node:crypto";
export const CARD_PROOF_NAME="maestro_card_session";
const TTL=12*3600;
function signature(key:string,token:string,userId:number,passwordHash:string,expires:number){
  return createHmac("sha256",key).update(JSON.stringify(["maestro-card-proof-v1",token,userId,passwordHash,expires])).digest("base64url");
}
export function createProof(key:string|undefined,token:string,userId:number,passwordHash:string,now=Date.now()):string|null{
  if(!key||key.length<40||!token||!passwordHash)return null;
  const expires=Math.floor(now/1000)+TTL;
  return expires+"."+signature(key,token,userId,passwordHash,expires);
}
export function verifyProof(key:string|undefined,proof:string|undefined,token:string|undefined,userId:number,passwordHash:string,now=Date.now()){
  if(!key||key.length<40||!proof||!token||!passwordHash)return false;
  const parts=proof.split(".");if(parts.length!==2)return false;
  const expires=Number(parts[0]);if(!Number.isSafeInteger(expires)||expires<=Math.floor(now/1000)||expires>Math.floor(now/1000)+TTL)return false;
  const expected=signature(key,token,userId,passwordHash,expires),actual=parts[1];
  if(!/^[A-Za-z0-9_-]{43}$/.test(actual))return false;
  return timingSafeEqual(Buffer.from(expected),Buffer.from(actual));
}
export function proofCookie(value:string|null){
  return CARD_PROOF_NAME+"="+(value||"")+"; Path=/api; HttpOnly; Secure; SameSite=Strict; Max-Age="+(value?TTL:0);
}
