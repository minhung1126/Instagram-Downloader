const OFFSCREEN_DOCUMENT_PATH = 'src/offscreen/download-offscreen.html';
const STORAGE_KEY = 'igdProfileDownloadedMedia';
const DEDUP_CACHE_TTL_MS = 5 * 60 * 1000;
const WINDOWS_RESERVED_NAMES_REGEX = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const MIME_FORMATS = Object.freeze({
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/pjpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/avif': 'avif',
    'image/heic': 'heic',
    'image/heif': 'heif',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/quicktime': 'mov',
});

const pendingDownloads = new Map();
const activeRequestDownloads = new Map();
const dedupCache = new Map();

let creatingOffscreenPromise = null;
let storageWriteQueue = Promise.resolve();

function resolveMediaFormatFromContentType(contentType) {
    const mimeType = String(contentType || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
    return MIME_FORMATS[mimeType] || null;
}

function sanitizePathSegment(segment, fallback = 'instagram_download') {
    let cleaned = String(segment ?? '')
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
        .replace(/\s+/g, ' ')
        .replace(/^[. ]+|[. ]+$/g, '')
        .trim();
    if (!cleaned) cleaned = fallback;
    if (WINDOWS_RESERVED_NAMES_REGEX.test(cleaned)) cleaned = `${cleaned}_`;
    cleaned = cleaned.slice(0, 140).replace(/[. ]+$/g, '');
    return cleaned || fallback;
}

async function hasOffscreenDocument() {
    const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
    if (typeof chrome.runtime.getContexts === 'function') {
        const contexts = await chrome.runtime.getContexts({
            contextTypes: ['OFFSCREEN_DOCUMENT'],
            documentUrls: [offscreenUrl],
        });
        return contexts.length > 0;
    }
    return false;
}

async function ensureOffscreenDocument() {
    if (await hasOffscreenDocument()) return;
    if (creatingOffscreenPromise) {
        await creatingOffscreenPromise;
        return;
    }
    creatingOffscreenPromise = chrome.offscreen.createDocument({
        url: OFFSCREEN_DOCUMENT_PATH,
        reasons: ['BLOBS'],
        justification: 'Fetch and mux Instagram media blobs for subdirectory downloads',
    });
    try {
        await creatingOffscreenPromise;
    } finally {
        creatingOffscreenPromise = null;
    }
}

chrome.downloads.onChanged.addListener((delta) => {
    const pending = pendingDownloads.get(delta.id);
    if (!pending) return;

    if (delta.state?.current === 'complete') {
        pendingDownloads.delete(delta.id);
        pending.resolve(delta.id);
    } else if (delta.state?.current === 'interrupted') {
        pendingDownloads.delete(delta.id);
        const errorCode = delta.error?.current || 'Download interrupted';
        const error = new Error(errorCode);
        if (errorCode === 'USER_CANCELED') error.name = 'AbortError';
        pending.reject(error);
    }
});

async function downloadBlobToFolder(blobUrl, filename, requestId) {
    const downloadId = await chrome.downloads.download({
        url: blobUrl,
        filename,
        conflictAction: 'overwrite',
        saveAs: false,
    });
    if (typeof downloadId !== 'number') {
        throw new Error('Failed to start browser download');
    }

    const active = activeRequestDownloads.get(requestId);
    if (active) {
        active.downloadId = downloadId;
        if (active.aborted) {
            await chrome.downloads.cancel(downloadId).catch(() => {});
            throw new DOMException('Aborted', 'AbortError');
        }
    }

    return new Promise((resolve, reject) => {
        pendingDownloads.set(downloadId, { resolve, reject });
        chrome.downloads
            .search({ id: downloadId })
            .then(([item]) => {
                if (!pendingDownloads.has(downloadId) || !item) return;
                if (item.state === 'complete') {
                    pendingDownloads.delete(downloadId);
                    resolve(downloadId);
                } else if (item.state === 'interrupted') {
                    pendingDownloads.delete(downloadId);
                    const errorCode = item.error || 'Download interrupted';
                    const error = new Error(errorCode);
                    if (errorCode === 'USER_CANCELED') error.name = 'AbortError';
                    reject(error);
                }
            })
            .catch(() => {});
    });
}

function getFileStemLower(fileName) {
    const lower = String(fileName || '').toLowerCase();
    const dotIndex = lower.lastIndexOf('.');
    return dotIndex > 0 ? lower.slice(0, dotIndex) : lower;
}

async function buildDedupIndex(username, folderName) {
    const usernameLower = String(username || '').toLowerCase();
    const folderLower = sanitizePathSegment(folderName || username, 'instagram_user').toLowerCase();

    const [downloadItems, storageResult] = await Promise.all([
        chrome.downloads.search({ state: 'complete' }),
        chrome.storage.local.get(STORAGE_KEY).catch(() => ({})),
    ]);

    const downloadsById = new Map();
    const existingFullPaths = new Set();
    const existingStems = new Set();

    for (const item of downloadItems) {
        downloadsById.set(item.id, item);
        if (item.exists !== true || !item.filename) continue;
        const segments = item.filename.replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean);
        if (segments.length >= 2 && segments.at(-2) === folderLower) {
            const fileName = segments.at(-1);
            existingFullPaths.add(`${folderLower}/${fileName}`);
            existingStems.add(`${folderLower}/${getFileStemLower(fileName)}`);
        }
    }

    const storedAll = storageResult?.[STORAGE_KEY] || {};
    const storedByMediaId = { ...(storedAll[usernameLower] || {}) };
    const index = {
        folderLower,
        existingFullPaths,
        existingStems,
        downloadsById,
        storedByMediaId,
        builtAt: Date.now(),
    };
    dedupCache.set(usernameLower, index);
    return index;
}

async function getOrBuildDedupIndex(username, folderName, forceRefresh = false) {
    const usernameLower = String(username || '').toLowerCase();
    const expectedFolderLower = sanitizePathSegment(folderName || username, 'instagram_user').toLowerCase();
    const cached = dedupCache.get(usernameLower);
    if (
        !forceRefresh &&
        cached &&
        cached.folderLower === expectedFolderLower &&
        Date.now() - cached.builtAt < DEDUP_CACHE_TTL_MS
    ) {
        return cached;
    }
    return buildDedupIndex(username, folderName);
}

function isItemAlreadyDownloaded(index, { mediaId, baseName, fallbackBaseName }) {
    const cleanBase = baseName ? sanitizePathSegment(baseName, 'instagram_download').toLowerCase() : '';
    const cleanFallback = fallbackBaseName
        ? sanitizePathSegment(fallbackBaseName, 'instagram_download').toLowerCase()
        : '';

    if (cleanBase && index.existingStems.has(`${index.folderLower}/${cleanBase}`)) return true;
    if (cleanFallback && index.existingStems.has(`${index.folderLower}/${cleanFallback}`)) return true;

    const idKey = String(mediaId || '');
    if (idKey && Object.prototype.hasOwnProperty.call(index.storedByMediaId, idKey)) {
        const dlId = index.storedByMediaId[idKey];
        if (dlId && index.downloadsById.has(dlId)) {
            return Boolean(index.downloadsById.get(dlId).exists);
        }
        return true;
    }

    return false;
}

function enqueueStorageWrite(task) {
    const next = storageWriteQueue.then(task, task);
    storageWriteQueue = next.catch(() => {});
    return next;
}

async function recordDownloadedItem(username, folderName, mediaId, downloadId, finalFileName) {
    const usernameLower = String(username || '').toLowerCase();
    const folderLower = sanitizePathSegment(folderName || username, 'instagram_user').toLowerCase();
    const idKey = String(mediaId || '');
    const fileNameLower = String(finalFileName || '').toLowerCase();

    const cached = dedupCache.get(usernameLower);
    if (cached && cached.folderLower === folderLower) {
        if (idKey) cached.storedByMediaId[idKey] = downloadId;
        cached.downloadsById.set(downloadId, { id: downloadId, exists: true });
        if (fileNameLower) {
            cached.existingFullPaths.add(`${folderLower}/${fileNameLower}`);
            cached.existingStems.add(`${folderLower}/${getFileStemLower(fileNameLower)}`);
        }
    }

    if (!idKey || !usernameLower) return;

    await enqueueStorageWrite(async () => {
        try {
            const current = await chrome.storage.local.get(STORAGE_KEY);
            const allRecords = { ...(current?.[STORAGE_KEY] || {}) };
            const userRecords = { ...(allRecords[usernameLower] || {}) };
            userRecords[idKey] = downloadId;
            allRecords[usernameLower] = userRecords;
            await chrome.storage.local.set({ [STORAGE_KEY]: allRecords });
        } catch (error) {
            console.warn('Failed to persist download history', error);
        }
    });
}

async function handleCheckDuplicates(message) {
    const index = await getOrBuildDedupIndex(message.username, message.folder);
    const skippedIds = [];
    for (const item of message.items || []) {
        if (item?.mediaId && isItemAlreadyDownloaded(index, item)) {
            skippedIds.push(String(item.mediaId));
        }
    }
    return { ok: true, skippedIds };
}

async function handleDownloadItem(message, sender) {
    const {
        requestId,
        username,
        folder,
        mediaId,
        url,
        dash,
        useProgressive,
        allowFallback,
        baseName,
        fallbackBaseName,
        fallbackExt,
    } = message;

    const index = await getOrBuildDedupIndex(username, folder);
    if (isItemAlreadyDownloaded(index, { mediaId, baseName, fallbackBaseName })) {
        return { ok: true, skipped: true };
    }

    activeRequestDownloads.set(requestId, {
        downloadId: null,
        tabId: sender.tab?.id ?? null,
        aborted: false,
    });

    let offscreenRes = null;
    try {
        await ensureOffscreenDocument();
        if (activeRequestDownloads.get(requestId)?.aborted) {
            return { ok: false, error: 'Aborted', status: 0, aborted: true };
        }

        offscreenRes = await chrome.runtime.sendMessage({
            target: 'offscreen',
            type: 'IGD_OFFSCREEN_FETCH_MEDIA',
            requestId,
            url,
            dash,
            useProgressive,
            allowFallback,
        });

        if (!offscreenRes?.ok) {
            return offscreenRes || { ok: false, error: 'Offscreen fetch failed', status: 0, aborted: false };
        }

        if (activeRequestDownloads.get(requestId)?.aborted) {
            return { ok: false, error: 'Aborted', status: 0, aborted: true };
        }

        const ext =
            resolveMediaFormatFromContentType(offscreenRes.contentType) || sanitizePathSegment(fallbackExt, 'jpg');
        const chosenBase = sanitizePathSegment(
            offscreenRes.usedProgressiveFallback && fallbackBaseName ? fallbackBaseName : baseName,
            'instagram_download',
        );
        const safeFolder = sanitizePathSegment(folder || username, 'instagram_user');
        const finalFileName = `${chosenBase}.${ext}`;
        const relativeFilename = `${safeFolder}/${finalFileName}`;

        const downloadId = await downloadBlobToFolder(offscreenRes.blobUrl, relativeFilename, requestId);
        await recordDownloadedItem(username, safeFolder, mediaId, downloadId, finalFileName);
        return { ok: true, skipped: false, downloadId, filename: relativeFilename };
    } catch (error) {
        return {
            ok: false,
            error: error?.message || 'Download failed',
            status: error?.status ?? 0,
            aborted: error?.name === 'AbortError',
        };
    } finally {
        if (offscreenRes?.blobUrl) {
            chrome.runtime
                .sendMessage({
                    target: 'offscreen',
                    type: 'IGD_OFFSCREEN_REVOKE_BLOB',
                    blobUrl: offscreenRes.blobUrl,
                })
                .catch(() => {});
        }
        activeRequestDownloads.delete(requestId);
    }
}

async function handleAbortItem(message) {
    const entry = activeRequestDownloads.get(message.requestId);
    if (entry) entry.aborted = true;

    if (await hasOffscreenDocument()) {
        chrome.runtime
            .sendMessage({
                target: 'offscreen',
                type: 'IGD_OFFSCREEN_ABORT',
                requestId: message.requestId,
            })
            .catch(() => {});
    }

    if (typeof entry?.downloadId === 'number') {
        await chrome.downloads.cancel(entry.downloadId).catch(() => {});
    }

    return { ok: true };
}

async function handleClearHistory(message) {
    const usernameLower = String(message.username || '').toLowerCase();
    dedupCache.delete(usernameLower);
    if (!usernameLower) return { ok: true };

    await enqueueStorageWrite(async () => {
        try {
            const current = await chrome.storage.local.get(STORAGE_KEY);
            const allRecords = { ...(current?.[STORAGE_KEY] || {}) };
            delete allRecords[usernameLower];
            await chrome.storage.local.set({ [STORAGE_KEY]: allRecords });
        } catch (error) {
            console.warn('Failed to clear download history', error);
        }
    });
    return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.target === 'offscreen') return false;

    if (message?.type === 'IGD_OFFSCREEN_PROGRESS') {
        const entry = activeRequestDownloads.get(message.requestId);
        if (typeof entry?.tabId === 'number') {
            chrome.tabs
                .sendMessage(entry.tabId, {
                    type: 'IGD_PROFILE_ITEM_PROGRESS',
                    requestId: message.requestId,
                    stage: message.stage,
                    percent: message.percent,
                })
                .catch(() => {});
        }
        return false;
    }

    if (message?.type === 'IGD_PROFILE_INIT_SESSION') {
        buildDedupIndex(message.username, message.folder)
            .then(() => sendResponse({ ok: true }))
            .catch((error) => sendResponse({ ok: false, error: error?.message || 'Init failed' }));
        return true;
    }

    if (message?.type === 'IGD_PROFILE_CHECK_DUPLICATES') {
        handleCheckDuplicates(message)
            .then(sendResponse)
            .catch((error) => sendResponse({ ok: false, error: error?.message || 'Duplicate check failed' }));
        return true;
    }

    if (message?.type === 'IGD_PROFILE_DOWNLOAD_ITEM') {
        handleDownloadItem(message, sender)
            .then(sendResponse)
            .catch((error) => sendResponse({ ok: false, error: error?.message || 'Download failed' }));
        return true;
    }

    if (message?.type === 'IGD_PROFILE_ABORT_ITEM') {
        handleAbortItem(message)
            .then(sendResponse)
            .catch(() => sendResponse({ ok: true }));
        return true;
    }

    if (message?.type === 'IGD_PROFILE_CLEAR_HISTORY') {
        handleClearHistory(message)
            .then(sendResponse)
            .catch((error) => sendResponse({ ok: false, error: error?.message || 'Failed to clear history' }));
        return true;
    }

    return false;
});
