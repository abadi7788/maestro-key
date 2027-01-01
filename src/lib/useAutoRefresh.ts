"use client";
import {useEffect,useRef} from "react";
import {canForegroundRefresh,createRefreshGate,DATA_CHANGED_EVENT,pageRefreshMs,PUSH_STATE_EVENT} from "./polling-policy";
/** Foreground fallback 25s without push, 45s with push; actual changes/focus/online refresh immediately. */
export function useAutoRefresh(cb:()=>void|Promise<void>,ms=25000){
 const ref=useRef(cb);
 useEffect(()=>{ref.current=cb;});
 useEffect(()=>{
  let timer:ReturnType<typeof setTimeout>|undefined;
  const gate=createRefreshGate(()=>ref.current(),canForegroundRefresh);
  const stop=()=>{if(timer!==undefined)clearTimeout(timer);timer=undefined;};
  const schedule=()=>{stop();if(!canForegroundRefresh())return;timer=setTimeout(()=>{void gate.run("poll");schedule();},pageRefreshMs(ms));};
  const resume=()=>{if(canForegroundRefresh())void gate.run("focus");schedule();};
  const changed=()=>{void gate.run("event");};
  schedule();
  document.addEventListener("visibilitychange",resume);
  window.addEventListener("focus",resume);window.addEventListener("online",resume);window.addEventListener("offline",stop);
  window.addEventListener(DATA_CHANGED_EVENT,changed);window.addEventListener(PUSH_STATE_EVENT,schedule);
  return ()=>{gate.dispose();stop();document.removeEventListener("visibilitychange",resume);window.removeEventListener("focus",resume);window.removeEventListener("online",resume);window.removeEventListener("offline",stop);window.removeEventListener(DATA_CHANGED_EVENT,changed);window.removeEventListener(PUSH_STATE_EVENT,schedule);};
 },[ms]);
}
