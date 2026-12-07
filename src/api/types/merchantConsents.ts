/**
 * Merchant account links — a merchant (Trydos, say) asking to link one of its
 * customers' wallets to this RDB account (docs/rdb-app-web-changes.md, C-20 + C-22).
 *
 * Once approved the merchant can SEND money to the account, never take it.
 * These routes answer the object directly, with no `{ message, data }` wrapper.
 */

export type MerchantConsentStatus = 'PENDING' | 'ACTIVE' | 'REJECTED' | 'REVOKED' | 'EXPIRED';

export interface MerchantConsent {
    linkId: string;
    /** Usually one of `MerchantConsentStatus`; kept open so an unknown one still renders. */
    status: MerchantConsentStatus | string;
    merchantName: string;
    /** The customer's number at the merchant, e.g. `100-700`. */
    customerRef: string;
    displayLabel?: string;
    /** The pending request's 10-minute deadline. */
    expiresAt?: string | null;
    approvedAt?: string | null;
    /** The consent sentence, already in the request language. Shown as it is. */
    text?: string;
}

export interface MerchantConsentList {
    items: MerchantConsent[];
}

/** `POST /sessions/step-up/passcode` — what this proof will be spent on. */
export interface PasscodeStepUpBody {
    passcode: string;
    action: 'merchant_link_approve';
    /** The `linkId` the proof is bound to; it works for that link only. */
    ref: string;
}

/** Wrapped, unlike the consent routes: identity routes answer `{ message, data }`. */
export interface PasscodeStepUpResponse {
    message?: string;
    data: {
        /** Single use, 10 minutes. Sent back as `X-Step-Token` on approve. */
        stepToken: string;
        expiresAt: string;
    };
}
