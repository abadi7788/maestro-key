"use client";
import { useEffect, useRef, useState } from "react";
import {createPortal} from "react-dom";
import {KeyRound,X} from "lucide-react";
import {registerCardNoticeHandler,type CardNotice} from "@/lib/card-notice";
type Pending={notice:CardNotice;resolve:(accepted:boolean)=>void};
export default function CardNoticeDialog(){
  const active=useRef<Pending|null>(null);
  const [request,setRequest]=useState<Pending|null>(null);
  function dismiss(accepted:boolean){
    const current=active.current;
    active.current=null;
    setRequest(null);
    current?.resolve(accepted);
  }
  useEffect(()=>{
    const unregister=registerCardNoticeHandler(notice=>new Promise(resolve=>{
      if(active.current){resolve(false);return}
      const p={notice,resolve};active.current=p;setRequest(p);
    }));
    return ()=>{unregister();const p=active.current;active.current=null;p?.resolve(false)};
  },[]);
  useEffect(()=>{
    if(!request)return;
    const close=(e:KeyboardEvent)=>{if(e.key==="Escape")dismiss(false)};
    document.addEventListener("keydown",close);
    return ()=>document.removeEventListener("keydown",close);
  },[request]);
  if(!request||typeof document==="undefined")return null;
  const {notice}=request;
  return createPortal(
    <div className="fixed inset-0 z-[150] flex items-end justify-center bg-black/65 p-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] backdrop-blur-sm sm:items-center" onClick={()=>dismiss(false)}>
      <section role="dialog" aria-modal="true" aria-labelledby="card-notice-title" dir="rtl" onClick={e=>e.stopPropagation()} className="w-full max-w-sm rounded-3xl border border-blue-500/20 bg-[#101827] p-5 shadow-[0_18px_70px_rgba(0,0,0,.65)]">
        <div className="flex items-center justify-between">
          <div className="grid h-11 w-11 place-items-center rounded-2xl bg-blue-500/15 text-blue-300"><KeyRound size={23}/></div>
          <button type="button" aria-label="إغلاق" className="rounded-full bg-white/5 p-2 text-slate-300" onClick={()=>dismiss(false)}><X size={16}/></button>
        </div>
        <div className="mt-3">
          <small className="text-xs font-bold text-blue-300">بطاقة الاشتراك الذكية</small>
          <h2 id="card-notice-title" className="mt-1 text-xl font-black text-white">{notice.title}</h2>
          <p className="mt-2 text-sm leading-7 text-slate-300">{notice.message}</p>
        </div>
        <div className="mt-5 grid gap-2">
          <button type="button" autoFocus onClick={()=>dismiss(Boolean(notice.actionLabel))} className="btn-primary w-full">{notice.actionLabel||"حسناً"}</button>
          {notice.actionLabel&&<button type="button" onClick={()=>dismiss(false)} className="btn-ghost w-full">{notice.cancelLabel||"إلغاء"}</button>}
        </div>
      </section>
    </div>,document.body);
}
