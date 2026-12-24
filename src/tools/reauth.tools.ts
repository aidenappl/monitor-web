// Re-authentication without leaving the page. Two cases share it:
//
// - Step-up: monitor-core answers 403 error_code 4011 (reauth_required) when an
//   SSO-only account adds its first password with a sign-in older than 10 min.
// - Signed out mid-work: a request still answers 401 after the refresh failed,
//   in a tab that HAD a session (a cold load with no session still goes to
//   /login, and so does a deliberate sign-out).
//
// Either way the person signs in again over the page (password inline, or SSO
// in a popup) and the refused request is retried once, so a half-written alert
// rule survives. The SSO popup opens monitor-core's login URL on the CONTROL
// PLANE (NEXT_PUBLIC_MONITOR_API_URL — the same origin for every zone, because
// zones hold no accounts) with prompt=login and return_url=/reauth/done.
// monitor-core turns that relative path into an absolute URL on MON_WEB_URL
// (routes/HandleSSOLogin.router.go `webAppURL`), so the popup always lands
// back on this web origin, where /reauth/done tells this window (postMessage
// to its opener with an explicit target origin, and a BroadcastChannel in case
// the opener link was severed) and closes.
//
// Dependency-free, no "@/" imports, the browser injected (ReauthEnv), so
// `npm test` (node --test) covers it. This file holds the ONLY window.open in
// monitor-web (AGENTS.md §9): the control plane's /auth/ URLs, from a click.

export const REAUTH_DONE = "mon-reauth-done";
export const REAUTH_CHANNEL = "mon-auth";
export const REAUTH_PATH = "/reauth/done";
const POPUP_NAME = "mon-reauth";
const POPUP_FEATURES = "popup,width=520,height=680";

type Channel = { postMessage(m: unknown): void; close(): void; listen(fn: (data: unknown) => void): void };
type MessageLike = { origin: string; data: unknown };

/** The browser pieces the helpers use; tests pass fakes. */
export type ReauthEnv = {
  /** This web app's origin (https://monitor.appleby.cloud). */
  origin: string;
  /** The control plane's origin, where /auth/sso/{slug}/login lives. */
  apiOrigin: string;
  open?: (url: string, name: string, features: string) => unknown;
  addMessageListener?: (fn: (e: MessageLike) => void) => () => void;
  channel?: () => Channel | null;
  opener?: () => { postMessage(m: unknown, origin: string): void } | null;
};

/** The origin of an absolute URL, or "" when it is not one. */
export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

export function browserEnv(apiBase: string): ReauthEnv {
  return {
    origin: window.location.origin,
    // An empty or relative API base (local dev against the same origin) means
    // the login lives on this origin.
    apiOrigin: originOf(apiBase) || window.location.origin,
    open: (url, name, features) => window.open(url, name, features),
    addMessageListener: (fn) => {
      const h = (e: MessageEvent) => fn(e);
      window.addEventListener("message", h);
      return () => window.removeEventListener("message", h);
    },
    channel: () => {
      if (typeof BroadcastChannel === "undefined") return null;
      const bc = new BroadcastChannel(REAUTH_CHANNEL);
      return {
        postMessage: (m) => bc.postMessage(m),
        close: () => bc.close(),
        listen: (fn) => {
          bc.onmessage = (e) => fn(e.data);
        },
      };
    },
    opener: () => {
      const o = window.opener as Window | null;
      return o && o !== window ? o : null;
    },
  };
}

/** A path on this site: one leading slash, no backslash, no control characters. */
function isLocalPath(p: string): boolean {
  return p.startsWith("/") && !p.startsWith("//") && !/[\\\u0000-\u001f\s]/.test(p);
}

/**
 * A provider's login_url (as /auth/sso/config sends it: a path on the API) made
 * absolute on the API origin, with prompt=login and return_url set — or null
 * unless it stays on apiOrigin under /auth/. returnTo must be a path on this
 * web app; monitor-core only accepts relative paths and joins them to its
 * MON_WEB_URL, so the sign-in can never come back to another origin.
 */
export function signInURL(loginURL: string, apiOrigin: string, returnTo: string): string | null {
  if (!apiOrigin || !originOf(apiOrigin)) return null;
  let u: URL;
  try {
    u = new URL(loginURL, apiOrigin);
  } catch {
    return null;
  }
  if (u.origin !== originOf(apiOrigin) || !u.pathname.startsWith("/auth/")) return null;
  if (!isLocalPath(returnTo)) return null;
  u.searchParams.set("prompt", "login");
  u.searchParams.set("return_url", returnTo);
  return u.toString();
}

/**
 * Opens the sign-in popup. Must run inside a click. "blocked" when the browser
 * refused it, "invalid" for a URL that isn't the control plane's /auth/.
 */
export function openSignInPopup(loginURL: string, env: ReauthEnv): "opened" | "blocked" | "invalid" {
  const url = signInURL(loginURL, env.apiOrigin, REAUTH_PATH);
  if (!url || !env.open) return "invalid";
  return env.open(url, POPUP_NAME, POPUP_FEATURES) ? "opened" : "blocked";
}

/** Whether a window message is /reauth/done reporting from THIS web origin. */
export function isReauthMessage(e: MessageLike, origin: string): boolean {
  return e.origin === origin && e.data === REAUTH_DONE;
}

/**
 * Calls onDone (once) when /reauth/done reports, by window message or the
 * BroadcastChannel. Returns the unsubscribe.
 */
export function listenForSignIn(onDone: () => void, env: ReauthEnv): () => void {
  let fired = false;
  const fire = () => {
    if (fired) return;
    fired = true;
    onDone();
  };
  const offMessage = env.addMessageListener?.((e) => {
    if (isReauthMessage(e, env.origin)) fire();
  });
  const ch = env.channel?.() ?? null;
  ch?.listen((data) => {
    if (data === REAUTH_DONE) fire();
  });
  return () => {
    offMessage?.();
    ch?.close();
  };
}

/** From /reauth/done: tell the window that opened it (and any other tab of ours). */
export function announceSignedIn(env: ReauthEnv): void {
  try {
    env.opener?.()?.postMessage(REAUTH_DONE, env.origin);
  } catch {
    // A severed or cross-origin opener: the channel still carries it.
  }
  const ch = env.channel?.() ?? null;
  if (ch) {
    ch.postMessage(REAUTH_DONE);
    ch.close();
  }
}

