const profileDownloader = Object.freeze(
    (() => {
        const RESERVED_PROFILE_PATHS = new Set([
            'about',
            'accounts',
            'api',
            'challenge',
            'create',
            'developer',
            'direct',
            'download',
            'emails',
            'explore',
            'graphql',
            'legal',
            'nametag',
            'p',
            'privacy',
            'reel',
            'reels',
            'search',
            'session',
            'stories',
            'tv',
            'web',
            'your_activity',
        ]);
        const PROFILE_SUBTABS = new Set(['reels', 'tagged']);
        const WINDOWS_RESERVED_NAMES_REGEX = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
        const RATE_LIMIT_DELAYS_SEC = [30, 60, 120];
        const FEED_PAGE_SIZE = 33;

        const listeners = new Set();
        let activeRun = null;

        let state = createInitialState();

        function createInitialState() {
            return {
                username: '',
                folder: '',
                status: 'idle', // idle | running | paused | completed | stopped | error
                phase: '',
                isRateLimited: false,
                postsProcessed: 0,
                totalPosts: null,
                downloaded: 0,
                skipped: 0,
                failed: 0,
                currentItemLabel: '',
                itemProgress: 0,
                errorMessage: '',
                noticeMessage: '',
                cardVisible: false,
            };
        }

        function emitState() {
            const snapshot = { ...state };
            for (const listener of listeners) {
                try {
                    listener(snapshot);
                } catch (error) {
                    console.log(error);
                }
            }
        }

        function updateState(patch) {
            state = { ...state, ...patch };
            emitState();
        }

        function getProfileUsername(pathname = window.location.pathname) {
            const parts = String(pathname || '')
                .split('/')
                .filter(Boolean);
            if (parts.length !== 1 && !(parts.length === 2 && PROFILE_SUBTABS.has(parts[1].toLowerCase()))) {
                return '';
            }
            const candidate = parts[0];
            if (!/^[A-Za-z0-9._]{1,30}$/.test(candidate)) return '';
            if (RESERVED_PROFILE_PATHS.has(candidate.toLowerCase())) return '';
            return candidate;
        }

        function sanitizeFolderName(username) {
            let cleaned = String(username ?? '')
                .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
                .replace(/\s+/g, ' ')
                .replace(/^[. ]+|[. ]+$/g, '')
                .trim();
            if (!cleaned) cleaned = 'instagram_user';
            if (WINDOWS_RESERVED_NAMES_REGEX.test(cleaned)) cleaned = `${cleaned}_`;
            cleaned = cleaned.slice(0, 140).replace(/[. ]+$/g, '');
            return cleaned || 'instagram_user';
        }

        function clampBaseName(name) {
            let cleaned = String(name ?? '')
                .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
                .replace(/\s+/g, ' ')
                .replace(/^[. ]+|[. ]+$/g, '')
                .trim();
            if (!cleaned) cleaned = 'instagram_download';
            if (WINDOWS_RESERVED_NAMES_REGEX.test(cleaned)) cleaned = `${cleaned}_`;
            cleaned = cleaned.slice(0, 140).replace(/[. ]+$/g, '');
            return cleaned || 'instagram_download';
        }

        async function sendRuntimeMessage(payload) {
            try {
                return await chrome.runtime.sendMessage(payload);
            } catch (error) {
                const msg = String(error?.message || '');
                if (msg.includes('Extension context invalidated')) {
                    throw new Error('Extension was reloaded — please refresh this page.');
                }
                throw error;
            }
        }

        function createAbortError() {
            return new DOMException('Aborted', 'AbortError');
        }

        function sleep(ms, signal) {
            if (signal?.aborted) return Promise.reject(createAbortError());
            return new Promise((resolve, reject) => {
                const onAbort = () => {
                    clearTimeout(timer);
                    reject(createAbortError());
                };
                const timer = setTimeout(() => {
                    signal?.removeEventListener('abort', onAbort);
                    resolve();
                }, ms);
                signal?.addEventListener('abort', onAbort, { once: true });
            });
        }

        async function waitWhilePaused(run) {
            while (run.paused) {
                if (run.controller.signal.aborted) throw createAbortError();
                await new Promise((resolve, reject) => {
                    const onAbort = () => {
                        run.resumeResolvers = run.resumeResolvers.filter((fn) => fn !== onResume);
                        reject(createAbortError());
                    };
                    const onResume = () => {
                        run.controller.signal.removeEventListener('abort', onAbort);
                        resolve();
                    };
                    run.resumeResolvers.push(onResume);
                    run.controller.signal.addEventListener('abort', onAbort, { once: true });
                });
            }
            if (run.controller.signal.aborted) throw createAbortError();
        }

        function getProfileInfoFromDom(username) {
            return new Promise((resolve) => {
                const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
                const timer = setTimeout(() => finish({ userId: '', mediaCount: null }), 600);

                function finish(result) {
                    clearTimeout(timer);
                    window.removeEventListener('igdProfileInfoResult', onResult);
                    resolve(result);
                }

                function onResult(event) {
                    const detail = event.detail;
                    if (detail?.requestId !== requestId || detail.username !== username) return;
                    const userId = String(detail.userId ?? '');
                    const mediaCount =
                        Number.isInteger(detail.mediaCount) && detail.mediaCount >= 0 ? detail.mediaCount : null;
                    finish({
                        userId: /^\d+$/.test(userId) ? userId : '',
                        mediaCount,
                    });
                }

                window.addEventListener('igdProfileInfoResult', onResult);
                window.dispatchEvent(new CustomEvent('igdRequestProfileInfo', { detail: { username, requestId } }));
            });
        }

        async function getProfileInfoFromWebApi(username, signal) {
            try {
                const apiURL = new URL('/api/v1/users/web_profile_info/', IG_BASE_URL);
                apiURL.searchParams.set('username', username);
                const response = await fetchPostWithResolution(apiURL, { ...getFetchOptions(), signal });
                if (!response.ok) return null;
                const json = await response.json();
                const user = json?.data?.user;
                if (!user) return null;
                const rawCount = user.edge_owner_to_timeline_media?.count ?? user.media_count;
                return {
                    userId: /^\d+$/.test(String(user.id ?? user.pk ?? '')) ? String(user.id ?? user.pk) : '',
                    mediaCount: Number.isInteger(rawCount) && rawCount >= 0 ? rawCount : null,
                    isPrivate: Boolean(user.is_private),
                    followedByViewer: Boolean(user.followed_by_viewer),
                };
            } catch (error) {
                if (error?.name === 'AbortError') throw error;
                return null;
            }
        }

        async function fetchProfileFeedPage({ username, userId, maxId, mode, signal }) {
            const path =
                mode === 'userId'
                    ? `/api/v1/feed/user/${encodeURIComponent(userId)}/`
                    : `/api/v1/feed/user/${encodeURIComponent(username)}/username/`;
            const apiURL = new URL(path, IG_BASE_URL);
            apiURL.searchParams.set('count', String(FEED_PAGE_SIZE));
            if (maxId) apiURL.searchParams.set('max_id', maxId);

            const response = await fetchPostWithResolution(apiURL, { ...getFetchOptions(), signal });
            if (response.status === 429) {
                const error = new Error('Rate limited by Instagram (429)');
                error.status = 429;
                throw error;
            }
            if (response.status === 401 || response.status === 403) {
                const error = new Error(`Access denied (${response.status}). Make sure you are logged in.`);
                error.status = response.status;
                throw error;
            }
            if (!response.ok || response.redirected) {
                const error = new Error(`Failed to load profile feed (${response.status || 'redirected'})`);
                error.status = response.status || 0;
                throw error;
            }

            const json = await response.json();
            if (!Array.isArray(json?.items)) {
                throw new Error('Unexpected feed response from Instagram');
            }

            return {
                items: json.items,
                moreAvailable: Boolean(json.more_available),
                nextMaxId: json.next_max_id ? String(json.next_max_id) : '',
            };
        }

        async function waitRateLimitCountdown(seconds, run) {
            for (let remaining = seconds; remaining > 0; remaining--) {
                await waitWhilePaused(run);
                updateState({
                    isRateLimited: true,
                    phase: `Rate limited (429), retrying in ${remaining}s...`,
                });
                await sleep(1000, run.controller.signal);
            }
            updateState({ isRateLimited: false });
        }

        async function fetchPageWithBackoff(params, run) {
            for (let attempt = 0; ; attempt++) {
                await waitWhilePaused(run);
                try {
                    const page = await fetchProfileFeedPage({ ...params, signal: run.controller.signal });
                    if (state.isRateLimited) updateState({ isRateLimited: false });
                    return page;
                } catch (error) {
                    if (error?.name === 'AbortError') throw error;
                    if (error?.status === 429 && attempt < RATE_LIMIT_DELAYS_SEC.length) {
                        await waitRateLimitCountdown(RATE_LIMIT_DELAYS_SEC[attempt], run);
                        continue;
                    }
                    throw error;
                }
            }
        }

        function buildSlideDescriptor(postData, rawSlide, usedBaseNames) {
            const media = extractMediaData(rawSlide);
            const mediaId = getMediaId(media?.id ?? rawSlide?.pk ?? rawSlide?.id);
            const fallbackExt = media?.format || (rawSlide?.media_type && rawSlide.media_type !== 1 ? 'mp4' : 'jpg');

            const itemForNaming = media || {
                id: mediaId || postData.id,
                takenAt: rawSlide?.taken_at ?? postData.date,
                isVideo: rawSlide?.media_type !== undefined && rawSlide.media_type !== 1,
                originalFilename: '',
                width: 0,
                height: 0,
                progressiveWidth: 0,
                progressiveHeight: 0,
                videoBitrate: 0,
                videoCodec: '',
                format: fallbackExt,
            };

            const values = getDownloadFilenameValues(postData, itemForNaming);
            let baseName = clampBaseName(
                downloadFilenamePreferences.formatMedia(DOWNLOAD_FILENAME_SCOPES.POST, values),
            );

            const progressiveItem = {
                ...itemForNaming,
                width: itemForNaming.progressiveWidth || 0,
                height: itemForNaming.progressiveHeight || 0,
                videoBitrate: 0,
                videoCodec: '',
            };
            const fallbackValues = getDownloadFilenameValues(postData, progressiveItem);
            let fallbackBaseName = clampBaseName(
                downloadFilenamePreferences.formatMedia(DOWNLOAD_FILENAME_SCOPES.POST, fallbackValues),
            );

            if (usedBaseNames.has(baseName.toLowerCase()) && mediaId) {
                baseName = clampBaseName(`${baseName.slice(0, Math.max(1, 139 - mediaId.length))}_${mediaId}`);
            }
            usedBaseNames.add(baseName.toLowerCase());

            if (fallbackBaseName !== baseName && usedBaseNames.has(fallbackBaseName.toLowerCase()) && mediaId) {
                fallbackBaseName = clampBaseName(
                    `${fallbackBaseName.slice(0, Math.max(1, 139 - mediaId.length))}_${mediaId}`,
                );
            }
            if (fallbackBaseName !== baseName) {
                usedBaseNames.add(fallbackBaseName.toLowerCase());
            }

            return {
                media,
                mediaId: mediaId || `${postData.id}_${usedBaseNames.size}`,
                baseName,
                fallbackBaseName,
                fallbackExt,
            };
        }

        function preparePostRecord(rawPost, fallbackUsername, usedBaseNames) {
            const code = rawPost.code || '';
            const postId = String(rawPost.pk ?? (code ? convertToPostId(code) : ''));
            const postData = {
                type: DOWNLOAD_FILENAME_SCOPES.POST,
                id: postId,
                code,
                date: rawPost.taken_at,
                title: rawPost.caption?.text?.split('\n')[0] || '',
                user: {
                    username: rawPost.user?.username || fallbackUsername,
                },
                media: [],
            };

            const rawSlides =
                Array.isArray(rawPost.carousel_media) && rawPost.carousel_media.length
                    ? rawPost.carousel_media
                    : [rawPost];
            const slides = rawSlides.map((rawSlide) => buildSlideDescriptor(postData, rawSlide, usedBaseNames));

            return { postData, slides };
        }

        async function enrichPostSlides(postRecord) {
            const { postData, slides } = postRecord;
            const missingAnyMedia = slides.some((slide) => !slide.media);
            const wantsDashUpgrade =
                !videoDownloadPreferences.usesProgressive() &&
                slides.some((slide) => slide.media?.isVideo && !slide.media.dash);

            if (!missingAnyMedia && !wantsDashUpgrade) return;

            try {
                let enrichedMediaList = null;
                if (missingAnyMedia && postData.code) {
                    const enrichedData = await downloadPostPhotos(postData.code);
                    if (enrichedData?.media?.length) enrichedMediaList = enrichedData.media;
                }
                if (!enrichedMediaList && postData.id) {
                    const rawFull = await getPostPhotosFromMediaInfoAPI(postData.id);
                    if (rawFull) {
                        const rawSlides =
                            Array.isArray(rawFull.carousel_media) && rawFull.carousel_media.length
                                ? rawFull.carousel_media
                                : [rawFull];
                        enrichedMediaList = rawSlides.map(extractMediaData).filter(Boolean);
                    }
                }
                if (!enrichedMediaList?.length) return;

                const byId = new Map(
                    enrichedMediaList
                        .map((item) => [getMediaId(item.id), item])
                        .filter(([id]) => Boolean(id)),
                );

                slides.forEach((slide, index) => {
                    const matched =
                        byId.get(slide.mediaId) ||
                        (enrichedMediaList.length === slides.length ? enrichedMediaList[index] : null);
                    if (matched) slide.media = matched;
                });
            } catch (error) {
                console.log(error);
            }
        }

        async function downloadSlideWithRetries(slide, username, folder, run) {
            let rateLimitRetry = 0;
            let generalRetry = 0;

            while (true) {
                await waitWhilePaused(run);
                const requestId = `igd-prof-${Date.now()}-${Math.random().toString(36).slice(2)}`;
                run.activeRequestId = requestId;
                updateState({
                    phase: 'Downloading media...',
                    currentItemLabel: slide.baseName,
                    itemProgress: 0,
                });

                const response = await sendRuntimeMessage({
                    type: 'IGD_PROFILE_DOWNLOAD_ITEM',
                    requestId,
                    username,
                    folder,
                    mediaId: slide.mediaId,
                    url: slide.media.url,
                    dash: slide.media.dash,
                    useProgressive: videoDownloadPreferences.usesProgressive(),
                    allowFallback: videoDownloadPreferences.fallbackEnabled,
                    baseName: slide.baseName,
                    fallbackBaseName: slide.fallbackBaseName,
                    fallbackExt: slide.fallbackExt,
                });

                if (run.activeRequestId === requestId) run.activeRequestId = '';

                if (response?.aborted || run.controller.signal.aborted) {
                    throw createAbortError();
                }

                if (response?.ok) {
                    return response;
                }

                if (response?.status === 429 && rateLimitRetry < 2) {
                    await waitRateLimitCountdown(RATE_LIMIT_DELAYS_SEC[rateLimitRetry], run);
                    rateLimitRetry++;
                    continue;
                }

                if (response?.status !== 401 && response?.status !== 403 && generalRetry < 1) {
                    generalRetry++;
                    await sleep(1500, run.controller.signal);
                    continue;
                }

                throw new Error(response?.error || 'Failed to download media');
            }
        }

        async function start(username) {
            const targetUsername = String(username || getProfileUsername() || '').trim();
            if (!targetUsername) return;
            if (activeRun) {
                updateState({ cardVisible: true });
                return;
            }

            const folder = sanitizeFolderName(targetUsername);
            const run = {
                controller: new AbortController(),
                paused: false,
                resumeResolvers: [],
                activeRequestId: '',
            };
            activeRun = run;

            updateState({
                ...createInitialState(),
                username: targetUsername,
                folder,
                status: 'running',
                phase: 'Initializing...',
                cardVisible: true,
            });

            try {
                const initRes = await sendRuntimeMessage({
                    type: 'IGD_PROFILE_INIT_SESSION',
                    username: targetUsername,
                    folder,
                });
                if (!initRes?.ok) {
                    throw new Error(initRes?.error || 'Failed to initialize download session');
                }
                if (run.controller.signal.aborted) throw createAbortError();

                updateState({ phase: 'Reading profile info...' });
                let profileInfo = await getProfileInfoFromDom(targetUsername);
                let webInfo = null;
                if (!profileInfo.userId || profileInfo.mediaCount === null) {
                    webInfo = await getProfileInfoFromWebApi(targetUsername, run.controller.signal);
                }

                const resolvedUserId = profileInfo.userId || webInfo?.userId || '';
                const resolvedTotalPosts = profileInfo.mediaCount ?? webInfo?.mediaCount ?? null;
                if (resolvedTotalPosts !== null) {
                    updateState({ totalPosts: resolvedTotalPosts });
                }

                if (webInfo?.isPrivate && !webInfo.followedByViewer) {
                    const isOwnAccount =
                        (webInfo.userId &&
                            typeof Cookies !== 'undefined' &&
                            Cookies.get('ds_user_id') === String(webInfo.userId)) ||
                        Boolean(document.querySelector('main header a[href="/accounts/edit/"]'));
                    if (!isOwnAccount) {
                        throw new Error('This account is private and cannot be downloaded unless you follow it.');
                    }
                }

                let mode = 'username';
                let userId = resolvedUserId;
                let maxId = '';
                let pageNumber = 1;
                const seenCursors = new Set();
                const seenPostIds = new Set();
                const usedBaseNames = new Set();

                while (true) {
                    await waitWhilePaused(run);
                    updateState({ phase: `Fetching page ${pageNumber}...`, currentItemLabel: '', itemProgress: 0 });

                    let page;
                    try {
                        page = await fetchPageWithBackoff(
                            { username: targetUsername, userId, maxId, mode },
                            run,
                        );
                    } catch (error) {
                        if (
                            pageNumber === 1 &&
                            mode === 'username' &&
                            error?.name !== 'AbortError' &&
                            error?.status !== 429 &&
                            error?.status !== 401 &&
                            error?.status !== 403
                        ) {
                            if (!userId) {
                                userId = await getUserIdFromSearch(targetUsername);
                            }
                            if (userId) {
                                mode = 'userId';
                                page = await fetchPageWithBackoff(
                                    { username: targetUsername, userId, maxId, mode },
                                    run,
                                );
                            } else {
                                throw error;
                            }
                        } else {
                            throw error;
                        }
                    }

                    const postRecords = [];
                    const dedupCandidates = [];

                    for (const rawPost of page.items) {
                        const dedupPostKey = String(rawPost.pk ?? rawPost.id ?? rawPost.code ?? '');
                        if (!dedupPostKey || seenPostIds.has(dedupPostKey)) continue;
                        seenPostIds.add(dedupPostKey);

                        const record = preparePostRecord(rawPost, targetUsername, usedBaseNames);
                        postRecords.push(record);
                        for (const slide of record.slides) {
                            dedupCandidates.push({
                                mediaId: slide.mediaId,
                                baseName: slide.baseName,
                                fallbackBaseName: slide.fallbackBaseName,
                            });
                        }
                    }

                    let skippedSet = new Set();
                    if (dedupCandidates.length > 0) {
                        const dupRes = await sendRuntimeMessage({
                            type: 'IGD_PROFILE_CHECK_DUPLICATES',
                            username: targetUsername,
                            folder,
                            items: dedupCandidates,
                        });
                        if (dupRes?.ok && Array.isArray(dupRes.skippedIds)) {
                            skippedSet = new Set(dupRes.skippedIds.map(String));
                        }
                    }

                    for (const postRecord of postRecords) {
                        await waitWhilePaused(run);

                        const pendingSlides = [];
                        let skippedInPost = 0;
                        for (const slide of postRecord.slides) {
                            if (skippedSet.has(slide.mediaId)) skippedInPost++;
                            else pendingSlides.push(slide);
                        }

                        if (skippedInPost > 0) {
                            updateState({ skipped: state.skipped + skippedInPost });
                        }

                        if (pendingSlides.length === 0) {
                            updateState({ postsProcessed: state.postsProcessed + 1 });
                            continue;
                        }

                        await enrichPostSlides(postRecord);

                        for (const slide of pendingSlides) {
                            await waitWhilePaused(run);
                            if (!slide.media?.url) {
                                updateState({ failed: state.failed + 1 });
                                continue;
                            }

                            try {
                                const dlRes = await downloadSlideWithRetries(slide, targetUsername, folder, run);
                                if (dlRes.skipped) {
                                    updateState({ skipped: state.skipped + 1 });
                                } else {
                                    updateState({
                                        downloaded: state.downloaded + 1,
                                        itemProgress: 100,
                                    });
                                    await sleep(400 + Math.random() * 500, run.controller.signal);
                                }
                            } catch (error) {
                                if (error?.name === 'AbortError') throw error;
                                console.log(error);
                                updateState({ failed: state.failed + 1 });
                            }
                        }

                        updateState({ postsProcessed: state.postsProcessed + 1 });
                    }

                    if (!page.moreAvailable || !page.nextMaxId || seenCursors.has(page.nextMaxId)) {
                        break;
                    }
                    seenCursors.add(page.nextMaxId);
                    maxId = page.nextMaxId;
                    pageNumber++;

                    updateState({ phase: 'Waiting before next page...', currentItemLabel: '', itemProgress: 0 });
                    await sleep(1200 + Math.random() * 1000, run.controller.signal);
                }

                updateState({
                    status: 'completed',
                    phase: 'Completed',
                    totalPosts: state.postsProcessed,
                    currentItemLabel: '',
                    itemProgress: 100,
                    isRateLimited: false,
                });
            } catch (error) {
                if (error?.name === 'AbortError' || run.controller.signal.aborted) {
                    updateState({
                        status: 'stopped',
                        phase: 'Stopped by user',
                        currentItemLabel: '',
                        isRateLimited: false,
                    });
                } else {
                    updateState({
                        status: 'error',
                        phase: 'Failed',
                        errorMessage: error?.message || 'Unexpected error while downloading profile',
                        currentItemLabel: '',
                        isRateLimited: false,
                    });
                }
            } finally {
                if (activeRun === run) activeRun = null;
            }
        }

        function pause() {
            if (!activeRun || state.status !== 'running') return;
            activeRun.paused = true;
            updateState({ status: 'paused', phase: 'Paused' });
        }

        function resume() {
            if (!activeRun || state.status !== 'paused') return;
            activeRun.paused = false;
            const resolvers = activeRun.resumeResolvers.splice(0);
            updateState({ status: 'running', phase: 'Resuming...' });
            resolvers.forEach((resolve) => resolve());
        }

        function stop() {
            if (!activeRun) return;
            const run = activeRun;
            run.paused = false;
            const resolvers = run.resumeResolvers.splice(0);
            const requestId = run.activeRequestId;
            run.controller.abort();
            resolvers.forEach((resolve) => resolve());
            if (requestId) {
                sendRuntimeMessage({ type: 'IGD_PROFILE_ABORT_ITEM', requestId }).catch(() => {});
            }
            updateState({ phase: 'Stopping...', isRateLimited: false });
        }

        async function clearHistory(username) {
            const target = String(username || state.username || '').trim();
            if (!target) return;
            await sendRuntimeMessage({ type: 'IGD_PROFILE_CLEAR_HISTORY', username: target });
            updateState({ noticeMessage: `Cleared skip history for @${target}` });
        }

        function dismiss() {
            if (activeRun || state.status === 'running' || state.status === 'paused') {
                updateState({ cardVisible: false });
                return;
            }
            state = createInitialState();
            emitState();
        }

        function showCard() {
            if (state.status === 'idle') return;
            updateState({ cardVisible: true });
        }

        function getState() {
            return { ...state };
        }

        function subscribe(listener) {
            listeners.add(listener);
            listener(getState());
            return () => listeners.delete(listener);
        }

        chrome.runtime.onMessage.addListener((message) => {
            if (message?.type !== 'IGD_PROFILE_ITEM_PROGRESS') return;
            if (!activeRun || message.requestId !== activeRun.activeRequestId) return;
            const stageLabel = message.stage || 'Downloading';
            const pct = Math.max(0, Math.min(100, Math.round(Number(message.percent) || 0)));
            updateState({
                phase: `${stageLabel} (${pct}%)`,
                itemProgress: pct,
            });
        });

        return {
            start,
            pause,
            resume,
            stop,
            clearHistory,
            dismiss,
            showCard,
            getState,
            subscribe,
            getProfileUsername,
        };
    })(),
);
