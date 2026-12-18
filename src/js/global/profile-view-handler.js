// Read already-loaded profile owner metadata on demand without making extra network requests.
(() => {
    function findProfileInfo(username) {
        const ids = new Set();
        const mediaCounts = new Set();
        const visited = new Set();
        const stack = [];
        const roots = new Set(document.querySelectorAll('main header, main'));

        for (const element of roots) {
            for (const key of Object.keys(element)) {
                if (key.startsWith('__reactFiber$') || key.startsWith('__reactProps$')) stack.push(element[key]);
            }
        }

        for (const script of document.querySelectorAll('script[type="application/json"]')) {
            const text = script.textContent || '';
            if (text.length > 1000000 || !text.toLowerCase().includes(username)) continue;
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

        return {
            userId: ids.size === 1 ? [...ids][0] : '',
            mediaCount: mediaCounts.size === 1 ? [...mediaCounts][0] : null,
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
            if (!info.userId && attempt < 2) return setTimeout(() => respond(attempt + 1), 150);
            window.dispatchEvent(
                new CustomEvent('igdProfileInfoResult', {
                    detail: {
                        username,
                        requestId,
                        userId: info.userId,
                        mediaCount: info.mediaCount,
                    },
                }),
            );
        }

        respond(0);
    });
})();
