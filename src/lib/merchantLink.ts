/**
 * Merchant account-link codes — the `al.…` in `/merchant-links/{code}`
 * (docs/rdb-app-web-changes.md, C-29).
 *
 * The merchant hands a browser customer `webUrl`, which opens that page. A
 * signed-out visitor is bounced to /auth by the middleware, which carries the
 * code along as `?mrclink=` because the path itself is replaced. /auth stashes
 * it, and MerchantLinkDeepLink brings the person back to the page once they
 * are signed in and past the passcode — the same round trip as `mrcpay`
 * (lib/merchantPayment.ts).
 */

export const MERCHANT_LINK_ROUTE = '/merchant-links';

/** Query parameter the middleware uses to carry the code through /auth. */
export const MERCHANT_LINK_PARAM = 'mrclink';

const CODE_PATTERN = /^al\.[A-Za-z0-9_-]{6,64}$/;

/** True for something shaped like an account-link code. The backend still decides if it exists. */
export function isMerchantLinkCode(code: string | null | undefined): code is string {
    return !!code && CODE_PATTERN.test(code);
}

export function merchantLinkPath(code: string): string {
    return `${MERCHANT_LINK_ROUTE}/${encodeURIComponent(code)}`;
}

// ─── Surviving the login bounce ──────────────────────────────────────────────

const STORAGE_KEY = 'rdb_pending_mrclink';

/**
 * Long enough to sign in and pass the passcode; the request itself lives only
 * 10 minutes, so anything older than that would only open an expired screen.
 */
const STASH_TTL_MS = 15 * 60 * 1000;

/** sessionStorage: the link belongs to the tab it was opened in. */
export function stashMerchantLinkCode(code: string): void {
    if (typeof window === 'undefined' || !isMerchantLinkCode(code)) return;
    try {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ code, at: Date.now() }));
    } catch {
        // Private mode or a full quota — the person can open the link again.
    }
}

/** Returns a stashed code once, clearing it as it goes. */
export function takeStashedMerchantLinkCode(): string | null {
    if (typeof window === 'undefined') return null;
    try {
        const raw = sessionStorage.getItem(STORAGE_KEY);
        if (!raw) return null;
        sessionStorage.removeItem(STORAGE_KEY);

        const parsed = JSON.parse(raw) as { code?: string; at?: number };
        if (!isMerchantLinkCode(parsed?.code) || typeof parsed.at !== 'number') return null;
        if (Date.now() - parsed.at > STASH_TTL_MS) return null;
        return parsed.code;
    } catch {
        return null;
    }
}
