'use client';

import { useEffect } from 'react';
import { CAPTURE_PORTRAIT } from '@/features/kyc/config/capture';

/**
 * The face model's files, fetched into the browser's cache as soon as ANY page
 * of the site has loaded (2026-12-03) — so when the face check opens, the mesh
 * model loads from cache in milliseconds instead of downloading ~16MB while
 * the check runs (it used to arrive late, and a fast check finished with no
 * mesh at all).
 *
 * ── Download only, never run ────────────────────────────────────────────────
 * Only the BYTES are fetched. The model is not created and not run here: its
 * first run compiles GPU programs and blocks the page for 3–5 s, which is fine
 * behind the face screen's splash (`warmUpLandmarker`) and not fine on a
 * dashboard someone is using.
 *
 * ── Quiet ────────────────────────────────────────────────────────────────────
 * After the page's own load, when the browser is idle, one file at a time at
 * low priority — so it never competes with the page, or with AWS's liveness
 * model (see `ensureLandmarker` for what that contention once did). Skipped
 * when the person asked to save data. Once per tab.
 */
const FILES = [
    '/vendor/mediapipe/vision_wasm_internal.js',
    '/vendor/mediapipe/vision_wasm_internal.wasm',
    '/vendor/mediapipe/face_landmarker.task',
    ...(CAPTURE_PORTRAIT.enabled ? ['/vendor/mediapipe/selfie_segmenter.tflite'] : []),
    // The ID scanner's OpenCV (~11MB) — see scannerPool.
    '/vendor/opencv.js',
    // The liveness check's face detector.
    '/vendor/tfjs-wasm/tfjs-backend-wasm-simd.wasm',
    '/vendor/blazeface/model.json',
    '/vendor/blazeface/group1-shard1of1.bin',
];

let started = false;

async function preload(): Promise<void> {
    if (started) return;
    started = true;
    // The library's own code (a separate chunk), parsed but not started.
    await import('@mediapipe/tasks-vision').catch(() => null);
    for (const url of FILES) {
        try {
            const res = await fetch(url, { priority: 'low' } as RequestInit);
            // Read to the end — an unread body is not a finished download.
            if (res.ok) await res.arrayBuffer();
        } catch {
            /* offline or blocked: the face screen loads it as before */
        }
    }
}

export function KycPreload() {
    useEffect(() => {
        if (started) return;
        const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
        if (conn?.saveData) return;

        let idle: number | ReturnType<typeof setTimeout> = 0;
        const go = () => {
            if ('requestIdleCallback' in window) idle = window.requestIdleCallback(() => void preload(), { timeout: 4000 });
            else idle = setTimeout(() => void preload(), 1500);
        };
        if (document.readyState === 'complete') go();
        else window.addEventListener('load', go, { once: true });
        return () => {
            window.removeEventListener('load', go);
            if ('cancelIdleCallback' in window) window.cancelIdleCallback(idle as number);
            else clearTimeout(idle);
        };
    }, []);
    return null;
}
