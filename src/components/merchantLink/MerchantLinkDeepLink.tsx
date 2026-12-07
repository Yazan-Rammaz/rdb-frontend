'use client';

import { useEffect, useRef } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { usePasskey } from '@/context/PasskeyContext';
import { merchantLinkPath, takeStashedMerchantLinkCode } from '@/lib/merchantLink';

/**
 * Brings a person back to the merchant link they opened while signed out.
 *
 * /auth stashed the code (from the middleware's `?mrclink=`); every way out of
 * login lands on a bare /home. Once that renders with an unlocked session, go
 * to /merchant-links/{code}. Waiting for the unlock matters for the same reason
 * as MerchantPayDeepLink: the consent lookup needs a session that can act.
 */
export default function MerchantLinkDeepLink() {
    const pathname = usePathname();
    const router = useRouter();
    const { userData } = useAuth();
    const { lockStatus } = usePasskey();
    const handledRef = useRef(false);

    useEffect(() => {
        if (handledRef.current) return;
        if (pathname !== '/home') return;
        if (!userData || lockStatus !== 'UNLOCKED') return;

        const code = takeStashedMerchantLinkCode();
        if (!code) return;

        handledRef.current = true;
        router.replace(merchantLinkPath(code));
    }, [pathname, userData, lockStatus, router]);

    return null;
}
