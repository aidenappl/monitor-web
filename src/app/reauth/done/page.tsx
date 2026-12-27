"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faCircleCheck } from "@fortawesome/free-solid-svg-icons";
import { announceSignedIn, browserEnv } from "@/tools/reauth.tools";

const API_BASE = (process.env.NEXT_PUBLIC_MONITOR_API_URL || "").replace(/\/+$/, "");

/**
 * /reauth/done — where the sign-in popup (components/Reauth.tsx) lands:
 * monitor-core's SSO callback redirects here, on THIS web origin, with the new
 * session cookies set. It tells the window that opened it (postMessage with
 * this origin as the target, and the mon-auth BroadcastChannel in case the
 * opener link was severed), then closes. Browsers refuse window.close() for a
 * window a script didn't open, so the copy below is the fallback.
 */
export default function ReauthDonePage() {
  const [stayed, setStayed] = useState(false);
  useEffect(() => {
    announceSignedIn(browserEnv(API_BASE));
    window.close();
    const t = setTimeout(() => setStayed(true), 400);
    return () => clearTimeout(t);
  }, []);

  return (
    <main className="flex min-h-[var(--app-vh)] items-center justify-center px-4">
      <div className="w-full max-w-sm rounded-xl border border-border-strong bg-surface p-6 text-center shadow-sm">
        <FontAwesomeIcon icon={faCircleCheck} className="mx-auto mb-3 h-8 w-8 text-healthy" aria-hidden />
        <h1 className="text-lg font-semibold text-primary">You&apos;re signed in again</h1>
        <p className="mt-2 text-sm text-secondary" aria-live="polite">
          {stayed ? "You can close this window and carry on where you were." : "Taking you back…"}
        </p>
        {stayed && (
          <p className="mt-4 text-sm">
            <Link href="/" className="font-medium text-[#3b82f6] underline underline-offset-2">
              Open Monitor
            </Link>
          </p>
        )}
      </div>
    </main>
  );
}
