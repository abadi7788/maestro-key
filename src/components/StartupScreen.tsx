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
      <svg
        aria-hidden="true"
        className={styles.cornerLights}
        viewBox="0 0 914 1721"
        preserveAspectRatio="none"
        fill="none"
      >
        <defs>
          <linearGradient id="mk-startup-blue" x1="0" y1="345" x2="535" y2="0" gradientUnits="userSpaceOnUse">
            <stop stopColor="#083ee8" stopOpacity=".1" />
            <stop offset=".34" stopColor="#126cff" />
            <stop offset=".47" stopColor="#38e7ff" />
            <stop offset=".62" stopColor="#0755ff" />
            <stop offset="1" stopColor="#15399b" stopOpacity="0" />
          </linearGradient>
          <linearGradient id="mk-startup-red" x1="150" y1="1721" x2="914" y2="1210" gradientUnits="userSpaceOnUse">
            <stop stopColor="#7b1423" stopOpacity="0" />
            <stop offset=".28" stopColor="#c60c28" stopOpacity=".48" />
            <stop offset=".57" stopColor="#ff1839" />
            <stop offset=".69" stopColor="#ff7d80" />
            <stop offset=".82" stopColor="#ed182b" />
            <stop offset="1" stopColor="#640c26" stopOpacity=".08" />
          </linearGradient>
          <filter id="mk-startup-blur">
            <feGaussianBlur stdDeviation="16" />
          </filter>
        </defs>
        <g strokeLinecap="round">
          <path d="M-38 321 C105 166 233 78 554 -22" stroke="url(#mk-startup-blue)" strokeWidth="22" filter="url(#mk-startup-blur)" opacity=".67" />
          <path d="M-38 321 C105 166 233 78 554 -22" stroke="url(#mk-startup-blue)" strokeWidth="2.8" />
          <path d="M-15 193 C74 82 157 20 247 -22" stroke="url(#mk-startup-blue)" strokeWidth="2" opacity=".78" />
          <path d="M-30 414 C79 237 206 132 382 75" stroke="url(#mk-startup-blue)" strokeWidth="1.8" opacity=".32" />

          <path d="M965 1120 C886 1387 760 1507 488 1612 C286 1690 79 1730 -62 1750" stroke="url(#mk-startup-red)" strokeWidth="24" filter="url(#mk-startup-blur)" opacity=".68" />
          <path d="M965 1120 C886 1387 760 1507 488 1612 C286 1690 79 1730 -62 1750" stroke="url(#mk-startup-red)" strokeWidth="3.3" />
          <path d="M960 1327 C834 1539 678 1652 415 1750" stroke="url(#mk-startup-red)" strokeWidth="2" opacity=".6" />
          <path d="M956 1470 C855 1604 755 1679 630 1750" stroke="url(#mk-startup-red)" strokeWidth="1.5" opacity=".44" />
        </g>
      </svg>

      <div className={styles.content}>
        <div className={styles.emblem}>
          <span className={styles.halo} aria-hidden="true" />
          <span className={styles.reflection} aria-hidden="true" />
          <img className={styles.logo} src="/logo.png" alt="Maestro Key" width={720} height={720} />
        </div>

        <div className={styles.status} role="status" aria-live="polite">
          <p className={styles.title}>جاري الاتصال بالنظام</p>
          <div className={styles.dots} aria-hidden="true" dir="ltr">
            <span className={styles.dot} />
            <span className={styles.dot} />
            <span className={styles.dot} />
          </div>
          {slow && <p className={styles.hint}>تأكد من اتصال الإنترنت إذا استمر الانتظار</p>}
        </div>
      </div>
    </main>
  );
}
