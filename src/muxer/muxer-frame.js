import { createMuxedBlob, isAllowedMediaUrl } from './dash-muxer.mjs';

const MESSAGE_SOURCE = 'instagram-downloader-muxer';
const INSTAGRAM_ORIGIN = 'https://www.instagram.com';

window.addEventListener('message', async (event) => {
    const data = event.data;
    if (event.source !== parent || event.origin !== INSTAGRAM_ORIGIN) return;
    if (data?.source !== MESSAGE_SOURCE || data.type !== 'mux') return;
    if (!isAllowedMediaUrl(data.videoUrl) || (data.audioUrl && !isAllowedMediaUrl(data.audioUrl))) return;
    const reply = (message) =>
        event.source.postMessage({ source: MESSAGE_SOURCE, requestId: data.requestId, ...message }, INSTAGRAM_ORIGIN);
    try {
        const blob = await createMuxedBlob(data.videoUrl, data.audioUrl, (stage, percent) =>
            reply({ type: 'progress', stage, percent }),
        );
        reply({ type: 'result', blob });
    } catch (error) {
        console.error(error);
        reply({ type: 'error', message: error.message });
    }
});

parent.postMessage({ source: MESSAGE_SOURCE, type: 'ready' }, INSTAGRAM_ORIGIN);
