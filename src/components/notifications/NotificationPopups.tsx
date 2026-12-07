'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { AnimatePresence, motion } from 'framer-motion';
import { io, Socket } from 'socket.io-client';
import { getWsAccessToken } from '@/core/actions/websocket';
import { refreshAccessToken } from '@/core/utils';
import { appConfig } from '@/config/app';
import { useTranslation } from '@/context/I18nContext';
import shieldSvg from '@/assets/icons/auth/shield.svg';
import successSvg from '@/assets/icons/home/transfer/success.svg';
import closeSvg from '@/assets/icons/auth/close.svg';

const LOG = '[NotificationPopups]';
const MAX_RETRIES = 10;
/** Long enough to read two lines; a tap closes it sooner. */
const SHOW_MS = 6000;
/** More than this at once is noise — the oldest goes first. */
const MAX_VISIBLE = 3;

/** `notification:new` on `/notifications` (docs/auth/websocket-events.md §4). */
interface NotificationPayload {
    notificationId: string;
    title: string;
    body?: string;
    /** `security` | `deposit` | … — already in the user's language server-side. */
    type?: string;
    createdAt?: string;
}

/**
 * Live notification pop-ups — the website has no notification list, and none
 * is wanted (docs/rdb-app-web-changes.md, C-23 + C-26): merchant link
 * requested / linked / removed (`security`) and money from a merchant
 * (`deposit`) arrive here, as does any other notification the server sends.
 *
 * Its own `/notifications` socket, connected the same way WSContext connects
 * `/wallet` (short-lived WS token, refresh on connect_error). Socket.IO
 * multiplexes both namespaces over one transport, so it costs little.
 *
 * Nothing is marked read: the app's notification list owns read state, and a
 * pop-up glimpsed on the web should not clear the phone's badge.
 *
 * Mounted inside PasskeyGate, so nothing pops up over the lock screen.
 */
export default function NotificationPopups() {
    const { t } = useTranslation();
    const [items, setItems] = useState<NotificationPayload[]>([]);
    const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

    const dismiss = useCallback((id: string) => {
        setItems((prev) => prev.filter((n) => n.notificationId !== id));
        const timer = timersRef.current.get(id);
        if (timer) clearTimeout(timer);
        timersRef.current.delete(id);
    }, []);

    const show = useCallback(
        (n: NotificationPayload) => {
            if (!n?.notificationId || !n.title) return;
            setItems((prev) => {
                // A reconnect can replay one; never show it twice.
                if (prev.some((p) => p.notificationId === n.notificationId)) return prev;
                return [n, ...prev].slice(0, MAX_VISIBLE);
            });
            timersRef.current.set(
                n.notificationId,
                setTimeout(() => dismiss(n.notificationId), SHOW_MS),
            );
        },
        [dismiss],
    );

    useEffect(() => {
        let cancelled = false;
        let socket: Socket | null = null;
        let retries = 0;
        const baseUrl = process.env.NEXT_PUBLIC_WS_URL ?? appConfig.wsBaseUrl ?? '';

        (async () => {
            const token = await getWsAccessToken();
            if (cancelled || !token || token === '$undefined') return;

            socket = io(`${baseUrl}/notifications`, {
                auth: { token },
                transports: ['websocket'],
                reconnection: true,
                reconnectionAttempts: MAX_RETRIES,
                reconnectionDelay: 2000,
                timeout: 10000,
            });

            socket.on('connect', () => {
                retries = 0;
            });

            socket.on('connect_error', async (err) => {
                if (cancelled || !socket) return;
                retries += 1;
                console.warn(`${LOG} connect_error (${retries}/${MAX_RETRIES}):`, err.message);
                if (retries >= MAX_RETRIES) return;
                // The access token may have expired — rotate it, then retry.
                await refreshAccessToken();
                const fresh = await getWsAccessToken();
                if (cancelled || !fresh || fresh === '$undefined') return;
                socket.auth = { token: fresh };
                socket.connect();
            });

            socket.on('notification:new', (data: NotificationPayload) => show(data));
        })();

        const timers = timersRef.current;
        return () => {
            cancelled = true;
            socket?.removeAllListeners();
            socket?.disconnect();
            timers.forEach(clearTimeout);
            timers.clear();
        };
    }, [show]);

    return (
        <div
            aria-live="polite"
            className="fixed top-xd-12 inset-x-0 z-[300] flex flex-col items-center gap-xd-8 px-xd-12 pointer-events-none"
        >
            <AnimatePresence initial={false}>
                {items.map((n) => (
                    <motion.div
                        key={n.notificationId}
                        layout
                        initial={{ opacity: 0, y: -24 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -24 }}
                        transition={{ duration: 0.3, ease: [0.4, 0, 0.2, 1] }}
                        role="status"
                        onClick={() => dismiss(n.notificationId)}
                        className="pointer-events-auto cursor-pointer w-full max-w-xd-370 flex items-start gap-xd-10 rounded-xd-15 bg-white px-xd-14 py-xd-12 shadow-lg border border-[#F0F0F0]"
                    >
                        <div className="relative size-xd-20 shrink-0 mt-xd-1">
                            <Image
                                src={n.type === 'deposit' ? successSvg : shieldSvg}
                                alt=""
                                fill
                                className="object-contain"
                            />
                        </div>
                        <div className="flex flex-col gap-xd-4 min-w-0 flex-1">
                            <span dir="auto" className="text-[#1D1D1D] text-xd-13 font-medium leading-tight">
                                {n.title}
                            </span>
                            {n.body && (
                                <span
                                    dir="auto"
                                    className="text-[#8D8D8D] text-xd-11 leading-tight line-clamp-2"
                                >
                                    {n.body}
                                </span>
                            )}
                        </div>
                        <button
                            type="button"
                            aria-label={t.common.accessibility.close}
                            onClick={(e) => {
                                e.stopPropagation();
                                dismiss(n.notificationId);
                            }}
                            className="relative size-xd-12 shrink-0 mt-xd-2 opacity-50"
                        >
                            <Image src={closeSvg} alt="" fill className="object-contain" />
                        </button>
                    </motion.div>
                ))}
            </AnimatePresence>
        </div>
    );
}
