// npm test: the re-auth helper (src/tools/reauth.tools.ts). Plain node --test,
// no framework (AGENTS.md §4): Node 24 strips the types.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  announceSignedIn,
  isReauthMessage,
  listenForSignIn,
  openSignInPopup,
  originOf,
  REAUTH_DONE,
  signInURL,
  type ReauthEnv,
} from "./reauth.tools.ts";

const WEB = "https://monitor.example.test";
const API = "https://monitor-api.example.test";

test("signInURL: the control plane's /auth/ path, with prompt=login and return_url", () => {
  const u = new URL(signInURL("/auth/sso/forta/login", API, "/reauth/done")!);
  assert.equal(u.origin, API);
  assert.equal(u.pathname, "/auth/sso/forta/login");
  assert.equal(u.searchParams.get("prompt"), "login");
  assert.equal(u.searchParams.get("return_url"), "/reauth/done");
});

test("signInURL: an absolute URL on the API origin is fine, a trailing-slash base too", () => {
  assert.ok(signInURL(`${API}/auth/sso/forta/login`, `${API}/`, "/reauth/done"));
});

test("signInURL: a prompt already on the URL is replaced, never doubled", () => {
  const u = new URL(signInURL("/auth/sso/forta/login?prompt=none", API, "/reauth/done")!);
  assert.deepEqual(u.searchParams.getAll("prompt"), ["login"]);
});

test("signInURL refuses other origins, other paths and other schemes", () => {
  for (const bad of [
    "https://evil.example.test/auth/sso/forta/login",
    "//evil.example.test/auth/sso/forta/login",
    `${WEB}/auth/sso/forta/login`,
    "/v1/events",
    "/authx/sso",
    "javascript:alert(1)",
  ]) {
    assert.equal(signInURL(bad, API, "/reauth/done"), null, bad);
  }
});

test("signInURL refuses a return path that leaves this web app", () => {
  for (const bad of ["https://evil.example.test", "//evil.example.test", "/\\evil.example.test", "/%09/x".replace("%09", "\t"), "reauth"]) {
    assert.equal(signInURL("/auth/sso/forta/login", API, bad), null, JSON.stringify(bad));
  }
});

test("signInURL refuses an unset API origin", () => {
  assert.equal(signInURL("/auth/sso/forta/login", "", "/reauth/done"), null);
  assert.equal(originOf("not a url"), "");
});

function fakeEnv(over: Partial<ReauthEnv> = {}): ReauthEnv {
  return { origin: WEB, apiOrigin: API, ...over };
}

test("openSignInPopup: opened, blocked or invalid", () => {
  const opened: string[] = [];
  const env = fakeEnv({
    open: (url) => {
      opened.push(url);
      return {};
    },
  });
  assert.equal(openSignInPopup("/auth/sso/forta/login", env), "opened");
  assert.equal(new URL(opened[0]).searchParams.get("return_url"), "/reauth/done");
  assert.equal(openSignInPopup("/auth/sso/forta/login", fakeEnv({ open: () => null })), "blocked");
  assert.equal(openSignInPopup("https://evil.example.test/auth/x", env), "invalid");
  assert.equal(opened.length, 1, "an invalid URL is never opened");
});

test("isReauthMessage checks the WEB origin and the payload", () => {
  assert.equal(isReauthMessage({ origin: WEB, data: REAUTH_DONE }, WEB), true);
  assert.equal(isReauthMessage({ origin: API, data: REAUTH_DONE }, WEB), false);
  assert.equal(isReauthMessage({ origin: "https://evil.example.test", data: REAUTH_DONE }, WEB), false);
  assert.equal(isReauthMessage({ origin: WEB, data: "something-else" }, WEB), false);
});

/** A fake BroadcastChannel bus: every channel() shares it. */
function fakeBus() {
  const listeners = new Set<(d: unknown) => void>();
  let closed = 0;
  return {
    get closed() {
      return closed;
    },
    channel: () => {
      let mine: ((d: unknown) => void) | null = null;
      return {
        postMessage: (m: unknown) => listeners.forEach((l) => l !== mine && l(m)),
        close: () => {
          if (mine) listeners.delete(mine);
          closed++;
        },
        listen: (fn: (d: unknown) => void) => {
          mine = fn;
          listeners.add(fn);
        },
      };
    },
  };
}

test("listenForSignIn fires once, from a message or the channel, and unsubscribes", () => {
  let handler: ((e: { origin: string; data: unknown }) => void) | null = null;
  let removed = false;
  const bus = fakeBus();
  let calls = 0;
  const off = listenForSignIn(
    () => calls++,
    fakeEnv({
      addMessageListener: (fn) => {
        handler = fn;
        return () => (removed = true);
      },
      channel: bus.channel,
    }),
  );
  handler!({ origin: "https://evil.example.test", data: REAUTH_DONE });
  assert.equal(calls, 0, "a message from another origin is ignored");
  handler!({ origin: WEB, data: REAUTH_DONE });
  bus.channel().postMessage(REAUTH_DONE);
  assert.equal(calls, 1, "fires once");
  off();
  assert.equal(removed, true);
});

test("announceSignedIn posts to the opener with an explicit target origin, and on the channel", () => {
  const sent: [unknown, string][] = [];
  const bus = fakeBus();
  const heard: unknown[] = [];
  bus.channel().listen((d) => heard.push(d));
  announceSignedIn(
    fakeEnv({
      opener: () => ({ postMessage: (m, o) => sent.push([m, o]) }),
      channel: bus.channel,
    }),
  );
  assert.deepEqual(sent, [[REAUTH_DONE, WEB]]);
  assert.deepEqual(heard, [REAUTH_DONE]);
});

test("announceSignedIn survives a severed opener and a missing BroadcastChannel", () => {
  assert.doesNotThrow(() =>
    announceSignedIn(
      fakeEnv({
        opener: () => ({
          postMessage: () => {
            throw new Error("cross-origin");
          },
        }),
        channel: () => null,
      }),
    ),
  );
});
