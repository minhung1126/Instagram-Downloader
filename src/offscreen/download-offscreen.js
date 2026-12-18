import { createMuxedBlob, fetchProgressiveBlob, isAllowedMediaUrl } from '../muxer/dash-muxer.mjs';

const activeControllers = new Map();
const activeBlobUrls = new Set();

function createProgressReporter(requestId) {
    let lastSentAt = 0;
    let lastStage = '';
    return (stage, percent) => {
        const now = Date.now();
        if (stage === lastStage && percent < 100 && now - lastSentAt < 400) return;
        lastSentAt = now;
        lastStage = stage;
        chrome.runtime
            .sendMessage({
                target: 'background',
                type: 'IGD_OFFSCREEN_PROGRESS',
                requestId,
                stage,
                percent,
            })
            .catch(() => {});
    };
}

async function fetchMediaBlob(message) {
    const { requestId, url, dash, useProgressive, allowFallback } = message;
    if (
        !requestId ||
        !isAllowedMediaUrl(url) ||
        (dash?.videoUrl && !isAllowedMediaUrl(dash.videoUrl)) ||
        (dash?.audioUrl && !isAllowedMediaUrl(dash.audioUrl))
    ) {
        return { ok: false, error: 'Unsupported media URL', status: 0, aborted: false };
    }

    const controller = new AbortController();
    activeControllers.set(requestId, controller);
    const reportProgress = createProgressReporter(requestId);

    try {
        let blob;
        let contentType = '';
        let usedProgressiveFallback = false;

        if (!useProgressive && dash?.videoUrl) {
            try {
                blob = await createMuxedBlob(dash.videoUrl, dash.audioUrl || null, reportProgress, controller.signal);
                contentType = 'video/mp4';
            } catch (error) {
                if (
                    !allowFallback ||
                    error.name === 'AbortError' ||
                    error.status === 429 ||
                    /\(429\)/.test(error.message || '')
                ) {
                    throw error;
                }
                reportProgress('Downloading progressive fallback', 0);
                ({ blob, contentType } = await fetchProgressiveBlob(url, reportProgress, controller.signal));
                usedProgressiveFallback = true;
            }
        } else {
            ({ blob, contentType } = await fetchProgressiveBlob(url, reportProgress, controller.signal));
        }

        if (controller.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }

        const blobUrl = URL.createObjectURL(blob);
        activeBlobUrls.add(blobUrl);
        return {
            ok: true,
            blobUrl,
            contentType: blob.type || contentType || '',
            usedProgressiveFallback,
        };
    } catch (error) {
        return {
            ok: false,
            error: error?.message || 'Download failed',
            status: error?.status ?? 0,
            aborted: error?.name === 'AbortError',
        };
    } finally {
        activeControllers.delete(requestId);
    }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.target !== 'offscreen') return false;

    if (message.type === 'IGD_OFFSCREEN_FETCH_MEDIA') {
        fetchMediaBlob(message).then(sendResponse);
        return true;
    }

    if (message.type === 'IGD_OFFSCREEN_REVOKE_BLOB') {
        if (message.blobUrl && activeBlobUrls.has(message.blobUrl)) {
            URL.revokeObjectURL(message.blobUrl);
            activeBlobUrls.delete(message.blobUrl);
        }
        sendResponse({ ok: true });
        return false;
    }

    if (message.type === 'IGD_OFFSCREEN_ABORT') {
        const controller = activeControllers.get(message.requestId);
        if (controller) {
            controller.abort();
            activeControllers.delete(message.requestId);
        }
        sendResponse({ ok: true });
        return false;
    }

    return false;
});
