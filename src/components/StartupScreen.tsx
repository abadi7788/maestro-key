"use client";

import { useEffect, useState } from "react";
import styles from "./StartupScreen.module.css";

export default function StartupScreen() {
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    const timeout = window.setTimeout(() => setSlow(true), 9000);
    return () => window.clearTimeout(timeout);
  }, []);

  return (
    <main dir="rtl" className={styles.screen}>
      <div className={styles.artwork}>
        {/* The supplied artwork itself is the launch screen; its aspect ratio is never distorted. */}
        <img
          className={styles.picture}
          src="/startup-reference.webp"
          alt="Maestro Key"
          width={914}
          height={1721}
          loading="eager"
          fetchPriority="high"
          decoding="async"
        />
        <span className={styles.blueLight} aria-hidden="true" />
        <span className={styles.redLight} aria-hidden="true" />
        <span className={styles.blueDot} aria-hidden="true" />
        <span className={styles.whiteDot} aria-hidden="true" />
        <span className={styles.redDot} aria-hidden="true" />
        <span className={styles.srOnly} role="status" aria-live="polite">جاري الاتصال بالنظام</span>
        {slow && <p className={styles.hint}>تأكد من اتصال الإنترنت إذا استمر الانتظار</p>}
      </div>
    </main>
  );
}
