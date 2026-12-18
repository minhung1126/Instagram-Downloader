const DB_NAME = 'igdProfileFs';
const DB_VERSION = 1;
const STORE_NAME = 'handles';
const ROOT_HANDLE_KEY = 'rootDir';
const WINDOWS_RESERVED_NAMES_REGEX = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export const MIME_FORMATS = Object.freeze({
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

export function resolveMediaFormatFromContentType(contentType) {
    const mimeType = String(contentType || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
    return MIME_FORMATS[mimeType] || null;
}

export function getFileStemLower(fileName) {
    const lower = String(fileName || '').toLowerCase();
    const dotIndex = lower.lastIndexOf('.');
    return dotIndex > 0 ? lower.slice(0, dotIndex) : lower;
}

export function sanitizePathSegment(segment, fallback = 'instagram_download') {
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

export function sanitizeRelativeFolderPath(rawPath, fallback = 'Instagram-Downloader') {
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

function openHandleDb() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE_NAME)) {
                db.createObjectStore(STORE_NAME);
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('Failed to open handle database'));
    });
}

export async function saveRootDirectoryHandle(handle) {
    const db = await openHandleDb();
    try {
        await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).put(handle, ROOT_HANDLE_KEY);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || new Error('Failed to save directory handle'));
            tx.onabort = () => reject(tx.error || new Error('Aborted saving directory handle'));
        });
    } finally {
        db.close();
    }
}

export async function loadRootDirectoryHandle() {
    const db = await openHandleDb();
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const req = tx.objectStore(STORE_NAME).get(ROOT_HANDLE_KEY);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => reject(req.error || new Error('Failed to load directory handle'));
        });
    } finally {
        db.close();
    }
}

export async function clearRootDirectoryHandle() {
    const db = await openHandleDb();
    try {
        await new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).delete(ROOT_HANDLE_KEY);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || new Error('Failed to clear directory handle'));
        });
    } finally {
        db.close();
    }
}

export async function queryDirectoryPermission(handle) {
    if (!handle || typeof handle.queryPermission !== 'function') return 'denied';
    try {
        return await handle.queryPermission({ mode: 'readwrite' });
    } catch {
        return 'denied';
    }
}

export async function listUserFolderFiles(rootHandle, userFolder) {
    const safeUserFolder = sanitizePathSegment(userFolder, 'instagram_user');
    let userDir;
    try {
        userDir = await rootHandle.getDirectoryHandle(safeUserFolder, { create: false });
    } catch (error) {
        if (error?.name === 'NotFoundError') {
            return { fullNames: [], stems: [] };
        }
        throw error;
    }

    const fullNames = [];
    const stems = [];
    for await (const [, entry] of userDir.entries()) {
        if (entry.kind !== 'file') continue;
        const lower = entry.name.toLowerCase();
        fullNames.push(lower);
        stems.push(getFileStemLower(lower));
    }
    return { fullNames, stems };
}

export async function writeBlobToUserFolder(rootHandle, userFolder, fileName, blob) {
    const safeUserFolder = sanitizePathSegment(userFolder, 'instagram_user');
    const safeFileName = sanitizeFileName(fileName);
    const userDir = await rootHandle.getDirectoryHandle(safeUserFolder, { create: true });
    const fileHandle = await userDir.getFileHandle(safeFileName, { create: true });
    const writable = await fileHandle.createWritable();
    try {
        await writable.write(blob);
        await writable.close();
    } catch (error) {
        await writable.abort().catch(() => {});
        throw error;
    }
    return safeFileName;
}
