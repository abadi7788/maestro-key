// Central policy for authenticated UI refresh; Web Push delivery is unchanged.
export const ALERT_FALLBACK_MS = 15000;
export const PAGE_FALLBACK_MS = 25000;
export const PAGE_PUSH_MS = 45000;
export const DATA_CHANGED_EVENT = "maestro-data-changed";
export const PUSH_STATE_EVENT = "maestro-push-state";
let pushRegistered = false;
export function setPushRegistered(value:boolean){
  if(pushRegistered===value)return;
  pushRegistered=value;
  if(typeof window!=="undefined")window.dispatchEvent(new Event(PUSH_STATE_EVENT));
}
export function hasPushRegistration(){return pushRegistered;}
export function mayPollAlerts(visible:boolean,online:boolean,registered:boolean){return online&&(visible||!registered);}
export function pageRefreshMs(base=PAGE_FALLBACK_MS,registered=hasPushRegistration()){return registered?Math.max(base,PAGE_PUSH_MS):base;}
export function canForegroundRefresh(){return typeof document!=="undefined"&&document.visibilityState==="visible"&&(typeof navigator==="undefined"||navigator.onLine!==false);}
export type RefreshReason="poll"|"focus"|"event"|"initial";
/** Coalesce overlapping refreshes; mutations during an in-flight request get a trailing refresh. */
export function createRefreshGate(refresh:()=>void|Promise<void>,canRun:(reason:RefreshReason)=>boolean,now:()=>number=Date.now){
 let active=false,pendingEvent=false,disposed=false,lastStart=-Infinity;
 const run=async(reason:RefreshReason)=>{
  if(disposed||!canRun(reason))return;
  if(active){if(reason==="event")pendingEvent=true;return;}
  if((reason==="focus"||reason==="poll")&&now()-lastStart<1000)return;
  active=true;lastStart=now();
  try{await refresh();}catch{}finally{
   active=false;
   if(pendingEvent){pendingEvent=false;void run("event");}
  }
 };
 return {run,dispose(){disposed=true;pendingEvent=false;}};
}
