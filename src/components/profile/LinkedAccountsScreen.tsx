'use client';

import React, { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import Image from 'next/image';
import Skeleton from 'react-loading-skeleton';
import OrderIcon from '@/assets/icons/home/orderinvoice.svg';
import { useTranslation } from '@/context/I18nContext';
import { contentLanguage } from '@/i18n';
import { api, isNetworkError } from '@/api';
import type { MerchantConsent } from '@/api';
import { useIsOnline, useOnReconnect } from '@/hooks/useIsOnline';
import { useInlineFeedback } from '@/hooks/useInlineFeedback';
import { reportUserError } from '@/lib/observe';
import { formatLoginTime } from '@/lib/formatLoginTime';
import ConfirmDialog from '../ui/ConfirmDialog';
import InlineFeedback from '../ui/InlineFeedback';

interface LinkedAccountsScreenProps {
    onBack: () => void;
}

/**
 * "My linked accounts" — the merchants that can send money to this account,
 * each with a remove button (docs/rdb-app-web-changes.md, C-20 item 7).
 *
 *   GET    /merchant/consents            → the list
 *   DELETE /merchant/consents/{linkId}   → REVOKED, and the merchant is told
 */
export default function LinkedAccountsScreen({ onBack }: LinkedAccountsScreenProps) {
    const { t, tr, rtl, language } = useTranslation();
    const isOnline = useIsOnline();
    const lang = contentLanguage(language);
    const feedback = useInlineFeedback();

    // `null` = still loading; `[]` = loaded but empty.
    const [items, setItems] = useState<MerchantConsent[] | null>(null);
    const [error, setError] = useState(false);
    const [reloadKey, setReloadKey] = useState(0);
    const [pendingReload, setPendingReload] = useState(false);
    const [toRemove, setToRemove] = useState<MerchantConsent | null>(null);
    const [removingId, setRemovingId] = useState<string | null>(null);

    useEffect(() => {
        let active = true;
        setItems(null);
        setError(false);
        api.merchantConsents.list(lang).then((res) => {
            if (!active) return;
            if (!res.ok) {
                // Offline: stay on the skeleton and reload on reconnect.
                if (isNetworkError(res.error)) setPendingReload(true);
                else setError(true);
                return;
            }
            // Only live links belong here; a revoked or declined one has
            // nothing left to remove.
            const list = res.data?.items ?? [];
            setItems(list.filter((l) => String(l.status).toUpperCase() === 'ACTIVE'));
        });
        return () => {
            active = false;
        };
    }, [lang, reloadKey]);

    useOnReconnect(() => {
        if (!pendingReload) return;
        setPendingReload(false);
        setReloadKey((k) => k + 1);
    });

    const confirmRemove = async () => {
        const link = toRemove;
        setToRemove(null);
        if (!link || !isOnline) return;
        setRemovingId(link.linkId);
        const res = await api.merchantConsents.revoke(link.linkId, lang);
        setRemovingId(null);
        if (!res.ok) {
            if (isNetworkError(res.error)) return;
            feedback.error(res.error.message);
            reportUserError(res.error.message);
            return;
        }
        setItems((prev) => prev?.filter((l) => l.linkId !== link.linkId) ?? prev);
        feedback.success(t.merchantLink.linkedAccounts.removed);
    };

    const loading = items === null && !error;
    const isEmpty = !error && Array.isArray(items) && items.length === 0;

    return (
        <div className="flex flex-col w-full h-full overflow-hidden bg-white">
            {/* Header */}
            <div className="flex items-center justify-center relative px-xd-28 pt-xd-14 pb-xd-10">
                <button
                    onClick={onBack}
                    aria-label={t.common.accessibility.back}
                    className="absolute start-xd-20 flex items-center text-[#1D1D1D]"
                >
                    {rtl ? (
                        <ChevronRight className="w-xd-22 h-xd-22" />
                    ) : (
                        <ChevronLeft className="w-xd-22 h-xd-22" />
                    )}
                </button>
                <span className="text-xd-16 font-medium text-[#1D1D1D]">
                    {t.merchantLink.linkedAccounts.title}
                </span>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto px-xd-12 pt-xd-8 pb-xd-20 flex flex-col items-center gap-xd-8">
                <span className="text-[#888] text-xd-11 w-xd-370">
                    {t.merchantLink.linkedAccounts.subtitle}
                </span>

                <InlineFeedback feedback={feedback.feedback} />

                {loading &&
                    [1, 2, 3].map((i) => (
                        <Skeleton key={i} width={370} height={64} borderRadius={15} />
                    ))}

                {!loading && error && (
                    <div className="flex flex-1 flex-col items-center justify-center text-center px-xd-24 gap-xd-10">
                        <span className="text-[#1D1D1D] text-xd-13 font-medium">
                            {t.merchantLink.linkedAccounts.loadError}
                        </span>
                        <button
                            type="button"
                            onClick={() => setReloadKey((k) => k + 1)}
                            disabled={!isOnline}
                            className="text-xd-12 font-medium text-[#3066CC] px-xd-16 py-xd-8 rounded-xd-15 bg-[#F0F6FD] disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            {t.common.retry}
                        </button>
                    </div>
                )}

                {!loading && isEmpty && (
                    <div className="flex flex-1 flex-col items-center justify-center text-center px-xd-24 gap-xd-8">
                        <Image src={OrderIcon} alt="" width={28} height={28} className="object-contain opacity-40" />
                        <span className="text-[#1D1D1D] text-xd-13 font-medium">
                            {t.merchantLink.linkedAccounts.empty}
                        </span>
                    </div>
                )}

                {!loading &&
                    !error &&
                    !isEmpty &&
                    items!.map((link) => (
                        <div
                            key={link.linkId}
                            className="flex items-center w-xd-370 justify-between rounded-xd-15 bg-[#FCFCFC] px-xd-14 py-xd-12 gap-xd-10"
                        >
                            <div className="flex items-start gap-xd-12 min-w-0">
                                <Image
                                    src={OrderIcon}
                                    alt=""
                                    width={18}
                                    height={18}
                                    className="object-contain mt-xd-1 shrink-0"
                                />
                                <div className="flex flex-col gap-xd-4 min-w-0">
                                    <span className="text-[#1D1D1D] text-xd-13 font-medium truncate">
                                        {link.merchantName}
                                    </span>
                                    <span className="text-[#888] text-xd-11 leading-none truncate">
                                        {[link.displayLabel, link.customerRef].filter(Boolean).join(' · ')}
                                    </span>
                                    {link.approvedAt && (
                                        <span className="text-[#888] text-xd-11 leading-none">
                                            {t.merchantLink.linkedAccounts.linkedOn}{' '}
                                            {formatLoginTime(link.approvedAt)}
                                        </span>
                                    )}
                                </div>
                            </div>
                            <button
                                type="button"
                                onClick={() => setToRemove(link)}
                                disabled={!isOnline || removingId === link.linkId}
                                className="shrink-0 text-xd-11 font-medium px-xd-10 py-xd-4 rounded-full text-[#991B1B] bg-[#FFF1F2] disabled:opacity-50"
                            >
                                {t.merchantLink.linkedAccounts.remove}
                            </button>
                        </div>
                    ))}
            </div>

            <ConfirmDialog
                open={!!toRemove}
                title={t.merchantLink.linkedAccounts.removeTitle}
                message={tr('merchantLink.linkedAccounts.removeMessage', {
                    merchant: toRemove?.merchantName ?? '',
                })}
                confirmLabel={t.merchantLink.linkedAccounts.remove}
                cancelLabel={t.common.cancel}
                onConfirm={() => void confirmRemove()}
                onCancel={() => setToRemove(null)}
            />
        </div>
    );
}
