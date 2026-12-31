// Card-specific dialogs are rendered inside the application, never as browser alerts.
export type CardNotice = {
  title:string;
  message:string;
  actionLabel?:string;
  cancelLabel?:string;
};
type NoticeHandler=(notice:CardNotice)=>Promise<boolean>;
let handler:NoticeHandler|null=null;
export function registerCardNoticeHandler(next:NoticeHandler) {
  handler=next;
  return ()=>{if(handler===next)handler=null;};
}
export function askCardNotice(notice:CardNotice):Promise<boolean>{
  // If the protected application is no longer mounted, do not send a fallback.
  return handler?handler(notice):Promise.resolve(false);
}
