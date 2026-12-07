'use client';

import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import PinInputs from '@/components/ui/PinInputs';
import { useTranslation } from '@/context/I18nContext';

const EASING = [0.4, 0, 0.2, 1] as const;

interface PasscodeDialogProps {
    open: boolean;
    /**
     * Runs the step-up with the six digits. Resolves to an error message to
     * show in the label (wrong passcode — the user types again), or null when
     * the dialog is done (success, or a lock the parent reports on its own).
     */
    onSubmit: (passcode: string) => Promise<string | null>;
    onCancel: () => void;
}

/**
 * The website's passcode dialog for a merchant link approval — the app uses a
 * sheet (docs/rdb-app-web-changes.md, C-20 item 5). Same PinInputs as login;
 * a wrong passcode clears the digits and shows the server's message in the
 * label, so nothing moves.
 */
export default function PasscodeDialog({ open, onSubmit, onCancel }: PasscodeDialogProps) {
    const { t } = useTranslation();
    const [value, setValue] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    // Every opening starts clean.
    useEffect(() => {
        if (open) {
            setValue('');
            setError(null);
            setBusy(false);
        }
    }, [open]);

    useEffect(() => {
        if (!open) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !busy) onCancel();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [open, busy, onCancel]);

    const handleComplete = async (passcode: string) => {
        setBusy(true);
        const message = await onSubmit(passcode);
        setBusy(false);
        if (message) {
            setError(message);
            setValue('');
        }
    };

    return (
        <AnimatePresence>
            {open && (
                <motion.div
                    className="fixed inset-0 flex items-center justify-center"
                    style={{ zIndex: 60, backgroundColor: 'rgba(0, 0, 0, 0.4)' }}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1, transition: { duration: 0.2, ease: EASING } }}
                    exit={{ opacity: 0, transition: { duration: 0.2, ease: EASING } }}
                    onClick={(e) => {
                        if (e.target === e.currentTarget && !busy) onCancel();
                    }}
                >
                    <motion.div
                        role="dialog"
                        aria-modal="true"
                        aria-label={t.merchantLink.passcodeTitle}
                        className="bg-white rounded-2xl shadow-xl mx-6 w-full max-w-sm overflow-hidden"
                        initial={{ scale: 0.9, opacity: 0 }}
                        animate={{ scale: 1, opacity: 1, transition: { duration: 0.35, ease: EASING } }}
                        exit={{ scale: 0.9, opacity: 0, transition: { duration: 0.25, ease: EASING } }}
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="px-6 pt-6 pb-4 flex flex-col items-center gap-4">
                            <h3 className="text-lg font-bold text-[#404040] text-center">
                                {t.merchantLink.passcodeTitle}
                            </h3>
                            <PinInputs
                                value={value}
                                onChange={(v) => {
                                    // Typing again is the retry — the label goes back.
                                    if (v) setError(null);
                                    setValue(v);
                                }}
                                onComplete={(v) => void handleComplete(v)}
                                disabled={busy}
                                isValidPin={error ? 'notvalid' : ''}
                                label={error ?? t.merchantLink.passcodeLabel}
                                labelTone={error ? 'error' : 'default'}
                                autoFocus
                            />
                        </div>
                        <div className="flex px-6 pb-6">
                            <button
                                type="button"
                                onClick={onCancel}
                                disabled={busy}
                                className="flex-1 py-3 rounded-xl border border-gray-200 bg-gray-50 text-sm font-medium text-[#404040] transition-colors hover:bg-gray-100 active:bg-gray-200 disabled:opacity-50"
                            >
                                {t.common.cancel}
                            </button>
                        </div>
                    </motion.div>
                </motion.div>
            )}
        </AnimatePresence>
    );
}
