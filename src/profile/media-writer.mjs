import { createMuxedBlob, fetchProgressiveBlob, isAllowedMediaUrl } from './dash-muxer.mjs';
import {
    queryDirectoryPermission,
    resolveMediaFormatFromContentType,
    sanitizePathSegment,
    writeBlobToUserFolder,
} from './fs-store.mjs';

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
                type: 'IGD_WRITER_PROGRESS',
                requestId,
                stage,
                percent,
            })
            .catch(() => {});
    };
}

export function abortRequest(requestId) {
    const controller = activeControllers.get(requestId);
    if (controller) {
        controller.abort();
        activeControllers.delete(requestId);
    }
}

export function abortAllRequests() {
    for (const controller of activeControllers.values()) {
        controller.abort();
    }
    activeControllers.clear();
}

export function revokeBlobUrl(blobUrl) {
    if (blobUrl && activeBlobUrls.has(blobUrl)) {
        URL.revokeObjectURL(blobUrl);
        activeBlobUrls.delete(blobUrl);
    }
}

function isUnsupportedUrl({ requestId, url, dash }) {
    return (
        !requestId ||
        !isAllowedMediaUrl(url) ||
        (dash?.videoUrl && !isAllowedMediaUrl(dash.videoUrl)) ||
        (dash?.audioUrl && !isAllowedMediaUrl(dash.audioUrl))
    );
}

async function fetchMediaBlobInternal({ requestId, url, dash, useProgressive, allowFallback, reportProgress }) {
    const controller = new AbortController();
    activeControllers.set(requestId, controller);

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

        return {
            blob,
            contentType: blob.type || contentType || '',
            usedProgressiveFallback,
            signal: controller.signal,
        };
    } finally {
        activeControllers.delete(requestId);
    }
}

export async function fetchMediaAsBlobUrl(message) {
    if (isUnsupportedUrl(message)) {
        return { ok: false, error: 'Unsupported media URL', status: 0, aborted: false };
    }

    const reportProgress = createProgressReporter(message.requestId);
    try {
        const { blob, contentType, usedProgressiveFallback } = await fetchMediaBlobInternal({
            ...message,
            reportProgress,
        });
        const blobUrl = URL.createObjectURL(blob);
        activeBlobUrls.add(blobUrl);
        return {
            ok: true,
            blobUrl,
            contentType,
            usedProgressiveFallback,
        };
    } catch (error) {
        return {
            ok: false,
            error: error?.message || 'Download failed',
            status: error?.status ?? 0,
            aborted: error?.name === 'AbortError',
        };
    }
}

export async function fetchAndWriteMediaToFs(message, rootHandle) {
    if (isUnsupportedUrl(message)) {
        return { ok: false, error: 'Unsupported media URL', status: 0, aborted: false };
    }

    if (!rootHandle || (await queryDirectoryPermission(rootHandle)) !== 'granted') {
        return {
            ok: false,
            permissionLost: true,
            error: 'Folder write permission was lost. Click Download all to grant access again.',
            status: 0,
            aborted: false,
        };
    }

    const reportProgress = createProgressReporter(message.requestId);
    try {
        const { blob, contentType, usedProgressiveFallback, signal } = await fetchMediaBlobInternal({
            ...message,
            reportProgress,
        });

        if (signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }

        const ext = resolveMediaFormatFromContentType(contentType) || sanitizePathSegment(message.fallbackExt, 'jpg');
        const chosenBase = sanitizePathSegment(
            usedProgressiveFallback && message.fallbackBaseName ? message.fallbackBaseName : message.baseName,
            'instagram_download',
        );
        const safeUserFolder = sanitizePathSegment(message.userFolder || message.username, 'instagram_user');
        const finalFileName = await writeBlobToUserFolder(rootHandle, safeUserFolder, `${chosenBase}.${ext}`, blob);

        return {
            ok: true,
            fileName: finalFileName,
            relativePath: `${rootHandle.name}/${safeUserFolder}/${finalFileName}`,
            usedProgressiveFallback,
        };
    } catch (error) {
        const permissionLost = error?.name === 'NotAllowedError' || error?.name === 'SecurityError';
        return {
            ok: false,
            permissionLost,
            error: permissionLost
                ? 'Folder write permission was lost. Click Download all to grant access again.'
                : error?.message || 'Download failed',
            status: error?.status ?? 0,
            aborted: error?.name === 'AbortError',
        };
    }
}
