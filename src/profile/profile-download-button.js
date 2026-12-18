(() => {
    const BUTTON_CLASS = 'igd-profile-download-button';
    const CARD_CLASS = 'igd-profile-progress-card';
    const OWN_SELECTOR = `.${BUTTON_CLASS}, .${CARD_CLASS}`;
    let updateQueued = false;

    function isElementVisible(element) {
        if (!element || !element.isConnected) return false;
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    }

    function isProfileActionCandidate(element) {
        if (!isElementVisible(element) || element.closest(`.${BUTTON_CLASS}`)) return false;
        if (element.querySelector('img')) return false;
        if (element.tagName === 'A') {
            const href = element.getAttribute('href') || '';
            if (href.includes('/followers') || href.includes('/following')) return false;
        }
        const rect = element.getBoundingClientRect();
        return rect.height >= 24 && rect.height <= 48 && rect.width >= 24;
    }

    function findActionRowContainer(header) {
        const controls = [
            ...header.querySelectorAll('button, [role="button"], a[role="link"], a[href="/accounts/edit/"]'),
        ].filter(isProfileActionCandidate);

        let fallbackRow = null;
        for (const control of controls) {
            let container = control.parentElement;
            while (container && container !== header && header.contains(container)) {
                const style = getComputedStyle(container);
                if (
                    ['flex', 'inline-flex'].includes(style.display) &&
                    ['row', 'row-reverse'].includes(style.flexDirection)
                ) {
                    const rowControls = controls.filter((item) => container.contains(item));
                    if (rowControls.length >= 2) return container;
                    if (!fallbackRow && rowControls.length >= 1) fallbackRow = container;
                }
                container = container.parentElement;
            }
        }
        if (fallbackRow) return fallbackRow;

        const heading = header.querySelector('h1, h2');
        if (heading) {
            let container = heading.parentElement;
            while (container && container !== header) {
                const style = getComputedStyle(container);
                if (
                    ['flex', 'inline-flex'].includes(style.display) &&
                    ['row', 'row-reverse'].includes(style.flexDirection)
                ) {
                    return container;
                }
                container = container.parentElement;
            }
            return heading.parentElement;
        }

        return null;
    }

    function createProfileDownloadButton(username) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = BUTTON_CLASS;
        button.dataset.profileUsername = username;
        button.innerHTML = `
            <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16">
                <path d="M12 3v11m0 0 4-4m-4 4-4-4M5 19h14" />
            </svg>
            <span>Download all</span>`;
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            const currentUsername = button.dataset.profileUsername;
            const currentState = profileDownloader.getState();
            const isBusy = currentState.status === 'running' || currentState.status === 'paused';
            if (isBusy) {
                if (currentState.username.toLowerCase() === currentUsername.toLowerCase()) {
                    profileDownloader.showCard();
                }
                return;
            }
            profileDownloader.start(currentUsername);
        });
        return button;
    }

    function applyButtonState(button, username, state) {
        const label = button.querySelector('span');
        const isBusy = state.status === 'running' || state.status === 'paused';
        const isSameUser = state.username.toLowerCase() === username.toLowerCase();

        button.classList.toggle('igd-profile-download-active', isBusy && isSameUser);

        if (isBusy && isSameUser) {
            button.disabled = false;
            const countText = state.totalPosts
                ? `${state.postsProcessed}/${state.totalPosts}`
                : `${state.postsProcessed}`;
            label.textContent = state.status === 'paused' ? `Paused (${countText})` : `Downloading (${countText})`;
            button.title = 'Show download progress';
            button.setAttribute('aria-label', `Downloading all posts from @${username}`);
        } else if (isBusy) {
            button.disabled = true;
            label.textContent = 'Download all';
            button.title = `Downloading @${state.username}...`;
            button.setAttribute('aria-label', `Downloading @${state.username}`);
        } else {
            button.disabled = false;
            label.textContent = 'Download all';
            button.title = `Download all posts from @${username}`;
            button.setAttribute('aria-label', `Download all posts from @${username}`);
        }
    }

    function syncProfileDownloadButton() {
        const username = profileDownloader.getProfileUsername(window.location.pathname);
        const existingButtons = [...document.querySelectorAll(`.${BUTTON_CLASS}`)];

        if (!username) {
            existingButtons.forEach((button) => button.remove());
            return;
        }

        const header = document.querySelector('main header');
        if (!isElementVisible(header)) return;

        const container = findActionRowContainer(header);
        if (!container) return;

        let button = existingButtons.find((item) => item.parentElement === container) || existingButtons[0] || null;
        existingButtons.forEach((item) => {
            if (item !== button) item.remove();
        });

        if (!button) {
            button = createProfileDownloadButton(username);
        } else {
            button.dataset.profileUsername = username;
        }

        if (button.parentElement !== container) {
            container.appendChild(button);
        }

        const gap = parseFloat(getComputedStyle(container).columnGap) || 0;
        button.style.marginInlineStart = gap === 0 ? '8px' : '';

        applyButtonState(button, username, profileDownloader.getState());
    }

    function getStatusBadgeInfo(state) {
        if (state.isRateLimited) return { text: 'Rate limited', cls: 'warn' };
        if (state.status === 'running') return { text: 'Downloading', cls: 'active' };
        if (state.status === 'paused') return { text: 'Paused', cls: 'warn' };
        if (state.status === 'completed') return { text: 'Completed', cls: 'done' };
        if (state.status === 'stopped') return { text: 'Stopped', cls: 'muted' };
        if (state.status === 'error') return { text: 'Error', cls: 'error' };
        return { text: '', cls: 'muted' };
    }

    function ensureProgressCard() {
        let card = document.querySelector(`.${CARD_CLASS}`);
        if (card) return card;

        card = document.createElement('aside');
        card.className = CARD_CLASS;
        card.setAttribute('aria-live', 'polite');
        card.innerHTML = `
            <div class="igd-profile-card-header">
                <div class="igd-profile-card-identity">
                    <strong class="igd-profile-card-username"></strong>
                    <span class="igd-profile-card-badge"></span>
                </div>
                <button type="button" class="igd-profile-card-close" aria-label="Close">&times;</button>
            </div>
            <div class="igd-profile-card-bar-track">
                <div class="igd-profile-card-bar-fill"></div>
            </div>
            <div class="igd-profile-card-stats">
                <div><span>Posts</span><strong data-stat="posts">0</strong></div>
                <div><span>Downloaded</span><strong data-stat="downloaded">0</strong></div>
                <div><span>Skipped</span><strong data-stat="skipped">0</strong></div>
                <div><span>Failed</span><strong data-stat="failed">0</strong></div>
            </div>
            <p class="igd-profile-card-detail"></p>
            <p class="igd-profile-card-warning" hidden></p>
            <div class="igd-profile-card-actions"></div>`;

        card.querySelector('.igd-profile-card-close').addEventListener('click', () => {
            profileDownloader.dismiss();
        });

        card.querySelector('.igd-profile-card-actions').addEventListener('click', (event) => {
            const actionBtn = event.target.closest('[data-action]');
            if (!actionBtn) return;
            const action = actionBtn.dataset.action;
            const current = profileDownloader.getState();
            if (action === 'pause') profileDownloader.pause();
            else if (action === 'resume') profileDownloader.resume();
            else if (action === 'stop') profileDownloader.stop();
            else if (action === 'close') profileDownloader.dismiss();
            else if (action === 'change-folder') profileDownloader.openFolderPicker();
            else if (action === 'clear-history') {
                actionBtn.disabled = true;
                profileDownloader.clearHistory(current.username).finally(() => {
                    actionBtn.disabled = false;
                });
            }
        });

        document.body.appendChild(card);
        return card;
    }

    function renderProgressCard(state) {
        const existingCard = document.querySelector(`.${CARD_CLASS}`);
        if (state.status === 'idle' || !state.cardVisible) {
            existingCard?.remove();
            return;
        }

        const card = ensureProgressCard();
        const badge = card.querySelector('.igd-profile-card-badge');
        const badgeInfo = getStatusBadgeInfo(state);
        badge.textContent = badgeInfo.text;
        badge.className = `igd-profile-card-badge is-${badgeInfo.cls}`;

        card.querySelector('.igd-profile-card-username').textContent = `@${state.username}`;

        const closeBtn = card.querySelector('.igd-profile-card-close');
        const isActive = state.status === 'running' || state.status === 'paused';
        closeBtn.title = isActive ? 'Minimize' : 'Close';
        closeBtn.setAttribute('aria-label', isActive ? 'Minimize progress card' : 'Close progress card');

        const fill = card.querySelector('.igd-profile-card-bar-fill');
        const hasTotal = Number.isInteger(state.totalPosts) && state.totalPosts > 0;
        if (state.status === 'completed') {
            fill.classList.remove('is-indeterminate');
            fill.style.width = '100%';
        } else if (hasTotal) {
            const pct = Math.max(0, Math.min(100, Math.round((state.postsProcessed / state.totalPosts) * 100)));
            fill.classList.remove('is-indeterminate');
            fill.style.width = `${pct}%`;
        } else if (state.status === 'running') {
            fill.classList.add('is-indeterminate');
            fill.style.width = '38%';
        } else {
            fill.classList.remove('is-indeterminate');
            fill.style.width = '0%';
        }

        card.querySelector('[data-stat="posts"]').textContent = hasTotal
            ? `${state.postsProcessed}/${state.totalPosts}`
            : String(state.postsProcessed);
        card.querySelector('[data-stat="downloaded"]').textContent = String(state.downloaded);
        card.querySelector('[data-stat="skipped"]').textContent = String(state.skipped);
        card.querySelector('[data-stat="failed"]').textContent = String(state.failed);

        const detailEl = card.querySelector('.igd-profile-card-detail');
        if (state.status === 'error' && state.errorMessage) {
            detailEl.textContent = state.errorMessage;
        } else if (state.noticeMessage) {
            detailEl.textContent = state.noticeMessage;
        } else {
            const base = state.displayPath || (state.folder ? `${state.folder}/` : '');
            const suffix = state.currentItemLabel ? `${state.phase} · ${state.currentItemLabel}` : state.phase;
            detailEl.textContent = suffix ? `${base} · ${suffix}` : base;
        }

        const warningEl = card.querySelector('.igd-profile-card-warning');
        if (state.warningMessage) {
            warningEl.textContent = state.warningMessage;
            warningEl.hidden = false;
        } else {
            warningEl.textContent = '';
            warningEl.hidden = true;
        }

        const actionsEl = card.querySelector('.igd-profile-card-actions');
        const expectedMode = isActive ? state.status : 'finished';
        if (actionsEl.dataset.mode !== expectedMode) {
            actionsEl.dataset.mode = expectedMode;
            if (state.status === 'running') {
                actionsEl.innerHTML = `
                    <button type="button" class="igd-profile-card-btn" data-action="pause">Pause</button>
                    <button type="button" class="igd-profile-card-btn is-danger" data-action="stop">Stop</button>`;
            } else if (state.status === 'paused') {
                actionsEl.innerHTML = `
                    <button type="button" class="igd-profile-card-btn is-primary" data-action="resume">Resume</button>
                    <button type="button" class="igd-profile-card-btn is-danger" data-action="stop">Stop</button>`;
            } else {
                actionsEl.innerHTML = `
                    <button type="button" class="igd-profile-card-btn" data-action="change-folder">
                        Change folder
                    </button>
                    <button type="button" class="igd-profile-card-btn" data-action="clear-history">
                        Clear skip history
                    </button>
                    <button type="button" class="igd-profile-card-btn is-primary" data-action="close">Close</button>`;
            }
        }
    }

    function queueUpdate() {
        if (updateQueued) return;
        updateQueued = true;
        requestAnimationFrame(() => {
            updateQueued = false;
            observer.disconnect();
            try {
                syncProfileDownloadButton();
            } finally {
                observePage();
            }
        });
    }

    const observer = new MutationObserver((records) => {
        if (records.some((record) => !record.target.closest?.(OWN_SELECTOR))) {
            queueUpdate();
        }
    });

    function observePage() {
        observer.observe(document.body, {
            childList: true,
            subtree: true,
        });
    }

    profileDownloader.subscribe((state) => {
        renderProgressCard(state);
        queueUpdate();
    });

    observePage();
    navigation.addEventListener('navigate', queueUpdate);
    queueUpdate();
})();
