// Focus-driven filling. The credential field the user last clicked into is the target,
// so no plugin has to integrate with the vault: focus its URL or key box, pick a profile, done.
import { store } from './store.js';
import { extensionRoot } from './extension-path.js';
import { openPhoneDocument, phoneFieldExposed, phoneFrame, phoneFields, phoneRect, watchPhone } from './iphonie.js';
import {
    KIND, classifyElement, findPartner, findModelField, fingerprint, scopeTitle, fieldLabel, setFieldValue, defaultVisible,
    eventTarget, deepActiveElement, shadowRootOf, closestComposed, fieldPlace,
} from './detect.js';
import { resolveKey, syncToST, linkExtensionsFor } from './sync.js';
import { st } from './st.js';
import { captureEnabled, offerCaptures } from './capture.js';
// Phones get a bottom sheet instead of a dropdown, and no refocusing that would pop the keyboard back up.
import { isCompact, isTouch, swipeToClose } from './sheet.js';
import { esc, maskKey, hostOf, colorFor, initials, searchProfiles, sortProfiles, findProfileByPair, sameUrl, guessName, hashKey, tagList, tagBarHtml, sourceNamesHtml } from './vault.js';

const TITLE = '通用钥匙API管理器';
// ST's own key inputs offer saved secret ids (UUIDs) in a datalist; those are not keys.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// ST's own reverse proxy URL / password inputs. They mirror the selected proxy preset.
const ST_PROXY_FIELDS = new Set(['openai_reverse_proxy', 'openai_proxy_access_key']);
export const KIND_LABEL = { [KIND.KEY]: '密钥', [KIND.URL]: '地址' };

/** The secrets.json slot an ST API key box saves into (its name, e.g. "api_key_custom"), or ''. */
function stKeySlot(el) {
    // A URL box without a key box next to it (most plugins with only an endpoint field) has no partner.
    if (!el) return '';
    const slot = el.getAttribute('name') || '';
    if (!/^api_key_[a-z0-9_]+$/.test(slot) || shadowRootOf(el) || !el.closest('#rm_api_block')) return '';
    return st.secretKeys().includes(slot) ? slot : '';
}
const other = kind => (kind === KIND.KEY ? KIND.URL : KIND.KEY);

let target = null; // { el, kind }
let pill = null;
let pillShown = false;
let pop = null;
let popIndex = 0;
const PICKER_PAGE_SIZE = 40;
let popPage = 0;
let displayedUsable = [];
let popTag = ''; // tag filter in the picker, when the tag bar is on
let filling = false;
let frame = 0;
let backdrop = null;
// Time of the last press on the pill. On touch screens the tap can blur the field before `click`
// arrives, and the pill must survive that blur.
let pressAt = 0;
let rescueTimer = 0;
let rescued = false;
let openPanel = () => {};
const listeners = new Set();

function fieldBinding(el) {
    const fp = fingerprint(el);
    return fp ? store.binding(fp) : null;
}

export function onTargetChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

function emit() {
    const t = currentTarget();
    for (const fn of listeners) fn(t);
}

/** The field the vault would fill right now, or null once it went away (drawer closed, popup gone). */
export function currentTarget() {
    if (!target?.el.isConnected || !defaultVisible(target.el)) return null;
    const phone = phoneFrame(target.el);
    if (phone && (!phone.isConnected || !phone.parentElement?.open || phone.contentDocument !== target.el.ownerDocument)) return null;
    const { el, kind } = target;
    return { el, kind, scope: scopeTitle(el), label: fieldLabel(el), binding: fieldBinding(el) };
}

export function canFill(p, kind) {
    return kind === KIND.URL ? !!p.url : !!(p.key || p.stRef);
}

function readPair(el, kind) {
    const partner = findPartner(el, other(kind));
    const val = f => String(f?.value || '').trim();
    return kind === KIND.KEY ? { key: val(el), url: val(partner), partner } : { url: val(el), key: val(partner), partner };
}

// Animated inline: the page stylesheet does not reach fields inside another extension's shadow root.
function flash(el) {
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--SmartThemeQuoteColor').trim() || 'rgb(139, 156, 255)';
    el.animate?.(
        [{ boxShadow: `0 0 0 3px ${accent}` }, { boxShadow: '0 0 0 3px transparent' }],
        { duration: 1000, easing: 'ease-out' },
    );
}

/**
 * valueHash is the hash of what the field holds after filling, to tell a stale copy from a hand edit later.
 * `place` is where the field lives (plugin + path), recorded now so it can be shown while the plugin is closed.
 */
function bindingEntry(el, kind, profileId) {
    if (ST_PROXY_FIELDS.has(el.id) || stKeySlot(el)) return null;
    const fp = rememberField(el);
    const value = String(el.value || '').trim();
    const place = fieldPlace(el, { opener: openerFor(el) });
    return fp ? [fp, { profileId, kind, scope: scopeTitle(el), label: fieldLabel(el), place, valueHash: value ? hashKey(value) : '' }] : null;
}

// ---------- which menu entry opened a plugin window ----------
// Floating plugin windows (柏宝绘, 小手机, ...) often have no title the manager can read. The entry the user
// tapped to open them (wand menu item, top bar button) names the plugin, so it is remembered for the window
// that shows up right after the tap.

const OPENER_SELECTOR = '#extensionsMenu .list-group-item, #extensionsMenu [class*="item"], #top-bar [title], #top-settings-holder .drawer-toggle, [id$="-topbar-btn"], [class*="topbar"] button';
let lastOpener = null; // { name, at }
const windowOpeners = new WeakMap();

function openerName(node) {
    const t = String(node.getAttribute('title') || node.getAttribute('aria-label') || node.textContent || '').replace(/\s+/g, ' ').trim();
    return t.length <= 30 ? t : '';
}

function noteOpener(t) {
    const node = closestComposed(t, OPENER_SELECTOR);
    if (!node || node.closest('.avm-root') || node.id === 'avm_menu_entry') return;
    const name = openerName(node);
    if (name) lastOpener = { name, at: Date.now() };
}

/** The window-like container of a field: a fixed-position box, dialog or popup. */
function windowOf(el) {
    const up = n => n.parentElement || shadowRootOf(n)?.host || null;
    for (let n = up(el); n && n !== document.body && n !== document.documentElement; n = up(n)) {
        if (n.matches?.('dialog, .popup, [role="dialog"]') || getComputedStyle(n).position === 'fixed') return n;
    }
    return null;
}

/** The menu entry that opened the window holding `el`, if it was opened right after a tap on one. */
function openerFor(el) {
    if (closestComposed(el, '.inline-drawer')) return ''; // the drawer title names extensions-panel plugins
    const win = windowOf(el);
    if (!win) return '';
    if (windowOpeners.has(win)) return windowOpeners.get(win);
    const name = lastOpener && Date.now() - lastOpener.at < 120000 ? lastOpener.name : '';
    if (name) windowOpeners.set(win, name);
    return name;
}

// ---------- bound fields: find, locate, keep in sync ----------

// Fields seen this session by fingerprint, and shadow roots they live in, for finding a bound field again.
const liveFields = new Map();
const knownRoots = new Set();

function rememberField(el) {
    const fp = fingerprint(el);
    if (fp) liveFields.set(fp, el);
    return fp;
}

/** The bound field on the page right now, or null when its plugin window is not open. */
function findField(fp, kind) {
    if (fp.startsWith('iphonie:')) {
        const fields = openPhoneDocument()?.querySelectorAll('input[data-field],textarea[data-field]') || [];
        return Array.from(fields).find(el => defaultVisible(el) && fingerprint(el) === fp) || null;
    }
    const known = liveFields.get(fp);
    if (known?.isConnected) return known;
    for (const tree of [document, ...knownRoots]) {
        if (tree.host && !tree.host.isConnected) continue;
        for (const c of tree.querySelectorAll('input, textarea')) {
            if (c.closest('.avm-root') || (kind && classifyElement(c) !== kind)) continue;
            if (fingerprint(c) === fp) {
                liveFields.set(fp, c);
                return c;
            }
        }
    }
    return null;
}

/**
 * Writes the profile's current URL / key into a bound field.
 * Without `force`, only a field still holding what we wrote before (or a key this profile used to have)
 * is touched, so a value the user typed there by hand is never overwritten.
 * @returns {Promise<'done'|'same'|'skip'|'nodata'>}
 */
async function writeBound(fp, b, el, { force = false } = {}) {
    const p = store.get(b.profileId);
    if (!p) return 'nodata';
    if (ST_PROXY_FIELDS.has(el.id) || stKeySlot(el)) return 'skip';
    if (!force && b.kind === KIND.KEY) {
        const url = findPartner(el, KIND.URL)?.value.trim();
        if (url && p.url && !sameUrl(url, p.url)) return 'skip';
    }
    const want = b.kind === KIND.URL ? p.url : await resolveKey(p);
    if (!want) return 'nodata';
    const cur = String(el.value || '').trim();
    if (cur === want) {
        if (b.valueHash !== hashKey(want)) store.updateBinding(fp, { valueHash: hashKey(want) });
        return 'same';
    }
    if (!force) {
        const h = cur ? hashKey(cur) : '';
        const ours = !!cur && (h === b.valueHash || (b.kind === KIND.KEY && (p.prevKeys || []).includes(h)));
        if (!ours) return 'skip';
    }
    filling = true;
    try {
        setFieldValue(el, want);
        flash(el);
    } finally {
        filling = false;
    }
    store.updateBinding(fp, { valueHash: hashKey(want) });
    return 'done';
}

/** Manual "同步" on one binding: overwrites the field if its plugin window is open. */
export async function syncBinding(fp) {
    const b = store.binding(fp);
    if (!b) return 'nodata';
    const el = findField(fp, b.kind);
    if (!el) return 'absent';
    return writeBound(fp, b, el, { force: true });
}

/** Updates every open bound field of a profile. Returns how many were changed. */
export async function syncProfileFields(profileId, { force = false, keysOnly = false } = {}) {
    let n = 0;
    for (const [fp, b] of store.bindingsFor(profileId)) {
        if (keysOnly && b.kind !== KIND.KEY) continue;
        const el = findField(fp, b.kind);
        if (el && (await writeBound(fp, b, el, { force })) === 'done') n++;
    }
    return n;
}

/** On focus: a bound field still showing an old key / URL of its profile gets the current one. */
async function refreshStale(el, kind) {
    const fields = [el, findPartner(el, other(kind))].filter(Boolean);
    let done = 0;
    let name = '';
    for (const f of fields) {
        const fp = fingerprint(f);
        const b = fp && store.binding(fp);
        if (!b) continue;
        if ((await writeBound(fp, b, f)) === 'done') {
            done++;
            name = store.get(b.profileId)?.name || '';
        }
    }
    if (done) toastr.info(`已把「${esc(name)}」的最新地址 / 密钥同步到这里`, TITLE, { timeOut: 2200 });
}

/** Plugins save their settings a moment after a field changes; look for the stored copy then. */
function linkSoon(profileId) {
    for (const ms of [1500, 5000]) {
        setTimeout(() => {
            try {
                linkExtensionsFor(profileId);
            } catch (err) {
                console.warn('[API Vault] linking plugin settings failed', err);
            }
        }, ms);
    }
}

/**
 * Fills `el` and its partner field (URL <-> key) from a profile and remembers the binding.
 * @param {object} [opts]
 * @param {boolean} [opts.quiet] no toasts (used for auto-fill)
 * @param {boolean} [opts.keepFilled] leave fields that already have a value alone
 */
export async function fillProfile(profile, el = target?.el, { quiet = false, keepFilled = false } = {}) {
    if (!el?.isConnected) {
        if (!quiet) toastr.warning('先点一下插件里的 API 地址或密钥输入框', TITLE);
        return false;
    }
    // Writing ST's reverse proxy fields directly leaves the preset dropdown on one relay while the URL and
    // password belong to another, and ST later reloads the preset over them. Switch the preset instead.
    // Never done silently (auto-fill): ST's connection only changes on an explicit pick.
    if (ST_PROXY_FIELDS.has(el.id)) {
        if (quiet) return false;
        try {
            const what = await syncToST(profile);
            toastr.success(`酒馆现在使用${esc(what)}`, TITLE, { timeOut: 1800 });
            emit();
            return true;
        } catch (err) {
            toastr.error(esc(err.message || String(err)), TITLE);
            return false;
        }
    }
    const kind = classifyElement(el) || target?.kind;
    if (!kind) return false;
    // ST's own API key boxes (#api_key_custom, ...). Typing a key there and pressing 连接 makes ST append
    // it to secrets.json again every time, so each switch added one more identical row to 管理密钥.
    // Switch ST's stored secret instead: an existing copy is reused, a new key is written once.
    // Picking from the URL box above it (custom_api_url_text) would type the key into it too.
    const slot = stKeySlot(kind === KIND.KEY ? el : findPartner(el, KIND.KEY));
    if (slot) {
        if (quiet) return false;
        if (!profile.syncTarget && (profile.apiSource || profile.proxyRef) && slot !== 'api_key_custom') {
            toastr.warning('该配置使用反向代理，请从代理密码框选择，或点「用于酒馆」。', TITLE);
            return false;
        }
        try {
            const what = await syncToST(profile, slot, { remember: false });
            const cur = store.get(profile.id) || profile;
            toastr.success(`酒馆的「${esc(what)}」现在使用「${esc(cur.name)}」`, TITLE, { timeOut: 1800 });
            emit();
            return true;
        } catch (err) {
            toastr.error(esc(err.message || String(err)), TITLE);
            return false;
        }
    }
    const phone = phoneFrame(el);
    const destination = target;
    const key = await resolveKey(profile);
    if (phone && (!phone.parentElement?.open || phone.contentDocument !== el.ownerDocument || !el.isConnected
        || target !== destination || el.closest('[hidden],[inert]'))) return false;
    const p = store.get(profile.id) || profile;
    const values = { [KIND.URL]: p.url, [KIND.KEY]: key };
    if (!values[kind]) {
        if (!quiet) {
            toastr.warning(kind === KIND.KEY
                ? '酒馆隐藏了完整密钥。请先在管理器中编辑这条配置，填入密钥后再试。'
                : '这个配置没有填写地址', TITLE);
        }
        return false;
    }

    const fields = [[el, kind]];
    const partner = findPartner(el, other(kind));
    const urlField = kind === KIND.URL ? el : partner;
    const keyField = kind === KIND.KEY ? el : partner;
    const currentUrl = urlField?.value.trim() || '';
    const currentKey = keyField?.value.trim() || '';
    // A preserved field must belong to this same pair; never combine credentials silently.
    const conflict = (keepFilled && ((currentUrl && !sameUrl(currentUrl, p.url)) || (currentKey && currentKey !== key)))
        || (keyField && key && urlField && !p.url)
        || (urlField && p.url && keyField && currentKey && !key && !sameUrl(currentUrl, p.url));
    const masked = phone && keyField && /已保存/.test(keyField.placeholder);
    if (conflict || (masked && (quiet || (!key && urlField && !sameUrl(currentUrl, p.url))))) {
        if (!quiet) toastr.warning('当前地址和密钥无法与该配置配对，请补全配置或先核对输入框', TITLE);
        return false;
    }
    if (partner && values[other(kind)]) fields.push([partner, other(kind)]);
    const todo = keepFilled ? fields.filter(([f]) => !f.value.trim()) : fields;
    // A free-text model box in the same block gets the profile's model, if it has one.
    const modelEl = p.model ? findModelField(el) : null;
    const fillModel = modelEl && (!keepFilled || !modelEl.value.trim()) && modelEl.value.trim() !== p.model;

    filling = true;
    try {
        const writes = todo.map(([f, k]) => [f, values[k]]);
        if (fillModel) writes.push([modelEl, p.model]);
        // iPhonie can redraw the form when it saves the key. Update its other drafts first.
        if (phone) writes.sort(([a], [b]) => Number(a === keyField) - Number(b === keyField));
        for (const [f, value] of writes) {
            setFieldValue(f, value);
            flash(f);
        }
    } finally {
        filling = false;
    }

    store.bindMany(fields.map(([f, k]) => bindingEntry(f, k, p.id)).filter(Boolean));
    store.touch(p.id);
    linkSoon(p.id);
    if (!quiet) {
        const parts = todo.length > 1 ? '地址和密钥' : KIND_LABEL[todo[0]?.[1] ?? kind];
        const what = fillModel ? `${parts}、模型` : parts;
        toastr.success(`已填入「${esc(p.name)}」的${what}`, TITLE, { timeOut: 1800 });
    }
    emit();
    return true;
}

/** Saves whatever is currently typed into the target field (and its partner) as a profile. */
export function captureFrom(el = target?.el) {
    if (!el?.isConnected) return null;
    const kind = classifyElement(el) || target?.kind;
    const { url, key, partner } = readPair(el, kind);
    if (!key && !url) {
        toastr.warning('输入框还是空的', TITLE);
        return null;
    }
    const dup = key ? findProfileByPair(store.profiles, key, url) : store.profiles.find(p => !p.key && sameUrl(p.url, url));
    if (dup) {
        toastr.info(`「${esc(dup.name)}」已经存过了`, TITLE);
        return dup;
    }
    const scope = scopeTitle(el);
    // No automatic tag: the window title only cluttered the tag bar. Tags are what the user types.
    const p = store.upsert({ name: guessName(url, scope), url, key, tags: [] });
    const entries = [bindingEntry(el, kind, p.id)];
    if (partner) entries.push(bindingEntry(partner, other(kind), p.id));
    const bindings = entries.filter(Boolean);
    store.bindMany(bindings);
    linkSoon(p.id);
    toastr.success(`已保存为「${esc(p.name)}」${bindings.length ? '并绑定输入框' : ''}`, TITLE);
    emit();
    return p;
}

/** Scrolls the target into view and flashes it, for "which field is that?" moments. */
export function focusTarget() {
    const t = currentTarget();
    if (!t) return;
    t.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    t.el.focus({ preventScroll: true });
    flash(t.el);
}

// ---------- positioning ----------

/**
 * The floating plugin window `el` sits in: its nearest position:fixed ancestor. Null when there is none,
 * or when that window would clip our fixed nodes (it is their containing block and hides overflow).
 */
function floatingWindowOf(el, { any = false } = {}) {
    // Walks up through shadow boundaries too: a Vue / Lit plugin's window usually lives in a shadow root.
    const up = n => n.parentElement || shadowRootOf(n)?.host || null;
    for (let n = up(el); n && n !== document.body && n !== document.documentElement; n = up(n)) {
        const cs = getComputedStyle(n);
        if (cs.position !== 'fixed') continue;
        // `any`: the window itself, even one that cannot hold our nodes.
        return !any && containsFixed(n) && cs.overflow !== 'visible' ? null : n;
    }
    return null;
}

/** Whether `n` is the containing block of position:fixed descendants (transform, filter, contain, ...). */
function containsFixed(n) {
    const cs = getComputedStyle(n);
    return cs.transform !== 'none' || cs.filter !== 'none' || cs.perspective !== 'none'
        || (cs.backdropFilter && cs.backdropFilter !== 'none') || (cs.webkitBackdropFilter && cs.webkitBackdropFilter !== 'none')
        || /transform|filter|perspective/.test(cs.willChange) || /paint|layout|strict|content/.test(cs.contain);
}

/**
 * Where the pill and picker are mounted for `el`.
 *   - Inside a modal <dialog> everything outside it is inert, so they go into the dialog.
 *   - Floating plugin windows close themselves on clicks outside them. Mounted inside the window,
 *     a tap on the key button or the picker counts as inside, so the window stays open.
 *     This works for windows inside a shadow root too; our stylesheet is linked in there (see mount).
 */
function hostFor(el) {
    if (phoneFrame(el)) return phoneFrame(el).parentElement;
    const host = closestComposed(el, 'dialog[open]') || floatingWindowOf(el) || document.body;
    // A shadow host renders its shadow tree, not its own children: a node appended to the host is never
    // drawn. Plugins that keep their dialogs in a fixed full-screen shadow host (e.g. SevenDaysCal) hit this.
    return host.shadowRoot || host;
}

/** The element whose computed style describes `host`, which may be a shadow root. */
const boxOf = host => (host.nodeType === 11 ? host.host : host);

function targetHost() {
    if (!target?.el) return document.body;
    if (!target.host?.isConnected) target.host = hostFor(target.el);
    return target.host;
}

// Page styles do not reach into a shadow root, so our stylesheet is linked into each one we mount in.
const STYLE_URL = new URL('style.css', extensionRoot).href;
const styledRoots = new WeakSet();
function ensureStyles(host) {
    const root = shadowRootOf(host);
    if (!root || styledRoots.has(root)) return;
    styledRoots.add(root);
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = STYLE_URL;
    link.className = 'avm-root';
    root.append(link);
}

/**
 * @param {{sheet?: boolean}} [opts] The phone bottom sheet and its backdrop are laid out by CSS against the
 *   screen; inside a transformed window they would be laid out against the window instead, so they stay on body.
 */
function mount(node, { sheet = false } = {}) {
    let host = targetHost();
    if (sheet && host !== document.body && host.tagName !== 'DIALOG' && containsFixed(boxOf(host))) host = document.body;
    ensureStyles(host);
    // Inside a plugin's window we share its stacking context, where its own overlay may sit far above
    // our usual z-index (SevenDaysCal uses 2000002), so stack at the top there.
    node.classList.toggle('is-hosted', host !== document.body);
    if (node.parentNode !== host) host.append(node);
}

let originProbe = null;

/**
 * The bounds of the fixed containing block inside `host`. A transformed ancestor (some popups
 * animate with transform) moves it. Measured with a separate invisible probe, so the node itself is
 * never touched: resetting its `animation` to measure it restarted the entry animation on every
 * re-placement, which showed up as the button flashing several times.
 */
function fixedOrigin(host) {
    if (!originProbe) {
        originProbe = document.createElement('div');
        originProbe.className = 'avm-root';
        originProbe.style.cssText = 'position:fixed;left:0;top:0;bottom:0;width:0;height:auto;visibility:hidden;pointer-events:none;animation:none;transition:none';
    }
    host.append(originProbe);
    const r = originProbe.getBoundingClientRect();
    originProbe.remove();
    return r;
}

function placeFixed(node, left, top) {
    const o = fixedOrigin(node.parentNode || document.body);
    const x = `${Math.round(left - o.left)}px`;
    const y = `${Math.round(top - o.top)}px`;
    if (node.style.left !== x) node.style.left = x;
    if (node.style.top !== y) node.style.top = y;
}

function schedule() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
        frame = 0;
        if (pillShown) updatePill();
        if (pop?.isConnected) placePop();
    });
}

// ---------- outside-press shield ----------
// Some plugin windows cannot hold the key button (a transformed window that hides overflow would clip it),
// so it sits on <body>. Those windows usually close on any press outside them, which the key button then
// is: the window, the field and the target vanish, and the old fallback opened the manager instead.
// While the button or the picker is shown away from its field's window, presses on them are stopped at
// `window` in the capture phase, before any page or plugin listener sees them. Clicks still reach the
// button / picker rows through their own listeners below.
const PRESS_EVENTS = ['pointerdown', 'mousedown', 'touchstart'];
let shieldOn = false;

function onShieldPress(e) {
    const t = eventTarget(e);
    if (!(t instanceof Element) || !t.closest('.avm-pill, .avm-pop, .avm-backdrop:not(.avm-panel-backdrop)')) return;
    // stopPropagation at window (capture) also stops the event before it reaches our own nodes, so the
    // few things they do on a press are done here instead.
    e.stopPropagation();
    if (t.closest('.avm-pill')) {
        if (e.type === 'pointerdown') onPillPress(e);
        // Keep focus in the field so the target does not change.
        if (e.type === 'mousedown') e.preventDefault();
    } else if (t.closest('.avm-pop') && e.type === 'mousedown' && !t.closest('.avm-pop input')) {
        e.preventDefault();
    }
}

function setShield(on) {
    if (on === shieldOn) return;
    shieldOn = on;
    for (const type of PRESS_EVENTS) {
        if (on) window.addEventListener(type, onShieldPress, { capture: true, passive: false });
        else window.removeEventListener(type, onShieldPress, { capture: true });
    }
}

// ST's top bar panels (插头 API 连接, 扩展, 用户设置, ...) close when a press lands outside them
// (script.js: $('html').on('touchstart mousedown') toggles every .openDrawer that is not pinned).
const ST_DRAWER = '.drawer-content.openDrawer';

/** Whether the button sits outside the window or ST panel of the field it belongs to. */
function needsShield() {
    if (!target?.el) return false;
    const host = targetHost();
    if (host === document.body) {
        return !!floatingWindowOf(target.el, { any: true }) || !!closestComposed(target.el, ST_DRAWER);
    }
    // Mounted inside the field's own window, but still outside an ST panel that sits within it.
    const drawer = closestComposed(target.el, ST_DRAWER);
    return !!drawer && !drawer.contains(host.nodeType === 11 ? host.host : host);
}

// ---------- inline pill ----------

// Runs once per press, from the pill's own listener or from the shield (whichever sees it first).
let lastPress = null;
function onPillPress(e) {
    if (e && e === lastPress) return;
    lastPress = e || null;
    pressAt = Date.now();
    rescued = false;
    // Some windows still close on the press (they listen before us). The pill goes with them and
    // `click` never arrives, so check shortly after: no field left means open the manager instead.
    clearTimeout(rescueTimer);
    rescueTimer = setTimeout(() => {
        if (currentTarget()) return;
        rescued = true;
        hidePill();
        openPanel();
    }, 350);
}

function ensurePill() {
    if (pill) return pill;
    pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'avm-root avm-pill';
    pill.title = isTouch() ? '通用钥匙API管理器' : '通用钥匙API管理器 · Alt+K';
    pill.setAttribute('aria-label', '从通用钥匙API管理器选择');
    // Keep focus in the field so the target does not change.
    pill.addEventListener('mousedown', e => e.preventDefault());
    pill.addEventListener('pointerdown', onPillPress);
    pill.addEventListener('click', () => {
        clearTimeout(rescueTimer);
        if (rescued) return;
        // Same case as above, when the window closed between press and release.
        if (!currentTarget()) {
            hidePill();
            openPanel();
            return;
        }
        togglePop();
    });
    return pill;
}

/**
 * Field the pill and picker sit next to. A pick fills the URL and key together, so for a pair
 * the button lives on the URL field (the top of the group), whichever of the two was clicked.
 */
function anchorEl() {
    const a = target?.anchor;
    return a?.isConnected && defaultVisible(a) && phoneFieldExposed(a) ? a : target?.el;
}

function updatePill() {
    const t = currentTarget();
    if (!t || !store.options.pill) {
        pill?.remove();
        return;
    }
    const anchor = anchorEl();
    const rect = phoneRect(anchor);
    if (rect.bottom < 0 || rect.top > innerHeight || rect.width < 40 || !phoneFieldExposed(anchor)) {
        // Hide in place rather than remove: while a plugin popup animates in, the field is briefly
        // tiny or off screen, and removing + re-adding replayed the entry animation (visible flashing).
        if (pill) pill.style.visibility = 'hidden';
        return;
    }
    const node = ensurePill();
    const fresh = !node.isConnected;
    if (node.style.visibility) node.style.visibility = '';
    const bound = t.binding && store.get(t.binding.profileId);
    node.classList.toggle('is-bound', !!bound);
    node.classList.toggle('is-open', !!pop?.isConnected);
    // Only rewrite when it changed; re-placing runs several times while a popup settles.
    // A host's Font Awesome rules do not cross a shadow root boundary.
    const html = `<svg class="avm-key-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="7.5" cy="7.5" r="4.5"></circle><path d="M11 11l9 9m-3-3 3-3m-6 0 3-3"></path></svg>${bound ? `<span>${esc(bound.name)}</span>` : ''}`;
    if (node.innerHTML !== html) node.innerHTML = html;
    mount(node);
    const phone = phoneFrame(anchor);
    const eye = phone && anchor.closest('.key-box')?.querySelector('.key-eye');
    const right = eye ? Math.min(rect.right, phoneRect(eye).left) : rect.right;
    node.style.maxWidth = phone ? Math.min(160, Math.max(26, right - rect.left - 12)) + 'px' : '';
    const w = node.offsetWidth;
    const h = node.offsetHeight;
    const inside = phone || rect.width >= w + 120;
    const left = inside ? Math.max(rect.left, right - w - 6) : rect.right + 6;
    // Center on the field; for a tall textarea, on its first line instead of the middle.
    const band = anchor.tagName === 'TEXTAREA' ? Math.min(rect.height, 44) : rect.height;
    const top = rect.top + (band - h) / 2;
    placeFixed(node, left, top);
    // Entry animation only when the button actually appears, never on a re-placement.
    if (fresh && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        node.animate?.([{ opacity: 0, transform: 'scale(0.85)' }, { opacity: 1, transform: 'none' }], { duration: 140, easing: 'ease-out' });
    }
}

let settleTimers = [];

function showPill() {
    pillShown = true;
    setShield(needsShield());
    updatePill();
    // Plugin popups often animate in (scale / slide). Re-place a few times while that settles,
    // instead of waiting for the next scroll or resize to correct the position.
    settleTimers.forEach(clearTimeout);
    settleTimers = [80, 200, 400].map(ms => setTimeout(() => pillShown && updatePill(), ms));
}

function hidePill() {
    pillShown = false;
    pill?.remove();
    if (!pop?.isConnected) setShield(false);
}

// ---------- quick picker ----------

function ensurePop() {
    if (pop) return pop;
    pop = document.createElement('div');
    pop.className = 'avm-root avm-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '选择 API 配置');
    pop.innerHTML = `
        <div class="avm-pop-head">
            <div class="avm-grabber" aria-hidden="true"></div>
            <div class="avm-pop-titlebar">
                <div class="avm-pop-title"></div>
                <button type="button" class="avm-icon-btn avm-sheet-only" data-act="close" aria-label="关闭"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <label class="avm-search">
                <i class="fa-solid fa-magnifying-glass"></i>
                <input type="text" placeholder="搜索名称、备注等" autocomplete="off" spellcheck="false" aria-label="搜索名称、备注、地址、模型或标签">
            </label>
            <div class="avm-pop-tags"></div>
        </div>
        <div class="avm-pop-list" role="listbox"></div>
        <nav class="avm-picker-pages avm-pages" aria-label="配置翻页" hidden>
            <button type="button" class="avm-btn" data-act="previous">上一页</button>
            <span></span>
            <button type="button" class="avm-btn" data-act="next">下一页</button>
        </nav>
        <div class="avm-pop-foot">
            <button type="button" data-act="capture"><i class="fa-solid fa-floppy-disk"></i>保存当前填写</button>
            <button type="button" data-act="panel"><i class="fa-solid fa-table-cells-large"></i>打开通用钥匙API管理器</button>
        </div>`;
    const input = pop.querySelector('input');
    input.addEventListener('input', () => {
        popIndex = 0;
        popPage = 0;
        renderPopList();
    });
    input.addEventListener('keydown', onPopKey);
    pop.addEventListener('mousedown', e => {
        if (e.target !== input) e.preventDefault();
    });
    pop.addEventListener('click', e => {
        const tagBtn = e.target.closest('[data-tag]');
        if (tagBtn) {
            popTag = tagBtn.dataset.tag;
            popIndex = 0;
            popPage = 0;
            return renderPopList();
        }
        const row = e.target.closest('.avm-row');
        if (row && !row.classList.contains('is-disabled')) return pick(row.dataset.id);
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act === 'previous' || act === 'next') {
            popPage += act === 'next' ? 1 : -1;
            popIndex = popPage * PICKER_PAGE_SIZE;
            renderPopList();
            pop.querySelector('.avm-pop-list').scrollTop = 0;
        } else if (act === 'capture') {
            const el = target?.el;
            closePop(true);
            captureFrom(el);
        } else if (act === 'close') {
            closePop(true);
        } else if (act === 'panel') {
            closePop(false);
            openPanel();
        }
    });
    swipeToClose(pop.querySelector('.avm-pop-head'), pop, () => closePop(false));
    return pop;
}

function popRows(t) {
    const q = pop.querySelector('input').value;
    const boundId = t?.binding?.profileId;
    const tag = activePopTag();
    const list = sortProfiles(searchProfiles(store.profiles, q), store.options.sort, store.options.order)
        .filter(p => !tag || p.tags.includes(tag))
        .sort((a, b) => (b.id === boundId) - (a.id === boundId));
    const usable = [], unusable = [];
    for (const p of list) (canFill(p, t.kind) ? usable : unusable).push(p);
    return { usable, unusable, boundId };
}

/** The picker's tag filter, or '' when the tag bar is off or the tag no longer exists. */
function activePopTag() {
    return tagList(store.profiles).includes(popTag) ? popTag : '';
}

function renderPopList() {
    const t = currentTarget();
    if (!t || !pop) return closePop(false);
    pop.querySelector('.avm-pop-tags').innerHTML = tagBarHtml(tagList(store.profiles), activePopTag(), 0);
    const { usable, unusable, boundId } = popRows(t);
    displayedUsable = usable;
    const total = usable.length + unusable.length;
    const pages = Math.max(1, Math.ceil(total / PICKER_PAGE_SIZE));
    popPage = Math.max(0, Math.min(pages - 1, popPage));
    const start = popPage * PICKER_PAGE_SIZE;
    const end = start + PICKER_PAGE_SIZE;
    if (popIndex < start || popIndex >= Math.min(end, usable.length)) popIndex = start < usable.length ? start : -1;
    const nav = pop.querySelector('.avm-picker-pages');
    nav.hidden = pages <= 1;
    nav.querySelector('span').textContent = `${popPage + 1} / ${pages}`;
    nav.querySelector('[data-act="previous"]').disabled = popPage === 0;
    nav.querySelector('[data-act="next"]').disabled = popPage === pages - 1;
    pop.querySelector('.avm-pop-title').innerHTML =
        `<span class="avm-chip">${KIND_LABEL[t.kind]}</span><span class="avm-pop-scope">${esc(t.scope || t.label || '当前输入框')}</span>`;

    const row = (p, i, disabled) => {
        const sub = `${hostOf(p.url) || '无地址'} · ${maskKey(p.key) || p.keyHint || '无密钥'}`;
        return `<div class="avm-row${disabled ? ' is-disabled' : ''}${i === popIndex && !disabled ? ' is-active' : ''}" data-id="${esc(p.id)}" role="option" aria-selected="${i === popIndex && !disabled}">
            <span class="avm-avatar" style="--c:${colorFor(p.name)}">${esc(initials(p.name))}</span>
            <span class="avm-row-text"><span class="avm-row-name">${esc(p.name)}</span>${sourceNamesHtml(p)}<span class="avm-row-sub">${esc(sub)}</span></span>
            ${p.id === boundId ? '<span class="avm-badge is-accent">已绑定</span>' : ''}
        </div>`;
    };

    const listEl = pop.querySelector('.avm-pop-list');
    if (!store.profiles.length) {
        listEl.innerHTML = '<div class="avm-pop-empty">还没有配置。在这里填好后点「保存当前填写」，或去管理器新建 / 导入。</div>';
    } else if (!usable.length && !unusable.length) {
        listEl.innerHTML = '<div class="avm-pop-empty">没有匹配的配置</div>';
    } else {
        listEl.innerHTML = usable.slice(start, end).map((p, i) => row(p, start + i, false)).join('')
            + unusable.slice(Math.max(0, start - usable.length), Math.max(0, end - usable.length)).map(p => row(p, -1, true)).join('');
    }
    listEl.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
}

function updatePopLayout() {
    const sheet = isCompact();
    if (pop.classList.contains('is-sheet') !== sheet) pop.removeAttribute('style');
    pop.classList.toggle('is-sheet', sheet);
    if (sheet) {
        if (!backdrop) {
            backdrop = Object.assign(document.createElement('div'), { className: 'avm-root avm-backdrop' });
            // Close on click, not on pointerdown, so the tap does not land on the page underneath.
            backdrop.addEventListener('click', () => closePop(false));
        }
        mount(backdrop, { sheet });
    } else {
        backdrop?.remove();
    }
    mount(pop, { sheet });
    return sheet;
}

function placePop() {
    const t = currentTarget();
    if (!t) return closePop(false);
    const phone = phoneFrame(t.el);
    const view = phone ? phone.getBoundingClientRect() : new DOMRect(0, 0, innerWidth, innerHeight);
    if (updatePopLayout()) {
        // ST's mobile body is fixed; its transformed HTML can have zero height.
        // Convert that containing block's bottom to the viewport bottom, while
        // leaving CSS in charge of content height, keyboard inset and animation.
        const bounds = fixedOrigin(pop.parentNode);
        pop.style.setProperty('--avm-sheet-left', `${view.left - bounds.left}px`);
        pop.style.setProperty('--avm-sheet-bottom', `${bounds.bottom - view.bottom}px`);
        if (phone) pop.style.setProperty('width', `${view.width}px`, 'important');
        // An inset:0 backdrop would collapse against that same zero-height root.
        placeFixed(backdrop, view.left, view.top);
        return;
    }
    const rect = phoneRect(anchorEl());
    const width = Math.min(340, view.width - 16);
    pop.style.width = `${width}px`;
    const left = Math.max(view.left + 8, Math.min(rect.left, view.right - width - 8));
    const h = pop.offsetHeight;
    const below = view.bottom - rect.bottom - 8 >= h || rect.top < view.top + view.height / 2;
    const top = below ? Math.min(rect.bottom + 6, view.bottom - h - 8) : Math.max(view.top + 8, rect.top - h - 6);
    placeFixed(pop, left, top);
}

function openPop() {
    const t = currentTarget();
    if (!t) return;
    ensurePop();
    pop.removeAttribute('style');
    const sheet = updatePopLayout();
    popIndex = 0;
    popPage = 0;
    popTag = '';
    const input = pop.querySelector('input');
    input.value = '';
    renderPopList();
    placePop();
    if (sheet) {
        // Drop the keyboard so the whole list is visible; the field stays the fill target.
        // Searching is one tap away in the sheet.
        t.el.blur();
    } else {
        input.focus({ preventScroll: true });
    }
    updatePill();
}

function closePop(refocus = false) {
    if (!pop?.isConnected) return;
    displayedUsable = [];
    pop.remove();
    backdrop?.remove();
    pill?.classList.remove('is-open');
    if (!pillShown) setShield(false);
    if (refocus && !isCompact() && target?.el.isConnected) target.el.focus({ preventScroll: true });
}

function togglePop() {
    if (pop?.isConnected) closePop(true);
    else openPop();
}

async function pick(id) {
    const p = store.get(id);
    const el = target?.el;
    closePop(false);
    if (p && el) {
        await fillProfile(p, el);
        if (!isCompact()) el.focus({ preventScroll: true });
    }
}

function onPopKey(e) {
    if (!['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(e.key)) return;
    // The field went away (its window closed) while the picker was open.
    if (!currentTarget()) {
        if (e.key === 'Escape') e.preventDefault();
        return closePop(false);
    }
    const usable = displayedUsable;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!usable.length) return;
        if (popIndex < 0) popIndex = e.key === 'ArrowDown' ? 0 : usable.length - 1;
        else popIndex = (popIndex + (e.key === 'ArrowDown' ? 1 : -1) + usable.length) % usable.length;
        const nextPage = Math.floor(popIndex / PICKER_PAGE_SIZE);
        if (nextPage !== popPage) {
            popPage = nextPage;
            renderPopList();
        } else {
            const previous = pop.querySelector('.avm-row.is-active');
            previous?.classList.remove('is-active');
            previous?.setAttribute('aria-selected', 'false');
            const current = pop.querySelectorAll('.avm-row')[popIndex % PICKER_PAGE_SIZE];
            current.classList.add('is-active');
            current.setAttribute('aria-selected', 'true');
            current.scrollIntoView({ block: 'nearest' });
        }
    } else if (e.key === 'Enter') {
        e.preventDefault();
        if (usable[popIndex]) pick(usable[popIndex].id);
    } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closePop(true);
    }
}

// ---------- page listeners ----------

// Shadow roots need their own listeners:
//   - `change` is not composed, so it never leaves the shadow root.
//   - focus moving between two inputs of the same shadow root retargets to host -> host, and the browser
//     does not deliver that to `document` at all. Without these, the key button only showed up once focus
//     came from outside the plugin's window.
// Roots are picked up on the first pointerdown / focus inside them, which do reach `document`.
const watchedRoots = new WeakSet();
function watchShadowRoot(el) {
    for (let root = shadowRootOf(el); root; root = shadowRootOf(root.host)) {
        if (watchedRoots.has(root)) continue;
        watchedRoots.add(root);
        knownRoots.add(root);
        root.addEventListener('change', onChange, true);
        root.addEventListener('focusin', onFocusIn, true);
        root.addEventListener('focusout', onFocusOut, true);
    }
}

// The same event can reach both a shadow root listener and the document listener; handle it once.
const seenEvents = new WeakSet();
const firstTime = e => !seenEvents.has(e) && !!seenEvents.add(e);

function onFocusIn(e) {
    if (!firstTime(e)) return;
    // Inside a shadow root e.target is only the host; the real input is first in the composed path.
    const el = eventTarget(e);
    if (el?.nodeType !== 1 || el.closest('.avm-root')) return;
    watchShadowRoot(el);
    const kind = classifyElement(el);
    if (!kind) {
        hidePill();
        closePop(false);
        if (phoneFrame(el)) { target = null; emit(); }
        return;
    }
    if (target?.el !== el) closePop(false);
    const urlField = kind === KIND.KEY ? findPartner(el, KIND.URL) : null;
    target = { el, kind, anchor: urlField || el };
    rememberField(el);
    showPill();
    emit();
    // The phone renders an empty key box with a masked hint for an existing key.
    // Focusing that box is not a request to replace its saved credential.
    if (/已保存/.test(phoneFields(el)?.key?.placeholder || '')) return;
    // A script that restored a saved key into this field: record where it is used.
    try {
        autoBind(el, kind);
    } catch (err) {
        console.warn('[API Vault] auto-binding failed', err);
    }
    const refresh = store.options.autoSync ? refreshStale(el, kind) : Promise.resolve();
    refresh
        .catch(err => console.warn('[API Vault] refreshing bound field failed', err))
        .then(() => maybeAutoFill(el))
        .catch(err => console.warn('[API Vault] auto-fill failed', err));
}

function onFocusOut(e) {
    if (e && !firstTime(e)) return;
    setTimeout(() => {
        const a = deepActiveElement();
        if (a === target?.el || a?.closest?.('.avm-root')) return;
        if (Date.now() - pressAt < 800 || pop?.isConnected) return;
        hidePill();
    }, 0);
}

async function maybeAutoFill(el) {
    if (!store.options.autoFillBound || el.value.trim()) return;
    const b = fieldBinding(el);
    const p = b && store.get(b.profileId);
    if (p) await fillProfile(p, el, { quiet: true, keepFilled: true });
}

/**
 * A field that holds a saved profile's key without having been filled through the key button (pasted by
 * hand, or restored by a script from its own settings) is bound too, so it shows up under 已绑定的输入框.
 * Returns true when it matched a profile.
 */
function autoBind(el, kind) {
    if (ST_PROXY_FIELDS.has(el.id) || stKeySlot(el)) return false;
    const { key, url, partner } = readPair(el, kind);
    if (key.length < 8 || UUID.test(key)) return false;
    const p = findProfileByPair(store.profiles, key, url);
    if (!p) return false;
    const pairs = [[el, kind]];
    if (partner) pairs.push([partner, other(kind)]);
    const fresh = pairs
        .filter(([f]) => {
            const fp = fingerprint(f);
            return fp && store.binding(fp)?.profileId !== p.id;
        })
        .map(([f, k]) => bindingEntry(f, k, p.id))
        .filter(Boolean);
    if (fresh.length) {
        store.bindMany(fresh);
        linkSoon(p.id);
    }
    return true;
}

/** Offers to save a key the user typed or pasted by hand somewhere. */
function onChange(e) {
    if (!firstTime(e) || filling) return;
    const el = eventTarget(e);
    if (el?.nodeType !== 1 || el.closest('.avm-root')) return;
    const kind = classifyElement(el);
    if (!kind) return;
    if (autoBind(el, kind) || !captureEnabled()) return;
    const { key, url, partner } = readPair(el, kind);
    // Native forms may clear or mask the text as soon as they save. Their persisted source has a stable id.
    if (stKeySlot(kind === KIND.KEY ? el : partner) || ST_PROXY_FIELDS.has(el.id)) return;
    if (key.length < 8 || UUID.test(key) || /\s/.test(key) || /^[*•]+.{0,4}$/.test(key)) return;
    const scope = scopeTitle(el);
    const name = guessName(url, scope);
    offerCaptures([{ name, source: scope || '当前输入框', url, key, saveField() {
        if (findProfileByPair(store.profiles, key, url)) return false;
        const current = el.isConnected && readPair(el, kind);
        if (current && current.key === key && current.url === url) return !!captureFrom(el);
        // A plugin can close its editor immediately after saving. Confirm the pair that the dialog displayed.
        const p = store.upsert({ name, url, key, tags: [] });
        linkSoon(p.id);
        return true;
    } }]);
}

function onPointerDown(e) {
    const t = eventTarget(e);
    // Start watching a plugin's shadow root before its input even gets focus.
    if (t instanceof Element) {
        watchShadowRoot(t);
        noteOpener(t);
    }
    if (!pop?.isConnected) return;
    if (t.closest?.('.avm-pop, .avm-pill, .avm-backdrop') || t === target?.el) return;
    closePop(false);
}

function onKeyDown(e) {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.code !== 'KeyK') return;
    e.preventDefault();
    const inField = currentTarget() && (deepActiveElement() === target.el || pop?.isConnected);
    if (inField) togglePop();
    else openPanel();
}

export function initFill(opts = {}) {
    openPanel = opts.openPanel || openPanel;
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('change', onChange, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    // Phones: the on-screen keyboard moves the visual viewport without a window resize.
    window.visualViewport?.addEventListener('resize', schedule);
    window.visualViewport?.addEventListener('scroll', schedule);
    const clearPhone = doc => {
        if (target?.el.ownerDocument !== doc) return;
        clearTimeout(rescueTimer);
        closePop(false);
        hidePill();
        target = null;
        emit();
    };
    watchPhone({ focusin: onFocusIn, focusout: onFocusOut, change: onChange, pointerdown: onPointerDown,
        keydown: onKeyDown, scroll: schedule }, doc => {
        if (target?.el.ownerDocument !== doc) return;
        if (!currentTarget()) clearPhone(doc);
        else if (pillShown || pop?.isConnected) schedule();
    }, clearPhone);
    store.onChange(() => {
        if (pillShown) updatePill();
        if (pop?.isConnected) renderPopList();
    });
}
