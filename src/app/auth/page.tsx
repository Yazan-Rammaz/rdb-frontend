'use client';
import { useState, useRef, useEffect, useLayoutEffect } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import EnterPhoneScreen from '@/components/auth/screens/EnterPhone';
import GetStartedScreen from '@/components/auth/screens/GetStarted';
import SelectMethod from '@/components/auth/screens/SelectMethod';
import EnterPin, { OTP_TIMER_SECONDS } from '@/components/auth/screens/EnterPin';
import TermsScreen from '@/components/auth/screens/Terms';
import AuthSuccessScreen from '@/components/auth/screens/AuthSuccess';
import PasscodeScreen from '@/components/auth/screens/PasscodeScreen';
import RegistrationStatusScreen from '@/components/auth/screens/RegistrationStatusScreen';
import EnterNameScreen from '@/components/auth/screens/EnterNameScreen';
import QrLoginScreen from '@/components/auth/screens/QrLogin';
import ApprovalWaitingScreen from '@/components/auth/screens/ApprovalWaiting';
import { saveAuthFlowState, loadAuthFlowState, clearAuthFlowState } from '@/lib/authFlowState';
import { useRouter } from 'next/navigation';
import { extractMerchantCode, stashMerchantCode } from '@/lib/merchantPayment';
import { MERCHANT_LINK_PARAM, stashMerchantLinkCode } from '@/lib/merchantLink';
import { useAuth, type LoginApiResponse } from '@/context/AuthContext';
import { usePasskey } from '@/context/PasskeyContext';
import { api, isNetworkError } from '@/api';
import { useInlineFeedback } from '@/hooks/useInlineFeedback';
import { takeAuthNotice } from '@/lib/authNotice';
import { useIsOnline } from '@/hooks/useIsOnline';
import { isOffline } from '@/lib/networkStatus';
import { useTranslation } from '@/context/I18nContext';
import { useStore } from '@/context/StoreContext';
import { setupPin, unlockWithPin, getDeviceId } from '@/services/passkeyApi';
import { ResetPasscodeProvider, useResetPasscode } from '@/context/ResetPasscodeContext';
import ResetPasscodeOverlay from '@/components/resetPasscode/ResetPasscodeOverlay';
import { Page } from '@/scaling';
import { passcodeEnabled } from '@/api/helpers/session';
import { normalizePhoneDigits, toE164 } from '@/lib/phoneValidation';

type AuthStep =
    | 'get-started'
    | 'terms'
    | 'enter-phone'
    | 'select-method'
    | 'enter-pin'
    | 'already-registered'
    | 'not-registered'
    | 'login-success'
    | 'signup-success'
    | 'enter-name'
    | 'set-passcode'
    | 'enter-passcode'
    | 'qr-login';

// Hoisted to module scope so it can be used in useState lazy initializers.
const RESUMABLE_STEPS: readonly AuthStep[] = [
    'terms',
    'enter-phone',
    'select-method',
    'enter-pin',
    'already-registered',
    'not-registered',
    'login-success',
    'signup-success',
    'enter-name',
    'set-passcode',
    'enter-passcode',
    'qr-login',
];
const POST_AUTH_STEPS: readonly AuthStep[] = [
    'enter-name',
    'set-passcode',
    'enter-passcode',
    'login-success',
    'signup-success',
    'already-registered',
];

/**
 * The OTP countdown's deadline from a restored record. Trusted only inside the
 * window a real send produces; anything else (tampered, NaN) counts as expired
 * so the screen offers "resend" rather than a countdown that never ends. A
 * record from before deadlines were kept starts a fresh countdown, as it used to.
 */
function restoredOtpDeadline(saved: unknown): number {
    const now = Date.now();
    if (saved === undefined) return now + OTP_TIMER_SECONDS * 1000;
    const plausible =
        typeof saved === 'number' &&
        Number.isFinite(saved) &&
        saved <= now + OTP_TIMER_SECONDS * 1000;
    return plausible ? saved : now;
}

const transition = { duration: 0.35, ease: [0.4, 0, 0.2, 1] as [number, number, number, number] };

/**
 * The auth page hosts its own ResetPasscodeProvider + overlay so "Forgot
 * Passcode" works from the MID-LOGIN passcode step (scenarios #2/#4 in
 * docs/reset-passcode/web.md): quiz directly (no OTP), authenticated by
 * the login stepToken. The idle-lock entry lives in the protected layout.
 */
export default function AuthPage() {
    return (
        <ResetPasscodeProvider>
            <AuthPageInner />
            <ResetPasscodeOverlay />
        </ResetPasscodeProvider>
    );
}

function AuthPageInner() {
    const router = useRouter();
    const {
        saveAuthCookies,
        userData,
        updateUser,
        isLoading: isAuthLoading,
        refreshUser,
        loginStep,
        setLoginStep,
        handleLoginResponse,
        setPartialUserPhone,
    } = useAuth();
    const { unlockWithPin: stepUnlockWithPin, confirmSetup, confirmUnlock } = usePasskey();
    const {
        start: startPasscodeReset,
        notice: resetNotice,
        clearNotice: clearResetNotice,
    } = useResetPasscode();
    const { t, tr } = useTranslation();
    // One result line for the whole page. Steps are keyed children of
    // AnimatePresence, so the state lives here and the current step renders it.
    // `goTo` clears it; anything meant for the next step is set after the goTo.
    const {
        feedback,
        success: showSuccess,
        error: showError,
        clear: clearFeedback,
    } = useInlineFeedback();
    const { preloadData } = useStore();
    const isOnline = useIsOnline();
    // Where this tab was in the flow before a reload. Read once, synchronously:
    // the page only mounts after the client splash, so the first render can
    // already show the right step.
    const [initial] = useState(() => {
        const saved = loadAuthFlowState();
        return saved && RESUMABLE_STEPS.includes(saved.step as AuthStep) ? saved : null;
    });
    const [authType, setAuthType] = useState<'signIn' | 'signUp'>(initial?.authType ?? 'signUp');
    const [isValidPin, setIsValidPin] = useState<'notvalid' | 'valid' | ''>('');
    const [step, setStep] = useState<AuthStep>((initial?.step as AuthStep) ?? 'get-started');
    const [direction, setDirection] = useState(1);
    const [phone, setPhone] = useState(normalizePhoneDigits(initial?.phone ?? ''));
    const [sessionInfo, setSessionInfo] = useState(initial?.sessionInfo ?? '');
    const [method, setMethod] = useState<'sms' | 'whatsapp' | ''>(initial?.method ?? '');
    const [otpExpiresAt, setOtpExpiresAt] = useState(() =>
        restoredOtpDeadline(initial?.otpExpiresAt),
    );
    const [pin, setPin] = useState('');
    const [loading, setLoading] = useState<
        'send-phone' | 'send-pin' | 'resend-pin' | 'verify-pin' | ''
    >('');
    // Post-passcode navigation is driven from a committed effect instead of inline
    // in the async success callback. On Cloudflare Pages (next-on-pages) a
    // `router.push('/home')` issued mid-callback — right as session/complete flips
    // userData and the loginStep→null transition re-renders — was being dropped,
    // stranding the user on the /auth passcode screen (it worked in `next dev` but
    // not in the edge production build). Flipping this flag and navigating from an
    // effect fires the replace after the render commits, the same reliable path the
    // post-refresh redirect already uses.
    const [navigateHome, setNavigateHome] = useState(false);
    const navigatedHomeRef = useRef(false);

    /**
     * A notice left by the screen that sent the user here (the lock screen's
     * "session expired", the reset flow's "login expired" before its reload).
     * Taken once, shown on whichever step this page lands on, and kept until
     * the user's first tap or key: it is the only explanation for the bounce.
     */
    const authNoticeTakenRef = useRef(false);
    const authNoticeTextRef = useRef<string | null>(null);
    useEffect(() => {
        if (authNoticeTakenRef.current) return;
        authNoticeTakenRef.current = true;
        const notice = takeAuthNotice();
        if (!notice) return;
        const text =
            notice === 'loginExpired'
                ? t.resetPasscode.toasts.loginExpired
                : t.common.sessionExpired;
        authNoticeTextRef.current = text;
        showError(text, { sticky: true });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        const noticeText = authNoticeTextRef.current;
        if (!noticeText || feedback?.text !== noticeText) return;
        const dismiss = () => {
            authNoticeTextRef.current = null;
            clearFeedback();
        };
        window.addEventListener('pointerdown', dismiss, { capture: true, once: true });
        window.addEventListener('keydown', dismiss, { capture: true, once: true });
        return () => {
            window.removeEventListener('pointerdown', dismiss, { capture: true });
            window.removeEventListener('keydown', dismiss, { capture: true });
        };
    }, [feedback, clearFeedback]);

    // "Passcode updated" from the reset overlay, which has unmounted by now:
    // shown on the passcode screen it uncovers.
    useEffect(() => {
        if (!resetNotice) return;
        showSuccess(resetNotice);
        clearResetNotice();
    }, [resetNotice, showSuccess, clearResetNotice]);

    /**
     * Rescue a merchant payment link that got bounced here.
     *
     * Someone following `/home?mrcpay={code}` while signed out is redirected by
     * the middleware, which clones the URL and so brings the query along to
     * /auth. Every route out of this page then goes to a bare '/home', which
     * would drop it — and the person came to pay a specific order, not to look
     * at a home screen. Stash it now; MerchantPayDeepLink replays it once
     * /home renders, after the passcode gate.
     */
    useEffect(() => {
        const code = extractMerchantCode(window.location.search);
        if (code) stashMerchantCode(code);
        // Same rescue for a merchant account link (/merchant-links/{code}), which
        // the middleware turned into ?mrclink= on the way here.
        const linkCode = new URLSearchParams(window.location.search).get(MERCHANT_LINK_PARAM);
        if (linkCode) stashMerchantLinkCode(linkCode);
    }, []);

    // Restore phone as display hint when enter-passcode is reached with no userData.
    // phone is recovered from the auth flow cookie, partialUserPhone is React state (lost on refresh).
    useEffect(() => {
        if (step === 'enter-passcode' && !userData && phone) {
            setPartialUserPhone(phone);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [step, phone]);

    /**
     * True from the moment an OTP verifies until the queued step transition lands.
     *
     * handleVerifyOtp exchanges the sessionToken immediately (so authenticated
     * endpoints work) but defers goTo() by 1s for the success animation. In that
     * gap userData is set while `step` is still 'enter-pin' — not a POST_AUTH_STEP
     * — so the redirect below fired and sent every freshly verified user straight
     * to /home. A new account never reached 'signup-success', and therefore never
     * reached the name screen; the passcode screen still appeared, but only because
     * PasskeyGate demands one on /home, which is why this looked like "the name
     * page is missing" rather than "the flow is being skipped".
     */
    const postOtpPendingRef = useRef(false);

    /**
     * Set once the flow is over (the user is on the way to /home). Every
     * completion path drops loginStep afterwards, which re-runs the save effect
     * further down; without this it would write the finished flow straight back.
     */
    const flowFinishedRef = useRef(false);
    const finishFlow = () => {
        flowFinishedRef.current = true;
        clearAuthFlowState();
    };

    // If authenticated and not in a post-auth step, redirect to /home.
    useEffect(() => {
        if (postOtpPendingRef.current) return;
        if (!isAuthLoading && userData && !POST_AUTH_STEPS.includes(step)) {
            // Nothing left to do here: drop the flow so the middleware stops
            // letting this signed-in user back onto /auth.
            finishFlow();
            router.replace('/home');
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isAuthLoading, userData, router, step]);

    // Passcode-success navigation (see navigateHome declaration above). Runs from a
    // committed effect so the soft navigation isn't dropped by the edge build; the
    // goHome watchdog hard-navigates if the soft navigation is dropped anyway.
    useEffect(() => {
        if (navigateHome && userData && !navigatedHomeRef.current) {
            navigatedHomeRef.current = true;
            goHome(true);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [navigateHome, userData, router]);

    // If we land on set-passcode but the backend already has a passcode for
    // this user (e.g. after a refresh between save and redirect), switch to
    // enter-passcode. Response envelope is { message, data: { enabled } }.
    useEffect(() => {
        if (step !== 'set-passcode') return;
        let cancelled = false;
        (async () => {
            try {
                const res = await api.session.passcodeStatus();
                if (!res.ok) return;
                if (!cancelled && passcodeEnabled(res.data)) {
                    goTo('enter-passcode');
                }
            } catch {
                // network/parse error — stay on set-passcode
            }
        })();
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [step]);

    // Store verified user data for passcode step
    const verifiedUserRef = useRef<any>(null);
    // session/complete is started the moment the passcode is verified correct, so the
    // green success animation isn't blocked by that network round-trip. handlePasscodeSuccess
    // awaits this before navigating so /home always has userData (cookies) ready.
    const pendingSessionCompleteRef = useRef<Promise<void> | null>(null);

    // A login waiting for approval from the phone app, as primitives so the
    // save effect does not re-run on every new loginStep object.
    const approvalId = loginStep?.status === 'requires_approval' ? loginStep.requestId : undefined;
    const approvalExpiresAt =
        loginStep?.status === 'requires_approval' ? loginStep.expiresAt : undefined;

    // Record where this tab is, so a reload resumes here.
    useEffect(() => {
        if (flowFinishedRef.current) return;
        if (RESUMABLE_STEPS.includes(step)) {
            saveAuthFlowState({
                step,
                phone,
                authType,
                method: method || undefined,
                sessionInfo: sessionInfo || undefined,
                otpExpiresAt,
                approval:
                    approvalId && approvalExpiresAt
                        ? { requestId: approvalId, expiresAt: approvalExpiresAt }
                        : undefined,
            });
        } else {
            clearAuthFlowState();
        }
    }, [step, phone, authType, method, sessionInfo, otpExpiresAt, approvalId, approvalExpiresAt]);

    // Back to the approval-waiting screen after a reload. The step token is not
    // in the record: polling falls back to the httpOnly rdb_step cookie. Layout
    // effect, so the OTP screen underneath never paints. An approval that has
    // expired meanwhile is not restored — the OTP screen stays, as when one
    // expires while watched.
    useLayoutEffect(() => {
        const approval = initial?.approval;
        if (!approval) return;
        if (new Date(approval.expiresAt).getTime() <= Date.now()) return;
        setLoginStep({
            status: 'requires_approval',
            requestId: approval.requestId,
            expiresAt: approval.expiresAt,
            stepToken: '',
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Lock body scroll: prevents iOS Safari from scrolling the document when
    // the software keyboard opens. position:fixed on <body> is the only
    // reliable cross-platform way to prevent keyboard-induced scroll.
    useEffect(() => {
        const body = document.body;
        const html = document.documentElement;
        const prev = {
            bodyPos: body.style.position,
            bodyW: body.style.width,
            bodyH: body.style.height,
            bodyOv: body.style.overflow,
            htmlOv: html.style.overflow,
        };
        body.style.position = 'fixed';
        body.style.width = '100%';
        body.style.height = '100%';
        body.style.overflow = 'hidden';
        html.style.overflow = 'hidden';
        return () => {
            body.style.position = prev.bodyPos;
            body.style.width = prev.bodyW;
            body.style.height = prev.bodyH;
            body.style.overflow = prev.bodyOv;
            html.style.overflow = prev.htmlOv;
        };
    }, []);

    // Legacy passcode gate removed — PasskeyGate on ProtectedLayout handles
    // lock/unlock for all protected routes. The auth page only handles OTP flow.

    // Approval polling for requires_approval loginStep
    useEffect(() => {
        if (loginStep?.status !== 'requires_approval') return;
        const { requestId } = loginStep;
        const interval = setInterval(async () => {
            const res = await api.session.stepApproval(requestId, {
                headers: loginStep.stepToken ? { 'X-Step-Token': loginStep.stepToken } : {},
            });
            if (!res.ok) {
                // The step token behind this request is gone (its cookie
                // expired across a reload): the request can never resolve.
                if (res.error.status === 401) {
                    clearInterval(interval);
                    setLoginStep(null);
                    goTo('get-started', -1);
                    showError(t.common.sessionExpired, { sticky: true });
                }
                return;
            }
            const data = res.data;
            if (data.status === 'approved' || (data.sessionToken && data.status === 'active')) {
                clearInterval(interval);
                // The login was approved from the app — that approval IS the
                // unlock, so don't make PasskeyGate re-prompt for the passcode.
                // Set the skip flag (via confirmUnlock) BEFORE handleLoginResponse
                // so the userId-change effect's initialize() is skipped (no race).
                confirmUnlock();
                // Narrowed by the status check above: an approved/active poll
                // result carries the full login payload.
                await handleLoginResponse(data as unknown as LoginApiResponse);
                finishFlow();
                goHome();
            } else if (data.status === 'rejected' || data.status === 'expired') {
                clearInterval(interval);
                setLoginStep(null);
                // Back on the OTP screen (step is still 'enter-pin').
                showError(t.auth.otp.verificationFailed);
            }
        }, 2000);
        return () => clearInterval(interval);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [loginStep]);

    const goTo = (nextStep: AuthStep, dir = 1) => {
        // The /auth notice survives step changes the page makes on its own
        // (hydration); the user's first tap dismisses it.
        if (!authNoticeTextRef.current || feedback?.text !== authNoticeTextRef.current) {
            clearFeedback();
        }
        setDirection(dir);
        setStep(nextStep);
    };

    const preloadHomeData = () => {
        void preloadData();
    };

    // Post-login navigation to /home. IMPORTANT: nothing may start the store
    // preload burst before or during this navigation. The navigation runs as a
    // React transition needing ~450ms of uninterrupted rendering; every preload
    // response that lands mid-transition is an urgent context update that
    // RESTARTS the transition, so a burst of 6-8 API responses starves it
    // forever and the user freezes on the passcode screen (the long-standing
    // "frozen /auth" bug on the Cloudflare build). The protected layout starts
    // the preload after arrival instead (see PreloadStore in its layout.tsx),
    // and ClientProviders skips its auto-preload while on /auth.
    const goHome = (replace = false) => {
        if (replace) router.replace('/home');
        else router.push('/home');
    };

    const saveSessionTokenIfPresent = async (data: any) => {
        const st = data?.sessionToken;
        if (st) {
            await api.session.saveSessionToken({ sessionToken: st });
        }
    };

    // After login success: save cookies → /home (or enter-passcode if step pending).
    // After signup success: save cookies → enter-name step.
    const handleAfterSuccess = async () => {
        if (step === 'signup-success') {
            const data = verifiedUserRef.current || userData;
            if (data) {
                const success = await saveAuthCookies(data);
                if (success) {
                    await saveSessionTokenIfPresent(data);
                    refreshUser().catch(() => {});
                    preloadHomeData();
                    goTo('enter-name');
                } else {
                    // Sticky: the success screen has nothing else to explain a dead end.
                    showError(t.auth.otp.saveAuthFailed, { sticky: true });
                }
            }
            return;
        }

        const data = verifiedUserRef.current || userData;

        // signIn with requires_passcode: session/complete not yet done — ask for
        // passcode. With no loginStep and no user (reloaded on this screen),
        // the passcode step is the only path that gets here without a session;
        // enter-passcode verifies through the rdb_step cookie.
        if (loginStep?.status === 'requires_passcode' || !data) {
            goTo('enter-passcode');
            return;
        }

        // Normal signIn: cookies already set via verifyOtp response
        const success = await saveAuthCookies(data);
        if (success) {
            await saveSessionTokenIfPresent(data);
            refreshUser().catch(() => {});
            finishFlow();
            goHome();
        } else {
            showError(t.auth.otp.saveAuthFailed, { sticky: true });
        }
    };

    const [enterNameLoading, setEnterNameLoading] = useState(false);

    const handleEnterName = async (name: string) => {
        if (isOffline()) return;
        setEnterNameLoading(true);
        try {
            const parts = name.trim().split(/\s+/);
            const firstName = parts[0];
            const lastName = parts.length > 1 ? parts.slice(1).join(' ') : undefined;
            await api.profile.update(lastName ? { firstName, lastName } : { firstName });
            // Reflect the new name locally so the welcome screen greets the user
            // by name instead of falling back to "User".
            const currentUser = userData?.user ?? userData;
            if (currentUser) {
                await updateUser({
                    ...currentUser,
                    firstName,
                    lastName: lastName ?? '',
                });
            }
        } catch {
            // non-fatal — proceed anyway
        } finally {
            setEnterNameLoading(false);
        }
        goTo('set-passcode');
    };

    const handleSendPhone = () => {
        goTo('select-method');
    };

    const changeNumber = () => {
        setMethod('');
        goTo('enter-phone', -1);
    };

    const changeMethod = () => {
        goTo('select-method', -1);
    };

    const handleSelectMethod = async (selectedMethod: 'sms' | 'whatsapp') => {
        // Unreachable through the UI — this screen is only arrived at with a
        // valid number. Guarded so a future caller cannot quietly ask the
        // backend for an OTP on an empty string.
        if (!toE164(phone) || isOffline()) return;
        setMethod(selectedMethod);
        setLoading('send-pin');
        // `type` is dropped: the old action accepted it but never put it in the
        // request body, so it never reached the backend.
        const sendOtpRes = await api.auth.sendOtp({
            phoneNumber: toE164(phone),
            channel: selectedMethod,
        });
        setLoading('');
        if (!sendOtpRes.ok) {
            // The connection dropped mid-request: the offline pill says so.
            if (isNetworkError(sendOtpRes.error)) return;
            showError(tr('auth.otp.sendError', { error: sendOtpRes.error.message }));
            return;
        }
        if (sendOtpRes.data.sessionInfo) {
            setSessionInfo(sendOtpRes.data.sessionInfo);
            setOtpExpiresAt(Date.now() + OTP_TIMER_SECONDS * 1000);
            setPin('');
            goTo('enter-pin');
            // After goTo (which clears): the line belongs to the OTP screen.
            showSuccess(
                tr('auth.otp.sentSuccess', {
                    method: selectedMethod === 'sms' ? 'SMS' : 'WhatsApp',
                }),
            );
        } else {
            showError(t.auth.otp.unexpectedError);
        }
    };

    const handleVerifyPin = async (pinValue: string) => {
        if (isOffline()) return;
        setLoading('verify-pin');
        const verifyOtpRes = await api.auth.verifyOtp({
            phoneNumber: toE164(phone),
            otpCode: pinValue,
            sessionInfo,
            type: authType,
            deviceId: getDeviceId(),
            deviceInfo: {
                userAgent: navigator.userAgent,
                browser: 'web',
                os: navigator.platform,
            },
        });

        if (!verifyOtpRes.ok) {
            setLoading('');
            // Keep the typed code; the user resubmits once the pill turns green.
            if (isNetworkError(verifyOtpRes.error)) return;
            const message = verifyOtpRes.error.message;
            // Branch on `code` (C-31): the message is translated now, so an
            // Arabic one never matches the English words. The text check stays
            // only until C-31 is deployed.
            if (
                verifyOtpRes.error.code === 'INVALID_OTP_CODE' ||
                message.includes('Invalid') ||
                message.includes('expired')
            ) {
                setIsValidPin('notvalid');
                showError(t.auth.otp.invalidExpired);
                setTimeout(() => {
                    setIsValidPin('');
                    setPin('');
                }, 1500);
            } else if (
                authType === 'signIn' &&
                (message.toLowerCase().includes('not found') ||
                    message.toLowerCase().includes('not registered') ||
                    message.toLowerCase().includes('no account') ||
                    message.toLowerCase().includes('does not exist'))
            ) {
                goTo('not-registered');
            } else {
                showError(message || t.auth.otp.verificationFailed);
            }
            return;
        }

        const res = verifyOtpRes.data as any;

        // Session step required.
        if (res.status === 'requires_passcode' || res.status === 'requires_approval') {
            setLoading('');
            await handleLoginResponse(res);
            if (res.status === 'requires_passcode') {
                // Store phone so PasscodeScreen can display it while userData is null
                setPartialUserPhone(phone);
                // Show the green success state with the entered code still visible
                // (matches the res.user branch); clear the code only when navigating
                // away, so the numbers don't disappear during the success animation.
                setIsValidPin('valid');
                setTimeout(() => {
                    setIsValidPin('');
                    setPin('');
                    if (authType === 'signUp') {
                        // Existing user attempting sign-up: show already-registered screen
                        // Continue → login-success → enter-passcode
                        goTo('already-registered');
                    } else {
                        goTo('login-success');
                    }
                }, 1000);
            } else {
                // requires_approval: no success animation shown here — clear the code
                // and let handleLoginResponse hand off to the approval-waiting screen.
                setPin('');
                setIsValidPin('');
            }
            return;
        }

        if (res.user) {
            setIsValidPin('valid');
            setLoading('');
            verifiedUserRef.current = res;
            // Hold the /home redirect until the queued goTo below decides where
            // this user belongs — see postOtpPendingRef.
            postOtpPendingRef.current = true;

            // Exchange sessionToken for rdb_at/rdb_rt cookies so authenticated
            // endpoints (e.g. /sessions/passcode/set) work immediately.
            if (res.sessionToken) {
                handleLoginResponse({ status: 'active', sessionToken: res.sessionToken }).catch(
                    () => {},
                );
            }

            const status = res.status;

            setTimeout(() => {
                if (status === 'authenticated') {
                    goTo('login-success');
                } else if (status === 'existing_user') {
                    goTo('already-registered');
                } else if (status === 'new_user') {
                    goTo('signup-success');
                } else {
                    goTo('login-success');
                }
                // Every branch lands on a POST_AUTH_STEP, so the redirect guard
                // can be released now that `step` says where we are.
                postOtpPendingRef.current = false;
            }, 1000);
        } else {
            setLoading('');
            setIsValidPin('notvalid');
            showError(t.auth.otp.verificationFailed);
            setTimeout(() => {
                setIsValidPin('');
                setPin('');
            }, 1500);
        }
    };

    // Flow 3: Already registered screen → proceed to login-success
    const handleAlreadyRegisteredContinue = () => {
        goTo('login-success');
    };

    const handleAlreadyRegisteredCancel = async () => {
        if (verifiedUserRef.current) {
            await saveAuthCookies(verifiedUserRef.current);
            await saveSessionTokenIfPresent(verifiedUserRef.current);
        }
        refreshUser().catch(() => {});
        finishFlow();
        goHome();
    };

    const handleClose = () => {
        setPhone('');
        setPin('');
        setMethod('');
        setIsValidPin('');
        setLoading('');
        goTo('get-started', -1);
    };

    // Cancel an in-progress app-approval login: drop the step, clear its cookie and
    // flow state, and return to the auth start screen (a clean slate).
    const handleApprovalCancel = () => {
        setLoginStep(null);
        void api.session.saveStepToken({ stepToken: '' });
        clearAuthFlowState();
        setPhone('');
        setPin('');
        setMethod('');
        setIsValidPin('');
        setLoading('');
        goTo('get-started', -1);
    };

    // QR web login: phone approved → exchange sessionToken for cookies (reuses the
    // same path as OTP login) and go home. Mirrors the normal signIn completion.
    const handleQrApproved = async (sessionToken: string) => {
        try {
            // The phone approved this web login — treat that approval as the
            // unlock so PasskeyGate doesn't ask for the passcode again. Flag must
            // be set BEFORE handleLoginResponse (which changes userData and would
            // otherwise trigger initialize() → LOCKED).
            confirmUnlock();
            await handleLoginResponse({ status: 'active', sessionToken });
            refreshUser().catch(() => {});
            finishFlow();
            goHome();
        } catch {
            goTo('get-started', -1);
            showError(t.auth.otp.saveAuthFailed);
        }
    };

    const handleSavePasscode = async (passcode: string): Promise<boolean> => {
        try {
            const result = await setupPin(passcode);
            if (!result.success) return false;
            if (loginStep?.status === 'requires_passcode') {
                const stepResult = await stepUnlockWithPin(passcode);
                if (!stepResult.success) return false;
            }
            // Mark PasskeyContext as hasPin=true + UNLOCKED so PasskeyGate
            // doesn't redirect back to set-passcode on the next protected route.
            confirmSetup();
            return true;
        } catch (error) {
            console.error('handleSavePasscode Error:', error);
            return false;
        }
    };

    const handleSavePasscodeFailed = () => {
        // setupPin reports a dropped connection as a plain failure; the store
        // already knows it is offline by the time we get here.
        if (isOffline()) return;
        // Shown in the set-passcode PIN label, which the screen is back on.
        showError(t.auth.setPasscode.saveFailed);
    };

    // After set-passcode completes → save auth and go home
    const handlePasscodeDone = async () => {
        // Step flow: session/complete already ran inside handleSavePasscode,
        // so userData + cookies are already set. Just navigate home.
        if (!loginStep && userData) {
            refreshUser().catch(() => {});
            finishFlow();
            goHome();
            return;
        }
        const data = verifiedUserRef.current || userData;
        if (data) {
            const loginSuccess = await saveAuthCookies(data);
            if (loginSuccess) {
                await saveSessionTokenIfPresent(data);
                refreshUser().catch(() => {});
                finishFlow();
                goHome();
            } else {
                // Sticky: the done view has nothing else to explain a dead end.
                showError(t.auth.otp.saveAuthFailed, { sticky: true });
            }
        }
    };

    // Flow 2: Not registered → go to terms to create account
    const handleNotRegisteredCreate = () => {
        setAuthType('signUp');
        setPin('');
        setIsValidPin('');
        goTo('terms', -1);
    };

    // Verify passcode locally via passkeyApi (SHA-256 hash compare). Used on
    // /auth's enter-passcode step (returning user with an existing passcode).
    const handleVerifyPasscode = async (passcode: string): Promise<boolean> => {
        // Mid-login step (loginStep still in memory): verify against the step endpoint
        // with the X-Step-Token header. On success, START session/complete but DON'T
        // await it — returning true here fires the green success animation immediately,
        // and handlePasscodeSuccess awaits the in-flight promise before navigating.
        if (loginStep?.status === 'requires_passcode') {
            // A network failure arrives as status 0, so it lands on the same
            // "not ok, not 401" path the synthesised 502 Response used to take.
            const res = await api.session.verifyStepPasscode(
                { passcode },
                { headers: { 'X-Step-Token': loginStep.stepToken } },
            );

            // 401 = step token missing/expired (not a wrong passcode) → restart login.
            if (!res.ok && res.error.status === 401) {
                setLoginStep(null);
                // The login has to start over, and the passcode screen may be
                // the intercept that unmounts with the step: say it on the
                // start screen, which is where the user now has to go.
                goTo('get-started', -1);
                showError(t.common.sessionExpired, { sticky: true });
                return false;
            }

            if (!res.ok || res.data.valid === false) return false; // wrong passcode → red shake

            // confirmUnlock sets skipNextInitializeRef=true BEFORE handleLoginResponse
            // calls setUserDataState — so the userId-change effect that triggers
            // initialize() sees the flag and skips, keeping lockStatus UNLOCKED.
            confirmUnlock();
            pendingSessionCompleteRef.current = handleLoginResponse(
                res.data as unknown as LoginApiResponse,
            );
            return true;
        }

        // After page refresh on enter-passcode: loginStep is lost but rdb_step cookie
        // may still exist. Try the step endpoint first; fall back to regular unlock
        // only if the backend says there is no step token (STEP_TOKEN_MISSING).
        if (step === 'enter-passcode') {
            const stepRes = await api.session.verifyStepPasscode({ passcode });

            if (stepRes.ok) {
                // Same non-blocking handoff as the in-memory branch above: start
                // session/complete now, await it in handlePasscodeSuccess.
                confirmUnlock();
                pendingSessionCompleteRef.current = handleLoginResponse(
                    stepRes.data as unknown as LoginApiResponse,
                );
                return true;
            }

            // Step endpoint rejected with STEP_TOKEN_MISSING → no step in progress,
            // fall through to regular unlock (normal passcode entry from home-lock).
            //
            // The handler sends this discriminator in `error` alongside a prose
            // `message`; ApiError.code carries it. Reading `message` here instead
            // would silently never match and strand the user on a failed unlock.
            const noStepToken =
                stepRes.error.code === 'STEP_TOKEN_MISSING' ||
                stepRes.error.code === 'NO_SESSION';

            // No session either (reloaded mid-login): the signed-in unlock below
            // can only fail, so a missing or expired step token means the login
            // has to start over — not a passcode screen that is always "wrong".
            if (!userData && (noStepToken || stepRes.error.status === 401)) {
                goTo('get-started', -1);
                showError(t.common.sessionExpired, { sticky: true });
                return false;
            }
            if (!noStepToken || !userData) {
                // Token existed but passcode was wrong (or expired step)
                return false;
            }
        }

        // Normal app-lock enter-passcode: rdb_at present, verify via /passcode/verify
        const result = await unlockWithPin(passcode);
        return result.success;
    };

    const handlePasscodeSuccess = async () => {
        // Both paths (mid-login step and normal enter-passcode) end here after the
        // 1s success animation. session/complete was kicked off the moment the passcode
        // verified correct, so it has usually already resolved during the animation —
        // this await is normally instant. We still await it so /home always has userData
        // (cookies) ready and AuthProtected doesn't bounce us back to /auth.
        if (pendingSessionCompleteRef.current) {
            await pendingSessionCompleteRef.current.catch(() => {});
            pendingSessionCompleteRef.current = null;
        }
        // refreshUser() is deliberately NOT called here: its /me response lands as
        // an urgent context update that competes with the pending /auth → /home
        // transition below and can starve it indefinitely (the request for /home
        // never gets issued at all — see PreloadStore in the protected layout,
        // which runs refreshUser() once we've actually landed on a protected route).
        finishFlow();
        // Defer the actual navigation to the committed effect above — see the
        // navigateHome comment for why an inline router.push is dropped in prod.
        setNavigateHome(true);
    };

    const currentVariants = {
        enter: { x: direction * 100 + '%', opacity: 0 },
        center: { x: 0, opacity: 1 },
        exit: { x: direction * -100 + '%', opacity: 0 },
    };

    // Don't intercept requires_passcode while on set-passcode (signup creates PIN first),
    // login-success (showing success animation before passcode entry), or enter-passcode
    // (handled through the normal AnimatePresence step flow).
    if (
        loginStep?.status === 'requires_passcode' &&
        step !== 'enter-pin' &&
        step !== 'already-registered' &&
        step !== 'set-passcode' &&
        step !== 'login-success' &&
        step !== 'enter-passcode'
    ) {
        return (
            <Page variant="scaled" outerBg="passcode">
                <main className="xd-fit-screen fixed inset-0 overflow-hidden">
                    <PasscodeScreen
                        mode="enter"
                        onVerifyPasscode={handleVerifyPasscode}
                        onSuccess={handlePasscodeSuccess}
                        onForgotPasscode={() => startPasscodeReset('step')}
                        disabled={!isOnline}
                        feedback={feedback}
                    />
                </main>
            </Page>
        );
    }

    // Approval waiting screen (NestJS session step)
    if (loginStep?.status === 'requires_approval') {
        return (
            <Page variant="scaled">
                <main className="xd-fit-screen fixed inset-0 overflow-hidden">
                    <ApprovalWaitingScreen
                        expiresAt={loginStep.expiresAt}
                        onCancel={handleApprovalCancel}
                    />
                </main>
            </Page>
        );
    }

    return (
        <Page
            variant="scaled"
            outerBg={
                step === 'enter-passcode' || step === 'enter-name'
                    ? 'passcode'
                    : step === 'already-registered'
                      ? 'already-registered'
                      : step === 'not-registered'
                        ? 'not-registered'
                        : undefined
            }
        >
            <main className="xd-fit-screen fixed inset-0 overflow-hidden">
                <AnimatePresence mode="wait" initial={false}>
                    <motion.div
                        key={step}
                        variants={currentVariants}
                        initial="enter"
                        animate="center"
                        exit="exit"
                        transition={transition}
                        className="inset-0 w-full h-full"
                    >
                        {step === 'get-started' && (
                            <GetStartedScreen
                                onNewCustomer={() => {
                                    setAuthType('signUp');
                                    goTo('terms');
                                }}
                                onExistingAccount={() => {
                                    setAuthType('signIn');
                                    goTo('enter-phone');
                                }}
                                onScanQr={() => goTo('qr-login')}
                                onLater={() => router.push('/home')}
                                feedback={feedback}
                            />
                        )}

                        {step === 'terms' && (
                            <TermsScreen
                                onAgree={() => goTo('enter-phone')}
                                onLater={() => router.push('/home')}
                                feedback={feedback}
                            />
                        )}

                        {step === 'enter-phone' && (
                            <EnterPhoneScreen
                                authType={authType}
                                onSubmit={handleSendPhone}
                                phone={phone}
                                setPhone={setPhone}
                                loading={loading === 'send-phone'}
                                onClose={handleClose}
                                feedback={feedback}
                            />
                        )}

                        {step === 'select-method' && (
                            <SelectMethod
                                changeNumber={changeNumber}
                                setMethod={handleSelectMethod}
                                method={method}
                                phone={phone}
                                authType={authType}
                                loading={loading === 'send-pin'}
                                disabled={!isOnline}
                                onClose={handleClose}
                                feedback={feedback}
                            />
                        )}

                        {step === 'enter-pin' && (
                            <EnterPin
                                changeMethod={changeMethod}
                                changeNumber={changeNumber}
                                onClose={handleClose}
                                onSubmit={handleVerifyPin}
                                phone={phone}
                                method={method}
                                isValidPin={isValidPin}
                                pin={pin}
                                authType={authType}
                                setPin={setPin}
                                setSessionInfo={setSessionInfo}
                                expiresAt={otpExpiresAt}
                                onExpiresAtChange={setOtpExpiresAt}
                                loading={loading}
                                setLoading={setLoading}
                                disabled={!isOnline}
                                feedback={feedback}
                            />
                        )}

                        {step === 'already-registered' && (
                            <RegistrationStatusScreen
                                variant="already-registered"
                                phone={phone}
                                onLoginAndContinue={handleAlreadyRegisteredContinue}
                                onCancel={handleAlreadyRegisteredCancel}
                            />
                        )}

                        {step === 'not-registered' && (
                            <RegistrationStatusScreen
                                variant="not-registered"
                                phone={phone}
                                onCreateAccount={handleNotRegisteredCreate}
                                onCancel={() => router.push('/home')}
                            />
                        )}

                        {(step === 'login-success' || step === 'signup-success') && (
                            <AuthSuccessScreen
                                variant={step === 'login-success' ? 'login' : 'signup'}
                                onDone={handleAfterSuccess}
                                delayMs={1500}
                                feedback={feedback}
                            />
                        )}

                        {step === 'qr-login' && (
                            <QrLoginScreen
                                onApproved={handleQrApproved}
                                onCancel={() => goTo('get-started', -1)}
                            />
                        )}

                        {step === 'enter-name' && (
                            <EnterNameScreen
                                onSubmit={handleEnterName}
                                loading={enterNameLoading || !isOnline}
                            />
                        )}

                        {step === 'set-passcode' && (
                            <PasscodeScreen
                                mode="set"
                                onSavePasscode={handleSavePasscode}
                                onDone={handlePasscodeDone}
                                onSaveFailed={handleSavePasscodeFailed}
                                disabled={!isOnline}
                                feedback={feedback}
                            />
                        )}

                        {step === 'enter-passcode' && (
                            <PasscodeScreen
                                mode="enter"
                                onVerifyPasscode={handleVerifyPasscode}
                                onSuccess={handlePasscodeSuccess}
                                onForgotPasscode={() => startPasscodeReset('step')}
                                disabled={!isOnline}
                                feedback={feedback}
                            />
                        )}
                    </motion.div>
                </AnimatePresence>
            </main>
        </Page>
    );
}
