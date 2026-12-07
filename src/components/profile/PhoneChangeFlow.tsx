'use client';

import React, { useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { api, isNetworkError } from '@/api';
import { useTranslation } from '@/context/I18nContext';
import { contentLanguage } from '@/i18n';
import { useIsOnline } from '@/hooks/useIsOnline';
import { useInlineFeedback } from '@/hooks/useInlineFeedback';
import { toE164 } from '@/lib/phoneValidation';
import { reportUserError } from '@/lib/observe';
import ResetEnterPhone from '@/components/resetPasscode/screens/ResetEnterPhone';
import ResetSelectMethod from '@/components/resetPasscode/screens/ResetSelectMethod';
import ResetEnterOtp from '@/components/resetPasscode/screens/ResetEnterOtp';

const transition = { duration: 0.35, ease: [0.4, 0, 0.2, 1] as [number, number, number, number] };

type Step = 'enter-phone' | 'select-method' | 'enter-otp';
type Channel = 'sms' | 'whatsapp';

interface PhoneChangeFlowProps {
    onClose: () => void;
    /** The number changed; the caller reloads `/users/me` and confirms it. */
    onChanged: () => void;
}

/**
 * Phone change with a code sent to the NEW number (docs/rdb-app-web-changes.md, C-5):
 *
 *   new number → SMS or WhatsApp → POST /users/me/phone-change/request
 *   code       →                   POST /users/me/phone-change/verify
 *
 * Built from the reset-passcode flow's own phone, channel and code screens, so
 * it looks like every other place the app asks for a number and a code.
 */
export default function PhoneChangeFlow({ onClose, onChanged }: PhoneChangeFlowProps) {
    const { t, tr, language } = useTranslation();
    const lang = contentLanguage(language);
    const isOnline = useIsOnline();
    const { feedback, error: showError, success: showSuccess, clear: clearFeedback } =
        useInlineFeedback();

    const [step, setStep] = useState<Step>('enter-phone');
    const [direction, setDirection] = useState(1);
    const [phone, setPhone] = useState('');
    const [channel, setChannel] = useState<Channel | ''>('');
    const [code, setCode] = useState('');
    const [codeValid, setCodeValid] = useState<'valid' | 'notvalid' | ''>('');
    const [sending, setSending] = useState(false);
    const [codeLoading, setCodeLoading] = useState<'verify-pin' | 'resend-pin' | ''>('');

    const goTo = (next: Step, dir = 1) => {
        setDirection(dir);
        setStep(next);
        // A line belongs to the screen it was shown on.
        clearFeedback();
    };

    const sendCode = async (c: Channel): Promise<boolean> => {
        const newPhone = toE164(phone);
        if (!newPhone || !isOnline) return false;
        const res = await api.profile.requestPhoneChange({ newPhone, channel: c }, lang);
        if (!res.ok) {
            if (!isNetworkError(res.error)) {
                // same number / taken by another account / too many codes —
                // the server's message says which; "change number" is right there.
                showError(res.error.message);
                reportUserError(res.error.message);
            }
            return false;
        }
        return true;
    };

    const handleSelectChannel = async (c: Channel) => {
        setChannel(c);
        setSending(true);
        const ok = await sendCode(c);
        setSending(false);
        if (!ok) return;
        setCode('');
        goTo('enter-otp');
        showSuccess(tr('resetPasscode.toasts.codeSent', { method: c === 'sms' ? 'SMS' : 'WhatsApp' }));
    };

    const handleResend = async () => {
        if (!channel) return;
        setCodeLoading('resend-pin');
        const ok = await sendCode(channel);
        setCodeLoading('');
        if (ok) {
            showSuccess(
                tr('resetPasscode.toasts.codeSent', { method: channel === 'sms' ? 'SMS' : 'WhatsApp' }),
            );
        }
    };

    const handleVerify = async (value: string) => {
        if (!isOnline) return;
        setCodeLoading('verify-pin');
        const res = await api.profile.verifyPhoneChange({ code: value }, lang);
        setCodeLoading('');
        if (!res.ok) {
            // Not a wrong code — keep it typed for the retry.
            if (isNetworkError(res.error)) return;
            reportUserError(res.error.message);
            // PHONE_CHANGE_NOT_REQUESTED: no request waiting any more (10
            // minutes, or 5 wrong codes) — only a new code can help.
            // PHONE_ALREADY_EXISTS: the number was taken meanwhile — another
            // number is needed. Both go back to step 1: the channel screen is
            // where the code is requested, it shows the number with "change
            // number", and it can carry the message.
            const code = res.error.code;
            if (code === 'PHONE_CHANGE_NOT_REQUESTED' || code === 'PHONE_ALREADY_EXISTS') {
                goTo('select-method', -1);
                showError(res.error.message);
                return;
            }
            // INVALID_OTP_CODE: type again.
            setCodeValid('notvalid');
            showError(res.error.message);
            setTimeout(() => {
                setCodeValid('');
                setCode('');
            }, 1200);
            return;
        }
        setCodeValid('valid');
        setTimeout(onChanged, 600);
    };

    const variants = {
        enter: { x: direction * 100 + '%', opacity: 0 },
        center: { x: 0, opacity: 1 },
        exit: { x: direction * -100 + '%', opacity: 0 },
    };

    return (
        <div className="w-full h-full relative overflow-hidden bg-white">
            <AnimatePresence mode="wait" initial={false}>
                <motion.div
                    key={step}
                    variants={variants}
                    initial="enter"
                    animate="center"
                    exit="exit"
                    transition={transition}
                    className="absolute inset-0 w-full h-full"
                >
                    {step === 'enter-phone' && (
                        <ResetEnterPhone
                            title={t.phoneChange.title}
                            phone={phone}
                            setPhone={(v) => {
                                setPhone(v);
                                clearFeedback();
                            }}
                            onSubmit={() => {
                                if (toE164(phone)) goTo('select-method');
                            }}
                            onClose={onClose}
                        />
                    )}

                    {step === 'select-method' && (
                        <ResetSelectMethod
                            title={t.phoneChange.title}
                            phone={phone}
                            method={channel}
                            setMethod={(c) => void handleSelectChannel(c)}
                            changeNumber={() => goTo('enter-phone', -1)}
                            loading={sending}
                            disabled={!isOnline}
                            onClose={onClose}
                            feedback={feedback}
                        />
                    )}

                    {step === 'enter-otp' && (
                        <ResetEnterOtp
                            title={t.phoneChange.title}
                            phone={phone}
                            method={channel}
                            pin={code}
                            setPin={setCode}
                            isValidPin={codeValid}
                            loading={codeLoading}
                            onSubmit={(v) => void handleVerify(v)}
                            onResend={() => void handleResend()}
                            changeNumber={() => goTo('enter-phone', -1)}
                            changeMethod={() => goTo('select-method', -1)}
                            onClose={onClose}
                            disabled={!isOnline}
                            feedback={feedback}
                        />
                    )}
                </motion.div>
            </AnimatePresence>
        </div>
    );
}
