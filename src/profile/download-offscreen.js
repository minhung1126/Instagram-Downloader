import { loadRootDirectoryHandle, listUserFolderFiles, queryDirectoryPermission } from './fs-store.mjs';
import { abortRequest, fetchAndWriteMediaToFs, fetchMediaAsBlobUrl, revokeBlobUrl } from './media-writer.mjs';

async function handleCheckFs() {
    try {
        const handle = await loadRootDirectoryHandle();
        if (!handle) {
            return { ok: true, hasHandle: false, granted: false, rootFolderName: '' };
        }
        const permission = await queryDirectoryPermission(handle);
        return {
            ok: true,
            hasHandle: true,
            granted: permission === 'granted',
            rootFolderName: handle.name || '',
        };
    } catch (error) {
        return {
            ok: false,
            hasHandle: false,
            granted: false,
            rootFolderName: '',
            error: error?.message || 'Failed to inspect folder permission',
        };
    }
}

async function handleListUserFiles(message) {
    try {
        const handle = await loadRootDirectoryHandle();
        if (!handle || (await queryDirectoryPermission(handle)) !== 'granted') {
            return {
                ok: false,
                permissionLost: true,
                error: 'Folder write permission was lost. Click Download all to grant access again.',
            };
        }
        const files = await listUserFolderFiles(handle, message.userFolder);
        return { ok: true, ...files };
    } catch (error) {
        const permissionLost = error?.name === 'NotAllowedError' || error?.name === 'SecurityError';
        return {
            ok: false,
            permissionLost,
            error: error?.message || 'Failed to list existing files',
        };
    }
}

async function handleFetchAndWriteFs(message) {
    const handle = await loadRootDirectoryHandle();
    return fetchAndWriteMediaToFs(message, handle);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.target !== 'offscreen') return false;

    if (message.type === 'IGD_WRITER_CHECK_FS') {
        handleCheckFs().then(sendResponse);
        return true;
    }

    if (message.type === 'IGD_WRITER_LIST_USER_FILES') {
        handleListUserFiles(message).then(sendResponse);
        return true;
    }

    if (message.type === 'IGD_WRITER_FETCH_AND_WRITE_FS') {
        handleFetchAndWriteFs(message).then(sendResponse);
        return true;
    }

    if (message.type === 'IGD_WRITER_FETCH_BLOB') {
        fetchMediaAsBlobUrl(message).then(sendResponse);
        return true;
    }

    if (message.type === 'IGD_WRITER_REVOKE_BLOB') {
        revokeBlobUrl(message.blobUrl);
        sendResponse({ ok: true });
        return false;
    }

    if (message.type === 'IGD_WRITER_ABORT') {
        abortRequest(message.requestId);
        sendResponse({ ok: true });
        return false;
    }

    return false;
});
