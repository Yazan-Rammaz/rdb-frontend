import { request } from '../client';
import type { ApiResult, RequestOptions } from '../types/common';
import type {
    MerchantConsent,
    MerchantConsentList,
    PasscodeStepUpBody,
    PasscodeStepUpResponse,
} from '../types/merchantConsents';

/**
 * Merchant account links (docs/rdb-app-web-changes.md, C-20 + C-22).
 *
 *   GET  /merchant/consents/{code}            → the consent screen
 *   POST /sessions/step-up/passcode           → a single-use stepToken
 *   POST /merchant/consents/{code}/approve    → ACTIVE   (X-Step-Token)
 *   POST /merchant/consents/{code}/decline    → REJECTED
 *   GET  /merchant/consents                   → my links
 *   DELETE /merchant/consents/{linkId}        → REVOKED  (the merchant is told)
 *
 * `lang` goes out as Accept-Language: the consent sentence and every error
 * message come back in it, and the browser's own header is the browser's
 * language, not the one picked in the app.
 */
export const merchantConsents = {
    get: (code: string, lang: string, o?: RequestOptions): Promise<ApiResult<MerchantConsent>> =>
        request({
            path: `/merchant/consents/${encodeURIComponent(code)}`,
            options: withLang(lang, o),
        }),

    /**
     * Passcode step-up bound to this one link. Under /sessions, so it goes
     * through that proxy, which injects the access token.
     */
    stepUpPasscode: (
        body: PasscodeStepUpBody,
        lang: string,
        o?: RequestOptions,
    ): Promise<ApiResult<PasscodeStepUpResponse>> =>
        request({
            method: 'POST',
            path: '/sessions/step-up/passcode',
            body,
            options: withLang(lang, o),
        }),

    /**
     * The step token rides its own header rather than the `rdb_step` cookie:
     * it is spent on this one call, and the cookie would outlive it for every
     * other gated action in the next minutes.
     */
    approve: (
        code: string,
        stepToken: string,
        lang: string,
        o?: RequestOptions,
    ): Promise<ApiResult<MerchantConsent>> => {
        const opts = withLang(lang, o);
        return request({
            method: 'POST',
            path: `/merchant/consents/${encodeURIComponent(code)}/approve`,
            options: { ...opts, headers: { ...opts.headers, 'X-Step-Token': stepToken } },
        });
    },

    decline: (code: string, lang: string, o?: RequestOptions): Promise<ApiResult<MerchantConsent>> =>
        request({
            method: 'POST',
            path: `/merchant/consents/${encodeURIComponent(code)}/decline`,
            options: withLang(lang, o),
        }),

    list: (lang: string, o?: RequestOptions): Promise<ApiResult<MerchantConsentList>> =>
        request({ path: '/merchant/consents', options: withLang(lang, o) }),

    revoke: (linkId: string, lang: string, o?: RequestOptions): Promise<ApiResult<MerchantConsent>> =>
        request({
            method: 'DELETE',
            path: `/merchant/consents/${encodeURIComponent(linkId)}`,
            options: withLang(lang, o),
        }),
};

function withLang(lang: string, o?: RequestOptions): RequestOptions {
    return { ...o, headers: { 'Accept-Language': lang, ...o?.headers } };
}
