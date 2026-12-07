'use client';

import React from 'react';
import { useParams } from 'next/navigation';
import MerchantLinkConsent from '@/components/merchantLink/MerchantLinkConsent';

/**
 * The page a merchant's `webUrl` opens: /merchant-links/{code}
 * (docs/rdb-app-web-changes.md, C-29). The backend builds the URL from
 * MERCHANT_LINK_WEB_URL and only fills in the code.
 */
export default function MerchantLinkPage() {
    const params = useParams<{ code: string }>();
    // `al.` + URL-safe characters: nothing in a real code needs decoding.
    const code = params?.code ?? '';
    return <MerchantLinkConsent key={code} code={code} />;
}
