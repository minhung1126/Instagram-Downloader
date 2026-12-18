const OFFSCREEN_DOCUMENT_PATH = 'src/profile/download-offscreen.html';
const FOLDER_PICKER_PATH = 'src/profile/folder-picker.html';
const SETTINGS_STORAGE_KEY = 'igdProfileFolderSettings';
const SESSION_META_STORAGE_KEY = 'igdProfileActiveSessions';
const HISTORY_STORAGE_KEY = 'igdProfileDownloadedMediaV2';
const LEGACY_HISTORY_STORAGE_KEY = 'igdProfileDownloadedMedia';
const DEFAULT_ROOT_FOLDER = 'Instagram-Downloader';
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

const activeSessions = new Map();
const pendingPickerWaiters = new Map();
const pendingDownloads = new Map();
const activeRequestDownloads = new Map();
const pendingFilenameByUrl = new Map();
const pendingFilenameById = new Map();
const dedupCache = new Map();

let managePickerWindowId = null;
let creatingOffscreenPromise = null;
let storageWriteQueue = Promise.resolve();
let sessionMetaWriteQueue = Promise.resolve();

function resolveMediaFormatFromContentType(contentType) {
    const mimeType = String(contentType || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
    return MIME_FORMATS[mimeType] || null;
}

function getFileStemLower(fileName) {
    const lower = String(fileName || '').toLowerCase();
    const dotIndex = lower.lastIndexOf('.');
    return dotIndex > 0 ? lower.slice(0, dotIndex) : lower;
}

function sanitizePathSegment(segment, fallback = 'instagram_download') {
    let cleaned = String(segment ?? '')
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
        .replace(/\s+/g, ' ')
        .replace(/^[. ]+|[. ]+$/g, '')
        .trim();
    if (!cleaned) cleaned = fallback;
    if (cleaned && WINDOWS_RESERVED_NAMES_REGEX.test(cleaned)) cleaned = `${cleaned}_`;
    cleaned = cleaned.slice(0, 140).replace(/[. ]+$/g, '');
    return cleaned || fallback;
}

function sanitizeRelativeFolderPath(rawPath, fallback = DEFAULT_ROOT_FOLDER) {
    const parts = String(rawPath ?? '')
        .split(/[/\\]+/)
        .map((part) => part.trim())
        .filter(Boolean);
    if (!parts.length || parts.some((part) => part === '..')) {
        return fallback;
    }
    const sanitized = parts
        .filter((part) => part !== '.')
        .map((part) => sanitizePathSegment(part, ''))
        .filter(Boolean);
    return sanitized.length ? sanitized.join('/') : fallback;
}

function sanitizeFileName(fileName, fallback = 'instagram_download.jpg') {
    const raw = String(fileName ?? '').trim();
    const dotIndex = raw.lastIndexOf('.');
    if (dotIndex > 0 && dotIndex < raw.length - 1) {
        const stem = sanitizePathSegment(raw.slice(0, dotIndex), 'instagram_download');
        const ext = sanitizePathSegment(raw.slice(dotIndex + 1), 'jpg').slice(0, 16);
        return `${stem}.${ext}`;
    }
    return sanitizePathSegment(raw, fallback);
}

function isAllowedMediaUrl(value) {
    try {
        const url = new URL(value);
        return (
            url.protocol === 'https:' &&
            (url.hostname === 'fbcdn.net' ||
                url.hostname === 'cdninstagram.com' ||
                url.hostname.endsWith('.fbcdn.net') ||
                url.hostname.endsWith('.cdninstagram.com'))
        );
    } catch {
        return false;
    }
}

function enqueueStorageWrite(task) {
    const next = storageWriteQueue.then(task, task);
    storageWriteQueue = next.catch(() => {});
    return next;
}

function enqueueSessionMetaWrite(task) {
    const next = sessionMetaWriteQueue.then(task, task);
    sessionMetaWriteQueue = next.catch(() => {});
    return next;
}

async function persistSessionMeta(session) {
    if (!chrome.storage?.session || !session?.sessionId) return;
    await enqueueSessionMetaWrite(async () => {
        try {
            const current = await chrome.storage.session.get(SESSION_META_STORAGE_KEY);
            const map = { ...(current?.[SESSION_META_STORAGE_KEY] || {}) };
            map[session.sessionId] = {
                sessionId: session.sessionId,
                tabId: session.tabId,
                tabWindowId: session.tabWindowId,
                username: session.username,
                userFolder: session.userFolder,
                mode: session.mode,
                rootFolderName: session.rootFolderName,
                displayPath: session.displayPath,
                writerTarget: session.writerTarget,
                writerClosed: session.writerClosed,
                pickerWindowId: session.pickerWindowId,
            };
            await chrome.storage.session.set({ [SESSION_META_STORAGE_KEY]: map });
        } catch {}
    });
}

async function removeSessionMeta(sessionId) {
    if (!chrome.storage?.session || !sessionId) return;
    await enqueueSessionMetaWrite(async () => {
        try {
            const current = await chrome.storage.session.get(SESSION_META_STORAGE_KEY);
            const map = { ...(current?.[SESSION_META_STORAGE_KEY] || {}) };
            delete map[sessionId];
            await chrome.storage.session.set({ [SESSION_META_STORAGE_KEY]: map });
        } catch {}
    });
}

async function getSession(sessionId, fallbackInfo = null) {
    if (sessionId && activeSessions.has(sessionId)) {
        return activeSessions.get(sessionId);
    }
    if (sessionId && chrome.storage?.session) {
        try {
            const stored = await chrome.storage.session.get(SESSION_META_STORAGE_KEY);
            const meta = stored?.[SESSION_META_STORAGE_KEY]?.[sessionId];
            if (meta) {
                activeSessions.set(sessionId, meta);
                return meta;
            }
        } catch {}
    }
    if (fallbackInfo?.username) {
        const settings = await loadFolderSettings();
        if (settings?.configured) {
            const mode = settings.mode === 'fs' ? 'fs' : 'downloads';
            const rootFolderName =
                mode === 'fs'
                    ? settings.rootFolderName || DEFAULT_ROOT_FOLDER
                    : sanitizeRelativeFolderPath(settings.rootFolderName, DEFAULT_ROOT_FOLDER);
            const userFolder = sanitizePathSegment(fallbackInfo.folder || fallbackInfo.username, 'instagram_user');
            return {
                sessionId: sessionId || '',
                tabId: fallbackInfo.tabId ?? null,
                tabWindowId: fallbackInfo.tabWindowId ?? null,
                username: fallbackInfo.username,
                userFolder,
                mode,
                rootFolderName,
                displayPath:
                    mode === 'fs'
                        ? `${rootFolderName}/${userFolder}/`
                        : `Downloads/${rootFolderName}/${userFolder}/`,
                writerTarget: 'offscreen',
                writerClosed: false,
                pickerWindowId: null,
            };
        }
    }
    return null;
}

async function loadFolderSettings() {
    try {
        const result = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
        return result?.[SETTINGS_STORAGE_KEY] || null;
    } catch {
        return null;
    }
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
        justification: 'Fetch, mux, and write Instagram media files to user-selected directory',
    });
    try {
        await creatingOffscreenPromise;
    } finally {
        creatingOffscreenPromise = null;
    }
}

async function sendOffscreenMessage(payload) {
    await ensureOffscreenDocument();
    return chrome.runtime.sendMessage({ ...payload, target: 'offscreen' });
}

async function sendWriterMessage(session, payload) {
    if (session.writerTarget === 'picker-writer') {
        if (session.writerClosed) {
            return {
                ok: false,
                permissionLost: true,
                error: 'Folder writer window was closed before downloads finished.',
            };
        }
        try {
            const response = await chrome.runtime.sendMessage({
                ...payload,
                target: 'picker-writer',
                sessionId: session.sessionId,
            });
            if (response) return response;
        } catch {}

        const check = await sendOffscreenMessage({ type: 'IGD_WRITER_CHECK_FS' }).catch(() => null);
        if (check?.granted) {
            session.writerTarget = 'offscreen';
            session.pickerWindowId = null;
            await persistSessionMeta(session);
            return sendOffscreenMessage(payload);
        }

        session.writerClosed = true;
        await persistSessionMeta(session);
        return {
            ok: false,
            permissionLost: true,
            error: 'Folder write permission was lost. Click Download all to grant access again.',
        };
    }

    return sendOffscreenMessage(payload);
}

async function refocusTab(tabId, windowId) {
    if (typeof windowId === 'number') {
        await chrome.windows.update(windowId, { focused: true }).catch(() => {});
    }
    if (typeof tabId === 'number') {
        await chrome.tabs.update(tabId, { active: true }).catch(() => {});
    }
}

async function openManagePickerWindow() {
    if (typeof managePickerWindowId === 'number') {
        try {
            const existing = await chrome.windows.get(managePickerWindowId);
            if (existing?.id) {
                await chrome.windows.update(existing.id, { focused: true });
                return;
            }
        } catch {
            managePickerWindowId = null;
        }
    }

    const url = chrome.runtime.getURL(`${FOLDER_PICKER_PATH}?mode=manage`);
    const created = await chrome.windows.create({
        url,
        type: 'popup',
        width: 480,
        height: 580,
        focused: true,
    });
    managePickerWindowId = created?.id ?? null;
}

function settlePendingPickerWaiter(sessionId, outcome) {
    const waiter = pendingPickerWaiters.get(sessionId);
    if (!waiter || waiter.settled) return;
    waiter.settled = true;
    pendingPickerWaiters.delete(sessionId);
    waiter.resolve(outcome);
}

async function promptSessionPicker({ mode, sessionId, username }) {
    const url = chrome.runtime.getURL(
        `${FOLDER_PICKER_PATH}?mode=${encodeURIComponent(mode)}&sessionId=${encodeURIComponent(sessionId)}&username=${encodeURIComponent(username)}`,
    );

    const created = await chrome.windows.create({
        url,
        type: 'popup',
        width: 480,
        height: 600,
        focused: true,
    });
    const windowId = created?.id ?? null;
    if (typeof windowId !== 'number') {
        return { ok: false, canceled: true };
    }

    return new Promise((resolve) => {
        pendingPickerWaiters.set(sessionId, {
            windowId,
            settled: false,
            resolve,
        });
    });
}

async function closeSessionPickerWindow(session) {
    if (!session) return;
    const windowId = session.pickerWindowId;
    if (session.writerTarget === 'picker-writer' && session.sessionId) {
        await chrome.runtime
            .sendMessage({
                target: 'picker-writer',
                sessionId: session.sessionId,
                type: 'IGD_PICKER_CLOSE',
            })
            .catch(() => {});
    }
    if (typeof windowId === 'number') {
        await chrome.windows.remove(windowId).catch(() => {});
    }
    session.pickerWindowId = null;
}

function getBucketKey(session) {
    const rootKeyLower =
        session.mode === 'fs'
            ? String(session.rootFolderName || DEFAULT_ROOT_FOLDER).toLowerCase()
            : sanitizeRelativeFolderPath(session.rootFolderName, DEFAULT_ROOT_FOLDER).toLowerCase();
    const usernameLower = String(session.username || '').toLowerCase();
    return `${session.mode}:${rootKeyLower}:${usernameLower}`;
}

function endsWithSegments(dirSegments, expectedSegments) {
    if (dirSegments.length < expectedSegments.length) return false;
    const offset = dirSegments.length - expectedSegments.length;
    for (let i = 0; i < expectedSegments.length; i++) {
        if (dirSegments[offset + i] !== expectedSegments[i]) return false;
    }
    return true;
}

function getExpectedDirSegmentsLower(session) {
    const rootSegments = sanitizeRelativeFolderPath(session.rootFolderName, DEFAULT_ROOT_FOLDER)
        .toLowerCase()
        .split('/')
        .filter(Boolean);
    const userSegment = sanitizePathSegment(session.userFolder || session.username, 'instagram_user').toLowerCase();
    return [...rootSegments, userSegment];
}

async function buildDedupIndex(session) {
    const bucketKey = getBucketKey(session);
    const storageResult = await chrome.storage.local.get(HISTORY_STORAGE_KEY).catch(() => ({}));
    const storedAll = storageResult?.[HISTORY_STORAGE_KEY] || {};
    const storedByMediaId = { ...(storedAll[bucketKey] || {}) };

    const existingFullNames = new Set();
    const existingStems = new Set();
    const matchingDownloadIds = new Set();

    if (session.mode === 'fs') {
        const listRes = await sendWriterMessage(session, {
            type: 'IGD_WRITER_LIST_USER_FILES',
            userFolder: session.userFolder,
        });
        if (!listRes?.ok) {
            const error = new Error(listRes?.error || 'Failed to inspect destination folder');
            error.permissionLost = Boolean(listRes?.permissionLost);
            throw error;
        }
        for (const fullName of listRes.fullNames || []) {
            existingFullNames.add(String(fullName).toLowerCase());
        }
        for (const stem of listRes.stems || []) {
            existingStems.add(String(stem).toLowerCase());
        }
    } else {
        const expectedSegments = getExpectedDirSegmentsLower(session);
        const downloadItems = await chrome.downloads.search({ state: 'complete' });
        for (const item of downloadItems) {
            if (item.exists !== true || !item.filename) continue;
            const segments = item.filename.replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean);
            if (segments.length < expectedSegments.length + 1) continue;
            const dirSegments = segments.slice(0, -1);
            if (!endsWithSegments(dirSegments, expectedSegments)) continue;
            const fileNameLower = segments.at(-1);
            existingFullNames.add(fileNameLower);
            existingStems.add(getFileStemLower(fileNameLower));
            matchingDownloadIds.add(item.id);
        }
    }

    const index = {
        bucketKey,
        mode: session.mode,
        existingFullNames,
        existingStems,
        matchingDownloadIds,
        storedByMediaId,
        builtAt: Date.now(),
    };
    dedupCache.set(bucketKey, index);
    return index;
}

async function getOrBuildDedupIndex(session, forceRefresh = false) {
    const bucketKey = getBucketKey(session);
    const cached = dedupCache.get(bucketKey);
    if (!forceRefresh && cached && Date.now() - cached.builtAt < DEDUP_CACHE_TTL_MS) {
        return cached;
    }
    return buildDedupIndex(session);
}

function isItemAlreadyDownloaded(index, { mediaId, baseName, fallbackBaseName }) {
    const cleanBase = baseName ? sanitizePathSegment(baseName, 'instagram_download').toLowerCase() : '';
    const cleanFallback = fallbackBaseName
        ? sanitizePathSegment(fallbackBaseName, 'instagram_download').toLowerCase()
        : '';

    if (cleanBase && index.existingStems.has(cleanBase)) return true;
    if (cleanFallback && index.existingStems.has(cleanFallback)) return true;

    const idKey = String(mediaId || '');
    if (!idKey || !Object.prototype.hasOwnProperty.call(index.storedByMediaId, idKey)) {
        return false;
    }

    const record = index.storedByMediaId[idKey];
    if (!record || typeof record !== 'object') return false;

    if (index.mode === 'fs') {
        const fileNameLower = String(record.fileName || '').toLowerCase();
        return Boolean(fileNameLower && index.existingFullNames.has(fileNameLower));
    }

    if (record.downloadId && index.matchingDownloadIds.has(record.downloadId)) {
        return true;
    }
    const fileNameLower = String(record.fileName || '').toLowerCase();
    return Boolean(fileNameLower && index.existingFullNames.has(fileNameLower));
}

async function recordDownloadedItem(session, mediaId, downloadId, finalFileName) {
    const bucketKey = getBucketKey(session);
    const idKey = String(mediaId || '');
    const fileNameLower = String(finalFileName || '').toLowerCase();

    const cached = dedupCache.get(bucketKey);
    if (cached) {
        if (idKey) {
            cached.storedByMediaId[idKey] = {
                downloadId: downloadId ?? null,
                fileName: finalFileName || '',
            };
        }
        if (typeof downloadId === 'number') {
            cached.matchingDownloadIds.add(downloadId);
        }
        if (fileNameLower) {
            cached.existingFullNames.add(fileNameLower);
            cached.existingStems.add(getFileStemLower(fileNameLower));
        }
    }

    if (!idKey || !bucketKey) return;

    await enqueueStorageWrite(async () => {
        try {
            const current = await chrome.storage.local.get(HISTORY_STORAGE_KEY);
            const allRecords = { ...(current?.[HISTORY_STORAGE_KEY] || {}) };
            const bucketRecords = { ...(allRecords[bucketKey] || {}) };
            bucketRecords[idKey] = {
                downloadId: downloadId ?? null,
                fileName: finalFileName || '',
            };
            allRecords[bucketKey] = bucketRecords;
            await chrome.storage.local.set({ [HISTORY_STORAGE_KEY]: allRecords });
        } catch (error) {
            console.warn('Failed to persist download history', error);
        }
    });
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    if (item.byExtensionId && item.byExtensionId !== chrome.runtime.id) {
        suggest();
        return;
    }

    const byId = pendingFilenameById.get(item.id);
    const byUrl = !byId && item.url ? pendingFilenameByUrl.get(item.url) : null;
    const match = byId || byUrl;

    if (!match) {
        suggest();
        return;
    }

    pendingFilenameById.delete(item.id);
    if (match.url) pendingFilenameByUrl.delete(match.url);

    suggest({
        filename: match.filename,
        conflictAction: match.conflictAction || 'overwrite',
    });
});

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

async function downloadUrlToFolder(targetUrl, relativeFilename, requestId) {
    const rule = {
        filename: relativeFilename,
        conflictAction: 'overwrite',
        url: targetUrl,
    };
    pendingFilenameByUrl.set(targetUrl, rule);

    let downloadId = null;
    try {
        downloadId = await chrome.downloads.download({
            url: targetUrl,
            filename: relativeFilename,
            conflictAction: 'overwrite',
            saveAs: false,
        });
        if (typeof downloadId !== 'number') {
            throw new Error('Failed to start browser download');
        }

        if (pendingFilenameByUrl.get(targetUrl) === rule) {
            pendingFilenameById.set(downloadId, rule);
        }

        const active = activeRequestDownloads.get(requestId);
        if (active) {
            active.downloadId = downloadId;
            if (active.aborted) {
                await chrome.downloads.cancel(downloadId).catch(() => {});
                throw new DOMException('Aborted', 'AbortError');
            }
        }

        await new Promise((resolve, reject) => {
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

        return downloadId;
    } finally {
        if (pendingFilenameByUrl.get(targetUrl) === rule) {
            pendingFilenameByUrl.delete(targetUrl);
        }
        if (typeof downloadId === 'number' && pendingFilenameById.get(downloadId) === rule) {
            pendingFilenameById.delete(downloadId);
        }
    }
}

async function probeContentTypeWithHead(url, signal) {
    try {
        const response = await fetch(url, { method: 'HEAD', signal });
        if (response.status === 429) {
            const error = new Error('Rate limited by Instagram (429)');
            error.status = 429;
            throw error;
        }
        if (!response.ok) return '';
        return response.headers.get('content-type') || '';
    } catch (error) {
        if (error?.name === 'AbortError' || error?.status === 429) throw error;
        return '';
    }
}

async function handleDownloadsModeItem(session, message, requestId) {
    const { url, dash, useProgressive, allowFallback, baseName, fallbackBaseName, fallbackExt, mediaId } = message;

    if (!isAllowedMediaUrl(url)) {
        return { ok: false, error: 'Unsupported media URL', status: 0, aborted: false };
    }

    const active = activeRequestDownloads.get(requestId);
    const rootPath = sanitizeRelativeFolderPath(session.rootFolderName, DEFAULT_ROOT_FOLDER);
    const safeUserFolder = sanitizePathSegment(session.userFolder || session.username, 'instagram_user');

    let targetUrl = url;
    let blobUrlToRevoke = '';
    let contentType = '';
    let chosenBase = sanitizePathSegment(baseName, 'instagram_download');
    let fallbackExtension = sanitizePathSegment(fallbackExt, 'jpg');

    try {
        if (!useProgressive && dash?.videoUrl) {
            const offscreenRes = await sendOffscreenMessage({
                type: 'IGD_WRITER_FETCH_BLOB',
                requestId,
                url,
                dash,
                useProgressive: false,
                allowFallback,
            });
            if (!offscreenRes?.ok) {
                return offscreenRes || { ok: false, error: 'Offscreen fetch failed', status: 0, aborted: false };
            }
            if (active?.aborted) {
                if (offscreenRes.blobUrl) {
                    sendOffscreenMessage({
                        type: 'IGD_WRITER_REVOKE_BLOB',
                        blobUrl: offscreenRes.blobUrl,
                    }).catch(() => {});
                }
                return { ok: false, error: 'Aborted', status: 0, aborted: true };
            }

            if (offscreenRes.usedProgressiveFallback) {
                if (offscreenRes.blobUrl) {
                    sendOffscreenMessage({
                        type: 'IGD_WRITER_REVOKE_BLOB',
                        blobUrl: offscreenRes.blobUrl,
                    }).catch(() => {});
                }
                chosenBase = sanitizePathSegment(fallbackBaseName || baseName, 'instagram_download');
                contentType = offscreenRes.contentType || '';
            } else {
                blobUrlToRevoke = offscreenRes.blobUrl;
                targetUrl = offscreenRes.blobUrl;
                contentType = offscreenRes.contentType || 'video/mp4';
                fallbackExtension = 'mp4';
            }
        } else {
            const headController = new AbortController();
            if (active) active.headController = headController;
            try {
                contentType = await probeContentTypeWithHead(url, headController.signal);
            } finally {
                if (active) active.headController = null;
            }
        }

        if (active?.aborted) {
            return { ok: false, error: 'Aborted', status: 0, aborted: true };
        }

        const ext = resolveMediaFormatFromContentType(contentType) || fallbackExtension;
        const finalFileName = sanitizeFileName(`${chosenBase}.${ext}`);
        const relativeFilename = `${rootPath}/${safeUserFolder}/${finalFileName}`;

        const downloadId = await downloadUrlToFolder(targetUrl, relativeFilename, requestId);

        const [completedItem] = await chrome.downloads.search({ id: downloadId }).catch(() => []);
        const actualFilename = completedItem?.filename || '';
        const actualSegments = actualFilename.replace(/\\/g, '/').split('/').filter(Boolean);
        const actualBaseName = actualSegments.at(-1) || '';
        const actualDirLower = actualSegments.slice(0, -1).map((seg) => seg.toLowerCase());
        const expectedDirLower = getExpectedDirSegmentsLower(session);
        const landedExpected =
            endsWithSegments(actualDirLower, expectedDirLower) &&
            getFileStemLower(actualBaseName) === chosenBase.toLowerCase();

        if (!landedExpected) {
            return {
                ok: true,
                skipped: false,
                downloadId,
                filename: actualFilename || relativeFilename,
                filenameOverridden: true,
                actualFilename,
            };
        }

        await recordDownloadedItem(session, mediaId, downloadId, actualBaseName || finalFileName);
        return { ok: true, skipped: false, downloadId, filename: relativeFilename };
    } finally {
        if (blobUrlToRevoke) {
            sendOffscreenMessage({ type: 'IGD_WRITER_REVOKE_BLOB', blobUrl: blobUrlToRevoke }).catch(() => {});
        }
    }
}

async function handleInitSession(message, sender) {
    const { sessionId, username, folder } = message;
    const targetUsername = String(username || '').trim();
    if (!sessionId || !targetUsername) {
        return { ok: false, error: 'Missing session metadata' };
    }

    const userFolder = sanitizePathSegment(folder || targetUsername, 'instagram_user');
    const tabId = sender.tab?.id ?? null;
    const tabWindowId = sender.tab?.windowId ?? null;
    let settings = await loadFolderSettings();

    let mode = '';
    let rootFolderName = '';
    let writerTarget = 'offscreen';
    let pickerWindowId = null;

    if (!settings?.configured) {
        const pickerRes = await promptSessionPicker({
            mode: 'setup',
            sessionId,
            username: targetUsername,
        });
        if (!pickerRes?.ok) {
            return { ok: false, canceled: true };
        }
        mode = pickerRes.mode;
        rootFolderName = pickerRes.rootFolderName;
        writerTarget = mode === 'fs' ? 'picker-writer' : 'offscreen';
        pickerWindowId = pickerRes.pickerWindowId ?? null;
    } else if (settings.mode === 'fs') {
        const check = await sendOffscreenMessage({ type: 'IGD_WRITER_CHECK_FS' }).catch(() => ({
            ok: false,
            granted: false,
        }));
        if (check?.granted) {
            mode = 'fs';
            rootFolderName = check.rootFolderName || settings.rootFolderName || DEFAULT_ROOT_FOLDER;
            writerTarget = 'offscreen';
        } else {
            const pickerRes = await promptSessionPicker({
                mode: 'regrant',
                sessionId,
                username: targetUsername,
            });
            if (!pickerRes?.ok) {
                return { ok: false, canceled: true };
            }
            mode = pickerRes.mode;
            rootFolderName = pickerRes.rootFolderName;
            writerTarget = mode === 'fs' ? 'picker-writer' : 'offscreen';
            pickerWindowId = pickerRes.pickerWindowId ?? null;
        }
    } else {
        mode = 'downloads';
        rootFolderName = sanitizeRelativeFolderPath(settings.rootFolderName, DEFAULT_ROOT_FOLDER);
        writerTarget = 'offscreen';
    }

    const displayPath =
        mode === 'fs' ? `${rootFolderName}/${userFolder}/` : `Downloads/${rootFolderName}/${userFolder}/`;

    const session = {
        sessionId,
        tabId,
        tabWindowId,
        username: targetUsername,
        userFolder,
        mode,
        rootFolderName,
        displayPath,
        writerTarget,
        writerClosed: false,
        pickerWindowId,
    };
    activeSessions.set(sessionId, session);
    await persistSessionMeta(session);

    if (mode === 'fs' && writerTarget === 'picker-writer') {
        await refocusTab(tabId, tabWindowId);
    }

    try {
        await buildDedupIndex(session);
    } catch (error) {
        await closeSessionPickerWindow(session);
        activeSessions.delete(sessionId);
        await removeSessionMeta(sessionId);
        return {
            ok: false,
            permissionLost: Boolean(error?.permissionLost),
            error: error?.message || 'Failed to initialize download session',
        };
    }

    return {
        ok: true,
        mode,
        rootFolderName,
        displayPath,
    };
}

async function handleCheckDuplicates(message, sender) {
    const session = await getSession(message.sessionId, {
        username: message.username,
        folder: message.folder,
        tabId: sender.tab?.id ?? null,
        tabWindowId: sender.tab?.windowId ?? null,
    });
    if (!session) {
        return { ok: false, error: 'Download session expired' };
    }

    const index = await getOrBuildDedupIndex(session);
    const skippedIds = [];
    for (const item of message.items || []) {
        if (item?.mediaId && isItemAlreadyDownloaded(index, item)) {
            skippedIds.push(String(item.mediaId));
        }
    }
    return { ok: true, skippedIds };
}

async function handleDownloadItem(message, sender) {
    const session = await getSession(message.sessionId, {
        username: message.username,
        folder: message.folder,
        tabId: sender.tab?.id ?? null,
        tabWindowId: sender.tab?.windowId ?? null,
    });
    if (!session) {
        return { ok: false, error: 'Download session expired', status: 0, aborted: false };
    }

    const index = await getOrBuildDedupIndex(session);
    if (
        isItemAlreadyDownloaded(index, {
            mediaId: message.mediaId,
            baseName: message.baseName,
            fallbackBaseName: message.fallbackBaseName,
        })
    ) {
        return { ok: true, skipped: true };
    }

    const { requestId } = message;
    activeRequestDownloads.set(requestId, {
        sessionId: session.sessionId,
        downloadId: null,
        headController: null,
        tabId: sender.tab?.id ?? session.tabId ?? null,
        aborted: false,
    });

    try {
        if (session.mode === 'fs') {
            const writeRes = await sendWriterMessage(session, {
                type: 'IGD_WRITER_FETCH_AND_WRITE_FS',
                requestId,
                username: session.username,
                userFolder: session.userFolder,
                url: message.url,
                dash: message.dash,
                useProgressive: message.useProgressive,
                allowFallback: message.allowFallback,
                baseName: message.baseName,
                fallbackBaseName: message.fallbackBaseName,
                fallbackExt: message.fallbackExt,
            });

            if (!writeRes?.ok) {
                return writeRes || { ok: false, error: 'Failed to write file to folder', status: 0, aborted: false };
            }

            await recordDownloadedItem(session, message.mediaId, null, writeRes.fileName);
            return {
                ok: true,
                skipped: false,
                filename: writeRes.relativePath || writeRes.fileName,
            };
        }

        return await handleDownloadsModeItem(session, message, requestId);
    } catch (error) {
        return {
            ok: false,
            error: error?.message || 'Download failed',
            status: error?.status ?? 0,
            aborted: error?.name === 'AbortError',
            permissionLost: Boolean(error?.permissionLost),
        };
    } finally {
        activeRequestDownloads.delete(requestId);
    }
}

async function handleAbortItem(message) {
    const entry = activeRequestDownloads.get(message.requestId);
    if (entry) {
        entry.aborted = true;
        entry.headController?.abort();
    }

    const session = message.sessionId ? await getSession(message.sessionId) : null;
    if (session?.writerTarget === 'picker-writer' && !session.writerClosed) {
        chrome.runtime
            .sendMessage({
                target: 'picker-writer',
                sessionId: session.sessionId,
                type: 'IGD_WRITER_ABORT',
                requestId: message.requestId,
            })
            .catch(() => {});
    } else if (await hasOffscreenDocument()) {
        chrome.runtime
            .sendMessage({
                target: 'offscreen',
                type: 'IGD_WRITER_ABORT',
                requestId: message.requestId,
            })
            .catch(() => {});
    }

    if (typeof entry?.downloadId === 'number') {
        await chrome.downloads.cancel(entry.downloadId).catch(() => {});
    }

    return { ok: true };
}

async function handleEndSession(message) {
    const { sessionId } = message;
    if (!sessionId) return { ok: true };

    settlePendingPickerWaiter(sessionId, { ok: false, canceled: true });
    const session = await getSession(sessionId);
    if (session) {
        await closeSessionPickerWindow(session);
        activeSessions.delete(sessionId);
    }
    await removeSessionMeta(sessionId);
    return { ok: true };
}

async function handleSessionStatus(message) {
    const session = await getSession(message.sessionId);
    if (!session || session.writerTarget !== 'picker-writer' || session.writerClosed) {
        return { ok: true };
    }
    chrome.runtime
        .sendMessage({
            target: 'picker-writer',
            sessionId: session.sessionId,
            type: 'IGD_PICKER_STATUS_UPDATE',
            downloaded: message.downloaded,
            skipped: message.skipped,
            failed: message.failed,
            phase: message.phase,
            currentItemLabel: message.currentItemLabel,
        })
        .catch(() => {});
    return { ok: true };
}

async function handleClearHistory(message) {
    const usernameLower = String(message.username || '').toLowerCase();
    if (!usernameLower) return { ok: true };

    for (const key of [...dedupCache.keys()]) {
        if (key.endsWith(`:${usernameLower}`)) {
            dedupCache.delete(key);
        }
    }

    await enqueueStorageWrite(async () => {
        try {
            const current = await chrome.storage.local.get([HISTORY_STORAGE_KEY, LEGACY_HISTORY_STORAGE_KEY]);
            const v2All = { ...(current?.[HISTORY_STORAGE_KEY] || {}) };
            for (const key of Object.keys(v2All)) {
                if (key.endsWith(`:${usernameLower}`)) {
                    delete v2All[key];
                }
            }
            const legacyAll = { ...(current?.[LEGACY_HISTORY_STORAGE_KEY] || {}) };
            delete legacyAll[usernameLower];
            await chrome.storage.local.set({
                [HISTORY_STORAGE_KEY]: v2All,
                [LEGACY_HISTORY_STORAGE_KEY]: legacyAll,
            });
        } catch (error) {
            console.warn('Failed to clear download history', error);
        }
    });
    return { ok: true };
}

chrome.action.onClicked.addListener(() => {
    openManagePickerWindow().catch(() => {});
});

chrome.windows.onRemoved.addListener((windowId) => {
    if (windowId === managePickerWindowId) {
        managePickerWindowId = null;
    }

    for (const [sessionId, waiter] of pendingPickerWaiters.entries()) {
        if (waiter.windowId === windowId) {
            settlePendingPickerWaiter(sessionId, { ok: false, canceled: true });
        }
    }

    for (const session of activeSessions.values()) {
        if (session.pickerWindowId !== windowId) continue;
        session.pickerWindowId = null;
        if (session.mode === 'fs' && session.writerTarget === 'picker-writer') {
            sendOffscreenMessage({ type: 'IGD_WRITER_CHECK_FS' })
                .then((check) => {
                    if (check?.granted) {
                        session.writerTarget = 'offscreen';
                    } else {
                        session.writerClosed = true;
                    }
                    return persistSessionMeta(session);
                })
                .catch(() => {
                    session.writerClosed = true;
                    return persistSessionMeta(session);
                });
        }
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    for (const [sessionId, session] of [...activeSessions.entries()]) {
        if (session.tabId !== tabId) continue;
        settlePendingPickerWaiter(sessionId, { ok: false, canceled: true });
        closeSessionPickerWindow(session).catch(() => {});
        activeSessions.delete(sessionId);
        removeSessionMeta(sessionId).catch(() => {});
    }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.target === 'offscreen' || message?.target === 'picker-writer') {
        return false;
    }

    if (message?.type === 'IGD_WRITER_PROGRESS') {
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

    if (message?.type === 'IGD_PICKER_READY') {
        settlePendingPickerWaiter(message.sessionId, {
            ok: true,
            mode: message.mode,
            rootFolderName: message.rootFolderName,
            pickerWindowId: sender.tab?.windowId ?? null,
        });
        sendResponse({ ok: true });
        return false;
    }

    if (message?.type === 'IGD_PICKER_REFOCUS_TAB') {
        getSession(message.sessionId)
            .then((session) => refocusTab(session?.tabId, session?.tabWindowId))
            .finally(() => sendResponse({ ok: true }));
        return true;
    }

    if (message?.type === 'IGD_FOLDER_SETTINGS_CHANGED') {
        dedupCache.clear();
        sendResponse({ ok: true });
        return false;
    }

    if (message?.type === 'IGD_PROFILE_OPEN_FOLDER_PICKER') {
        openManagePickerWindow()
            .then(() => sendResponse({ ok: true }))
            .catch((error) => sendResponse({ ok: false, error: error?.message || 'Failed to open folder settings' }));
        return true;
    }

    if (message?.type === 'IGD_PROFILE_INIT_SESSION') {
        handleInitSession(message, sender)
            .then(sendResponse)
            .catch((error) => sendResponse({ ok: false, error: error?.message || 'Init failed' }));
        return true;
    }

    if (message?.type === 'IGD_PROFILE_END_SESSION') {
        handleEndSession(message)
            .then(sendResponse)
            .catch(() => sendResponse({ ok: true }));
        return true;
    }

    if (message?.type === 'IGD_PROFILE_SESSION_STATUS') {
        handleSessionStatus(message)
            .then(sendResponse)
            .catch(() => sendResponse({ ok: true }));
        return true;
    }

    if (message?.type === 'IGD_PROFILE_CHECK_DUPLICATES') {
        handleCheckDuplicates(message, sender)
            .then(sendResponse)
            .catch((error) =>
                sendResponse({
                    ok: false,
                    permissionLost: Boolean(error?.permissionLost),
                    error: error?.message || 'Duplicate check failed',
                }),
            );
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
