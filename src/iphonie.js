// The phone's engine settings live in a same-origin iframe. Forward their events
// to the existing vault picker; the phone never creates a picker of its own.
const FRAME = '#sttts-panel > iframe[title="ST-iPhonie"]';
const frames = new WeakMap();
const specs = new Map([
    ['llm', ['text-url', 'key', 'text-model']],
    ['embed', ['embed-url', 'key', 'embed-model']],
    ['gpt', ['gpt-url', 'key', 'gpt-model']],
    ['nai', ['relay', 'key']],
    ['comfy', ['comfy-url']],
    ['lyria', ['song-lyriaUrl', 'key']],
]);
const independentUrls = { fish: 'relay', eleven: 'eleven-relay', custom: 'custom-base' };

export const phoneFrame = el => frames.get(el?.ownerDocument);

export function openPhoneDocument() {
    const frame = document.querySelector(FRAME);
    const doc = frame?.contentDocument;
    return frame?.parentElement.open && frames.get(doc) === frame ? doc : null;
}

// A scrolled-away field still has a layout rectangle. Check that its centre is
// actually exposed inside the frame before drawing a button on the parent page.
export function phoneFieldExposed(el) {
    if (!phoneFrame(el)) return true;
    const r = el.getBoundingClientRect();
    return el.ownerDocument.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 22)) === el;
}

export function phoneFields(el) {
    if (!phoneFrame(el) || !el.matches?.('input[data-field],textarea[data-field]') || el.disabled || el.readOnly) return null;
    const scope = el.closest('.view[data-app="engines"][data-engine], .chat-record-settings');
    if (!scope) return null;
    const engine = scope.dataset.engine;
    const name = el.dataset.field;
    // Voice relay addresses and multi-key lists are edited independently by the phone.
    const names = !engine ? ['endpoint', 'key', 'model'] : specs.get(engine)
        || (name === independentUrls[engine] ? [name] : [null, 'key']);
    const [url, key, model] = names.map(n => n && scope.querySelector('[data-field="' + n + '"]'));
    const kind = el === url ? 'url' : el === key ? 'key' : null;
    if (!kind) return null;
    // Some engines reuse the same DOM for several connections without a stable visible ID.
    // Only persist a binding when it identifies one specific destination.
    const id = engine === 'llm' ? scope.querySelector('[data-action="text-preset"][aria-pressed="true"]')?.dataset.id
        : ['embed', 'comfy', 'lyria'].includes(engine) ? engine : '';
    return { kind, url, key, model, title: 'ST-iPhonie · ' + (scope.querySelector('h1')?.textContent || '转写服务'),
        fingerprint: id ? 'iphonie:' + JSON.stringify([engine, id, name]) : null };
}

export function phoneRect(el) {
    const r = el.getBoundingClientRect();
    const frame = phoneFrame(el);
    if (!frame) return r;
    const f = frame.getBoundingClientRect();
    const sx = f.width / frame.offsetWidth, sy = f.height / frame.offsetHeight;
    return new DOMRect(f.left + (frame.clientLeft + r.left) * sx, f.top + (frame.clientTop + r.top) * sy, r.width * sx, r.height * sy);
}

export function watchPhone(events, changed, closed) {
    function attach(frame) {
        if (!frame?.matches?.(FRAME)) return;
        const doc = frame.contentDocument;
        const src = new URL(frame.src);
        if (!doc?.body || frames.has(doc) || src.origin !== location.origin || doc.URL !== src.href
            || !/\/scripts\/extensions\/third-party\/[^/]+\/ui\/index\.html$/i.test(src.pathname)) return;
        frames.set(doc, frame);
        const panel = frame.parentElement;
        const controller = new AbortController();
        const options = { capture: true, signal: controller.signal };
        for (const [type, fn] of Object.entries(events)) doc.addEventListener(type, fn, options);
        const redraw = () => changed(doc);
        const close = () => closed(doc);
        const observer = new MutationObserver(redraw);
        observer.observe(doc.body, { subtree: true, childList: true });
        observer.observe(panel, { attributes: true, attributeFilter: ['class', 'open', 'style'] });
        doc.defaultView.addEventListener('resize', redraw, options);
        panel.addEventListener('close', close, options);
        doc.defaultView.addEventListener('pagehide', () => {
            controller.abort();
            observer.disconnect();
            frames.delete(doc);
            close();
        }, { once: true });
        if (panel.open && phoneFields(doc.activeElement)) events.focusin({target:doc.activeElement});
    }
    document.addEventListener('load', e => attach(e.target), true);
    attach(document.querySelector(FRAME));
}
