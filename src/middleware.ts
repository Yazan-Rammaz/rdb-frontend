import { NextRequest, NextResponse } from 'next/server';
import { AUTH_FLOW_COOKIE } from '@/lib/authFlowState';
import { MERCHANT_LINK_PARAM, MERCHANT_LINK_ROUTE } from '@/lib/merchantLink';

const PROTECTED_PATHS = [
    '/home',
    '/addresses',
    '/settings',
    '/transactions',
    '/verification',
    MERCHANT_LINK_ROUTE,
];
const ACCESS_TOKEN_COOKIE = 'rdb_at';

export function middleware(request: NextRequest) {
    const { pathname } = request.nextUrl;
    const hasToken = request.cookies.has(ACCESS_TOKEN_COOKIE);

    const isProtected = PROTECTED_PATHS.some(
        (path) => pathname === path || pathname.startsWith(path + '/'),
    );

    if (isProtected && !hasToken) {
        const url = request.nextUrl.clone();
        url.pathname = '/auth';
        // A merchant link's code is in the path, which is about to be replaced:
        // carry it as a query so /auth can bring the person back to it.
        if (pathname.startsWith(MERCHANT_LINK_ROUTE + '/')) {
            const code = safeDecode(pathname.slice(MERCHANT_LINK_ROUTE.length + 1));
            if (code) url.searchParams.set(MERCHANT_LINK_PARAM, code);
        }
        return NextResponse.redirect(url);
    }

    // A login still in progress (name / passcode after the OTP already minted
    // the session) must be able to reload /auth and carry on; the page itself
    // sends a signed-in user with no step left to /home.
    if (pathname === '/auth' && hasToken && !request.cookies.has(AUTH_FLOW_COOKIE)) {
        const url = request.nextUrl.clone();
        url.pathname = '/home';
        return NextResponse.redirect(url);
    }

    return NextResponse.next();
}

/** A malformed escape in a hand-typed link must not throw the whole request. */
function safeDecode(value: string): string | null {
    try {
        return decodeURIComponent(value);
    } catch {
        return null;
    }
}

export const config = {
    matcher: ['/home/:path*', '/addresses/:path*', '/settings/:path*', '/transactions/:path*', '/verification/:path*', '/merchant-links/:path*', '/auth'],
};
