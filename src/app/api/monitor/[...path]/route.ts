import { NextRequest, NextResponse } from "next/server";
import { resolveUpstream, zoneFromRequest } from "@/services/upstream.server";
import { serverError } from "@/lib/monitor-server";
import { hostOf, isTimeoutError, normalisePath } from "@/tools/telemetry.tools";

type Params = { path: string[] };

type Target = { url: string; zone: string | null; upstreamPath: string };

/**
 * target resolves one request to a concrete upstream URL.
 *
 * ⚠️ The upstream is PER-REQUEST, not per-process. It used to be a module
 * constant, which meant every zone's pages fetched from the control plane's own
 * monitor-core and rendered its data under whatever zone was in the address bar.
 * See services/upstream.server.ts for the full account.
 *
 * Returns either a URL to fetch or a NextResponse to return unchanged — a
 * refusal, never a quiet fallback to the control plane. (The refusal is
 * reported by `resolveUpstream` itself, once for all three bridges.)
 */
async function target(
    req: NextRequest,
    path: string[],
): Promise<Target | { refusal: NextResponse }> {
    const { zone, search } = zoneFromRequest(req.nextUrl);
    const upstreamPath = `/${path.join("/")}`;

    const resolved = await resolveUpstream(upstreamPath, zone, req.method);
    if (!resolved.ok) {
        return {
            refusal: NextResponse.json(
                {
                    success: false,
                    error: resolved.reason,
                    error_message: resolved.error,
                    error_code: resolved.code ?? resolved.status,
                },
                { status: resolved.status },
            ),
        };
    }

    return { url: `${resolved.base}${upstreamPath}${search}`, zone, upstreamPath };
}

// Forward the caller's mon-* cookies verbatim so monitor-core can validate the
// mon-access-token and rotate the mon-refresh-token. Also forward the CSRF
// double-submit header (read by the browser from the JS-readable mon-csrf
// cookie) so state-changing auth/admin requests pass CSRF enforcement.
function upstreamHeaders(req: NextRequest): HeadersInit {
    const headers: HeadersInit = { "Content-Type": "application/json" };
    const cookie = req.headers.get("cookie");
    if (cookie) headers["Cookie"] = cookie;
    const csrf = req.headers.get("x-csrf-token");
    if (csrf) headers["X-CSRF-Token"] = csrf;
    return headers;
}

// Relay the upstream status, body, and any Set-Cookie headers back to the
// browser. Propagating Set-Cookie delivers the mon-* cookies from login and
// logout. getSetCookie() returns a proper string[]; headers.get("set-cookie")
// would comma-join multiple cookies and corrupt them.
//
// ⚠️ Cookies are relayed VERBATIM. This used to rewrite the refresh cookie's
// Path=/auth/refresh to /api/monitor/auth/refresh, which only ever fixed logins
// that came through here — SSO sets the cookie directly from monitor-core and
// kept the original path. Refresh is now served at /auth/refresh itself (see
// app/auth/refresh/route.ts), so every login lands the cookie on one path.
function relay(upstream: Response, body: string): NextResponse {
    const res = new NextResponse(body, {
        status: upstream.status,
        headers: { "Content-Type": "application/json" },
    });
    for (const cookie of upstream.headers.getSetCookie()) {
        res.headers.append("set-cookie", cookie);
    }
    return res;
}

/**
 * forward sends one resolved request upstream and relays the answer.
 *
 * ⚠️ A THROWN FETCH IS A 502 IN THE STANDARD ENVELOPE, NEVER A BARE 500.
 * `fetch` throws when monitor-core cannot be reached at all — refused, reset,
 * DNS, a connect or headers timeout. Unhandled, that surfaced as Next's own
 * empty 500, so the page's FailureState said "Request failed" with nothing to
 * say which box was down. It is caught here, reported (once per zone per
 * minute), and answered in the envelope the UI already renders.
 *
 * The message names the box and stops there. "Failed, not empty" is
 * FailureState's sentence to say — the proxy saying it too made the panel read
 * the same point twice (GLOBAL-CHROME-02).
 *
 * Upstream STATUSES are relayed, never reported: monitor-core received those
 * requests and logged each one itself.
 */
/**
 * The methods this proxy forwards. Every method a `src/services` call sends must
 * be exported below, or Next answers 405 before monitor-core sees the request
 * (APL-417: PATCH was missing, so editing a comment always failed).
 * `scripts/guards.mjs` checks the two stay in step.
 */
type ProxyMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

async function forward(
    req: NextRequest,
    path: string[],
    method: ProxyMethod,
): Promise<NextResponse> {
    const resolved = await target(req, path);
    if ("refusal" in resolved) return resolved.refusal;
    // Every method but GET carries its body through (PATCH edits a comment,
    // APL-417); an empty one is sent as none.
    const body = method === "GET" ? undefined : (await req.text()) || undefined;

    const started = Date.now();
    try {
        const upstream = await fetch(resolved.url, {
            method,
            headers: upstreamHeaders(req),
            body,
        });
        return relay(upstream, await upstream.text());
    } catch (err) {
        const timedOut = isTimeoutError(err);
        serverError("proxy.upstream.failed", err, {
            zone: resolved.zone,
            method,
            path: normalisePath(resolved.upstreamPath),
            upstream_host: hostOf(resolved.url),
            duration_ms: Date.now() - started,
            timed_out: timedOut,
            reason: timedOut
                ? "monitor-core did not answer in time"
                : "the request to monitor-core threw before a response could be relayed",
            outcome: "returned 502 upstream_unreachable",
        });
        const where = resolved.zone ? `zone "${resolved.zone}"` : "the control plane";
        return NextResponse.json(
            {
                success: false,
                error: "upstream_unreachable",
                error_message:
                    `Could not reach the Monitor API for ${where}` +
                    `${timedOut ? " (it timed out)" : ""}.`,
                error_code: 502,
            },
            { status: 502 },
        );
    }
}

export async function GET(
    req: NextRequest,
    { params }: { params: Promise<Params> }
) {
    const { path } = await params;
    return forward(req, path, "GET");
}

export async function POST(
    req: NextRequest,
    { params }: { params: Promise<Params> }
) {
    const { path } = await params;
    return forward(req, path, "POST");
}

export async function PUT(
    req: NextRequest,
    { params }: { params: Promise<Params> }
) {
    const { path } = await params;
    return forward(req, path, "PUT");
}

export async function DELETE(
    req: NextRequest,
    { params }: { params: Promise<Params> }
) {
    const { path } = await params;
    return forward(req, path, "DELETE");
}

export async function PATCH(
    req: NextRequest,
    { params }: { params: Promise<Params> }
) {
    const { path } = await params;
    return forward(req, path, "PATCH");
}
