"use client";

import { useEffect, useState } from "react";
import BrandLogo from "@/components/BrandLogo";

export default function StartupScreen() {
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    const timeout = window.setTimeout(() => setSlow(true), 7000);
    return () => window.clearTimeout(timeout);
  }, []);

  return (
    <main
      dir="rtl"
      className="relative flex min-h-dvh items-center justify-center overflow-hidden bg-[#070b14] px-6 text-center"
      style={{
        backgroundImage:
          "radial-gradient(ellipse at 75% 28%, rgba(47,123,255,.10), transparent 46%), radial-gradient(ellipse at 20% 75%, rgba(255,64,85,.07), transparent 48%)",
      }}
    >
      <div className="relative flex flex-col items-center">
        <div className="relative flex h-44 w-44 items-center justify-center" aria-hidden="true">
          <span className="absolute inset-0 rounded-full border border-white/10" />
          <span
            className="absolute inset-0 rounded-full motion-safe:animate-spin"
            style={{
              background: "conic-gradient(from 30deg, #2f7bff, transparent 30%, transparent 46%, #ff4055 52%, transparent 78%, transparent)",
              mask: "radial-gradient(farthest-side, transparent calc(100% - 2px), #000 calc(100% - 1px))",
              animationDuration: "2.4s",
            }}
          />
          <BrandLogo size={142} />
        </div>
        <span className="mt-7 text-2xl font-black tracking-tight text-white" dir="ltr">
          Maestro <span className="text-[#6ca8ff]">Key</span>
        </span>
        <div role="status" aria-live="polite" className="mt-4 flex min-h-14 flex-col items-center gap-2">
          <p className="text-sm font-semibold text-slate-200">
            {slow ? "الاتصال يأخذ وقتاً أطول…" : "جاري الاتصال…"}
          </p>
          <p className="text-xs text-slate-400">
            {slow ? "تأكد من الإنترنت إذا استمر الانتظار" : "جاري تجهيز حسابك"}
          </p>
        </div>
      </div>
    </main>
  );
}
