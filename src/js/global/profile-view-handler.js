// Read profile metadata and passively observe Relay GraphQL profile feed requests in MAIN world.
(() => {
    const INITIAL_CONNECTION_TTL_MS = 10 * 60 * 1000;
    const capturedTemplates = new Map();
    const capturedInitialConnections = new Map();
    const capturedRelayPvFlags = {};
    const xhrMetadata = new WeakMap();

    function isGraphqlEndpoint(urlStr) {
        try {
            const url = new URL(urlStr, location.origin);
            const path = url.pathname.replace(/\/+$/, '');
            return url.origin === location.origin && (path === '/graphql/query' || path === '/api/graphql');
        } catch {
            return false;
        }
    }

    function normalizeEndpoint(urlStr) {
        const path = new URL(urlStr, location.origin).pathname.replace(/\/+$/, '');
        return path === '/api/graphql' ? '/api/graphql' : '/graphql/query';
    }

    function parseFormParams(rawText) {
        const params = {};
        if (!rawText) return params;
        const searchParams = new URLSearchParams(rawText);
        for (const [key, value] of searchParams.entries()) {
            params[key] = value;
        }
        return params;
    }

    async function extractBodyParams(body, requestClone) {
        try {
            if (typeof body === 'string') return parseFormParams(body);
            if (body instanceof URLSearchParams) return parseFormParams(body.toString());
            if (typeof FormData !== 'undefined' && body instanceof FormData) {
                const params = {};
                for (const [key, value] of body.entries()) {
                    if (typeof value === 'string') params[key] = value;
                }
                return params;
            }
            if (requestClone) {
                const text = await requestClone.clone().text();
                return parseFormParams(text);
            }
        } catch {}
        return {};
    }

    function extractSyncBodyParams(body) {
        try {
            if (typeof body === 'string') return parseFormParams(body);
            if (body instanceof URLSearchParams) return parseFormParams(body.toString());
            if (typeof FormData !== 'undefined' && body instanceof FormData) {
                const params = {};
                for (const [key, value] of body.entries()) {
                    if (typeof value === 'string') params[key] = value;
                }
                return params;
            }
        } catch {}
        return {};
    }

    function parseInstagramGraphqlPayloads(text) {
        if (typeof text !== 'string' || !text.trim()) return [];
        const cleaned = text.trim().replace(/^for\s*\(\s*;\s*;\s*\)\s*;?/, '');
        try {
            const parsed = JSON.parse(cleaned);
            return parsed && typeof parsed === 'object' ? [parsed] : [];
        } catch {}

        const payloads = [];
        for (const line of cleaned.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed && typeof parsed === 'object') payloads.push(parsed);
            } catch {}
        }
        return payloads;
    }

    function sanitizeCarouselSlide(slide) {
        if (!slide || typeof slide !== 'object') return null;
        return {
            pk: slide.pk ?? null,
            id: slide.id ?? null,
            code: slide.code ?? null,
            taken_at: slide.taken_at ?? null,
            media_type: slide.media_type ?? null,
            image_versions2: Array.isArray(slide.image_versions2?.candidates)
                ? {
                      candidates: slide.image_versions2.candidates
                          .filter((c) => c && typeof c.url === 'string')
                          .map((c) => ({ url: c.url, width: c.width ?? 0, height: c.height ?? 0 })),
                  }
                : null,
            video_versions: Array.isArray(slide.video_versions)
                ? slide.video_versions
                      .filter((v) => v && typeof v.url === 'string')
                      .map((v) => ({
                          url: v.url,
                          width: v.width ?? 0,
                          height: v.height ?? 0,
                          type: v.type ?? null,
                      }))
                : null,
            video_dash_manifest: typeof slide.video_dash_manifest === 'string' ? slide.video_dash_manifest : null,
            has_audio: typeof slide.has_audio === 'boolean' ? slide.has_audio : undefined,
        };
    }

    function sanitizeMediaNode(node) {
        const base = sanitizeCarouselSlide(node);
        if (!base) return null;
        return {
            ...base,
            carousel_media_count: node.carousel_media_count ?? null,
            carousel_media: Array.isArray(node.carousel_media)
                ? node.carousel_media.map(sanitizeCarouselSlide).filter(Boolean)
                : null,
            caption: node.caption && typeof node.caption.text === 'string' ? { text: node.caption.text } : null,
            user:
                node.user && typeof node.user === 'object'
                    ? {
                          username: node.user.username || '',
                          pk: node.user.pk ?? null,
                          id: node.user.id ?? null,
                      }
                    : null,
        };
    }

    function extractTimelineConnectionFromObjects(objects) {
        if (!Array.isArray(objects) || !objects.length) return null;
        const visited = new Set();
        const stack = [...objects];
        const items = [];
        const seenIds = new Set();
        let foundConnection = false;
        let hasNextPage = false;
        let endCursor = '';

        while (stack.length && visited.size < 10000) {
            const current = stack.pop();
            if (!current || typeof current !== 'object' || visited.has(current) || current.nodeType) continue;
            visited.add(current);

            const conn = current.xdt_api__v1__feed__user_timeline_graphql_connection;
            if (conn && typeof conn === 'object') {
                foundConnection = true;
                if (Array.isArray(conn.edges)) {
                    for (const edge of conn.edges) {
                        const rawNode = edge?.node;
                        if (!rawNode || typeof rawNode !== 'object') continue;
                        const sanitized = sanitizeMediaNode(rawNode);
                        if (!sanitized) continue;
                        const dedupKey = String(sanitized.pk ?? sanitized.id ?? sanitized.code ?? '');
                        if (dedupKey && seenIds.has(dedupKey)) continue;
                        if (dedupKey) seenIds.add(dedupKey);
                        items.push(sanitized);
                    }
                }
                if (conn.page_info && typeof conn.page_info === 'object') {
                    hasNextPage = Boolean(conn.page_info.has_next_page);
                    if (conn.page_info.end_cursor) endCursor = String(conn.page_info.end_cursor);
                }
            }

            if (Array.isArray(current)) {
                for (let i = current.length - 1; i >= 0; i--) {
                    if (current[i] && typeof current[i] === 'object') stack.push(current[i]);
                }
            } else {
                for (const key of Object.keys(current)) {
                    const value = current[key];
                    if (value && typeof value === 'object') stack.push(value);
                }
            }
        }

        if (!foundConnection) return null;
        return { items, hasNextPage, endCursor };
    }

    function collectRelayFlagsFromObject(obj, target) {
        if (!obj || typeof obj !== 'object') return;
        for (const [key, value] of Object.entries(obj)) {
            if (key.startsWith('__relay_internal__pv__') && typeof value === 'boolean') {
                target[key] = value;
            }
        }
    }

    function sanitizeJsonValue(value) {
        if (value == null) return null;
        try {
            return JSON.parse(JSON.stringify(value));
        } catch {
            return null;
        }
    }

    function handleCapturedGraphql(endpoint, params, responseText) {
        const docId = String(params?.doc_id || '').trim();
        const friendlyName = String(params?.fb_api_req_friendly_name || '').trim();
        let variables = null;
        if (typeof params?.variables === 'string') {
            try {
                variables = JSON.parse(params.variables);
            } catch {}
        }

        const payloads = parseInstagramGraphqlPayloads(responseText);
        const connection = extractTimelineConnectionFromObjects(payloads);
        const isProfilePostsQuery = /PolarisProfilePosts/i.test(friendlyName) || Boolean(connection);
        if (!isProfilePostsQuery) return;

        collectRelayFlagsFromObject(variables, capturedRelayPvFlags);

        const isPaginationQuery =
            /connection/i.test(friendlyName) ||
            Boolean(variables && Object.prototype.hasOwnProperty.call(variables, 'after'));

        if (/^\d+$/.test(docId)) {
            const key = `${endpoint}|${docId}`;
            capturedTemplates.set(key, {
                endpoint,
                docId,
                friendlyName:
                    friendlyName ||
                    (isPaginationQuery ? 'PolarisProfilePostsTabContentQuery_connection' : 'PolarisProfilePostsQuery'),
                variables: sanitizeJsonValue(variables),
                isPaginationQuery,
                source: 'network',
                updatedAt: Date.now(),
            });
        }

        const owner = String(variables?.username || connection?.items?.[0]?.user?.username || '').toLowerCase();
        if (connection?.items?.length && !variables?.after && owner) {
            capturedInitialConnections.set(owner, {
                items: connection.items,
                hasNextPage: connection.hasNextPage,
                endCursor: connection.endCursor,
                updatedAt: Date.now(),
            });
        }

        window.dispatchEvent(
            new CustomEvent('igdProfileGraphqlCaptured', {
                detail: { username: owner, docId, friendlyName, isPaginationQuery },
            }),
        );
    }

    function installPassiveNetworkHooks() {
        try {
            const origFetch = window.fetch;
            if (typeof origFetch === 'function') {
                window.fetch = function (input, init) {
                    let reqMeta = null;
                    try {
                        const urlStr = typeof input === 'string' ? input : input?.url || '';
                        const method = String(init?.method || input?.method || 'GET').toUpperCase();
                        if (method === 'POST' && isGraphqlEndpoint(urlStr)) {
                            reqMeta = {
                                endpoint: normalizeEndpoint(urlStr),
                                bodyPromise: extractBodyParams(init?.body, input instanceof Request ? input : null),
                            };
                        }
                    } catch {}

                    const promise = origFetch.apply(this, arguments);
                    if (reqMeta) {
                        promise
                            .then((response) => {
                                try {
                                    if (!response || typeof response.clone !== 'function') return;
                                    Promise.all([reqMeta.bodyPromise, response.clone().text()])
                                        .then(([params, text]) => {
                                            handleCapturedGraphql(reqMeta.endpoint, params, text);
                                        })
                                        .catch(() => {});
                                } catch {}
                            })
                            .catch(() => {});
                    }
                    return promise;
                };
            }
        } catch {}

        try {
            const origOpen = XMLHttpRequest.prototype.open;
            const origSend = XMLHttpRequest.prototype.send;
            if (typeof origOpen === 'function' && typeof origSend === 'function') {
                XMLHttpRequest.prototype.open = function (method, url) {
                    try {
                        xhrMetadata.set(this, {
                            method: String(method || 'GET').toUpperCase(),
                            url: String(url || ''),
                        });
                    } catch {}
                    return origOpen.apply(this, arguments);
                };

                XMLHttpRequest.prototype.send = function (body) {
                    try {
                        const meta = xhrMetadata.get(this);
                        if (meta?.method === 'POST' && isGraphqlEndpoint(meta.url)) {
                            const endpoint = normalizeEndpoint(meta.url);
                            const params = extractSyncBodyParams(body);
                            this.addEventListener(
                                'load',
                                () => {
                                    try {
                                        if (this.responseType === '' || this.responseType === 'text') {
                                            handleCapturedGraphql(endpoint, params, this.responseText);
                                        }
                                    } catch {}
                                },
                                { once: true },
                            );
                        }
                    } catch {}
                    return origSend.apply(this, arguments);
                };
            }
        } catch {}
    }

    installPassiveNetworkHooks();

    function discoverRelayModules(relayPvFlags) {
        if (typeof window.require !== 'function') return [];
        const candidates = [
            {
                name: 'PolarisProfilePostsTabContentQuery_connection.graphql',
                friendlyName: 'PolarisProfilePostsTabContentQuery_connection',
                isPaginationQuery: true,
            },
            {
                name: 'PolarisProfilePostsTabContentQuery_connection_instagramRelayOperation',
                friendlyName: 'PolarisProfilePostsTabContentQuery_connection',
                isPaginationQuery: true,
            },
            {
                name: 'PolarisProfilePostsQuery.graphql',
                friendlyName: 'PolarisProfilePostsQuery',
                isPaginationQuery: false,
            },
            {
                name: 'PolarisProfilePostsQuery_instagramRelayOperation',
                friendlyName: 'PolarisProfilePostsQuery',
                isPaginationQuery: false,
            },
            {
                name: 'PolarisProfilePostsDirectQuery.graphql',
                friendlyName: 'PolarisProfilePostsDirectQuery',
                isPaginationQuery: false,
            },
            {
                name: 'PolarisProfilePostsDirectQuery_instagramRelayOperation',
                friendlyName: 'PolarisProfilePostsDirectQuery',
                isPaginationQuery: false,
            },
        ];

        const found = [];
        for (const candidate of candidates) {
            try {
                const mod = window.require(candidate.name);
                const artifact = mod?.default ?? mod;
                if (typeof artifact === 'string' && /^\d+$/.test(artifact)) {
                    found.push({
                        endpoint: '/graphql/query',
                        docId: artifact,
                        friendlyName: candidate.friendlyName,
                        variables: null,
                        isPaginationQuery: candidate.isPaginationQuery,
                        source: 'require',
                    });
                    continue;
                }
                if (artifact && typeof artifact === 'object') {
                    const docId = String(artifact.params?.id ?? artifact.id ?? '').trim();
                    if (/^\d+$/.test(docId)) {
                        const friendlyName = String(artifact.params?.name ?? candidate.friendlyName).trim();
                        const argDefs = artifact.operation?.argumentDefinitions;
                        if (Array.isArray(argDefs)) {
                            for (const arg of argDefs) {
                                if (
                                    typeof arg?.name === 'string' &&
                                    arg.name.startsWith('__relay_internal__pv__') &&
                                    !(arg.name in relayPvFlags)
                                ) {
                                    relayPvFlags[arg.name] = arg.name.includes('IsLoggedIn');
                                }
                            }
                        }
                        found.push({
                            endpoint: '/graphql/query',
                            docId,
                            friendlyName,
                            variables: null,
                            isPaginationQuery: /connection/i.test(friendlyName) || candidate.isPaginationQuery,
                            source: 'require',
                        });
                    }
                }
            } catch {}
        }
        return found;
    }

    function mergeTemplates(list) {
        const deduped = new Map();
        const sourceRank = { network: 2, require: 1, fiber: 0 };

        for (const tpl of list) {
            if (!tpl || !/^\d+$/.test(String(tpl.docId || ''))) continue;
            const key = `${tpl.endpoint || '/graphql/query'}|${tpl.docId}`;
            const existing = deduped.get(key);
            if (!existing || (sourceRank[tpl.source] ?? 0) > (sourceRank[existing.source] ?? 0)) {
                deduped.set(key, tpl);
            }
        }

        const priority = (tpl) => {
            if (tpl.source === 'network' && tpl.isPaginationQuery) return 0;
            if (tpl.isPaginationQuery) return 1;
            if (tpl.source === 'network' && !tpl.isPaginationQuery) return 2;
            return 3;
        };

        return [...deduped.values()].sort((a, b) => priority(a) - priority(b));
    }

    function findProfileInfo(username) {
        const ids = new Set();
        const mediaCounts = new Set();
        const visited = new Set();
        const stack = [];
        const fiberTemplates = [];
        const relayPvFlags = { ...capturedRelayPvFlags };
        let ssrConnection = null;

        const roots = new Set(document.querySelectorAll('main header, main'));
        for (const element of roots) {
            for (const key of Object.keys(element)) {
                if (key.startsWith('__reactFiber$') || key.startsWith('__reactProps$')) stack.push(element[key]);
            }
        }

        for (const script of document.querySelectorAll('script[type="application/json"]')) {
            const text = script.textContent || '';
            if (text.length > 1000000) continue;
            const lower = text.toLowerCase();
            if (
                !lower.includes(username) &&
                !text.includes('xdt_api__v1__feed__user_timeline_graphql_connection') &&
                !text.includes('PolarisProfilePosts')
            ) {
                continue;
            }
            try {
                stack.push(JSON.parse(text));
            } catch {}
        }

        while (stack.length && visited.size < 5000) {
            const node = stack.pop();
            if (!node || typeof node !== 'object' || visited.has(node) || node.nodeType) continue;
            visited.add(node);
            try {
                if (typeof node.username === 'string' && node.username.toLowerCase() === username) {
                    const id = String(node.pk ?? node.id ?? node.userId ?? '');
                    if (/^\d+$/.test(id)) ids.add(id);

                    const rawCount = node.media_count ?? node.edge_owner_to_timeline_media?.count;
                    if (Number.isInteger(rawCount) && rawCount >= 0) {
                        mediaCounts.add(rawCount);
                    }
                }

                if (
                    node.params &&
                    typeof node.params.id === 'string' &&
                    /^\d+$/.test(node.params.id) &&
                    typeof node.params.name === 'string' &&
                    /PolarisProfilePosts/i.test(node.params.name)
                ) {
                    fiberTemplates.push({
                        endpoint: '/graphql/query',
                        docId: node.params.id,
                        friendlyName: node.params.name,
                        variables: null,
                        isPaginationQuery: /connection/i.test(node.params.name),
                        source: 'fiber',
                    });
                }

                if (node.xdt_api__v1__feed__user_timeline_graphql_connection && !ssrConnection) {
                    const candidate = extractTimelineConnectionFromObjects([node]);
                    const firstOwner = candidate?.items?.[0]?.user?.username?.toLowerCase() || '';
                    const pathOwner = location.pathname.split('/').filter(Boolean)[0]?.toLowerCase() || '';
                    if (
                        candidate?.items?.length &&
                        (firstOwner === username || (!firstOwner && pathOwner === username))
                    ) {
                        ssrConnection = candidate;
                    }
                }

                collectRelayFlagsFromObject(node, relayPvFlags);

                const keys =
                    typeof node.tag === 'number' && 'memoizedProps' in node
                        ? ['memoizedProps', 'pendingProps', 'memoizedState', 'child', 'sibling', 'return']
                        : Object.keys(node);
                for (const key of keys) {
                    const value = node[key];
                    if (value && typeof value === 'object') stack.push(value);
                }
            } catch {}
        }

        const moduleTemplates = discoverRelayModules(relayPvFlags);
        const graphqlTemplates = mergeTemplates([
            ...capturedTemplates.values(),
            ...fiberTemplates,
            ...moduleTemplates,
        ]);

        const cachedConn = capturedInitialConnections.get(username);
        const initialConnection =
            cachedConn && Date.now() - cachedConn.updatedAt < INITIAL_CONNECTION_TTL_MS
                ? {
                      items: cachedConn.items,
                      hasNextPage: cachedConn.hasNextPage,
                      endCursor: cachedConn.endCursor,
                  }
                : ssrConnection;

        return {
            userId: ids.size === 1 ? [...ids][0] : '',
            mediaCount: mediaCounts.size === 1 ? [...mediaCounts][0] : null,
            graphqlTemplates,
            initialConnection,
            relayPvFlags,
        };
    }

    window.addEventListener('igdRequestProfileInfo', (event) => {
        const { username, requestId } = event.detail ?? {};
        if (typeof username !== 'string' || typeof requestId !== 'string') return;
        const expected = username.toLowerCase();

        function respond(attempt) {
            const parts = location.pathname.split('/').filter(Boolean);
            if (!parts.length || parts[0].toLowerCase() !== expected) return;
            const info = findProfileInfo(expected);
            if (!info.userId && !info.graphqlTemplates.length && attempt < 2) {
                return setTimeout(() => respond(attempt + 1), 150);
            }
            window.dispatchEvent(
                new CustomEvent('igdProfileInfoResult', {
                    detail: {
                        username,
                        requestId,
                        userId: info.userId,
                        mediaCount: info.mediaCount,
                        graphqlTemplates: info.graphqlTemplates,
                        initialConnection: info.initialConnection,
                        relayPvFlags: info.relayPvFlags,
                    },
                }),
            );
        }

        respond(0);
    });
})();
