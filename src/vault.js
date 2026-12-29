// Pure data helpers for the vault. No DOM and no SillyTavern globals, so they run under plain Node tests.

export const MODULE = 'apiVault';

export function defaultSettings() {
    return {
        version: 4,
        profiles: [],
        // fingerprint -> { profileId, kind, scope, label, at }
        bindings: {},
        // "<secretKey>:<secretId>" refs already looked at during import, so deleted profiles are not re-imported
        seenRefs: [],
        removedRefs: [],
        options: {
            theme: 'light',
            pill: true,
            autoFillBound: false,
            bindChatPreset: false,
            capture: true,
            // Off: nothing is imported behind the user's back; the "扫描" button lets them pick.
            autoImport: false,
            autoSync: true,
            // After a reload, reconnect to the API that last connected on this device.
            autoConnect: true,
            // One-time default only; the actual preference is ST's native setting.
            presetApiProtectionInitialized: false,
            // Floating key button: on by default on touch screens, where there is no Alt+K.
            fab: 'auto',
            fabPos: null,
            fabSize: 48,
            // Read notice.json and the repo version from GitHub; only "major" notices pop up.
            notices: true,
            // Row of tag buttons under the search box, in the panel list and the fill picker.
            tagBar: false,
            pinActive: false,
            // List order in the panel and the fill picker (see SORTS), and the ids in the user's own order.
            sort: 'recent',
            order: [],
        },
    };
}

/**
 * @param {object} raw saved settings
 * @param {string[]} extIds top-level keys of ST's extension_settings, i.e. other plugins' ids
 */
export function migrate(raw, extIds = []) {
    const base = defaultSettings();
    if (!raw || typeof raw !== 'object') return base;
    const options = { ...base.options, ...(raw.options && typeof raw.options === 'object' ? raw.options : {}) };
    // v1 imported automatically by default; v2 leaves it to the scan button. Reset once for old installs.
    if (!(raw.version >= 2)) options.autoImport = false;
    let profiles = Array.isArray(raw.profiles) ? raw.profiles.map(createProfile) : [];
    // v2 sent "用于酒馆" into ST's API key slot by default; v3 uses proxy presets. Profiles that got a
    // slot only because of that old default go back to the preset route (masked-only keys keep working
    // through their stRef in syncToST).
    if (!(raw.version >= 3)) profiles = profiles.map(p => ({ ...p, syncTarget: '' }));
    // Up to v3 a scan tagged each import with the plugin's settings id ("baibai_image", "st-chatu8",
    // "variables"), which only clutters the tag bar. Drop those once; tags the user typed stay.
    if (!(raw.version >= 4)) {
        const ids = new Set(extIds.filter(id => id !== MODULE));
        profiles = profiles.map(p => {
            const sources = new Set(p.extRefs.map(r => r.source));
            return { ...p, tags: p.tags.filter(t => !ids.has(t) && !sources.has(t)) };
        });
    }
    return {
        version: 4,
        profiles,
        bindings: raw.bindings && typeof raw.bindings === 'object' ? { ...raw.bindings } : {},
        seenRefs: Array.isArray(raw.seenRefs) ? raw.seenRefs.filter(x => typeof x === 'string') : [],
        removedRefs: stringRefs(raw.removedRefs),
        options,
    };
}

const str = v => (typeof v === 'string' ? v.trim() : '');
const num = (v, d) => (Number.isFinite(v) ? v : d);
const stringRefs = values => Array.isArray(values) ? [...new Set(values.filter(v => typeof v === 'string' && v))] : [];

export function extImportRef(source, key, url) {
    return 'ext:' + source + ':' + hashKey(key + '\n' + urlIdentity(url));
}

export function profileImportRefs(p) {
    const refs = new Set(p.importRefs);
    for (const row of p.keyRing || []) if (row.ref) refs.add(row.ref.key + ':' + row.ref.id);
    if (p.stRef?.id) refs.add(p.stRef.key + ':' + p.stRef.id);
    if (p.proxyRef?.hash) refs.add('proxy:' + p.proxyRef.hash);
    if (p.key) {
        for (const r of p.extRefs) refs.add(extImportRef(r.source, p.key, r.urlSeen ?? p.url));
    }
    return refs;
}

export function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// p.key stays the sole credential read by fills, probes and plugin sync.
// Never attach a secret id to another value when the user edits a row.
export function keySelection(p, index) {
    const row = p.keyRing?.[index];
    if (!row?.value) throw new Error('请先填写这把密钥');
    return { keyIndex: index, key: row.value };
}

function normalizeKeys(p) {
    const rows = Array.isArray(p.keyRing) && p.keyRing.length ? p.keyRing : [{}];
    const keyIndex = Number.isInteger(p.keyIndex) && p.keyIndex >= 0 && p.keyIndex < rows.length ? p.keyIndex : 0;
    const keyRing = rows.map((r, i) => {
        const value = i === keyIndex && typeof p.key === 'string' ? str(p.key) : str(r?.value);
        const row = { value, note: str(r?.note) };
        // Older versions only marked proxy additions with this default note.
        if (value === r?.value && (r?.fromSync === true || (r?.fromSync == null && r?.note === '酒馆更新' && p.proxyRef))) row.fromSync = true;
        if (value && value === r?.value && r.ref?.id && typeof r.ref.key === 'string') row.ref = { key: r.ref.key, id: r.ref.id };
        if (i === keyIndex && value && p.stRef?.id && !p.stMissing && p.syncedHash === hashKey(value)) {
            row.ref = { key: p.stRef.key, id: p.stRef.id };
        }
        return row;
    });
    return { keyRing, keyIndex, key: keyRing[keyIndex].value };
}

export function createProfile(p = {}) {
    const now = Date.now();
    return {
        id: str(p.id) || uid(),
        name: str(p.name) || guessName(p.url),
        url: str(p.url),
        ...normalizeKeys(p),
        apiMode: p.apiMode === 'tc' ? 'tc' : 'cc',
        apiSource: str(p.apiSource),
        // masked value shown by SillyTavern when the raw key cannot be read
        keyHint: str(p.keyHint),
        importRefs: stringRefs(p.importRefs),
        model: str(p.model),
        chatPreset: typeof p.chatPreset === 'string' ? p.chatPreset : '',
        tags: Array.isArray(p.tags) ? [...new Set(p.tags.map(str).filter(Boolean))] : [],
        note: typeof p.note === 'string' ? p.note : '',
        stRef: p.stRef && typeof p.stRef.key === 'string' ? { key: p.stRef.key, id: p.stRef.id ?? null } : null,
        // last label seen on the ST secret, so a rename in ST can be told apart from a rename here
        stLabel: str(p.stLabel),
        // The saved connection name can differ from a local title and a shared key's label.
        connectionName: str(p.connectionName),
        stMissing: !!p.stMissing,
        // ST reverse proxy preset this profile mirrors; hash of url+password tells a rename in ST from a delete
        proxyRef: p.proxyRef && typeof p.proxyRef.name === 'string' ? { name: p.proxyRef.name, hash: str(p.proxyRef.hash) } : null,
        proxyMissing: !!p.proxyMissing,
        // name was derived (host / extension id), so a real name found later may replace it
        nameAuto: p.nameAuto === undefined ? looksDerivedName(p) : !!p.nameAuto,
        syncTarget: str(p.syncTarget),
        proxyProtocol: !p.syncTarget && ['makersuite', 'openai'].includes(p.proxyProtocol) ? p.proxyProtocol : '',
        syncedHash: str(p.syncedHash),
        // places in other extensions' settings that hold this key
        extRefs: Array.isArray(p.extRefs) ? p.extRefs.map(normExtRef).filter(Boolean) : [],
        // hashes of keys this profile held before, so plugin fields still showing an old one can be refreshed
        prevKeys: Array.isArray(p.prevKeys) ? p.prevKeys.filter(h => typeof h === 'string' && h).slice(-10) : [],
        models: Array.isArray(p.models) ? p.models.filter(m => typeof m === 'string' && m).slice(0, 2000) : [],
        // models starred in the model list of this profile; they are listed first
        favModels: Array.isArray(p.favModels) ? [...new Set(p.favModels.filter(m => typeof m === 'string' && m))].slice(0, 200) : [],
        modelsAt: num(p.modelsAt, 0),
        health: normHealth(p.health),
        createdAt: num(p.createdAt, now),
        updatedAt: num(p.updatedAt, now),
        usedAt: num(p.usedAt, 0),
        useCount: num(p.useCount, 0),
    };
}

/** Older profiles have no nameAuto flag; treat host names and source tags as derived. */
function looksDerivedName(p) {
    const name = str(p.name);
    if (!name) return true;
    if (str(p.url) && name === guessName(p.url)) return true;
    return Array.isArray(p.tags) && p.tags.some(t => str(t) === name);
}

function normHealth(h) {
    if (!h || typeof h !== 'object') return null;
    return { ok: !!h.ok, ms: num(h.ms, 0), at: num(h.at, 0), count: num(h.count, 0), error: str(h.error), base: str(h.base) };
}

/**
 * extension_settings entries that belong to SillyTavern itself, not to a plugin's API config.
 * Connection Manager profiles hold a secret *id* and a proxy preset name, and ST applies them as a whole,
 * so the vault must never import or write back into them.
 */
export const ST_OWNED_SETTINGS = new Set(['connectionManager']);

function normExtRef(r) {
    if (!r || !Array.isArray(r.segs) || !str(r.keyProp)) return null;
    if (ST_OWNED_SETTINGS.has(String(r.segs[0]))) return null;
    return {
        segs: r.segs.map(String), keyProp: str(r.keyProp), urlProp: str(r.urlProp), source: str(r.source), hash: str(r.hash),
        urlSeen: typeof r.urlSeen === 'string' ? r.urlSeen : undefined,
        nameProp: str(r.nameProp), nameSeen: str(r.nameSeen),
        // a note the user gave this place in the bound-fields list
        alias: str(r.alias).slice(0, 40),
    };
}

/** Stable id of an extension settings location, e.g. "translate.nested.apiKey". */
export function extRefId(r) {
    return [...r.segs, r.keyProp].join('.');
}

/**
 * Whether a bound plugin field still holds what the profile has now.
 * 'ok' / 'stale', or '' for bindings made before fills were recorded (and masked-only keys).
 */
export function bindingStatus(b, p) {
    const want = b?.kind === 'url' ? p?.url : p?.key;
    if (!b?.valueHash || !want) return '';
    return b.valueHash === hashKey(want) ? 'ok' : 'stale';
}

export function normalizeUrl(url) {
    let s = str(url);
    if (!s) return '';
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
    return s.replace(/\/+$/, '');
}

export function hostOf(url) {
    try {
        return new URL(normalizeUrl(url)).host;
    } catch {
        return '';
    }
}

/** URL parsing normalizes host/protocol casing, but paths and queries remain case-sensitive. */
export function urlIdentity(url) {
    const value = normalizeUrl(url);
    if (!value) return '';
    try { return new URL(value).href; } catch { return value; }
}

export function sameUrl(a, b) {
    const x = urlIdentity(a);
    return !!x && x === urlIdentity(b);
}

export function guessName(url, fallback = '新配置') {
    const host = hostOf(url);
    if (host) return host.replace(/^(api|www|openai)\./i, '');
    return str(fallback) || '新配置';
}

export function maskKey(key) {
    const s = str(key);
    if (!s) return '';
    if (s.length <= 8) return '•'.repeat(s.length);
    return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

/** Non-cryptographic hash, only used to notice that a key changed since the last sync. */
export function hashKey(s) {
    let h = 5381;
    for (const ch of String(s)) h = ((h << 5) + h + ch.codePointAt(0)) >>> 0;
    return h.toString(16);
}

/** Whether a full key matches the masked form SillyTavern returns, e.g. "*******abc". */
export function maskMatches(key, masked) {
    const k = str(key);
    const m = str(masked);
    if (!k || !m) return false;
    if (!m.includes('*')) return k === m;
    const tail = m.replace(/^\*+/, '');
    return tail.length >= 3 && k.length > 10 && k.endsWith(tail);
}

export function parseTags(text) {
    return [...new Set(String(text || '').split(/[,，、\s]+/).map(t => t.trim()).filter(Boolean))];
}

export function findProfileByKey(profiles, key) {
    const k = str(key);
    return k ? profiles.find(p => p.key === k) || null : null;
}

/** Same key at the same address. One key used on two different relays stays two profiles. */
export function findProfileByPair(profiles, key, url) {
    const k = str(key);
    if (!k) return null;
    return profiles.find(p => p.key === k && (!p.url || !str(url) || sameUrl(p.url, url))) || null;
}

/** Hash of a proxy preset's contents, to recognise it after a rename in ST. */
export function proxyHash(url, password) {
    return hashKey(`${str(url)}\n${str(password)}`);
}

/** Same key means duplicate. Without a key, the same URL (with no key either) is a duplicate. */
export function findDuplicate(profiles, { url, key }) {
    if (str(key)) return findProfileByKey(profiles, key);
    if (!str(url)) return null;
    return profiles.find(p => !p.key && sameUrl(p.url, url)) || null;
}

// The host uses a localized date/time as its default label. Keep dated names like "2026-12 主力卡".
const AUTO_DATE = /^(?:\d{4}[/.-]\d{1,2}[/.-]\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}年\d{1,2}月\d{1,2}日)(?:[,，]?\s*(?:上午|下午|中午|早上|凌晨|晚上|am|pm)?\s*\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?)?$/i;
export function niceLabel(value, key = '') {
    const label = str(value);
    if (AUTO_DATE.test(label) || (key && label.includes(key)) || /\bsk-[\w-]{16,}/i.test(label)) return '';
    return label;
}

// Use only the label of the exact linked secret. TT labelSnapshot can include a key value.
export function sourceNames(p) {
    const seen = new Set([str(p.name)]);
    const names = [];
    const add = (title, value) => {
        if (!value || seen.has(value)) return;
        seen.add(value);
        names.push([title, value]);
    };
    add('保存名', str(p.connectionName));
    if (p.stRef && !p.stMissing) add('密钥备注', niceLabel(p.stLabel ?? p.label, p.key));
    if (p.proxyRef && !p.proxyMissing) add('代理预设', str(p.proxyRef.name));
    return names;
}

export function sourceNamesHtml(p) {
    return sourceNames(p).map(([title, value]) =>
        `<span class="avm-source-name">${title} · ${esc(value)}</span>`).join('');
}

export function searchProfiles(profiles, query) {
    const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [...profiles];
    return profiles.filter(p => {
        const aliases = sourceNames(p).map(([, name]) => name).join(' ');
        const hay = `${p.name} ${aliases} ${p.url} ${p.model} ${p.tags.join(' ')} ${p.note} ${(p.keyRing || []).map(k => k.note).join(' ')}`.toLowerCase();
        return words.every(w => hay.includes(w));
    });
}

/** List orders the user can pick, [value, label]. "custom" is the drag / arrow order. */
export const SORTS = [
    ['recent', '最近使用'],
    ['frequent', '最常用'],
    ['newest', '最新添加'],
    ['name', '名称顺序'],
    ['custom', '自定义顺序'],
];
export const normalizeSort = s => (SORTS.some(([v]) => v === s) ? s : 'recent');

const byName = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });

/**
 * @param {string} [mode] one of SORTS; defaults to most recently used.
 * @param {string[]} [order] profile ids in the user's own order, for "custom". Unlisted ones go last, newest first.
 */
export function sortProfiles(profiles, mode = 'recent', order = []) {
    const recent = (a, b) => (b.usedAt - a.usedAt) || (b.createdAt - a.createdAt);
    const pos = new Map(order.map((id, i) => [id, i]));
    const cmp = {
        recent,
        frequent: (a, b) => (b.useCount - a.useCount) || recent(a, b),
        newest: (a, b) => b.createdAt - a.createdAt,
        name: (a, b) => byName.compare(a.name, b.name) || recent(a, b),
        custom: (a, b) => (pos.get(a.id) ?? Infinity) - (pos.get(b.id) ?? Infinity) || b.createdAt - a.createdAt,
    }[normalizeSort(mode)];
    return [...profiles].sort(cmp);
}

/**
 * Moves `id` one step up or down in the custom order. The order starts from what the user sees now
 * (`shown`), so switching to "自定义顺序" for the first time keeps the current list as the starting point.
 */
export function moveInOrder(order, shown, id, step) {
    const ids = shown.map(p => p.id);
    const list = [...order.filter(x => ids.includes(x)), ...ids.filter(x => !order.includes(x))];
    const i = list.indexOf(id);
    const j = i + step;
    if (i < 0 || j < 0 || j >= list.length) return null;
    [list[i], list[j]] = [list[j], list[i]];
    // Keep ids hidden by a search / tag filter where they were.
    return [...list, ...order.filter(x => !ids.includes(x))];
}

/** Tags in use, most used first. */
export function tagList(profiles) {
    const count = new Map();
    for (const p of profiles) for (const t of p.tags) count.set(t, (count.get(t) || 0) + 1);
    return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
}

/** Wrapping row of tag filter buttons, used by the panel list and the fill picker. */
export function tagBarHtml(tags, current, total) {
    if (!tags.length) return '';
    return `<div class="avm-tags" role="group" aria-label="按标签筛选">
        <button type="button" class="avm-tag-btn${current ? '' : ' is-on'}" data-tag="" aria-pressed="${!current}">全部${total ? ` ${total}` : ''}</button>
        ${tags.map(x => `<button type="button" class="avm-tag-btn${x === current ? ' is-on' : ''}" data-tag="${esc(x)}" aria-pressed="${x === current}">${esc(x)}</button>`).join('')}
    </div>`;
}

/** Splits a model list into the starred ones and the rest, both in list order. */
export function splitFavorites(models, favs) {
    const set = new Set(favs);
    return { fav: models.filter(m => set.has(m)), rest: models.filter(m => !set.has(m)) };
}

/**
 * Groups profiles by host for a batch test: different sites are tested at the same time,
 * several keys on one site one after another, so that site does not see a burst of requests.
 */
export function hostQueues(profiles) {
    const groups = new Map();
    for (const p of profiles) {
        const host = hostOf(p.url) || `#${p.id}`;
        groups.set(host, [...(groups.get(host) || []), p]);
    }
    return [...groups.values()];
}

// Stops at CJK text and full-width punctuation, so "https://a.com/v1密钥：sk-..." splits cleanly.
const URL_IN_TEXT = /https?:\/\/[^\s"'<>　-鿿＀-￯]+/i;
const KEY_PREFIX = /^(sk|ak|pk|rk|gsk|xai|cr|key)[-_]|^AIza/i;

/**
 * Pulls a URL and an API key out of a blob of pasted text,
 * e.g. "地址: https://api.openai.com/v1  密钥: sk-abc..." -> { url, key }.
 */
export function parseCredentialText(text) {
    const s = String(text || '');
    const m = s.match(URL_IN_TEXT);
    const url = m ? m[0].replace(/[),.;]+$/, '') : '';
    const rest = m ? s.replace(m[0], ' ') : s;
    const tokens = rest.split(/[\s"'`,;，；：:|、=]+/).filter(Boolean);
    const looksKey = t => /^[\w\-.]{16,}$/.test(t) && /\d/.test(t) && /[a-z]/i.test(t);
    const key = tokens.find(t => KEY_PREFIX.test(t) && looksKey(t)) || tokens.find(looksKey) || '';
    return { url, key };
}

/** Model ids from any of the common /models response shapes (OpenAI, Gemini, Cohere, bare arrays). */
export function parseModelList(data) {
    const list = [data, data?.data, data?.models, data?.data?.data].find(Array.isArray) || [];
    const ids = list
        .map(m => (typeof m === 'string' ? m : m?.id || m?.name || ''))
        .map(s => String(s).trim().replace(/^models\//, ''))
        .filter(Boolean);
    return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

/**
 * Base URLs worth trying for a user-entered address. People often paste the site root
 * or a full ".../chat/completions" endpoint, so strip that and also try "/v1".
 */
export function baseCandidates(url) {
    const u = normalizeUrl(url).replace(/\/(chat\/completions|completions|models|messages)$/i, '');
    if (!u) return [];
    let path = '';
    try {
        path = new URL(u).pathname;
    } catch {
        return [u];
    }
    if (/\/v\d+[a-z0-9]*$/i.test(path) || /googleapis\.com$/i.test(hostOf(u))) return [u];
    return [u, `${u}/v1`];
}

/** Plain-language reason for a failed API request. */
export function httpMessage(status) {
    if (status === 401 || status === 403) return `密钥无效或没有权限（${status}）`;
    if (status === 404) return '地址不对，找不到模型列表（404）';
    if (status === 429) return '请求太频繁或额度用完了（429）';
    if (status >= 500) return `服务端出错（${status}）`;
    return `请求失败（${status}）`;
}

export function colorFor(seed) {
    let h = 0;
    for (const ch of String(seed || '?')) h = (h * 31 + ch.codePointAt(0)) % 360;
    return `hsl(${h} 62% 58%)`;
}

export function initials(name) {
    const s = str(name);
    if (!s) return '?';
    if (/[㐀-鿿]/.test(s[0])) return s[0];
    const words = s.split(/[\s·\-_./]+/).filter(Boolean);
    return (words.length > 1 ? words[0][0] + words[1][0] : s.slice(0, 2)).toUpperCase();
}

export function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- versions and announcements (notice.json) ----------

/** Compares dotted versions numerically: 1 when a is newer, -1 when older, 0 when equal. */
export function compareVersions(a, b) {
    const pa = String(a || '').split(/[.-]/).map(n => parseInt(n, 10) || 0);
    const pb = String(b || '').split(/[.-]/).map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] || 0) - (pb[i] || 0);
        if (d) return d > 0 ? 1 : -1;
    }
    return 0;
}

/** notice.json -> clean list, newest version first. Entries without a version are dropped. */
export function normNotices(raw) {
    const list = Array.isArray(raw?.notices) ? raw.notices : [];
    return list
        .filter(n => n && typeof n === 'object' && str(n.version))
        .map(n => ({
            id: str(n.id) || str(n.version),
            version: str(n.version),
            major: n.major === true || n.level === 'major',
            title: str(n.title),
            date: str(n.date),
            content: typeof n.content === 'string' ? n.content : '',
        }))
        .sort((a, b) => compareVersions(b.version, a.version));
}

/** The newest major notice for a version above the installed one that the user has not turned down. */
export function majorNoticeToPrompt(notices, localVersion, dismissed = []) {
    return notices.find(n => n.major && compareVersions(n.version, localVersion) > 0 && !dismissed.includes(n.id)) || null;
}

/** The major notice of the version now installed, shown once after updating to it. */
export function noticeForInstalled(notices, localVersion, shown = []) {
    return notices.find(n => n.major && compareVersions(n.version, localVersion) === 0 && !shown.includes(n.id)) || null;
}

/**
 * A small, safe subset of Markdown for announcements: "#" headings, "-" lists, **bold** and
 * [links](https://...). Everything is escaped first, so a notice cannot carry HTML or scripts.
 */
export function renderNotice(md) {
    const inline = s => esc(s)
        .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    const out = [];
    let list = false;
    for (const raw of String(md || '').split(/\r?\n/)) {
        const line = raw.trim();
        const item = line.match(/^[-*]\s+(.*)$/);
        if (!item && list) {
            out.push('</ul>');
            list = false;
        }
        if (!line) continue;
        if (item) {
            if (!list) out.push('<ul>');
            list = true;
            out.push(`<li>${inline(item[1])}</li>`);
            continue;
        }
        const h = line.match(/^#{1,4}\s+(.*)$/);
        out.push(h ? `<h4>${inline(h[1])}</h4>` : `<p>${inline(line)}</p>`);
    }
    if (list) out.push('</ul>');
    return out.join('');
}
