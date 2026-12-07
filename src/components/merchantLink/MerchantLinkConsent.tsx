'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import Skeleton from 'react-loading-skeleton';
import { useTranslation } from '@/context/I18nContext';
import { useAuth } from '@/context/AuthContext';
import { usePasskey } from '@/context/PasskeyContext';
import { contentLanguage } from '@/i18n';
import { api, isNetworkError } from '@/api';
import type { ApiError, MerchantConsent } from '@/api';
import { useIsOnline, useOnReconnect } from '@/hooks/useIsOnline';
import { reportUserError } from '@/lib/observe';
import { KycVerificationStatus } from '@/core/types/auth';
import DetailRow from '@/components/QR/shared/DetailRow';
import CountdownTimer from '@/components/QR/send/payment-request/CountdownTimer';
import PasscodeDialog from './PasscodeDialog';
import TitleIcon from '@/assets/icons/home/qr/sendT.svg';
import OrderIcon from '@/assets/icons/home/orderinvoice.svg';
import SuccessIcon from '@/assets/icons/home/transfer/success.svg';
import warnSvg from '@/assets/icons/profile/warn.svg';

interface MerchantLinkConsentProps {
    /** The `al.…` code from `/merchant-links/{code}`. */
    code: string;
}

type Outcome = 'approved' | 'declined';

/**
 * A merchant asking to link one of its customers' wallets to this RDB account
 * (docs/rdb-app-web-changes.md, C-20 + C-22, opened on the website by C-29).
 *
 *   GET  /merchant/consents/{code}          → this screen
 *   approve → passcode dialog → POST /sessions/step-up/passcode
 *           → POST /merchant/consents/{code}/approve  (X-Step-Token)
 *   decline → POST /merchant/consents/{code}/decline  (no passcode)
 *
 * Laid out like the merchant payment review — title block, DetailRow pills,
 * countdown — so a request from a shop looks like the rest of the shop flows.
 */
export default function MerchantLinkConsent({ code }: MerchantLinkConsentProps) {
    const { t, tr, language } = useTranslation();
    const { userData } = useAuth();
    const { initialize: initializePasskey } = usePasskey();
    const router = useRouter();
    const isOnline = useIsOnline();
    const lang = contentLanguage(language);

    const [consent, setConsent] = useState<MerchantConsent | null>(null);
    const [loading, setLoading] = useState(true);
    const [notFound, setNotFound] = useState(false);
    const [fetchError, setFetchError] = useState<string | null>(null);
    const [isExpired, setIsExpired] = useState(false);

    const [passcodeOpen, setPasscodeOpen] = useState(false);
    const [declining, setDeclining] = useState(false);
    const [approving, setApproving] = useState(false);
    /** A refused action, shown in the red box until the next attempt. */
    const [actionError, setActionError] = useState<string | null>(null);
    /** The refusal is final for this request (409, or 400 on approve): no retry. */
    const [finalError, setFinalError] = useState(false);
    /** 403 on approve with an unverified KYC: offer verification instead. */
    const [needsKyc, setNeedsKyc] = useState(false);
    const [outcome, setOutcome] = useState<Outcome | null>(null);

    const lookupPendingRef = useRef(false);

    const fetchConsent = useCallback(async () => {
        setLoading(true);
        setNotFound(false);
        setFetchError(null);
        const res = await api.merchantConsents.get(code, lang);
        if (!res.ok) {
            // Offline: stay on the skeleton and look it up again on reconnect.
            if (isNetworkError(res.error)) {
                lookupPendingRef.current = true;
                return;
            }
            if (res.error.status === 404) setNotFound(true);
            else {
                setFetchError(res.error.message);
                reportUserError(res.error.message);
            }
            setLoading(false);
            return;
        }
        setConsent(res.data);
        setLoading(false);
    }, [code, lang]);

    useEffect(() => {
        void fetchConsent();
    }, [fetchConsent]);

    useOnReconnect(() => {
        if (!lookupPendingRef.current) return;
        lookupPendingRef.current = false;
        void fetchConsent();
    });

    const merchantName = consent?.merchantName ?? '';
    const kycVerified = userData?.user?.kycVerification?.status === KycVerificationStatus.VERIFIED;

    /** Shared handling for the refusals approve and decline can both get. */
    const handleRefusal = (error: ApiError, from: 'approve' | 'decline') => {
        if (isNetworkError(error)) return; // the offline pill says it
        setActionError(error.message);
        reportUserError(error.message);
        if (error.status === 409 || (from === 'approve' && error.status === 400)) {
            setFinalError(true);
        }
        if (from === 'approve' && error.status === 403 && !kycVerified) {
            setNeedsKyc(true);
        }
    };

    /**
     * Step-up then approve. Resolves to a message for the dialog's label when
     * the user should type again; null closes the dialog.
     */
    const submitPasscode = async (passcode: string): Promise<string | null> => {
        if (!consent) return null;
        setActionError(null);

        const step = await api.merchantConsents.stepUpPasscode(
            { passcode, action: 'merchant_link_approve', ref: consent.linkId },
            lang,
        );
        if (!step.ok) {
            if (isNetworkError(step.error)) return null;
            switch (step.error.code) {
                // 5 wrong = locked 15 minutes: close and show it on the screen.
                case 'PASSCODE_LOCKED':
                    setPasscodeOpen(false);
                    setActionError(step.error.message);
                    return null;
                // No passcode yet: re-checking the device makes PasskeyGate
                // show its setup screen, and this page is back after it.
                case 'PASSCODE_NOT_SET':
                    setPasscodeOpen(false);
                    void initializePasskey();
                    return null;
                // INVALID_PASSCODE (and anything unknown): in the label, type again.
                default:
                    return step.error.message;
            }
        }

        const stepToken = step.data?.data?.stepToken;
        if (!stepToken) return t.merchantLink.stepFailed;

        setPasscodeOpen(false);
        setApproving(true);
        const res = await api.merchantConsents.approve(code, stepToken, lang);
        setApproving(false);
        if (!res.ok) {
            handleRefusal(res.error, 'approve');
            return null;
        }
        setConsent(res.data ?? consent);
        setOutcome('approved');
        return null;
    };

    const handleDecline = async () => {
        if (declining || !isOnline) return;
        setActionError(null);
        setDeclining(true);
        const res = await api.merchantConsents.decline(code, lang);
        setDeclining(false);
        if (!res.ok) {
            handleRefusal(res.error, 'decline');
            return;
        }
        setOutcome('declined');
    };

    const goHome = () => router.replace('/home');

    // ─── Loading ─────────────────────────────────────────────────────────────

    if (loading) {
        return (
            <div className="w-full h-full flex flex-col items-center pt-2">
                <Skeleton circle width={40} height={40} />
                <div className="mt-3 mb-6">
                    <Skeleton width={180} height={14} />
                </div>
                <div className="w-xd-370 space-y-1">
                    {[0, 1, 2, 3].map((i) => (
                        <Skeleton key={i} height={48} borderRadius={15} />
                    ))}
                </div>
            </div>
        );
    }

    // ─── Not found / unreadable ──────────────────────────────────────────────

    if (notFound || fetchError || !consent) {
        return (
            <div className="w-full h-full flex items-center justify-center">
                <div className="flex flex-col items-center gap-3 px-6 text-center">
                    <p aria-live="polite" className="text-[14px] font-medium text-[#1D1D1D]">
                        {notFound ? t.merchantLink.notFound : fetchError}
                    </p>
                    {notFound && (
                        <p className="text-[12px] text-[#8D8D8D]">{t.merchantLink.notFoundDesc}</p>
                    )}
                    <div className="flex gap-3 mt-2">
                        {!notFound && (
                            <button
                                onClick={() => void fetchConsent()}
                                disabled={!isOnline}
                                className="px-4 py-2 rounded-xl bg-[#F7F7F7] text-[13px] font-medium text-[#1D1D1D] disabled:opacity-50"
                            >
                                {t.common.retry}
                            </button>
                        )}
                        <button
                            onClick={goHome}
                            className="px-4 py-2 rounded-xl bg-[#3066CC] text-[13px] font-medium text-white"
                        >
                            {t.merchantLink.backHome}
                        </button>
                    </div>
                </div>
            </div>
        );
    }

    // ─── Approved / declined ─────────────────────────────────────────────────

    if (outcome) {
        const approved = outcome === 'approved';
        return (
            <div className="w-full h-full flex items-center justify-center">
                <div className="flex flex-col items-center gap-3 px-6 text-center max-w-xd-370">
                    {approved && <Image src={SuccessIcon} alt="" width={40} height={40} />}
                    <h2 className="text-[13px] font-medium tracking-widest text-[#1D1D1D] uppercase">
                        {approved ? t.merchantLink.approvedTitle : t.merchantLink.declinedTitle}
                    </h2>
                    <p className="text-[12px] text-[#8D8D8D]">
                        {tr(
                            approved ? 'merchantLink.approvedDesc' : 'merchantLink.declinedDesc',
                            { merchant: merchantName },
                        )}
                    </p>
                    <button
                        onClick={goHome}
                        className="mt-2 px-6 py-2.5 rounded-xl bg-[#3066CC] text-[13px] font-medium text-white"
                    >
                        {t.common.done}
                    </button>
                </div>
            </div>
        );
    }

    // ─── The request ─────────────────────────────────────────────────────────

    const status = String(consent.status ?? '').toUpperCase();
    const expired = isExpired || status === 'EXPIRED';
    const pending = status === 'PENDING' && !expired;
    const busy = approving || declining;
    const canAct = pending && !finalError && !busy && isOnline;

    const notice = expired
        ? tr('merchantLink.expired', { merchant: merchantName })
        : !pending
          ? t.merchantLink.alreadyAnswered
          : actionError;

    return (
        <div className="w-full h-full overflow-y-auto relative flex flex-col">
            <div className="flex flex-col items-center mb-4 pt-2">
                <div className="mb-3">
                    <Image src={TitleIcon} alt="" width={40} height={40} />
                </div>
                <h2 className="text-[13px] font-medium tracking-widest text-[#1D1D1D] uppercase">
                    {t.merchantLink.title}
                </h2>
            </div>

            <div className="flex items-center justify-center w-full">
                <div className="w-xd-370 space-y-1 pb-6">
                    <DetailRow
                        bg="#F7F7F7"
                        label={t.merchantLink.merchant}
                        value={merchantName}
                        icon={
                            <Image src={OrderIcon} alt="" width={14} height={14} className="object-contain" />
                        }
                    />
                    <DetailRow bg="#F7F7F7" label={t.merchantLink.customerRef} value={consent.customerRef} />
                    {consent.displayLabel && (
                        <DetailRow bg="#F7F7F7" label={t.merchantLink.account} value={consent.displayLabel} />
                    )}

                    {/* The consent sentence, as the server wrote it, in the request language. */}
                    {consent.text && (
                        <div className="rounded-xd-15 px-xd-15 py-xd-12 bg-[#F0F6FD]">
                            <p className="text-[12px] text-[#1D1D1D] leading-relaxed whitespace-pre-line">
                                {consent.text}
                            </p>
                        </div>
                    )}

                    <div className="flex items-start gap-xd-8 px-xd-15 py-xd-8">
                        <div className="relative size-xd-14 shrink-0 mt-xd-2">
                            <Image src={warnSvg} alt="" fill className="object-contain" />
                        </div>
                        <p className="text-[11px] text-[#8D8D8D] leading-tight">
                            {tr('merchantLink.sendOnly', { merchant: merchantName })}
                        </p>
                    </div>

                    {pending && consent.expiresAt && (
                        <div className="px-xd-15">
                            <CountdownTimer
                                expiryTimestamp={consent.expiresAt}
                                onExpired={() => setIsExpired(true)}
                            />
                        </div>
                    )}

                    {notice && (
                        <div
                            aria-live="polite"
                            className="bg-[#FFF0F0] border border-[#FF5F61]/20 rounded-lg p-3 mt-2"
                        >
                            <p className="text-[12px] text-[#FF5F61]">{notice}</p>
                            {needsKyc && (
                                <button
                                    onClick={() => router.push('/verification')}
                                    className="mt-2 text-[12px] font-medium text-[#3066CC]"
                                >
                                    {t.merchantLink.verifyIdentity}
                                </button>
                            )}
                        </div>
                    )}
                </div>
            </div>

            <div className="flex-1" />

            <div className="sticky bottom-0 w-full bg-background flex justify-center pb-6 pt-3">
                {pending && !finalError ? (
                    <div className="flex gap-3 w-xd-370">
                        <button
                            type="button"
                            onClick={() => void handleDecline()}
                            disabled={!canAct}
                            className="flex-1 py-3 rounded-xl border border-gray-200 bg-gray-50 text-sm font-medium text-[#404040] transition-colors hover:bg-gray-100 disabled:opacity-50"
                        >
                            {declining ? t.merchantLink.declining : t.merchantLink.decline}
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                setActionError(null);
                                setNeedsKyc(false);
                                setPasscodeOpen(true);
                            }}
                            disabled={!canAct}
                            className="flex-1 py-3 rounded-xl bg-[#3066CC] text-sm font-medium text-white transition-colors hover:bg-[#254E9E] disabled:opacity-50"
                        >
                            {approving ? t.merchantLink.approving : t.merchantLink.approve}
                        </button>
                    </div>
                ) : (
                    <button
                        type="button"
                        onClick={goHome}
                        className="w-xd-370 py-3 rounded-xl bg-[#3066CC] text-sm font-medium text-white"
                    >
                        {t.merchantLink.backHome}
                    </button>
                )}
            </div>

            <PasscodeDialog
                open={passcodeOpen}
                onSubmit={submitPasscode}
                onCancel={() => setPasscodeOpen(false)}
            />
        </div>
    );
}
