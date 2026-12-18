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
        const GRAPHQL_PAGE_SIZE = 12;

        const listeners = new Set();
        let activeRun = null;

        let state = createInitialState();

        function createInitialState() {
            return {
                username: '',
                folder: '',
                displayPath: '',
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
                warningMessage: '',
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
            const prev = state;
            state = { ...state, ...patch };
            emitState();
            if (activeRun?.sessionId && activeRun.mode === 'fs') {
                const meaningfulChange =
                    state.status !== prev.status ||
                    state.downloaded !== prev.downloaded ||
                    state.skipped !== prev.skipped ||
                    state.failed !== prev.failed ||
                    state.currentItemLabel !== prev.currentItemLabel ||
                    (state.phase !== prev.phase && !/\(\d+%\)$/.test(state.phase));
                if (meaningfulChange) {
                    sendRuntimeMessage({
                        type: 'IGD_PROFILE_SESSION_STATUS',
                        sessionId: activeRun.sessionId,
                        downloaded: state.downloaded,
                        skipped: state.skipped,
                        failed: state.failed,
                        phase: state.phase,
                        currentItemLabel: state.currentItemLabel,
                    }).catch(() => {});
                }
            }
        }

        function syncSettingsFromStorage() {
            try {
                const rawTemplates = localStorage.getItem(DOWNLOAD_FILENAME_TEMPLATE_STORAGE_KEY);
                if (rawTemplates) {
                    const parsed = JSON.parse(rawTemplates);
                    if (parsed && typeof parsed === 'object') {
                        for (const scope of Object.values(DOWNLOAD_FILENAME_SCOPES)) {
                            if (!Array.isArray(parsed[scope])) continue;
                            const current = downloadFilenamePreferences.get(scope);
                            if (JSON.stringify(current) !== JSON.stringify(parsed[scope])) {
                                downloadFilenamePreferences.set(scope, parsed[scope]);
                            }
                        }
                    }
                }
            } catch {}

            try {
                const savedDateFormat = localStorage.getItem(DOWNLOAD_DATE_FORMAT_STORAGE_KEY);
                if (
                    savedDateFormat &&
                    DOWNLOAD_DATE_FORMATS.includes(savedDateFormat) &&
                    savedDateFormat !== downloadFilenamePreferences.dateFormat
                ) {
                    downloadFilenamePreferences.setDateFormat(savedDateFormat);
                }
            } catch {}

            try {
                const savedVideoMode = localStorage.getItem(VIDEO_DOWNLOAD_MODE_STORAGE_KEY);
                if (savedVideoMode && savedVideoMode !== videoDownloadPreferences.mode) {
                    videoDownloadPreferences.setMode(savedVideoMode);
                }
            } catch {}

            try {
                const rawFallback = localStorage.getItem(VIDEO_DOWNLOAD_FALLBACK_STORAGE_KEY);
                if (rawFallback !== null) {
                    const enabled = rawFallback !== 'false';
                    if (enabled !== videoDownloadPreferences.fallbackEnabled) {
                        videoDownloadPreferences.setFallbackEnabled(enabled);
                    }
                }
            } catch {}
        }

        function getProfileUsername(pathname = window.location.pathname) {
            const rawPath = String(pathname || '');
            const parts = rawPath.split('/').filter(Boolean);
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

        function getFbLsd() {
            const inputToken = document.querySelector('input[name="lsd"]')?.value;
            if (inputToken) return inputToken;
            for (const script of document.scripts) {
                const text = script.textContent || '';
                const match = text.match(/"LSD",\[\],\{"token":"([^"]+)"/) || text.match(/"lsd":\s*"([^"]+)"/);
                if (match) return match[1];
            }
            return null;
        }

        function extractTimelineConnectionFromPayloads(payloads) {
            const visited = new Set();
            const stack = [...payloads];
            const items = [];
            const seenIds = new Set();
            let foundConnection = false;
            let moreAvailable = false;
            let nextMaxId = '';

            while (stack.length && visited.size < 10000) {
                const current = stack.pop();
                if (!current || typeof current !== 'object' || visited.has(current)) continue;
                visited.add(current);

                const conn = current.xdt_api__v1__feed__user_timeline_graphql_connection;
                if (conn && typeof conn === 'object') {
                    foundConnection = true;
                    if (Array.isArray(conn.edges)) {
                        for (const edge of conn.edges) {
                            const node = edge?.node;
                            if (!node || typeof node !== 'object') continue;
                            const key = String(node.pk ?? node.id ?? node.code ?? '');
                            if (key && seenIds.has(key)) continue;
                            if (key) seenIds.add(key);
                            items.push(node);
                        }
                    }
                    if (conn.page_info && typeof conn.page_info === 'object') {
                        moreAvailable = Boolean(conn.page_info.has_next_page);
                        if (conn.page_info.end_cursor) nextMaxId = String(conn.page_info.end_cursor);
                    }
                }

                if (Array.isArray(current)) {
                    for (let i = current.length - 1; i >= 0; i--) {
                        if (current[i] && typeof current[i] === 'object') stack.push(current[i]);
                    }
                } else {
                    for (const value of Object.values(current)) {
                        if (value && typeof value === 'object') stack.push(value);
                    }
                }
            }

            return foundConnection ? { items, moreAvailable, nextMaxId } : null;
        }

        function parseInstagramGraphqlResponse(text) {
            const rawText = String(text || '');
            const cleaned = rawText.trim().replace(/^for\s*\(\s*;\s*;\s*\)\s*;?/, '');
            if (!cleaned) throw new Error('Empty GraphQL response from Instagram');
            if (cleaned.startsWith('<')) throw new Error('Unexpected HTML response from Instagram');

            const payloads = [];
            try {
                const single = JSON.parse(cleaned);
                if (single && typeof single === 'object') payloads.push(single);
            } catch {
                for (const line of cleaned.split('\n')) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;
                    try {
                        const parsed = JSON.parse(trimmed);
                        if (parsed && typeof parsed === 'object') payloads.push(parsed);
                    } catch {}
                }
            }

            if (!payloads.length) {
                throw new Error('Invalid GraphQL JSON from Instagram');
            }

            const connection = extractTimelineConnectionFromPayloads(payloads);
            if (connection) return connection;

            let errorMessage = '';
            for (const payload of payloads) {
                const candidate =
                    payload?.errors?.[0]?.message || payload?.message || payload?.errorSummary || payload?.error;
                if (typeof candidate === 'string' && candidate) {
                    errorMessage = candidate;
                    break;
                }
            }
            throw new Error(errorMessage || 'Missing profile timeline in GraphQL response');
        }

        function getProfileInfoFromDom(username) {
            return new Promise((resolve) => {
                const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
                const empty = {
                    userId: '',
                    mediaCount: null,
                    graphqlTemplates: [],
                    initialConnection: null,
                    relayPvFlags: {},
                };
                const timer = setTimeout(() => finish(empty), 600);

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
                    const graphqlTemplates = Array.isArray(detail.graphqlTemplates) ? detail.graphqlTemplates : [];
                    const initialConnection =
                        detail.initialConnection && Array.isArray(detail.initialConnection.items)
                            ? detail.initialConnection
                            : null;
                    const relayPvFlags =
                        detail.relayPvFlags && typeof detail.relayPvFlags === 'object' ? detail.relayPvFlags : {};
                    finish({
                        userId: /^\d+$/.test(userId) ? userId : '',
                        mediaCount,
                        graphqlTemplates,
                        initialConnection,
                        relayPvFlags,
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

        function buildGraphqlVariables({ username, cursor, template, relayPvFlags }) {
            const base =
                template?.variables && typeof template.variables === 'object'
                    ? JSON.parse(JSON.stringify(template.variables))
                    : {};
            for (const [key, value] of Object.entries(relayPvFlags || {})) {
                if (!(key in base)) base[key] = value;
            }
            if (!('__relay_internal__pv__PolarisIsLoggedInrelayprovider' in base)) {
                base.__relay_internal__pv__PolarisIsLoggedInrelayprovider = true;
            }

            base.username = username;
            base.data = {
                ...(base.data && typeof base.data === 'object' ? base.data : {}),
                count: GRAPHQL_PAGE_SIZE,
                include_relationship_info: true,
                latest_besties_reel_media: true,
                latest_reel_media: true,
            };

            if (template?.isPaginationQuery || cursor) {
                base.after = cursor || null;
                base.before = null;
                base.first = GRAPHQL_PAGE_SIZE;
                base.last = null;
            }

            return base;
        }

        async function fetchProfileGraphqlPage({ username, cursor, template, relayPvFlags, signal }) {
            const primaryEndpoint = template?.endpoint === '/api/graphql' ? '/api/graphql' : '/graphql/query';
            const alternateEndpoint = primaryEndpoint === '/graphql/query' ? '/api/graphql' : '/graphql/query';
            const endpoints = [primaryEndpoint, alternateEndpoint];
            const variables = buildGraphqlVariables({ username, cursor, template, relayPvFlags });

            const lsd = getFbLsd();
            const bodyParams = new URLSearchParams({
                fb_dtsg: getFbDtsg() || '',
                fb_api_caller_class: 'RelayModern',
                fb_api_req_friendly_name: template.friendlyName,
                doc_id: template.docId,
                variables: JSON.stringify(variables),
                server_timestamps: 'true',
            });
            if (lsd) bodyParams.set('lsd', lsd);

            for (let index = 0; index < endpoints.length; index++) {
                const endpoint = endpoints[index];
                const apiURL = new URL(endpoint, IG_BASE_URL);
                const fetchOptions = getFetchOptions();
                fetchOptions.method = 'POST';
                fetchOptions.signal = signal;
                fetchOptions.headers['content-type'] = 'application/x-www-form-urlencoded';
                fetchOptions.headers['x-fb-friendly-name'] = template.friendlyName;
                if (lsd) fetchOptions.headers['x-fb-lsd'] = lsd;
                fetchOptions.body = bodyParams.toString();

                const response = await fetchPostWithResolution(apiURL, fetchOptions);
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
                if ((response.status === 404 || response.redirected) && index < endpoints.length - 1) {
                    continue;
                }
                if (!response.ok || response.redirected) {
                    const error = new Error(`Failed to load profile feed (${response.status || 'redirected'})`);
                    error.status = response.status || 0;
                    throw error;
                }

                const text = await response.text();
                return parseInstagramGraphqlResponse(text);
            }

            throw new Error('Failed to load profile feed');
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
                    const page = await fetchProfileGraphqlPage({ ...params, signal: run.controller.signal });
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

        function computeSlideNames(postData, media, rawSlide, mediaId, usedBaseNames, previousSlide = null) {
            if (previousSlide?.baseName) {
                usedBaseNames.delete(previousSlide.baseName.toLowerCase());
            }
            if (previousSlide?.fallbackBaseName) {
                usedBaseNames.delete(previousSlide.fallbackBaseName.toLowerCase());
            }

            const fallbackExt = media?.format || (rawSlide?.media_type && rawSlide.media_type !== 1 ? 'mp4' : 'jpg');

            const itemForNaming = {
                id: mediaId || media?.id || postData.id,
                takenAt: media?.takenAt ?? rawSlide?.taken_at ?? rawSlide?.taken_at_timestamp ?? postData.date,
                isVideo: media?.isVideo ?? (rawSlide?.media_type !== undefined && rawSlide.media_type !== 1),
                originalFilename: media?.originalFilename || '',
                width: media?.width || 0,
                height: media?.height || 0,
                progressiveWidth: media?.progressiveWidth || 0,
                progressiveHeight: media?.progressiveHeight || 0,
                videoBitrate: media?.videoBitrate || 0,
                videoCodec: media?.videoCodec || '',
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

            const dedupSuffix =
                mediaId || (postData.id ? `${postData.id}_${usedBaseNames.size + 1}` : String(usedBaseNames.size + 1));
            if (usedBaseNames.has(baseName.toLowerCase())) {
                baseName = clampBaseName(`${baseName.slice(0, Math.max(1, 139 - dedupSuffix.length))}_${dedupSuffix}`);
            }
            usedBaseNames.add(baseName.toLowerCase());

            if (fallbackBaseName !== baseName && usedBaseNames.has(fallbackBaseName.toLowerCase())) {
                fallbackBaseName = clampBaseName(
                    `${fallbackBaseName.slice(0, Math.max(1, 139 - dedupSuffix.length))}_${dedupSuffix}`,
                );
            }
            if (fallbackBaseName !== baseName) {
                usedBaseNames.add(fallbackBaseName.toLowerCase());
            }

            return { baseName, fallbackBaseName, fallbackExt };
        }

        function buildSlideDescriptor(postData, rawSlide, usedBaseNames) {
            const media = extractMediaData(rawSlide);
            const mediaId = getMediaId(media?.id ?? rawSlide?.pk ?? rawSlide?.id);
            const { baseName, fallbackBaseName, fallbackExt } = computeSlideNames(
                postData,
                media,
                rawSlide,
                mediaId,
                usedBaseNames,
            );

            return {
                media,
                rawSlide,
                mediaId: mediaId || `${postData.id}_${usedBaseNames.size}`,
                baseName,
                fallbackBaseName,
                fallbackExt,
            };
        }

        function buildSlideDescriptorFromNormalized(postData, mediaItem, usedBaseNames) {
            const mediaId = getMediaId(mediaItem?.id);
            const { baseName, fallbackBaseName, fallbackExt } = computeSlideNames(
                postData,
                mediaItem,
                null,
                mediaId,
                usedBaseNames,
            );

            return {
                media: mediaItem,
                rawSlide: null,
                mediaId: mediaId || `${postData.id}_${usedBaseNames.size}`,
                baseName,
                fallbackBaseName,
                fallbackExt,
            };
        }

        function preparePostRecord(rawPost, fallbackUsername, usedBaseNames) {
            const code = rawPost.code || '';
            const postId = getMediaId(rawPost.pk ?? rawPost.id) || (code ? convertToPostId(code) : '');
            const captionText = rawPost.caption?.text ?? rawPost.edge_media_to_caption?.edges?.[0]?.node?.text ?? '';
            const postData = {
                type: DOWNLOAD_FILENAME_SCOPES.POST,
                id: postId,
                code,
                date: rawPost.taken_at ?? rawPost.taken_at_timestamp ?? null,
                title: captionText ? captionText.split('\n')[0] : '',
                user: {
                    username: rawPost.user?.username || fallbackUsername,
                },
                media: [],
            };

            const rawSlides =
                Array.isArray(rawPost.carousel_media) && rawPost.carousel_media.length
                    ? rawPost.carousel_media
                    : [rawPost];
            const carouselCount = Number(rawPost.carousel_media_count || 0);
            const incompleteCarousel =
                carouselCount > 1 &&
                (!Array.isArray(rawPost.carousel_media) || rawPost.carousel_media.length < carouselCount);
            const slides = rawSlides.map((rawSlide) => buildSlideDescriptor(postData, rawSlide, usedBaseNames));

            return { postData, slides, incompleteCarousel };
        }

        async function fetchFullPostData(postData) {
            if (postData.code) {
                const enrichedData = await downloadPostPhotos(postData.code);
                if (enrichedData?.media?.length) return enrichedData;
            }
            if (postData.id) {
                const rawFull = await getPostPhotosFromMediaInfoAPI(postData.id);
                if (rawFull) {
                    const rawSlides =
                        Array.isArray(rawFull.carousel_media) && rawFull.carousel_media.length
                            ? rawFull.carousel_media
                            : [rawFull];
                    return {
                        date: rawFull.taken_at ?? null,
                        title: rawFull.caption?.text?.split('\n')[0] || '',
                        user: {
                            username: rawFull.user?.username || '',
                        },
                        media: rawSlides.map(extractMediaData).filter(Boolean),
                    };
                }
            }
            return null;
        }

        async function enrichPostRecord(postRecord, usedBaseNames) {
            const { postData, slides, incompleteCarousel } = postRecord;
            const templateTokens = downloadFilenamePreferences.get(DOWNLOAD_FILENAME_SCOPES.POST);
            const missingAnyMedia = slides.some((slide) => !slide.media);
            const wantsDashUpgrade =
                !videoDownloadPreferences.usesProgressive() &&
                slides.some((slide) => slide.media?.isVideo && !slide.media.dash);
            const needsDate =
                templateTokens.includes('date') &&
                !postData.date &&
                slides.some((slide) => !slide.media?.takenAt && !slide.rawSlide?.taken_at);

            if (!incompleteCarousel && !missingAnyMedia && !wantsDashUpgrade && !needsDate) {
                return { addedSlides: [], renamedSlides: [] };
            }

            try {
                const enrichedPost = await fetchFullPostData(postData);
                const enrichedMediaList = enrichedPost?.media;
                if (!enrichedMediaList?.length) return { addedSlides: [], renamedSlides: [] };

                if (!postData.date && enrichedPost.date) postData.date = enrichedPost.date;
                if (!postData.title && enrichedPost.title) postData.title = enrichedPost.title;
                if (!postData.user.username && enrichedPost.user?.username) {
                    postData.user.username = enrichedPost.user.username;
                }

                const byId = new Map();
                for (const item of enrichedMediaList) {
                    const itemId = getMediaId(item.id);
                    if (itemId) byId.set(itemId, item);
                }

                const existingIds = new Set();
                const renamedSlides = [];
                slides.forEach((slide, index) => {
                    existingIds.add(slide.mediaId);
                    const matched =
                        byId.get(slide.mediaId) ||
                        (enrichedMediaList.length === slides.length ? enrichedMediaList[index] : null);
                    if (matched) slide.media = matched;

                    const prevBaseName = slide.baseName;
                    const prevFallbackBaseName = slide.fallbackBaseName;
                    const updatedNames = computeSlideNames(
                        postData,
                        slide.media,
                        slide.rawSlide,
                        slide.mediaId,
                        usedBaseNames,
                        slide,
                    );
                    slide.baseName = updatedNames.baseName;
                    slide.fallbackBaseName = updatedNames.fallbackBaseName;
                    slide.fallbackExt = updatedNames.fallbackExt;
                    if (slide.baseName !== prevBaseName || slide.fallbackBaseName !== prevFallbackBaseName) {
                        renamedSlides.push(slide);
                    }
                });

                const addedSlides = [];
                if (incompleteCarousel) {
                    for (const item of enrichedMediaList) {
                        const itemId = getMediaId(item.id);
                        if (itemId && existingIds.has(itemId)) continue;
                        if (itemId) existingIds.add(itemId);
                        const descriptor = buildSlideDescriptorFromNormalized(postData, item, usedBaseNames);
                        slides.push(descriptor);
                        addedSlides.push(descriptor);
                    }
                    postRecord.incompleteCarousel = false;
                }
                return { addedSlides, renamedSlides };
            } catch (error) {
                console.log(error);
                return { addedSlides: [], renamedSlides: [] };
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
                    sessionId: run.sessionId,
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

                if (response?.permissionLost) {
                    const error = new Error(response.error || 'Folder write permission was lost.');
                    error.permissionLost = true;
                    throw error;
                }

                if (response?.ok) {
                    if (response.filenameOverridden && !state.warningMessage) {
                        updateState({
                            warningMessage:
                                'Another extension or browser setting overrode the Chrome Downloads path/name. Click "Change folder" and pick a Local Folder instead.',
                        });
                    }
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

        async function checkDuplicatesForItems(targetUsername, folder, slides, run) {
            if (!slides.length) return new Set();
            const items = slides.map((slide) => ({
                mediaId: slide.mediaId,
                baseName: slide.baseName,
                fallbackBaseName: slide.fallbackBaseName,
            }));
            const dupRes = await sendRuntimeMessage({
                type: 'IGD_PROFILE_CHECK_DUPLICATES',
                sessionId: run?.sessionId || '',
                username: targetUsername,
                folder,
                items,
            });
            if (dupRes?.permissionLost) {
                const error = new Error(dupRes.error || 'Folder write permission was lost.');
                error.permissionLost = true;
                throw error;
            }
            if (dupRes?.ok && Array.isArray(dupRes.skippedIds)) {
                return new Set(dupRes.skippedIds.map(String));
            }
            return new Set();
        }

        async function processPostRecords({
            rawItems,
            targetUsername,
            folder,
            run,
            usedBaseNames,
            seenPostIds,
            seenShortcodes,
        }) {
            const postRecords = [];
            const dedupCandidates = [];

            for (const rawPost of rawItems) {
                const dedupPostKey = String(rawPost.pk ?? rawPost.id ?? rawPost.code ?? '');
                if (!dedupPostKey || seenPostIds.has(dedupPostKey)) continue;
                seenPostIds.add(dedupPostKey);
                if (rawPost.code) seenShortcodes.add(rawPost.code);

                const record = preparePostRecord(rawPost, targetUsername, usedBaseNames);
                postRecords.push(record);
                for (const slide of record.slides) {
                    dedupCandidates.push(slide);
                }
            }

            if (!postRecords.length) return 0;

            const skippedSet = await checkDuplicatesForItems(targetUsername, folder, dedupCandidates, run);

            for (const postRecord of postRecords) {
                await waitWhilePaused(run);

                if (postRecord.incompleteCarousel) {
                    const { addedSlides, renamedSlides } = await enrichPostRecord(postRecord, usedBaseNames);
                    const toCheck = [...addedSlides, ...renamedSlides];
                    if (toCheck.length) {
                        const extraSkipped = await checkDuplicatesForItems(targetUsername, folder, toCheck, run);
                        for (const id of extraSkipped) skippedSet.add(id);
                    }
                }

                let pendingSlides = [];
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

                const { renamedSlides } = await enrichPostRecord(postRecord, usedBaseNames);
                if (renamedSlides.length) {
                    const renamedSkipped = await checkDuplicatesForItems(targetUsername, folder, renamedSlides, run);
                    if (renamedSkipped.size) {
                        const newlySkipped = pendingSlides.filter((slide) => renamedSkipped.has(slide.mediaId));
                        if (newlySkipped.length) {
                            updateState({ skipped: state.skipped + newlySkipped.length });
                            pendingSlides = pendingSlides.filter((slide) => !renamedSkipped.has(slide.mediaId));
                        }
                    }
                }

                if (pendingSlides.length === 0) {
                    updateState({ postsProcessed: state.postsProcessed + 1 });
                    continue;
                }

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
                        if (error?.name === 'AbortError' || error?.permissionLost) throw error;
                        console.log(error);
                        updateState({ failed: state.failed + 1 });
                    }
                }

                updateState({ postsProcessed: state.postsProcessed + 1 });
            }

            return postRecords.length;
        }

        function mergeTemplates(existing, incoming) {
            const byKey = new Map();
            const sourceRank = { network: 2, require: 1, fiber: 0 };

            for (const tpl of [...existing, ...(incoming || [])]) {
                if (!tpl?.docId) continue;
                const key = `${tpl.endpoint || '/graphql/query'}|${tpl.docId}`;
                const prev = byKey.get(key);
                if (!prev || (sourceRank[tpl.source] ?? 0) > (sourceRank[prev.source] ?? 0)) {
                    byKey.set(key, tpl);
                }
            }

            const priority = (tpl) => {
                if (tpl.source === 'network' && tpl.isPaginationQuery) return 0;
                if (tpl.isPaginationQuery) return 1;
                if (tpl.source === 'network' && !tpl.isPaginationQuery) return 2;
                return 3;
            };

            return [...byKey.values()].sort((a, b) => priority(a) - priority(b));
        }

        function collectVisibleProfileShortcodes(targetUsername) {
            const expectedLower = targetUsername.toLowerCase();
            const shortcodes = [];
            const found = new Set();

            for (const link of document.querySelectorAll('main a[href]')) {
                if (link.closest('header') || link.closest('[role="dialog"]')) continue;
                let pathname = '';
                try {
                    pathname = new URL(link.href, IG_BASE_URL).pathname;
                } catch {
                    continue;
                }
                const match = pathname.match(/^(?:\/([A-Za-z0-9._]+))?\/(p|reel|reels|tv)\/([A-Za-z0-9_-]+)\/?$/);
                if (!match) continue;
                if (match[1] && match[1].toLowerCase() !== expectedLower) continue;
                const shortcode = match[3];
                if (!found.has(shortcode)) {
                    found.add(shortcode);
                    shortcodes.push(shortcode);
                }
            }
            return shortcodes;
        }

        async function runDomScrollFallbackRound({
            targetUsername,
            folder,
            run,
            usedBaseNames,
            seenPostIds,
            seenShortcodes,
            stagnantRounds,
        }) {
            const currentPathUser = getProfileUsername(window.location.pathname);
            if (currentPathUser.toLowerCase() !== targetUsername.toLowerCase()) {
                return { done: true, progressed: false, stagnantRounds };
            }

            const visibleShortcodes = collectVisibleProfileShortcodes(targetUsername);
            const newShortcodes = visibleShortcodes.filter((code) => !seenShortcodes.has(code));

            let downloadedOrChecked = 0;
            for (const shortcode of newShortcodes) {
                await waitWhilePaused(run);
                seenShortcodes.add(shortcode);
                updateState({
                    phase: 'Scanning profile grid...',
                    currentItemLabel: shortcode,
                    itemProgress: 0,
                });

                try {
                    const postData = await downloadPostPhotos(shortcode);
                    if (!postData?.media?.length) {
                        updateState({
                            failed: state.failed + 1,
                            postsProcessed: state.postsProcessed + 1,
                        });
                        continue;
                    }

                    if (postData.id) seenPostIds.add(String(postData.id));
                    const slides = postData.media.map((item) =>
                        buildSlideDescriptorFromNormalized(postData, item, usedBaseNames),
                    );
                    const skippedSet = await checkDuplicatesForItems(targetUsername, folder, slides, run);

                    for (const slide of slides) {
                        await waitWhilePaused(run);
                        if (skippedSet.has(slide.mediaId)) {
                            updateState({ skipped: state.skipped + 1 });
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
                            if (error?.name === 'AbortError' || error?.permissionLost) throw error;
                            console.log(error);
                            updateState({ failed: state.failed + 1 });
                        }
                    }

                    updateState({ postsProcessed: state.postsProcessed + 1 });
                    downloadedOrChecked++;
                    if (state.totalPosts !== null && state.postsProcessed >= state.totalPosts) {
                        return { done: true, progressed: true, stagnantRounds: 0 };
                    }
                    await sleep(500 + Math.random() * 500, run.controller.signal);
                } catch (error) {
                    if (error?.name === 'AbortError' || error?.permissionLost) throw error;
                    console.log(error);
                    updateState({
                        failed: state.failed + 1,
                        postsProcessed: state.postsProcessed + 1,
                    });
                }
            }

            if (state.totalPosts !== null && state.postsProcessed >= state.totalPosts) {
                return { done: true, progressed: downloadedOrChecked > 0, stagnantRounds: 0 };
            }

            const prevHeight = document.documentElement.scrollHeight;
            const prevCount = seenShortcodes.size;
            updateState({ phase: 'Scrolling profile for more posts...', currentItemLabel: '', itemProgress: 0 });

            if (stagnantRounds >= 1) {
                window.scrollBy(0, -400);
                await sleep(300, run.controller.signal);
            }
            window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
            await sleep(1800, run.controller.signal);

            const afterShortcodes = collectVisibleProfileShortcodes(targetUsername).filter(
                (code) => !seenShortcodes.has(code),
            );
            const grew =
                downloadedOrChecked > 0 ||
                afterShortcodes.length > 0 ||
                seenShortcodes.size > prevCount ||
                document.documentElement.scrollHeight > prevHeight;

            return {
                done: false,
                progressed: grew,
                stagnantRounds: grew ? 0 : stagnantRounds + 1,
            };
        }

        async function start(username) {
            const targetUsername = String(username || getProfileUsername() || '').trim();
            if (!targetUsername) return;
            if (activeRun) {
                updateState({ cardVisible: true });
                return;
            }

            syncSettingsFromStorage();

            const folder = sanitizeFolderName(targetUsername);
            const run = {
                sessionId: `igd-sess-${Date.now()}-${Math.random().toString(36).slice(2)}`,
                mode: '',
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
                displayPath: `${folder}/`,
                status: 'running',
                phase: 'Choosing save folder...',
                cardVisible: true,
            });

            try {
                const initRes = await sendRuntimeMessage({
                    type: 'IGD_PROFILE_INIT_SESSION',
                    sessionId: run.sessionId,
                    username: targetUsername,
                    folder,
                });
                if (initRes?.canceled) {
                    state = createInitialState();
                    emitState();
                    return;
                }
                if (!initRes?.ok) {
                    throw new Error(initRes?.error || 'Failed to initialize download session');
                }
                if (run.controller.signal.aborted) throw createAbortError();

                run.mode = initRes.mode || '';
                updateState({
                    displayPath: initRes.displayPath || `${folder}/`,
                    phase: 'Reading profile info...',
                });
                let profileInfo = await getProfileInfoFromDom(targetUsername);
                let webInfo = null;
                if (!profileInfo.userId || profileInfo.mediaCount === null) {
                    webInfo = await getProfileInfoFromWebApi(targetUsername, run.controller.signal);
                }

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

                let candidateTemplates = mergeTemplates([], profileInfo.graphqlTemplates);
                let relayPvFlags = { ...(profileInfo.relayPvFlags || {}) };
                const failedTemplateKeys = new Set();
                const seenCursors = new Set();
                const seenPostIds = new Set();
                const seenShortcodes = new Set();
                const usedBaseNames = new Set();

                let cursor = '';
                let hasMore = true;
                let pageNumber = 1;

                if (profileInfo.initialConnection?.items?.length) {
                    updateState({ phase: 'Processing initial profile posts...' });
                    await processPostRecords({
                        rawItems: profileInfo.initialConnection.items,
                        targetUsername,
                        folder,
                        run,
                        usedBaseNames,
                        seenPostIds,
                        seenShortcodes,
                    });
                    hasMore = Boolean(profileInfo.initialConnection.hasNextPage);
                    cursor = profileInfo.initialConnection.endCursor || '';
                    if (cursor) seenCursors.add(cursor);
                    pageNumber = 2;
                }

                if (state.totalPosts !== null && state.postsProcessed >= state.totalPosts) {
                    hasMore = false;
                }

                let stagnantRounds = 0;

                while (hasMore) {
                    await waitWhilePaused(run);

                    const latestInfo = await getProfileInfoFromDom(targetUsername);
                    candidateTemplates = mergeTemplates(candidateTemplates, latestInfo.graphqlTemplates);
                    relayPvFlags = { ...relayPvFlags, ...(latestInfo.relayPvFlags || {}) };

                    const nextTemplate = candidateTemplates.find((tpl) => {
                        const key = `${tpl.endpoint || '/graphql/query'}|${tpl.docId}`;
                        if (failedTemplateKeys.has(key)) return false;
                        if (cursor && !tpl.isPaginationQuery) return false;
                        return true;
                    });

                    if (nextTemplate) {
                        const tplKey = `${nextTemplate.endpoint || '/graphql/query'}|${nextTemplate.docId}`;
                        updateState({
                            phase: `Fetching page ${pageNumber}...`,
                            currentItemLabel: '',
                            itemProgress: 0,
                        });
                        try {
                            const page = await fetchPageWithBackoff(
                                {
                                    username: targetUsername,
                                    cursor,
                                    template: nextTemplate,
                                    relayPvFlags,
                                },
                                run,
                            );

                            const addedCount = await processPostRecords({
                                rawItems: page.items,
                                targetUsername,
                                folder,
                                run,
                                usedBaseNames,
                                seenPostIds,
                                seenShortcodes,
                            });

                            if (cursor && addedCount === 0 && page.nextMaxId && seenCursors.has(page.nextMaxId)) {
                                failedTemplateKeys.add(tplKey);
                                continue;
                            }

                            if (!page.moreAvailable || !page.nextMaxId || seenCursors.has(page.nextMaxId)) {
                                hasMore = false;
                                break;
                            }
                            if (state.totalPosts !== null && state.postsProcessed >= state.totalPosts) {
                                hasMore = false;
                                break;
                            }

                            seenCursors.add(page.nextMaxId);
                            cursor = page.nextMaxId;
                            pageNumber++;
                            stagnantRounds = 0;

                            updateState({
                                phase: 'Waiting before next page...',
                                currentItemLabel: '',
                                itemProgress: 0,
                            });
                            await sleep(1200 + Math.random() * 1000, run.controller.signal);
                            continue;
                        } catch (error) {
                            if (error?.name === 'AbortError' || error?.permissionLost) throw error;
                            if (error?.status === 401 || error?.status === 403) throw error;
                            console.log(error);
                            failedTemplateKeys.add(tplKey);
                            continue;
                        }
                    }

                    // Tier 2: DOM grid scroll fallback when no working GraphQL pagination template is available
                    const fallbackResult = await runDomScrollFallbackRound({
                        targetUsername,
                        folder,
                        run,
                        usedBaseNames,
                        seenPostIds,
                        seenShortcodes,
                        stagnantRounds,
                    });
                    stagnantRounds = fallbackResult.stagnantRounds;
                    if (fallbackResult.done || stagnantRounds >= 3) {
                        hasMore = false;
                    }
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
                sendRuntimeMessage({ type: 'IGD_PROFILE_END_SESSION', sessionId: run.sessionId }).catch(() => {});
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
                sendRuntimeMessage({
                    type: 'IGD_PROFILE_ABORT_ITEM',
                    sessionId: run.sessionId,
                    requestId,
                }).catch(() => {});
            }
            if (!run.mode) {
                sendRuntimeMessage({ type: 'IGD_PROFILE_END_SESSION', sessionId: run.sessionId }).catch(() => {});
            }
            updateState({ phase: 'Stopping...', isRateLimited: false });
        }

        function openFolderPicker() {
            sendRuntimeMessage({ type: 'IGD_PROFILE_OPEN_FOLDER_PICKER' }).catch(() => {});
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
            openFolderPicker,
            dismiss,
            showCard,
            getState,
            subscribe,
            getProfileUsername,
        };
    })(),
);
