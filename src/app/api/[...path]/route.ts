import { NextRequest, NextResponse } from 'next/server';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { NEST_BASE, WORKER_BASE, COOKIES, backendFetch, safeJson } from '@/lib/edgeProxy';

/**
 * Service binding to the KYC Worker. Same-account Worker→Worker fetches over
 * `*.workers.dev` URLs never trigger the target Worker — Cloudflare serves the
 * bare "There is nothing here yet" 404 instead — so on Cloudflare the KYC
 * proxy MUST go through this binding. Returns null outside workerd (local
 * `next dev`), where plain fetch to WORKER_BASE (localhost:8787) still works.
 */
function kycBinding(): { fetch: typeof fetch } | null {
    try {
        const { env } = getCloudflareContext();
        return (env as { KYC_WORKER?: { fetch: typeof fetch } }).KYC_WORKER ?? null;
    } catch {
        return null;
    }
}


/**
 * KYC paths that skip the Worker and go to NestJS like any other call.
 *
 * `status` is a plain read of a NestJS record — the Worker added nothing but a
 * second hop that re-derived the bearer from the cookie, and that hop answered
 * 401 for a token NestJS accepts when asked directly. Only reads with no
 * Worker-side logic (AWS, signing) belong here.
 */
const KYC_NEST_DIRECT = new Set(['/api/kyc/status']);

/**
 * Generic API proxy (replaces the Cloudflare Worker's catch-all).
 *
 * - `/api/kyc/*`  → forwarded to the Worker (KYC must run on Cloudflare Workers),
 *   except the `KYC_NEST_DIRECT` reads.
 * - everything else → NestJS directly, with `Authorization: Bearer <rdb_at>` injected
 *   from the httpOnly cookie (read server-side here, where the Worker used to do it).
 *
 * Cookie-mutating endpoints (auth/session-complete, logout, profile/me, sessions/*)
 * have dedicated, more-specific route handlers that take precedence over this one.
 */
async function proxy(req: NextRequest): Promise<NextResponse> {
    const { pathname } = req.nextUrl;
    const method = req.method;

    const body =
        method === 'GET' || method === 'HEAD' ? undefined : await req.arrayBuffer();

    const isKyc =
        (pathname === '/api/kyc' || pathname.startsWith('/api/kyc/')) &&
        !KYC_NEST_DIRECT.has(pathname);

    const contentType = req.headers.get('content-type');
    const acceptLanguage = req.headers.get('accept-language');
    // NestJS localises some responses (transfer purposes, for one) from `x-lang`
    // rather than Accept-Language. This proxy rebuilds headers from scratch, so
    // anything not copied here is silently dropped — which is exactly how a
    // browser-side call ends up with default-language content.
    const xLang = req.headers.get('x-lang');
    // QR login rotation: the subscribe secret moved from the URL to this header.
    const qrSubscribeSecret = req.headers.get('x-qr-subscribe-secret');

    // Next.js injects the [...path] catch-all segment into searchParams under the key
    // `path`. Strip it so it isn't forwarded to NestJS (whose strict validation rejects
    // unknown query props with "property path should not exist").
    const params = new URLSearchParams(req.nextUrl.searchParams);
    params.delete('path');
    const qs = params.toString();
    const search = qs ? `?${qs}` : '';

    // KYC keeps its existing path (the Worker mounts `/api/kyc`); everything else
    // drops the `/api` prefix to hit NestJS routes (e.g. `/api/users/me` → `/users/me`).
    const base = isKyc ? WORKER_BASE : NEST_BASE;
    const path = (isKyc ? pathname : pathname.replace(/^\/api/, '')) + search;

    const headers: Record<string, string> = {};
    if (contentType) headers['Content-Type'] = contentType;
    if (acceptLanguage) headers['Accept-Language'] = acceptLanguage;
    if (xLang) headers['x-lang'] = xLang;
    if (qrSubscribeSecret) headers['x-qr-subscribe-secret'] = qrSubscribeSecret;

    // Inject auth for NestJS-direct calls. KYC carries its own cookie chain to the
    // Worker, which still injects auth there.
    if (!isKyc) {
        // Mid-login reset-passcode set (docs/reset-passcode/web.md §0.1):
        // there is no access token yet — the bearer is the 10-min login stepToken
        // (from the X-Step-Token header the client sends, or the rdb_step cookie).
        const isStepReset = pathname.startsWith('/api/auth/reset-passcode/step');
        const stepToken = req.headers.get('x-step-token') ?? req.cookies.get(COOKIES.step)?.value;
        // Mid-login face branch: the single-use face proof rides its own header
        // (X-Step-Token is taken by the login stepToken → Authorization rewrite).
        // Pass it through untouched (docs/reset-passcode/step-face-web.md §3).
        const faceStepToken = req.headers.get('x-face-step-token');
        if (isStepReset) {
            if (stepToken) headers['Authorization'] = `Bearer ${stepToken}`;
            if (faceStepToken) headers['X-Face-Step-Token'] = faceStepToken;
        } else {
            const token = req.cookies.get(COOKIES.access)?.value;
            if (token) headers['Authorization'] = `Bearer ${token}`;
        }
        // Forward a step-up token (from the X-Step-Token header or the short-lived
        // rdb_step cookie) so gated actions (transfer, withdraw, …) can prove a
        // just-completed step-up — e.g. a face re-verification — to NestJS.
        if (stepToken) headers['X-Step-Token'] = stepToken;
        // Forward the *real* browser IP so NestJS can geo-locate the web device for
        // the (non-blocking) same-city check on the QR flow. At the Cloudflare edge
        // the genuine client IP is in `cf-connecting-ip` (CF sets it on inbound);
        // `x-forwarded-for` is a fallback for non-CF environments.
        //
        // We must NOT rely on `cf-connecting-ip` reaching NestJS: on the Worker→origin
        // hop Cloudflare overwrites it with the Worker's own egress IP, so the browser
        // IP would be lost and every web device would resolve to the same datacentre
        // → same-city always true. Instead we pin it onto a custom header that CF
        // passes through untouched, and prepend it to X-Forwarded-For. The backend's
        // resolveClientIp must read X-Client-IP first (see note in that file).
        const clientIp =
            req.headers.get('cf-connecting-ip') ??
            req.headers.get('x-real-ip') ??
            req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
            null;
        if (clientIp) {
            headers['X-Client-IP'] = clientIp;
            const existingXff = req.headers.get('x-forwarded-for');
            const firstXff = existingXff?.split(',')[0]?.trim();
            // Only prepend when our resolved IP isn't already the leading XFF entry,
            // otherwise we'd duplicate it (e.g. "::1, ::1" in local dev).
            headers['X-Forwarded-For'] =
                !existingXff || firstXff === clientIp
                    ? clientIp
                    : `${clientIp}, ${existingXff}`;
        }
        // Visible in `npm run dev` AND in Cloudflare Pages real-time logs
        // (`wrangler pages deployment tail` or the dashboard → Functions → Logs).
        console.log(
            `[api proxy] client IP: ${clientIp} | X-Client-IP: ${headers['X-Client-IP']} | X-Forwarded-For: ${headers['X-Forwarded-For']}`,
        );
    } else {
        // KYC → Worker: forward the cookie header so the Worker can read rdb_at.
        const cookie = req.headers.get('cookie');
        if (cookie) headers['Cookie'] = cookie;
    }

    let res: Response;
    try {
        const binding = isKyc ? kycBinding() : null;
        res = binding
            ? await binding.fetch(`${WORKER_BASE}${path}`, {
                  method,
                  headers,
                  body: body as BodyInit | undefined,
              })
            : await backendFetch(base, path, { method, headers, body });
    } catch (err) {
        // `fetch failed` alone is useless — surface the undici cause chain.
        const cause = (err as { cause?: unknown })?.cause;
        console.error(`[api proxy] ${method} ${path} → ${base} failed:`, err, '| cause:', cause);
        return NextResponse.json({ error: 'Backend unavailable' }, { status: 502 });
    }

    // A null-body status cannot carry the `{}` NextResponse.json would give it —
    // constructing that throws, and the route answers 500 instead. The KYC
    // camera hand-off polls `/api/kyc/signal/*`, which says "not yet" with 204
    // every second, so pass those through bodiless.
    if (res.status === 204 || res.status === 205 || res.status === 304) {
        return new NextResponse(null, { status: res.status });
    }

    // The KYC Worker's own replies are passed through as they came — body and
    // Content-Type. Not everything it says is JSON: the camera hand-off answers
    // with a raw SDP (`application/sdp`), and re-serialising it through
    // safeJson turned it into "{}", which WebRTC rejects with
    // "Expect line: v=".
    if (isKyc && !(res.headers.get('content-type') ?? '').includes('json')) {
        return new NextResponse(await res.arrayBuffer(), {
            status: res.status,
            headers: { 'Content-Type': res.headers.get('content-type') ?? 'application/octet-stream' },
        });
    }

    const data = await safeJson(res);
    // Diagnostic for the reset-passcode integration: shows which bearer was sent
    // and what NestJS answered (visible in `npm run dev` console).
    if (pathname.startsWith('/api/auth/reset-passcode')) {
        const auth = headers['Authorization'];
        console.log(
            `[reset-passcode] ${method} ${path} → ${res.status} | bearer=${
                auth ? `${auth.slice(7, 19)}… (len ${auth.length - 7})` : 'NONE'
            } | stepHeader=${req.headers.get('x-step-token') ? 'yes' : 'no'} | stepCookie=${
                req.cookies.get(COOKIES.step)?.value ? 'yes' : 'no'
            } | faceHeader=${req.headers.get('x-face-step-token') ? 'yes' : 'no'} | body=${JSON.stringify(data).slice(0, 300)}`,
        );
    }
    return NextResponse.json(data, { status: res.status });
}

export const GET = proxy;
export const POST = proxy;
export const PUT = proxy;
export const PATCH = proxy;
export const DELETE = proxy;
