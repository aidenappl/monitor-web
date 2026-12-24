// ⚠️ ApiResult, NOT ApiResponse. `ApiResponse` is already taken in types/index.ts
// by monitor-core's WIRE ENVELOPE ({success, message, pagination?, data}) — a
// different, legitimate concept. The rest of the ecosystem calls this union
// ApiResponse, but adopting that name here would put two different shapes behind
// one identifier, which is worse than a name that differs across repos.
import { ApiResult, ApiSuccess, ApiError } from "@/types/auth.types";
import axios, { AxiosError, AxiosRequestConfig } from "axios";
import Cookies from "js-cookie";
import {
    refreshSession,
    endSession,
    canReauthInPlace,
    requestReauth,
} from "@/tools/session.tools";

/** monitor-core's step-up refusal (routes/reauth.go): 403 "reauth_required". */
export const ERROR_CODE_REAUTH_REQUIRED = 4011;
import {
    currentProject,
    currentZone,
    isZoneScopedPath,
    routesToZone,
    PROJECT_PARAM,
    ZONE_PARAM,
} from "@/tools/routing.tools";
import { attachMonitor } from "@/services/monitor.service";

/**
 * THE ONE HTTP CLIENT.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ⚠️ DO NOT ADD A SECOND ONE. This app had two — an axios client for auth/admin
 * and a raw-fetch client for the observability pages — and every cross-cutting
 * concern had to be written twice: the CSRF header, the 403 role routing, and
 * the 401 refresh. Two of the three happened to agree. The third did not: the
 * fetch client redirected to /login on any 401 without ever attempting a
 * refresh, so whichever client fired first after the 15-minute access token
 * expired decided whether the user was silently renewed or logged out.
 *
 * Nothing kept them in step; they matched only because someone wrote the same
 * logic twice and had not drifted yet. One transport is what makes that class of
 * bug impossible rather than merely absent.
 *
 * Shape matches lattice-web, keyring-web, forta-web and forta-login:
 * `validateStatus: () => true` so a non-2xx is a VALUE rather than a throw, and
 * every call returns the ApiResult<T> union.
 * ─────────────────────────────────────────────────────────────────────────────
 */

// Same-origin Next.js proxy. It forwards mon-* cookies to monitor-core and
// relays Set-Cookie back verbatim — see src/app/api/monitor/[...path]/route.ts.
// Session refresh is NOT made through here: it goes to /auth/refresh, the
// refresh cookie's own path (tools/session.tools.ts).
//
// ⚠️ The baseURL is FROZEN at create() time and the tenancy scope must not be
// folded into it. Rebuilding the instance to change it re-registers every
// interceptor below, which is the multi-client class of bug this file exists to
// prevent. The zone lives in the page's own path and the project rides an
// interceptor; neither touches this string.
const BASE_API_URL = "/api/monitor";

const axiosApi = axios.create({
    baseURL: BASE_API_URL,
    headers: {
        "Content-Type": "application/json",
    },
    validateStatus: () => true,
    withCredentials: true,
    timeout: 15000,
});

// Double-submit CSRF. monitor-core enforces the token on every non-GET, and
// several /v1 query endpoints (timeseries, analytics, topn…) are POST-with-body
// READS — without this they 403 with error_code 4031.
axiosApi.interceptors.request.use((config) => {
    const method = (config.method ?? "get").toLowerCase();
    if (method !== "get" && method !== "head" && method !== "options") {
        const csrf = Cookies.get("mon-csrf");
        if (csrf) config.headers.set("X-CSRF-Token", csrf);
    }
    return config;
});

/**
 * Which requests carry the ?project selector.
 *
 * ⚠️ A POSITIVE ALLOWLIST, NOT A DENYLIST, and that is the whole point.
 *
 * `/auth/*` must never receive it. tools/session.tools.ts falls back to the
 * exact URL /api/monitor/auth/refresh for sessions whose refresh cookie still
 * sits on that legacy path, so anything appended to an auth URL breaks refresh —
 * and the symptom is not an error. It is being randomly logged out, which is
 * precisely the failure commit c68b6c4 was written to eliminate. `/admin/*` is
 * install-wide configuration with no tenant dimension and must not receive it
 * either.
 *
 * Written as a denylist, both of those survive only while every future endpoint
 * remembers to be excluded. Written as an allowlist, a new route is silently
 * un-scoped until someone opts it in — a visible, recoverable mistake instead of
 * an invisible, permanent one.
 *
 * The one carve-out inside /v1 is the tenancy registry. GET /v1/zones and
 * GET /v1/zones/{zone}/projects run through the same middleware as everything
 * else, so sending a stale selection to them 400s the exact request needed to
 * discover a valid one — and a bad selection becomes unrecoverable rather than
 * merely wrong.
 */
const takesProjectSelector = isZoneScopedPath;

/**
 * The project a logged-in human is reading, appended to every /v1 request.
 *
 * ⚠️ THE PROJECT ASYMMETRY — three credentials resolve a project three ways, and
 * only two of them are boundaries:
 *
 *  1. INGEST (X-Api-Key on POST /v1/events) — derived from the api_keys row and
 *     overwritten over whatever the client sent. Unforgeable. A real boundary.
 *  2. API-KEY READS (an admin key on /v1/*) — derived from that key's own row.
 *     An admin key reads ONLY its own project: admin is a scope over VERBS, not
 *     over tenants. Also a real boundary.
 *  3. SESSION READS (this) — a SELECTOR the user chooses, validated server-side
 *     against the registry. NOT a boundary.
 *
 * (3) reads as a contradiction of (1) until the missing premise is stated:
 * Monitor has no per-user project membership table, so there is no row anywhere
 * that could say this user may see one project and not another. A check that
 * consults nothing is not a boundary — it is a decoration, and the danger of
 * shipping one is that the next reader trusts it. Roles still gate verbs. Sentry
 * and Grafana both work exactly this way.
 *
 * The change that turns it into a boundary is a per-user membership table, and
 * monitor-core's `withSessionProject` is where that lands. Nothing on this side
 * of the wire can be made to enforce it.
 *
 * Sent via `config.params` rather than string-splicing the URL, so axios handles
 * the `?`-vs-`&` join for the many call sites that build their own query string.
 * An explicit `project` already on the config always wins.
 */
axiosApi.interceptors.request.use((config) => {
    const url = config.url ?? "";

    // ⚠️ TWO PREDICATES NOW, WHERE ONE USED TO SERVE BOTH — and the comment that
    // said one was enough was RIGHT about its reasoning and WRONG about its
    // scope, which is worth spelling out so the merge is not undone.
    //
    // Its argument was: the set of requests routed to a zone and the set that
    // carry `?project` are the same set BY CONSTRUCTION, because a project only
    // exists inside a zone. That is still true of every request under /v1/.
    // What it missed is that a zone answers for something with no tenant
    // dimension at all: its own liveness. `/health` is not under /v1/, so
    // `isZoneScopedPath` said false, so the proxy sent it to the CONTROL PLANE —
    // and the navbar pill polled it every ten seconds and rendered a green
    // "Online", with the control plane's queue depth, on every page of a zone
    // that could be entirely down.
    //
    // So: ROUTING is `routesToZone` (zone-scoped data OR a zone probe). TENANCY
    // stays `isZoneScopedPath`, unchanged, because sending `?project` to a
    // health handler is the same category of mistake as sending it to
    // /auth/refresh — a parameter the endpoint has no reason to understand.
    // `/health` is the ONE exception to the old one-predicate rule; if you find
    // yourself adding a second, the rule is wrong and needs rewriting, not
    // patching.
    if (!routesToZone(url)) return config;

    let params = (config.params ?? {}) as Record<string, unknown>;

    if (takesProjectSelector(url) && params[PROJECT_PARAM] == null) {
        const project = currentProject();
        if (project) params = { ...params, [PROJECT_PARAM]: project };
    }

    // Read from the route rather than from state, synchronously, for the reason
    // in currentZone: this interceptor has no render to be part of, and a page's
    // data effects fire on mount with no ordering against an async hydrate.
    //
    // The proxy CONSUMES this parameter and does not forward it upstream.
    if (params[ZONE_PARAM] == null) {
        const zone = currentZone();
        if (zone) params = { ...params, [ZONE_PARAM]: zone };
    }

    config.params = params;
    return config;
});

// Self-telemetry: TRANSPORT failures only, never status codes. Every status the
// browser can see was either logged by monitor-core (its `http.request.end` for
// that request, at the right level) or produced by this app's own proxy, which
// reports its own refusals and upstream failures server-side — a client event per
// status would duplicate one or the other. `/health` is skipped: the navbar pill
// polls it every 10s and already renders that failure. See monitor.service.ts.
attachMonitor(axiosApi);

/** Auth endpoints must never trigger a refresh — refreshing in response to a
 *  failed refresh is an infinite loop. */
const isAuthEndpoint = (url: string): boolean =>
    url.includes("/auth/login") || url.includes("/auth/refresh");

/**
 * ⚠️ NOT EVERY MONITOR ENDPOINT IS ENVELOPED, and assuming otherwise fails
 * silently in the worst direction.
 *
 * Most of monitor-core answers with the responder envelope
 * ({success, message, data, pagination?}). `/health` does NOT — it returns a
 * bare object: {"dropped":0,"enqueued":13262,"pending":0,"status":"ok"}.
 *
 * A check of `payload.success === true` therefore reads `undefined` on a
 * perfectly healthy /health response and classifies it as a FAILURE. Migrating
 * getHealth onto this client without handling that would have made the health
 * page permanently red against a healthy service.
 *
 * So: if the body carries a boolean `success`, trust it. Otherwise fall back to
 * the HTTP status and hand the whole body back as `data`. A non-2xx still fails,
 * so this tolerates unenveloped endpoints without masking real errors.
 */
const toApiResult = <T>(status: number, body: unknown): ApiResult<T> => {
    const payload = (body ?? {}) as Record<string, unknown>;
    const isEnveloped = typeof payload.success === "boolean";
    const ok = isEnveloped ? payload.success === true : status >= 200 && status < 300;

    if (ok) {
        return {
            success: true,
            status,
            message: (payload.message as string) ?? "OK",
            data: (isEnveloped ? payload.data : body) as T,
            pagination: payload.pagination as ApiSuccess<T>["pagination"],
        };
    }
    return {
        success: false,
        status,
        error: (payload.error as string) ?? "request_failed",
        error_message: (payload.error_message as string) ?? (payload.message as string) ?? "Request failed",
        error_code: (payload.error_code as number) ?? status,
    };
};

const executeRequest = async <T>(config: AxiosRequestConfig): Promise<ApiResult<T>> => {
    const response = await axiosApi.request(config);
    return toApiResult<T>(response.status, response.data);
};

export const fetchApi = async <T>(config: AxiosRequestConfig): Promise<ApiResult<T>> => {
    try {
        let response = await executeRequest<T>(config);

        // 401 → refresh once, then retry. refreshSession is a SHARED singleton:
        // monitor-core rotates refresh tokens with reuse detection, so two
        // concurrent refreshes would revoke the whole family and log the user out
        // permanently — worse than the expiry being fixed here.
        if (
            response.status === 401 &&
            typeof window !== "undefined" &&
            !isAuthEndpoint(config.url ?? "")
        ) {
            if (await refreshSession()) {
                response = await executeRequest<T>(config);
            } else if (canReauthInPlace()) {
                // The session ended in the middle of work. Never navigate away —
                // that is what lost half-written alert rules. Ask the person to
                // sign in again over the page (components/Reauth.tsx) and send
                // this request ONCE more. Concurrent 401s share one dialog.
                // Cancelled → the 401 goes back to the caller, which shows its
                // own failure, and the page stays as it is.
                if (await requestReauth("expired")) {
                    response = await executeRequest<T>(config);
                }
                return response;
            } else {
                // A cold load with no session (or /login itself): nothing on
                // the page to lose, so the full-page redirect stays.
                endSession();
                return response;
            }
        }

        // Step-up (403 4011 reauth_required): confirm it's you in a popup with
        // prompt=login, then send the refused write once more. Only where the
        // dialog can open; otherwise the caller sees the 4011 as before.
        if (
            response.status === 403 &&
            !response.success &&
            response.error_code === ERROR_CODE_REAUTH_REQUIRED &&
            canReauthInPlace()
        ) {
            if (await requestReauth("stepup")) {
                response = await executeRequest<T>(config);
            }
        }

        // 403 role routing. 4003 = no grant, 4004 = account pending approval.
        if (response.status === 403 && !response.success && typeof window !== "undefined") {
            if (response.error_code === 4003) window.location.href = "/unauthorized";
            if (response.error_code === 4004) window.location.href = "/pending";
        }

        return response;
    } catch (err: unknown) {
        // Reached only on a transport failure (DNS, timeout, offline), because
        // validateStatus never throws on a status code. NOT reported here:
        // attachMonitor's rejection hook already sent it as
        // `api.request.network_error` — a second event would double every one.
        const status = err instanceof AxiosError ? (err.response?.status ?? 0) : 0;
        return {
            success: false,
            status,
            error: "network_error",
            error_message:
                err instanceof AxiosError ? err.message : "Request failed unexpectedly",
            error_code: status || 0,
        };
    }
};

/**
 * dataOf narrows an ApiResult to its payload, or undefined on failure.
 *
 * Exists because the common call-site shape is `dataOf(res)?.series ?? []` —
 * reading one optional field off a response that may have failed. Written out,
 * every such site becomes `(res.success ? res.data : undefined)?.series ?? []`,
 * which buries the intent in narrowing ceremony.
 *
 * ⚠️ Use it for reads with a sensible empty fallback. Where a FAILURE needs to be
 * surfaced to the user, check `res.success` explicitly and show
 * `res.error_message` — silently rendering an empty dashboard because the API
 * returned 500 is exactly the "looks fine, is broken" outcome this migration
 * exists to remove.
 */
export const dataOf = <T>(r: ApiResult<T>): T | undefined =>
    (r.success ? r.data : undefined);

/**
 * firstError returns the first failed result in a batch, or undefined.
 *
 * ⚠️ EXISTS BECAUSE THE MIGRATION TO THIS CLIENT SILENTLY KILLED ERROR STATES.
 *
 * These pages fan out with Promise.all inside a try/catch. Under the old
 * raw-fetch client a non-2xx THREW, so one catch surfaced "Failed to fetch
 * analytics". This client sets validateStatus: () => true — a non-2xx is a
 * value, not a throw — so that catch became unreachable and a failing API
 * rendered as an EMPTY dashboard rather than an error. Empty and broken look
 * identical to a user.
 *
 * Put this immediately after the Promise.all and return early:
 *
 *   const failed = firstError(a, b, c);
 *   if (failed) { setError(failed.error_message); return; }
 *
 * That reproduces the previous all-or-nothing behaviour exactly. Rendering
 * partial results instead is a product decision, not a refactor — make it
 * deliberately or not at all.
 */
export const firstError = (...results: ApiResult<unknown>[]): ApiError | undefined =>
    results.find((r): r is ApiError => !r.success);
