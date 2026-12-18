import {
    listUserFolderFiles,
    loadRootDirectoryHandle,
    queryDirectoryPermission,
    sanitizePathSegment,
    sanitizeRelativeFolderPath,
    saveRootDirectoryHandle,
} from './fs-store.mjs';
import { abortAllRequests, abortRequest, fetchAndWriteMediaToFs } from './media-writer.mjs';

const SETTINGS_STORAGE_KEY = 'igdProfileFolderSettings';

const params = new URLSearchParams(window.location.search);
const pickerMode = params.get('mode') || 'manage';
const activeSessionId = params.get('sessionId') || '';
const targetUsername = params.get('username') || '';

const setupView = document.getElementById('setup-view');
const writerView = document.getElementById('writer-view');
const subtitleEl = document.getElementById('picker-subtitle');
const currentBadge = document.getElementById('current-folder-badge');
const errorEl = document.getElementById('picker-error');
const successEl = document.getElementById('picker-success');
const fsOptionCard = document.getElementById('fs-option-card');
const regrantBtn = document.getElementById('regrant-btn');
const chooseFsBtn = document.getElementById('choose-fs-btn');
const downloadsInput = document.getElementById('downloads-subfolder-input');
const downloadsPreview = document.getElementById('downloads-path-preview');
const useDownloadsBtn = document.getElementById('use-downloads-btn');
const manageFooter = document.getElementById('manage-footer');
const closeManageBtn = document.getElementById('close-manage-btn');

const writerTargetTitle = document.getElementById('writer-target-title');
const writerDestPath = document.getElementById('writer-destination-path');
const writerDownloaded = document.getElementById('writer-stat-downloaded');
const writerSkipped = document.getElementById('writer-stat-skipped');
const writerFailed = document.getElementById('writer-stat-failed');
const writerPhase = document.getElementById('writer-phase');
const refocusTabBtn = document.getElementById('refocus-tab-btn');

let savedHandle = null;
let liveRootHandle = null;

function showError(message) {
    if (!message) {
        errorEl.hidden = true;
        errorEl.textContent = '';
        return;
    }
    successEl.hidden = true;
    errorEl.textContent = message;
    errorEl.hidden = false;
}

function showSuccess(message) {
    if (!message) {
        successEl.hidden = true;
        successEl.textContent = '';
        return;
    }
    errorEl.hidden = true;
    successEl.textContent = message;
    successEl.hidden = false;
}

function getPreviewUserSegment() {
    return targetUsername ? sanitizePathSegment(targetUsername, 'username') : 'username';
}

function updateDownloadsPreview() {
    const folder = sanitizeRelativeFolderPath(downloadsInput.value, 'Instagram-Downloader');
    downloadsPreview.textContent = `Downloads/${folder}/${getPreviewUserSegment()}/`;
}

function updateCurrentBadge(settings) {
    if (!settings?.configured) {
        currentBadge.hidden = true;
        return;
    }
    if (settings.mode === 'fs') {
        currentBadge.textContent = `Current: ${settings.rootFolderName || 'Selected folder'}/`;
    } else {
        const sub = sanitizeRelativeFolderPath(settings.rootFolderName, 'Instagram-Downloader');
        currentBadge.textContent = `Current: Downloads/${sub}/`;
    }
    currentBadge.hidden = false;
}

async function saveFolderSettings(settings) {
    await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: settings });
    updateCurrentBadge(settings);
}

function enterActiveWriterView(handle) {
    liveRootHandle = handle;
    const safeUser = getPreviewUserSegment();
    setupView.hidden = true;
    writerView.hidden = false;
    showError('');
    showSuccess('');
    writerTargetTitle.textContent = targetUsername ? `Saving @${targetUsername}` : 'Saving profile posts';
    writerDestPath.textContent = `${handle.name}/${safeUser}/`;
}

async function applyChosenFsHandle(handle) {
    await saveRootDirectoryHandle(handle);
    const settings = {
        configured: true,
        mode: 'fs',
        rootFolderName: handle.name || 'Instagram-Downloader',
    };
    await saveFolderSettings(settings);

    if (activeSessionId) {
        enterActiveWriterView(handle);
        await chrome.runtime.sendMessage({
            type: 'IGD_PICKER_READY',
            sessionId: activeSessionId,
            mode: 'fs',
            rootFolderName: settings.rootFolderName,
        });
        return;
    }

    await chrome.runtime.sendMessage({ type: 'IGD_FOLDER_SETTINGS_CHANGED' }).catch(() => {});
    savedHandle = handle;
    regrantBtn.hidden = true;
    chooseFsBtn.classList.add('is-primary');
    showSuccess(`Saved! Profile posts will download into ${settings.rootFolderName}/<username>/.`);
}

async function handleRegrantClick() {
    if (!savedHandle) return;
    showError('');
    regrantBtn.disabled = true;
    try {
        const result = await savedHandle.requestPermission({ mode: 'readwrite' });
        if (result !== 'granted') {
            showError('Write permission was not granted. Please allow access or choose a different folder.');
            return;
        }
        await applyChosenFsHandle(savedHandle);
    } catch (error) {
        if (error?.name !== 'AbortError') {
            showError(
                'Could not re-open the previous folder. Please click "Choose folder on computer..." to pick one.',
            );
        }
    } finally {
        regrantBtn.disabled = false;
    }
}

async function handleChooseFsClick() {
    showError('');
    chooseFsBtn.disabled = true;
    try {
        const handle = await window.showDirectoryPicker({
            id: 'igd-profile-root',
            mode: 'readwrite',
            startIn: 'downloads',
        });
        await applyChosenFsHandle(handle);
    } catch (error) {
        if (error?.name === 'AbortError') return;
        if (error?.name === 'SecurityError' || error?.name === 'NotAllowedError') {
            showError(
                'Chrome restricts selecting that system/root folder directly. Create or pick a subfolder such as "Instagram-Downloader".',
            );
        } else {
            showError(error?.message || 'Failed to select folder.');
        }
    } finally {
        chooseFsBtn.disabled = false;
    }
}

async function handleUseDownloadsClick() {
    showError('');
    useDownloadsBtn.disabled = true;
    try {
        const rootFolderName = sanitizeRelativeFolderPath(downloadsInput.value, 'Instagram-Downloader');
        downloadsInput.value = rootFolderName;
        updateDownloadsPreview();

        const settings = {
            configured: true,
            mode: 'downloads',
            rootFolderName,
        };
        await saveFolderSettings(settings);

        if (activeSessionId) {
            await chrome.runtime.sendMessage({
                type: 'IGD_PICKER_READY',
                sessionId: activeSessionId,
                mode: 'downloads',
                rootFolderName,
            });
            window.close();
            return;
        }

        await chrome.runtime.sendMessage({ type: 'IGD_FOLDER_SETTINGS_CHANGED' }).catch(() => {});
        showSuccess(`Saved! Profile posts will download into Downloads/${rootFolderName}/<username>/.`);
    } catch (error) {
        showError(error?.message || 'Failed to save folder preference.');
    } finally {
        useDownloadsBtn.disabled = false;
    }
}

async function init() {
    if (typeof window.showDirectoryPicker !== 'function') {
        fsOptionCard.hidden = true;
    }

    if (!activeSessionId) {
        manageFooter.hidden = false;
    }

    if (pickerMode === 'regrant' && targetUsername) {
        subtitleEl.textContent = `Grant folder access to save @${targetUsername} into <Selected Folder>/${getPreviewUserSegment()}/, or choose another folder.`;
    } else if (targetUsername) {
        subtitleEl.textContent = `Choose the extension root folder for @${targetUsername}. Files will save into <Selected Folder>/${getPreviewUserSegment()}/ using your Downloader settings file name template.`;
    }

    const storageData = await chrome.storage.local.get(SETTINGS_STORAGE_KEY).catch(() => ({}));
    const settings = storageData?.[SETTINGS_STORAGE_KEY] || null;
    updateCurrentBadge(settings);

    if (settings?.mode === 'downloads' && settings.rootFolderName) {
        downloadsInput.value = sanitizeRelativeFolderPath(settings.rootFolderName, 'Instagram-Downloader');
    }
    updateDownloadsPreview();

    try {
        savedHandle = await loadRootDirectoryHandle();
    } catch {
        savedHandle = null;
    }

    if (savedHandle && typeof window.showDirectoryPicker === 'function') {
        const perm = await queryDirectoryPermission(savedHandle);
        if (perm !== 'granted' || pickerMode === 'regrant') {
            regrantBtn.textContent = `Allow access to "${savedHandle.name}"`;
            regrantBtn.hidden = false;
            chooseFsBtn.classList.remove('is-primary');
        }
    }
}

downloadsInput.addEventListener('input', updateDownloadsPreview);
regrantBtn.addEventListener('click', handleRegrantClick);
chooseFsBtn.addEventListener('click', handleChooseFsClick);
useDownloadsBtn.addEventListener('click', handleUseDownloadsClick);
closeManageBtn.addEventListener('click', () => window.close());
refocusTabBtn.addEventListener('click', () => {
    if (!activeSessionId) return;
    chrome.runtime.sendMessage({ type: 'IGD_PICKER_REFOCUS_TAB', sessionId: activeSessionId }).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.target !== 'picker-writer' || !activeSessionId || message?.sessionId !== activeSessionId) {
        return false;
    }

    if (message.type === 'IGD_WRITER_LIST_USER_FILES') {
        if (!liveRootHandle) {
            sendResponse({
                ok: false,
                permissionLost: true,
                error: 'Folder write permission was lost.',
            });
            return false;
        }
        listUserFolderFiles(liveRootHandle, message.userFolder)
            .then((files) => sendResponse({ ok: true, ...files }))
            .catch((error) => {
                const permissionLost = error?.name === 'NotAllowedError' || error?.name === 'SecurityError';
                sendResponse({
                    ok: false,
                    permissionLost,
                    error: error?.message || 'Failed to list existing files',
                });
            });
        return true;
    }

    if (message.type === 'IGD_WRITER_FETCH_AND_WRITE_FS') {
        fetchAndWriteMediaToFs(message, liveRootHandle).then(sendResponse);
        return true;
    }

    if (message.type === 'IGD_WRITER_ABORT') {
        abortRequest(message.requestId);
        sendResponse({ ok: true });
        return false;
    }

    if (message.type === 'IGD_PICKER_STATUS_UPDATE') {
        writerDownloaded.textContent = String(message.downloaded ?? 0);
        writerSkipped.textContent = String(message.skipped ?? 0);
        writerFailed.textContent = String(message.failed ?? 0);
        if (message.phase) {
            writerPhase.textContent = message.currentItemLabel
                ? `${message.phase} · ${message.currentItemLabel}`
                : message.phase;
        }
        sendResponse({ ok: true });
        return false;
    }

    if (message.type === 'IGD_PICKER_CLOSE') {
        abortAllRequests();
        sendResponse({ ok: true });
        window.close();
        return false;
    }

    return false;
});

window.addEventListener('beforeunload', () => {
    abortAllRequests();
});

init();
