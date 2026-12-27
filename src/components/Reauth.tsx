"use client";

// Signing in again OVER the page. Mounted once in the root layout; fetchApi
// asks it (tools/session.tools.ts `requestReauth`) when:
//
//  - "expired": a request still answered 401 after the refresh failed, in a tab
//    that had a session — "You've been signed out";
//  - "stepup":  monitor-core answered 403 4011 reauth_required —
//    "Confirm it's you".
//
// Password stays inline (expired only: a step-up is for an account WITHOUT a
// password). SSO opens monitor-core's login on the control plane in a popup
// (tools/reauth.tools.ts) that lands on /reauth/done, and only from a click.
// Nothing here navigates the page, except "sign in in this tab" after a
// blocked popup, which says first that unsaved changes are lost. Once the
// person is signed in, every request that was waiting is sent once more.

import { useCallback, useEffect, useRef, useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faLock, faTriangleExclamation, faUpRightFromSquare } from "@fortawesome/free-solid-svg-icons";
import { Modal } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useAuth } from "@/store/hooks";
import { reqGetIdentities, reqGetSSOConfig, reqLogin } from "@/services/auth.service";
import type { SSOProviderConfig } from "@/types/auth.types";
import { browserEnv, listenForSignIn, openSignInPopup, signInURL } from "@/tools/reauth.tools";
import {
  setReauthHandler,
  sessionUserId,
  type ReauthKind,
} from "@/tools/session.tools";

const API_BASE = (process.env.NEXT_PUBLIC_MONITOR_API_URL || "").replace(/\/+$/, "");

/** Read by settings/security on return from the in-tab fallback. */
export const REAUTH_STARTED_KEY = "mon-reauth-started-at";

/**
 * Whether this browser is signed in now, asked straight of /auth/self with a
 * bare fetch — NOT fetchApi, whose 401 path would ask this dialog again.
 * Returns the user id, or null.
 */
async function signedInUserId(): Promise<number | null> {
  try {
    const res = await fetch("/api/monitor/auth/self", { credentials: "include", cache: "no-store" });
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    return body?.success === true && typeof body.data?.id === "number" ? body.data.id : null;
  } catch {
    return null;
  }
}

function providerName(p: SSOProviderConfig): string {
  return p.display_name?.replace(/^(continue|sign in) with /i, "").trim() || p.name;
}

type SsoState =
  | { kind: "idle" }
  | { kind: "waiting"; provider: SSOProviderConfig }
  | { kind: "blocked"; provider: SSOProviderConfig };

function PasswordStep({ email, onDone }: { email: string; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res = await reqLogin(email, password);
    setBusy(false);
    if (res.success) {
      onDone();
      return;
    }
    setPassword("");
    setError(
      res.status === 401 || res.status === 400
        ? "That password didn't work."
        : res.status === 429
          ? "Too many attempts. Wait a minute and try again."
          : res.error_message || "Sign-in failed.",
    );
  };

  return (
    <form className="space-y-3" onSubmit={submit}>
      <Input
        label={`Password for ${email}`}
        type="password"
        autoComplete="current-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        error={error ?? undefined}
      />
      <Button type="submit" loading={busy} disabled={!password} className="w-full">
        Sign in
      </Button>
    </form>
  );
}

function ReauthChoices({
  kind,
  email,
  onDone,
}: {
  kind: ReauthKind;
  email: string | null;
  onDone: () => void;
}) {
  const [providers, setProviders] = useState<SSOProviderConfig[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [state, setState] = useState<SsoState>({ kind: "idle" });
  const [reload, setReload] = useState(0);
  const doneRef = useRef(onDone);
  useEffect(() => {
    doneRef.current = onDone;
  }, [onDone]);

  // The providers to offer: every enabled one when signed out; for a step-up,
  // only the ones linked to this account (signing in as anyone else proves
  // nothing about this one).
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      reqGetSSOConfig(),
      kind === "stepup" ? reqGetIdentities() : Promise.resolve(null),
    ]).then(([cfg, ids]) => {
      if (cancelled) return;
      if (!cfg.success || !Array.isArray(cfg.data?.providers)) {
        setLoadError(cfg.success ? "The sign-in options came back in an unexpected shape." : cfg.error_message);
        return;
      }
      let list = [...cfg.data.providers].sort((a, b) => a.sort_order - b.sort_order);
      if (ids && ids.success) {
        const linked = new Set(ids.data.map((i) => i.provider));
        list = list.filter((p) => linked.has(p.name));
      }
      setLoadError(null);
      setProviders(list);
    });
    return () => {
      cancelled = true;
    };
  }, [kind, reload]);

  // While the popup is open: its message (or BroadcastChannel) finishes the
  // dialog, and so does coming back to this window signed in — a popup whose
  // message never arrived must not leave the person stuck.
  const waiting = state.kind === "waiting";
  useEffect(() => {
    if (!waiting) return;
    const off = listenForSignIn(() => doneRef.current(), browserEnv(API_BASE));
    const onFocus = () => {
      void signedInUserId().then((id) => id != null && doneRef.current());
    };
    window.addEventListener("focus", onFocus);
    return () => {
      off();
      window.removeEventListener("focus", onFocus);
    };
  }, [waiting]);

  const start = (p: SSOProviderConfig) => {
    const r = openSignInPopup(p.login_url, browserEnv(API_BASE));
    if (r === "invalid") {
      setLoadError("This provider's sign-in link is invalid.");
      return;
    }
    setState(r === "opened" ? { kind: "waiting", provider: p } : { kind: "blocked", provider: p });
  };

  if (state.kind === "waiting") {
    return (
      <div className="space-y-4" aria-live="polite">
        <div className="flex items-start gap-3 rounded-lg border border-border bg-surface-elevated p-3 text-sm text-secondary">
          <Spinner size={16} label="Waiting for sign-in" className="mt-0.5 shrink-0" />
          <span>
            Finish signing in with {providerName(state.provider)} in the other window. This page picks up where you
            left off.
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="secondary" onClick={() => start(state.provider)}>
            Open it again
          </Button>
          <Button type="button" variant="ghost" onClick={() => setState({ kind: "idle" })}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  if (state.kind === "blocked") {
    const here = window.location.pathname + window.location.search;
    const inTab = signInURL(state.provider.login_url, browserEnv(API_BASE).apiOrigin, here);
    return (
      <div className="space-y-4" role="alert">
        <div className="flex items-start gap-3 rounded-lg border border-[#f59e0b]/30 bg-[#f59e0b]/10 p-3 text-sm text-secondary">
          <FontAwesomeIcon icon={faTriangleExclamation} className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <span>
            Your browser blocked the sign-in window. Allow pop-ups for <b>{window.location.host}</b>, then try again.
          </span>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" onClick={() => start(state.provider)}>
            Try again
          </Button>
          <Button type="button" variant="ghost" onClick={() => setState({ kind: "idle" })}>
            Back
          </Button>
        </div>
        {inTab && (
          <p className="text-xs text-muted">
            Or{" "}
            <button
              type="button"
              className="font-medium text-[#3b82f6] underline underline-offset-2"
              onClick={() => {
                try {
                  sessionStorage.setItem(REAUTH_STARTED_KEY, String(Date.now()));
                } catch {
                  // Only costs a note on the way back.
                }
                window.location.assign(inTab);
              }}
            >
              sign in in this tab
            </button>
            . You come back to this page, but unsaved changes on it will be lost.
          </p>
        )}
      </div>
    );
  }

  const offerPassword = kind === "expired" && !!email;
  return (
    <div className="space-y-4">
      {offerPassword && <PasswordStep email={email} onDone={onDone} />}
      {loadError ? (
        <div className="space-y-2 text-sm" role="alert">
          <p className="text-secondary">Couldn&apos;t load the single sign-on options: {loadError}</p>
          <Button type="button" size="sm" variant="secondary" onClick={() => setReload((n) => n + 1)}>
            Retry
          </Button>
        </div>
      ) : providers == null ? (
        <div className="h-10 animate-pulse rounded-lg bg-surface-elevated" aria-hidden />
      ) : providers.length > 0 ? (
        <>
          {offerPassword && (
            <div className="flex items-center gap-3 text-xs text-muted">
              <span className="h-px flex-1 bg-border" />
              or
              <span className="h-px flex-1 bg-border" />
            </div>
          )}
          <div className="space-y-2">
            {providers.map((p) => (
              <button
                key={p.name}
                type="button"
                onClick={() => start(p)}
                className="flex w-full items-center justify-center gap-2 rounded-lg border border-border-strong bg-surface px-4 py-2.5 text-sm font-medium text-primary hover:bg-surface-elevated focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3b82f6]"
              >
                {kind === "stepup" ? "Confirm with" : "Sign in again with"} {providerName(p)}
                <FontAwesomeIcon icon={faUpRightFromSquare} className="h-3 w-3 text-muted" aria-hidden />
              </button>
            ))}
          </div>
          <p className="text-xs text-muted">Opens in a new window, so nothing on this page is lost.</p>
        </>
      ) : (
        !offerPassword && (
          <p className="text-sm text-secondary">
            {kind === "stepup"
              ? "No single sign-on provider linked to this account is available, so it can't be confirmed here."
              : "No single sign-on provider is available."}
          </p>
        )
      )}
    </div>
  );
}

export function ReauthProvider() {
  const { user } = useAuth();
  const [kind, setKind] = useState<ReauthKind | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const pending = useRef<{ promise: Promise<boolean>; resolve: (ok: boolean) => void } | null>(null);
  const dismissedRef = useRef(false);

  useEffect(() => {
    setReauthHandler((k) => {
      // Cancelled once: later refusals in this tab go straight back to their
      // callers rather than re-opening the dialog over every request; the bar
      // below is the way back in.
      if (k === "expired" && dismissedRef.current) return Promise.resolve(false);
      if (!pending.current) {
        let resolve: (ok: boolean) => void = () => {};
        const promise = new Promise<boolean>((r) => (resolve = r));
        pending.current = { promise, resolve };
        setKind(k);
      }
      return pending.current.promise;
    });
    return () => setReauthHandler(null);
  }, []);

  const finish = useCallback(async (ok: boolean, k: ReauthKind | null) => {
    if (ok) {
      // Someone else signed in: nothing on this page is theirs to retry.
      const now = await signedInUserId();
      const before = sessionUserId();
      if (now != null && before != null && now !== before) {
        window.location.replace("/");
        return;
      }
    }
    setKind(null);
    const signedOut = !ok && k === "expired";
    dismissedRef.current = signedOut;
    setDismissed(signedOut);
    pending.current?.resolve(ok);
    pending.current = null;
  }, []);

  const again = () => {
    dismissedRef.current = false;
    setDismissed(false);
    setKind("expired");
  };

  const title = kind === "stepup" ? "Confirm it's you" : "You've been signed out";
  const description =
    kind === "stepup"
      ? "Adding a password needs a recent sign-in. Sign in again and the change is saved."
      : "Sign in again to carry on. Everything on this page stays as it is.";

  return (
    <>
      <Modal
        open={kind != null}
        onClose={() => void finish(false, kind)}
        title={title}
        description={description}
        widthClass="max-w-md"
        footer={
          <Button type="button" variant="ghost" onClick={() => void finish(false, kind)}>
            {kind === "stepup" ? "Cancel" : "Not now"}
          </Button>
        }
      >
        {kind != null && (
          <ReauthChoices kind={kind} email={user?.email ?? null} onDone={() => void finish(true, kind)} />
        )}
      </Modal>
      {dismissed && kind == null && (
        <div
          role="status"
          className="fixed inset-x-3 top-[calc(4rem+var(--safe-t))] z-40 mx-auto flex max-w-xl flex-wrap items-center gap-3 rounded-xl border border-border-strong bg-surface px-4 py-3 text-sm text-primary shadow-2xl"
        >
          <FontAwesomeIcon icon={faLock} className="h-4 w-4 text-muted" aria-hidden />
          <span className="min-w-0 flex-1">You&apos;re signed out. Changes won&apos;t save until you sign in again.</span>
          <Button type="button" size="sm" onClick={again}>
            Sign in again
          </Button>
        </div>
      )}
    </>
  );
}
