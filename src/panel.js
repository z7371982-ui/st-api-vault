// The manager panel: a side dock that lists profiles, edits them, imports from SillyTavern
// and always shows which field a click on "填入" would go to.
import { store } from './store.js';
import { makeBackup, readBackup, restoreBackup, MAX_BACKUP_BYTES } from './backup.js';
import { st } from './st.js';
import { presetProtection } from './preset.js';
import { collectCandidates, importItems, syncToST, resolveKey, pushProfile, reconcile, isActiveInST, linkExtensionsFor } from './sync.js';
import { probe } from './probe.js';
import { KIND_LABEL, syncBinding, syncProfileFields } from './fill.js';
import { isCompact, isTouch, swipeToClose, trackViewport, syncViewport, createFab, normalizeFabSize } from './sheet.js';
import { updateState, onUpdateState, checkForUpdates, runUpdate, showChangelog, updateBadges } from './update.js';
import {
    esc, maskKey, hostOf, colorFor, initials, searchProfiles, sortProfiles, SORTS, normalizeSort, moveInOrder,
    parseTags, parseCredentialText, findDuplicate, normalizeUrl, bindingStatus, extRefId,
    tagList, tagBarHtml, splitFavorites, hostQueues, urlIdentity,
} from './vault.js';

const TITLE = '通用钥匙API管理器';
const THEMES = [
    ['light', '日间', 'sun'],
    ['dark', '夜间', 'moon'],
    ['auto', '跟随酒馆', 'wand-magic-sparkles'],
];
const normalizeTheme = value => THEMES.some(([name]) => name === value) ? value : 'light';

function applyTheme() {
    // Inherited CSS tokens reach the picker even when it mounts inside a shadow root.
    document.documentElement.dataset.avmTheme = normalizeTheme(store.options.theme);
}

let ctx = null;
let root = null;
let view = 'list'; // list | edit | import | settings
let editId = null;
let query = '';
const PAGE_SIZE = 40;
let listPage = 0;
let reviewCopies = false;
let tag = '';
let importState = null; // { loading, canView, items, picked:Set }
let backupBusy = false;
let backupMessage = '';
let backupSkipped = [];
// Editor-only state for the connection test, kept outside the form so re-renders do not lose it.
let probeState = null; // { busy, ok, text, models:string[] }
let editorEpoch = 0;
let queryComposing = false;
let fabSizeEditing = false;
let fabRenderPending = false;
const testing = new Set(); // profile ids with a card-level test running
let armedDelete = null; // profile id whose delete button is waiting for the confirming second tap
let armTimer = 0;
// Batch mode in the list: cards get a checkbox, a bar at the bottom deletes the checked ones.
let selecting = false;
const selected = new Set(); // profile ids
// Duplicate-key cleanup in ST, kept outside the button so a re-render mid-run keeps showing progress.
let dedupeJob = null; // { done, total }

// ---------- helpers ----------

async function copy(text, what) {
    if (!text) return;
    try {
        await navigator.clipboard.writeText(text);
    } catch {
        const focused = document.activeElement;
        const ta = Object.assign(document.createElement('textarea'), { value: text });
        ta.style.cssText = 'position:fixed;opacity:0';
        (root.closest('dialog[open]') || document.body).append(ta);
        let copied = false;
        try {
            ta.focus({ preventScroll: true });
            ta.select();
            copied = document.execCommand('copy');
        } catch { /* Report failure below. */ }
        finally {
            ta.remove();
            focused?.focus({ preventScroll: true });
        }
        if (!copied) return toastr.error('复制失败，请在编辑页手动选择并复制', TITLE);
    }
    toastr.success(`${what}已复制`, TITLE, { timeOut: 1200 });
}

async function confirmDialog(title, text) {
    try {
        if (ctx.Popup?.show?.confirm) return !!(await ctx.Popup.show.confirm(title, text));
    } catch { /* fall through */ }
    return window.confirm(`${title}\n\n${text}`);
}

function relTime(ts) {
    if (!ts) return '从未使用';
    const s = (Date.now() - ts) / 1000;
    if (s < 60) return '刚刚用过';
    if (s < 3600) return `${Math.floor(s / 60)} 分钟前用过`;
    if (s < 86400) return `${Math.floor(s / 3600)} 小时前用过`;
    return `${Math.floor(s / 86400)} 天前用过`;
}

function healthBadge(p) {
    if (testing.has(p.id)) return '<span class="avm-badge"><i class="fa-solid fa-spinner fa-spin"></i>测试中</span>';
    const h = p.health;
    if (!h) return '';
    const when = relTime(h.at).replace('用过', '测试');
    if (h.ok) {
        return `<span class="avm-badge is-ok" title="${esc(`${when} · ${h.count} 个模型 · ${h.base}`)}"><i class="fa-solid fa-circle-check"></i>${h.ms}ms · ${h.count} 模型</span>`;
    }
    return `<span class="avm-badge is-bad" title="${esc(`${when}：${h.error}`)}"><i class="fa-solid fa-circle-xmark"></i>连接失败</span>`;
}

function activeTitle(p) {
    if (p.proxyRef && !p.proxyMissing && !(p.stRef && !p.stMissing)) return `酒馆当前选中的代理预设是「${p.proxyRef.name}」`;
    return `酒馆「${st.providerName(p.stRef?.key)}」当前正在用这个密钥`;
}

function allTags() {
    return tagList(store.profiles);
}

/** The tag a filter is set to, or '' when the tag bar is off or the tag no longer exists. */
function activeTag() {
    return store.options.tagBar && allTags().includes(tag) ? tag : '';
}

/** Profiles the list shows right now: search and tag filter applied. */
function shownProfiles() {
    const t = activeTag();
    let profiles = store.profiles;
    if (reviewCopies) {
        const groups = new Map();
        for (const p of profiles) {
            if (!p.key && !(p.stRef && p.keyHint)) continue;
            const id = JSON.stringify([p.stRef?.key || '', urlIdentity(p.url), p.key ? 'raw' : 'mask', p.key || p.keyHint]);
            if (!groups.has(id)) groups.set(id, []);
            groups.get(id).push(p);
        }
        profiles = [...groups.values()].filter(g => g.length > 1).flat();
    }
    const found = searchProfiles(profiles, query);
    const list = reviewCopies ? found : sortProfiles(found, store.options.sort, store.options.order);
    return t ? list.filter(p => p.tags.includes(t)) : list;
}

function lastPage(n) {
    return Math.max(0, Math.ceil(n / PAGE_SIZE) - 1);
}

function pageControls(page, n) {
    const last = lastPage(n);
    if (!last) return '';
    return `<nav class="avm-pages" aria-label="列表翻页">
        <button type="button" class="avm-btn" data-act="prev-page" ${page ? '' : 'disabled'}>上一页</button>
        <span>${page + 1} / ${last + 1}</span>
        <button type="button" class="avm-btn" data-act="next-page" ${page < last ? '' : 'disabled'}>下一页</button></nav>`;
}

// ---------- rendering ----------

// Filling happens at the field itself (the key button next to it), because a plugin's popup
// usually covers this panel. The panel only explains how.
function fillTip() {
    return `<div class="avm-target is-idle">
        <i class="fa-solid fa-key"></i>
        <span>要填进插件：点插件里的地址或密钥框，框边会出现钥匙按钮，点它选配置就行</span>
    </div>`;
}

function card(p, bindings) {
    const out = store.isOutOfSync(p);
    const synced = p.stRef && !out;
    const keyText = maskKey(p.key) || (p.keyHint ? `${p.keyHint}` : '');
    const active = isActiveInST(p);
    const badges = [
        healthBadge(p),
        active ? `<span class="avm-badge is-accent" title="${esc(activeTitle(p))}"><i class="fa-solid fa-bolt"></i>酒馆在用</span>` : '',
        p.proxyRef && !p.proxyMissing ? `<span class="avm-badge is-ok" title="${esc(`酒馆的反向代理预设「${p.proxyRef.name}」，在这里改了会同步回去`)}"><i class="fa-solid fa-route"></i>代理预设</span>` : '',
        p.proxyMissing ? '<span class="avm-badge is-warn" title="酒馆里这个代理预设已被删除"><i class="fa-solid fa-unlink"></i>预设已删除</span>' : '',
        p.stMissing ? '<span class="avm-badge is-warn" title="酒馆里这条密钥已被删除，点「用于酒馆」可以重新写入"><i class="fa-solid fa-unlink"></i>酒馆已删除</span>' : '',
        p.extRefs.length ? `<span class="avm-badge" title="${esc(`同步到：${[...new Set(p.extRefs.map(r => r.source))].join('、')}`)}"><i class="fa-solid fa-puzzle-piece"></i>${p.extRefs.length} 个扩展</span>` : '',
        synced && !active && !p.stMissing ? `<span class="avm-badge is-ok" title="已存进酒馆：${esc(st.providerName(p.stRef.key))}"><i class="fa-solid fa-link"></i>酒馆</span>` : '',
        out ? '<span class="avm-badge is-warn" title="密钥改过，酒馆里还是旧的"><i class="fa-solid fa-rotate"></i>待同步</span>' : '',
        !p.key && p.stRef ? '<span class="avm-badge" title="酒馆只给了掩码，只能在酒馆内切换使用"><i class="fa-solid fa-lock"></i>仅酒馆</span>' : '',
        bindings.length ? `<span class="avm-badge" title="${esc(bindings.map(([, b]) => b.place?.plugin || b.scope || b.label).filter(Boolean).join('、'))}"><i class="fa-solid fa-thumbtack"></i>${bindings.length} 处</span>` : '',
    ].join('');

    const picked = selecting && selected.has(p.id);
    return `<article class="avm-card${selecting ? ' is-selecting' : ''}${picked ? ' is-picked' : ''}" data-id="${esc(p.id)}">
        <div class="avm-card-head">
            ${selecting ? `<input type="checkbox" class="avm-card-check" data-role="select" ${picked ? 'checked' : ''} aria-label="选择 ${esc(p.name)}">` : ''}
            <span class="avm-avatar" style="--c:${colorFor(p.name)}">${esc(initials(p.name))}</span>
            <div class="avm-card-title">
                <div class="avm-card-name">${esc(p.name)}</div>
                <div class="avm-card-host">${esc(hostOf(p.url) || '未填地址')}${p.model ? ` · ${esc(p.model)}` : ''}</div>
                ${reviewCopies ? `<small>记录 ID · ${esc(p.stRef?.id || p.id)}</small>` : ''}
            </div>
            ${selecting ? '' : `${!reviewCopies && normalizeSort(store.options.sort) === 'custom' ? `<span class="avm-move">
                <button type="button" class="avm-icon-btn" data-act="move-up" title="上移" aria-label="上移 ${esc(p.name)}"><i class="fa-solid fa-chevron-up"></i></button>
                <button type="button" class="avm-icon-btn" data-act="move-down" title="下移" aria-label="下移 ${esc(p.name)}"><i class="fa-solid fa-chevron-down"></i></button>
            </span>` : ''}
            <button type="button" class="avm-icon-btn" data-act="edit" title="编辑" aria-label="编辑 ${esc(p.name)}"><i class="fa-solid fa-pen"></i></button>
            ${armedDelete === p.id
                ? `<button type="button" class="avm-btn is-confirm" data-act="card-delete" title="再点一次删除" aria-label="确认删除 ${esc(p.name)}"><i class="fa-solid fa-trash"></i>确认删除</button>`
                : `<button type="button" class="avm-icon-btn is-danger" data-act="card-delete" title="删除" aria-label="删除 ${esc(p.name)}"><i class="fa-solid fa-trash"></i></button>`}`}
        </div>
        <div class="avm-card-fields">
            <button type="button" class="avm-field" data-act="copy-url" ${p.url ? '' : 'disabled'} title="复制地址">
                <i class="fa-solid fa-globe"></i><span>${esc(p.url || '—')}</span><i class="fa-regular fa-copy avm-field-copy"></i>
            </button>
            <button type="button" class="avm-field" data-act="copy-key" ${keyText ? '' : 'disabled'} title="复制密钥">
                <i class="fa-solid fa-key"></i><span class="avm-mono">${esc(keyText || '—')}</span><i class="fa-regular fa-copy avm-field-copy"></i>
            </button>
        </div>
        ${badges || p.tags.length ? `<div class="avm-card-meta">${badges}${p.tags.map(x => `<span class="avm-tag">#${esc(x)}</span>`).join('')}</div>` : ''}
        <div class="avm-card-actions">
            <button type="button" class="avm-btn is-primary" data-act="sync" ${(p.key || (p.stRef && !p.stMissing) || (p.proxyRef && !p.proxyMissing)) && !active ? '' : 'disabled'} title="${active ? '酒馆已经在用这个配置' : '按此配置的「在酒馆里怎么用」设置启用'}">
                <i class="fa-solid fa-plug"></i>${active ? '使用中' : '用于酒馆'}
            </button>
            <button type="button" class="avm-icon-btn" data-act="test" ${testing.has(p.id) ? 'disabled' : ''} title="测试连接并获取模型列表" aria-label="测试 ${esc(p.name)} 的连接">
                <i class="fa-solid fa-stethoscope"></i>
            </button>
            <span class="avm-card-used">${relTime(p.usedAt)}</span>
        </div>
    </article>`;
}

/**
 * Connection block in the editor, modelled on ST's own "连接" button: one /models request
 * tells whether URL + key work and returns the model list. Nothing is generated, so no quota is used.
 */
function testSection(p) {
    const s = probeState;
    const h = !s && p?.health;
    let status = '<div class="avm-test-status"><span class="avm-dot"></span>未连接</div>';
    if (s?.busy) status = '<div class="avm-test-status"><i class="fa-solid fa-spinner fa-spin"></i>正在连接…</div>';
    else if (s?.dirty) status = '<div class="avm-test-status"><span class="avm-dot"></span>配置已更改，尚未测试</div>';
    else if (s) status = `<div class="avm-test-status ${s.ok ? 'is-ok' : 'is-bad'}"><span class="avm-dot"></span>${esc(s.text)}</div>`;
    else if (h) status = `<div class="avm-test-status ${h.ok ? 'is-ok' : 'is-bad'}"><span class="avm-dot"></span>${esc(h.ok
        ? `有效 · ${h.ms}ms · ${h.count} 个模型（${relTime(h.at).replace('用过', '测试')}）`
        : `无效 · ${h.error}`)}</div>`;

    return `<div class="avm-test">
        <div class="avm-test-head">
            <button type="button" class="avm-btn" data-act="probe" ${s?.busy ? 'disabled' : ''} title="和酒馆的「连接」一样，只请求模型列表，不发消息、不消耗额度">
                <i class="fa-solid fa-plug-circle-check"></i>连接
            </button>
            ${status}
        </div>
        <span class="avm-hint">只请求一次模型列表来验证地址和密钥，不会生成内容，不消耗额度。连上后模型可以在下面的「模型」框里直接选。</span>
    </div>`;
}

function listView() {
    const list = shownProfiles();
    listPage = Math.min(listPage, lastPage(list.length));
    const page = list.slice(listPage * PAGE_SIZE, (listPage + 1) * PAGE_SIZE);
    const pageBindings = new Map(page.map(p => [p.id, []]));
    for (const entry of Object.entries(store.settings.bindings)) pageBindings.get(entry[1].profileId)?.push(entry);

    const empty = store.profiles.length
        ? '<div class="avm-empty"><i class="fa-solid fa-magnifying-glass"></i><p>没有匹配的配置</p></div>'
        : `<div class="avm-empty">
            <i class="fa-solid fa-box-open"></i>
            <p>还没有任何 API 配置</p>
            <p class="avm-hint">点「一键扫描」看看酒馆和其他插件里已经存了哪些，想要哪个就勾哪个</p>
            <div class="avm-empty-actions">
                <button type="button" class="avm-btn is-primary" data-act="import"><i class="fa-solid fa-magnifying-glass-plus"></i>一键扫描</button>
                <button type="button" class="avm-btn" data-act="new"><i class="fa-solid fa-plus"></i>手动新建</button>
            </div>
        </div>`;

    return `
        ${store.profiles.length ? fillTip() : ''}
        <div class="avm-toolbar">
            <label class="avm-search">
                <i class="fa-solid fa-magnifying-glass"></i>
                <input type="text" data-role="query" value="${esc(query)}" placeholder="搜索名称、地址、模型、标签" autocomplete="off" spellcheck="false" aria-label="搜索配置">
            </label>
            <button type="button" class="avm-btn" data-act="import" title="扫描酒馆和其他插件里已保存的 API，自己选要导入哪些"><i class="fa-solid fa-magnifying-glass-plus"></i><span class="avm-hide-sm">扫描</span></button>
            <button type="button" class="avm-btn is-primary" data-act="new" title="新建配置"><i class="fa-solid fa-plus"></i><span class="avm-hide-sm">新建</span></button>
        </div>
        ${store.profiles.length ? `<div class="avm-listbar">
            <span class="avm-list-count">${list.length === store.profiles.length ? `共 ${list.length} 个` : `${list.length} / ${store.profiles.length} 个`}</span>
            <label class="avm-chip-control" title="列表排序">
                <i class="fa-solid fa-arrow-down-wide-short" aria-hidden="true"></i>
                <select data-role="sort" aria-label="列表排序" ${reviewCopies ? 'disabled' : ''}>
                    ${SORTS.map(([v, label]) => `<option value="${v}" ${normalizeSort(store.options.sort) === v ? 'selected' : ''}>${label}</option>`).join('')}
                </select>
            </label>
            <button type="button" class="avm-chip-control${selecting ? ' is-on' : ''}" data-act="select-mode" aria-pressed="${selecting}" title="勾选多个配置一起删除">
                <i class="fa-solid fa-${selecting ? 'xmark' : 'list-check'}" aria-hidden="true"></i><span>${selecting ? '完成' : '批量删除'}</span>
            </button>
        </div>
        ${!reviewCopies && normalizeSort(store.options.sort) === 'custom' && !selecting ? '<span class="avm-hint avm-listbar-hint">用卡片右上的 ↑ ↓ 调整顺序，钥匙按钮弹出的列表也按这个顺序</span>' : ''}
        ${selecting ? '<span class="avm-hint avm-listbar-hint">点卡片勾选要删除的配置，底部确认删除</span>' : ''}` : ''}
        ${store.options.tagBar ? tagBarHtml(allTags(), activeTag(), store.profiles.length) : ''}
        ${store.profiles.length > 1 || reviewCopies ? `<button class="avm-link-btn" data-act="review-copies">${reviewCopies ? '退出疑似重复预览' : '查看疑似重复配置'}</button>` : ''}
        ${reviewCopies ? '<p class="avm-hint">相同来源和地址的重复候选已排在一起。可逐项核对模型、绑定和密钥记录后移除。</p>' : ''}
        <div class="avm-list">${page.length ? page.map(p => card(p, pageBindings.get(p.id))).join('') : empty}</div>
        ${pageControls(listPage, list.length)}
        ${selecting && store.profiles.length ? batchFoot(list) : store.profiles.length && !reviewCopies ? `<div class="avm-list-foot">
            <button type="button" class="avm-link-btn is-danger" data-act="clear-all"><i class="fa-solid fa-trash-can"></i>清空全部 ${store.profiles.length} 个配置</button>
        </div>` : ''}`;
}

/** Bottom bar in batch mode. "全选" works on what the search / tag filter shows. */
function batchFoot(list) {
    for (const id of [...selected]) if (!store.get(id)) selected.delete(id);
    const shownIds = list.map(p => p.id);
    const allShown = shownIds.length > 0 && shownIds.every(id => selected.has(id));
    return `<div class="avm-batch-foot">
        <button type="button" class="avm-btn" data-act="select-all" ${shownIds.length ? '' : 'disabled'}>${allShown ? '全不选' : `全选${query || activeTag() ? '当前显示的' : ''}`}</button>
        <span class="avm-hint">已选 ${selected.size} 个</span>
        <span class="avm-flex"></span>
        <button type="button" class="avm-btn is-confirm" data-act="delete-selected" ${selected.size ? '' : 'disabled'}><i class="fa-solid fa-trash"></i>删除选中 ${selected.size} 个</button>
    </div>`;
}

function editView() {
    const p = editId ? store.get(editId) : null;
    const v = p || { name: '', url: '', key: '', model: '', tags: [], note: '', syncTarget: '', keyHint: '', stRef: null };
    const slots = st.secretKeys();
    const current = v.syncTarget;
    if (current && !slots.includes(current)) slots.unshift(current);
    const bindings = p ? store.bindingsFor(p.id) : [];
    const keyPlaceholder = !v.key && v.stRef ? `酒馆里已保存（${v.keyHint || '掩码'}），原文不可见` : 'sk-...';
    const models = probeState ? (probeState.models || []) : (p?.models || []);

    return `
        <div class="avm-subhead">
            <button type="button" class="avm-icon-btn" data-act="back" aria-label="返回列表"><i class="fa-solid fa-arrow-left"></i></button>
            <h3>${p ? '编辑配置' : '新建配置'}</h3>
        </div>
        <form class="avm-form" data-role="editor" autocomplete="off">
            <details class="avm-paste" ${p ? '' : 'open'}>
                <summary><i class="fa-solid fa-paste"></i>粘贴一整段文字，自动识别地址和密钥</summary>
                <textarea data-role="paste" rows="3" placeholder="例如：地址 https://api.openai.com/v1  密钥 sk-xxxx"></textarea>
                <button type="button" class="avm-btn" data-act="parse"><i class="fa-solid fa-wand-magic"></i>识别</button>
            </details>
            <label class="avm-label">名称
                <input name="name" type="text" value="${esc(v.name)}" placeholder="留空则用网站域名">
            </label>
            <label class="avm-label">API 地址
                <input name="url" type="text" inputmode="url" value="${esc(v.url)}" placeholder="https://api.openai.com/v1" spellcheck="false">
            </label>
            <label class="avm-label">密钥
                <span class="avm-input-group">
                    <input name="key" type="text" class="avm-masked" value="${esc(v.key)}" placeholder="${esc(keyPlaceholder)}" spellcheck="false" autocomplete="off" autocapitalize="off" data-lpignore="true" data-1p-ignore data-bwignore data-form-type="other">
                    <button type="button" class="avm-icon-btn" data-act="toggle-key" title="显示 / 隐藏" aria-label="显示或隐藏密钥"><i class="fa-solid fa-eye"></i></button>
                    ${!v.key && v.stRef ? '<button type="button" class="avm-icon-btn" data-act="reveal" title="尝试从酒馆读取原文" aria-label="从酒馆读取密钥原文"><i class="fa-solid fa-unlock"></i></button>' : ''}
                </span>
            </label>
            ${testSection(p)}
            <div class="avm-grid2">
                <div class="avm-label">模型（可选）
                    <div class="avm-combo" data-role="model-combo">
                        <input name="model" type="text" value="${esc(v.model)}" placeholder="${modelPlaceholder(models)}" spellcheck="false" autocomplete="off" aria-label="模型">
                        <button type="button" class="avm-combo-btn" data-act="model-clear" title="清空" aria-label="清空模型" ${v.model ? '' : 'hidden'}><i class="fa-solid fa-xmark"></i></button>
                        <button type="button" class="avm-combo-btn" data-act="model-toggle" title="打开模型列表" aria-label="打开模型列表" ${models.length ? '' : 'hidden'}><i class="fa-solid fa-chevron-down"></i></button>
                    </div>
                </div>
                <label class="avm-label">标签
                    <input name="tags" type="text" value="${esc(v.tags.join(', '))}" placeholder="主力, 翻译, 备用">
                </label>
            </div>
            <label class="avm-label">在酒馆里怎么用
                <select name="syncTarget">
                    <option value="" ${current ? '' : 'selected'}>反向代理预设（推荐）</option>
                    <optgroup label="高级：写进下面的 API 密钥栏">
                        ${slots.map(k => `<option value="${esc(k)}" ${k === current ? 'selected' : ''}>${esc(st.providerName(k))} 密钥</option>`).join('')}
                    </optgroup>
                </select>
                <span class="avm-hint">默认存成酒馆「反向代理 → 代理预设」里的一项，点「用于酒馆」就是在下拉框里选中它。酒馆当前的聊天补全来源是「自定义（兼容 OpenAI）」时，会直接填进它的端点和密钥，来源保持不变。只有直接用官方 API、不走反代时，才需要选下面的密钥栏。</span>
            </label>
            <label class="avm-label">备注
                <textarea name="note" rows="2" placeholder="额度、到期时间、用途……">${esc(v.note)}</textarea>
            </label>
            ${p ? bindingsBlock(p) : ''}
            <div class="avm-form-actions">
                ${p ? '<button type="button" class="avm-btn is-danger" data-act="delete"><i class="fa-solid fa-trash"></i>删除</button>' : ''}
                <span class="avm-flex"></span>
                <button type="button" class="avm-btn" data-act="back">取消</button>
                <button type="submit" class="avm-btn is-primary"><i class="fa-solid fa-check"></i>保存</button>
            </div>
        </form>`;
}

function importView() {
    const s = importState;
    const head = `
        <div class="avm-subhead">
            <button type="button" class="avm-icon-btn" data-act="back" aria-label="返回列表"><i class="fa-solid fa-arrow-left"></i></button>
            <h3>从酒馆和扩展导入</h3>
            <button type="button" class="avm-icon-btn" data-act="import" title="重新扫描" aria-label="重新扫描"><i class="fa-solid fa-arrows-rotate"></i></button>
        </div>`;
    if (!s || s.loading) return `${head}<div class="avm-empty"><i class="fa-solid fa-spinner fa-spin"></i><p>正在读取…</p></div>`;
    if (!s.items.length) return `${head}<div class="avm-empty"><i class="fa-solid fa-inbox"></i><p>酒馆和其他扩展里都没找到已保存的密钥</p></div>`;

    const group = s.openGroup === null ? null : s.groups.get(s.openGroup);
    const entries = group || s.topRows;
    const page = group ? s.memberPage : s.groupPage;
    const indices = entries.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    const row = i => {
        const it = s.items[i];
        const tail = maskKey(it.key) || it.keyHint || '—';
        if (!group && it.choiceGroup != null) {
            const members = s.groups.get(it.choiceGroup);
            return `<button type="button" class="avm-btn" data-act="open-group" data-group="${it.choiceGroup}">
                ${esc(it.provider)} · ${esc(tail)} · 疑似重复 ${members.length} 条 · 展开</button>`;
        }
        const status = it.existing ? '已有：' + it.existing.name : it.removed ? '已移除' : '新';
        const label = group ? [it.label, it.stRef.id].filter(Boolean).join(' · ') : '';
        return `<label class="avm-import-row">
            <input type="checkbox" data-pick="${i}" ${s.picked.has(i) ? 'checked' : ''}>
            <span class="avm-avatar" style="--c:${colorFor(it.name)}">${esc(initials(it.name))}</span>
            <span class="avm-row-text">
                <span class="avm-row-name">${esc(it.name)}${it.active ? ' · 酒馆在用' : ''}</span>
                <span class="avm-row-sub">${esc(it.source)} · ${esc(tail)}${it.copies > 1 ? ' · 相同密钥 ' + it.copies + ' 份' : ''}</span>
                ${label ? `<small>${esc(label)}</small>` : ''}
            </span><span class="avm-badge">${esc(status)}</span></label>`;
    };
    return `${head}
        ${s.canView ? '' : `<div class="avm-note"><i class="fa-solid fa-circle-info"></i><div>
            酒馆没开 <code>allowKeysExposure</code>，酒馆里的密钥只能读到掩码。导入后可以一键切换酒馆正在用的密钥，
            但填进其他插件需要原文：在 <code>config.yaml</code> 设为 <code>true</code> 并重启，或在配置里手动补上密钥。
        </div></div>`}
        <p class="avm-hint">扫描到 ${s.total} 条 · 折叠后 ${s.topRows.length} 组 · 已选 ${s.picked.size} 项</p>
        ${group ? '<button class="avm-link-btn" data-act="close-group">返回全部分组</button><p class="avm-hint">尾号相同，请按标签或记录 ID 逐项选择。</p>' : ''}
        <div class="avm-import-list">${indices.map(row).join('')}</div>
        ${pageControls(page, entries.length)}
        <div class="avm-form-actions">
            <button type="button" class="avm-btn" data-act="pick-all" ${!s.picked.size && !s.defaults.length ? 'disabled' : ''}>${s.picked.size ? '全不选' : '选中新项'}</button>
            <span class="avm-hint avm-hide-sm">已有的配置只会补全缺的信息，不会重复创建</span>
            <span class="avm-flex"></span>
            <button type="button" class="avm-btn is-primary" data-act="do-import" ${s.picked.size ? '' : 'disabled'}>
                <i class="fa-solid fa-file-import"></i>导入 ${s.picked.size} 项
            </button>
        </div>`;
}

function settingsView() {
    const o = store.options;
    const row = (name, title, desc) => `<label class="avm-switch-row">
        <span><b>${title}</b><small>${desc}</small></span>
        <input type="checkbox" class="avm-switch" data-opt="${name}" ${o[name] ? 'checked' : ''}>
    </label>`;
    return `
        <div class="avm-subhead">
            <button type="button" class="avm-icon-btn" data-act="back" aria-label="返回列表"><i class="fa-solid fa-arrow-left"></i></button>
            <h3>设置</h3>
        </div>
        <div class="avm-settings">
            <fieldset class="avm-theme-settings">
                <legend>备份与恢复</legend>
                <div class="avm-backup-actions">
                    <button type="button" class="avm-btn" data-act="export-backup" ${backupBusy || !store.profiles.length ? 'disabled' : ''}><i class="fa-solid fa-download"></i>导出备份</button>
                    <button type="button" class="avm-btn" data-act="restore-backup" ${backupBusy ? 'disabled' : ''}><i class="fa-solid fa-file-arrow-up"></i>从文件恢复</button>
                </div>
                <small>备份文件含明文密钥，请私下保管。恢复时合并到当前列表，跳过相同配置。</small>
                <div role="status">${backupMessage ? `<small>${esc(backupMessage)}</small>` : ''}</div>
                ${backupSkipped.length ? `<details><summary>查看未备份的 ${backupSkipped.length} 项</summary><ul>${backupSkipped.map(n => `<li>${esc(n)}</li>`).join('')}</ul></details>` : ''}
            </fieldset>
            <fieldset class="avm-theme-settings">
                <legend>外观主题</legend>
                <div class="avm-theme-choices">
                    ${THEMES.map(([value, label, icon]) => `<label class="avm-theme-choice">
                        <input type="radio" name="avm-theme" value="${value}" data-role="theme" ${normalizeTheme(o.theme) === value ? 'checked' : ''}>
                        <span><i class="fa-solid fa-${icon}" aria-hidden="true"></i>${label}</span>
                    </label>`).join('')}
                </div>
                <small>日间和夜间使用不透明底色。跟随酒馆时使用当前美化配色。</small>
            </fieldset>
            <label class="avm-switch-row">
                <span><b>切换预设时保留 API</b><small>${presetProtection.supported
                    ? '保留当前接口、地址、密钥和模型，提示词与采样参数仍随聊天补全预设切换。手动切换 API 不受影响；与酒馆的「将预设绑定到 API 连接」开关同步，勾选方向相反'
                    : '当前酒馆未提供预设与 API 连接的绑定开关，此功能暂不可用'}</small></span>
                <input type="checkbox" class="avm-switch" data-role="preset-api-protection" ${presetProtection.enabled ? 'checked' : ''} ${presetProtection.supported ? '' : 'disabled'}>
            </label>
            ${row('pill', '输入框旁的钥匙按钮', '点进 API 地址或密钥框时，在框边上显示一个小钥匙，点开就能选配置')}
            ${row('autoFillBound', '自动填入已绑定的配置', '框是空的、之前在这里用过某个配置时，一点进去就自动填好')}
            ${row('capture', '发现新密钥时提示保存', '酒馆新增密钥或反向代理预设、插件保存可识别的 API 配置、手动填写新密钥时，弹窗询问是否新增。开启自动导入会跳过弹窗。')}
            ${row('autoImport', '自动导入新密钥', '开启后直接收录可识别的新配置，跳过保存弹窗。启动时也会检查已有配置，曾从管理器删除的记录会跳过。')}
            ${row('autoSync', '改动自动同步回去', '在管理器里改了密钥、地址或名称，保存时同步更新酒馆里对应的密钥和用到它的扩展设置')}
            ${row('autoConnect', '启动后自动连接 API', '重新进入酒馆后，如果没有连上，自动按一次上次成功连接时的「连接」按钮（只在接口和来源没变时，最多试 3 次）')}
            <div class="avm-switch-row">
                <span><b>清理酒馆里重复的密钥</b><small>酒馆「管理密钥」列表里同一个密钥存了好几份时，每组只留一份（正在用的那份优先），其余删除。需要 config.yaml 开启 allowKeysExposure 才能比对</small></span>
                <button type="button" class="avm-btn" data-act="dedupe-st" ${dedupeJob ? 'disabled' : ''}>${dedupeJob
                    ? `<i class="fa-solid fa-spinner fa-spin"></i>${dedupeJob.done} / ${dedupeJob.total}`
                    : '<i class="fa-solid fa-broom"></i>检查'}</button>
            </div>
            ${row('tagBar', '标签筛选栏', '在列表和填写弹窗的搜索框下面显示一排标签，点一下只看带这个标签的配置。标签在编辑配置的「标签」框里填，多个用逗号隔开')}
            <label class="avm-switch-row">
                <span><b>悬浮钥匙按钮</b><small>点一下打开管理器，拖动后松手会贴边；贴到左、右边缘后继续向外拖，松手收成窄条。点窄条或向内拖可恢复按钮</small></span>
                <input type="checkbox" class="avm-switch" data-opt="fab" ${fabEnabled() ? 'checked' : ''}>
            </label>
            <div class="avm-fab-size-row">
                <label for="avm-fab-size"><b>悬浮按钮大小</b><output for="avm-fab-size" data-role="fab-size-value">${normalizeFabSize(o.fabSize)} px</output></label>
                <div class="avm-fab-size-control">
                    <input id="avm-fab-size" type="range" min="36" max="80" step="2" value="${normalizeFabSize(o.fabSize)}" data-role="fab-size" aria-label="悬浮按钮大小">
                    <span class="avm-fab-preview" data-role="fab-size-preview" style="--avm-fab-size:${normalizeFabSize(o.fabSize)}px" aria-hidden="true"><i class="fa-solid fa-key"></i></span>
                </div>
            </div>
            <div class="avm-note"><i class="fa-regular fa-keyboard"></i><div>
                ${isCompact() || isTouch()
                    ? '<b>手机上</b>：点进插件的地址或密钥框，框边会出现钥匙按钮，点它从底部弹出配置列表；屏幕边上的悬浮钥匙可以拖动，点它打开通用钥匙API管理器。<br>'
                    : '<b>Alt + K</b>：在输入框里按，打开快速选择；在别处按，打开通用钥匙API管理器。<br>'}
                配置保存在酒馆的扩展设置里（settings.json），和酒馆本身的设置一起备份。
            </div></div>
            ${updateSection()}
        </div>`;
}

/** Version, update button, and the announcement switch / changelog on the settings page. */
function updateSection() {
    const s = updateState();
    const status = s.busy ? '正在检查…'
        : s.error ? `检查失败：${esc(s.error)}`
            : s.deferred || !s.checked ? '尚未完成检查，点击「检查更新」重试'
                : s.updatable ? `有新版本${s.remote ? ` ${esc(s.remote)}` : ''}` : '已是最新';
    return `<div class="avm-update">
        <div class="avm-update-head">
            <span><b>版本 ${esc(s.local || '—')}</b><small>${status}</small></span>
            ${s.updatable
                ? '<button type="button" class="avm-btn is-primary" data-act="run-update"><i class="fa-solid fa-download"></i>更新</button>'
                : '<button type="button" class="avm-btn" data-act="check-update"><i class="fa-solid fa-arrows-rotate"></i>检查更新</button>'}
            <button type="button" class="avm-btn" data-act="changelog"><i class="fa-solid fa-scroll"></i>更新日志</button>
        </div>
        <label class="avm-switch-row">
            <span><b>接收大更新公告</b><small>有新版本时扩展设置抽屉标题旁显示 New!；只有大更新才会弹窗提示。会从 GitHub 读取版本和公告，不上传任何数据</small></span>
            <input type="checkbox" class="avm-switch" data-opt="notices" ${store.options.notices !== false ? 'checked' : ''}>
        </label>
    </div>`;
}

export function render({ force = false } = {}) {
    if (!root?.classList.contains('is-open')) return;
    // Background checks must not replace a range control under the user's finger.
    if (!force && fabSizeEditing) { fabRenderPending = true; return; }
    fabRenderPending = false;
    const body = root.querySelector('.avm-body');
    // Background completion and reopening must not replace a live editor or IME input.
    if (!force && ((view === 'edit' && body.querySelector('[data-role="editor"]')) || queryComposing)) return;
    const focused = document.activeElement;
    const keepQuery = focused?.dataset?.role === 'query';
    const caret = keepQuery ? focused.selectionStart : 0;
    body.innerHTML = { list: listView, edit: editView, import: importView, settings: settingsView }[view]();
    root.querySelectorAll('[data-view-btn]').forEach(b => b.classList.toggle('is-on', b.dataset.viewBtn === view));
    if (keepQuery) {
        const q = body.querySelector('[data-role="query"]');
        q?.focus({ preventScroll: true });
        q?.setSelectionRange(caret, caret);
    }
}

// ---------- actions ----------

async function handleBackup(file) {
    if (backupBusy) return;
    backupBusy = true;
    backupSkipped = [];
    backupMessage = file ? '正在读取备份…' : '正在整理配置…';
    render();
    try {
        if (file) {
            if (file.size > MAX_BACKUP_BYTES) throw new Error('备份文件超过 32 MB。');
            let content;
            try { content = await file.text(); }
            catch { throw new Error('无法读取这个文件，请重新选择。'); }
            const rows = readBackup(content);
            if (!await confirmDialog('从文件恢复', `将向管理器合并 ${rows.length} 项配置，已有配置会保留。继续恢复？`)) {
                backupMessage = '已取消恢复。';
                return;
            }
            const { added, duplicates } = restoreBackup(rows, store);
            backupMessage = `已恢复 ${added} 项，跳过 ${duplicates} 项重复配置。`;
        } else {
            const { backup, skipped } = await makeBackup(store.profiles, st);
            backupSkipped = skipped;
            const count = backup.profiles.length;
            if (!count) {
                backupMessage = '没有可导出的配置。请检查下列配置是否有地址或可读取的密钥原文。';
                return;
            }
            const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
            if (blob.size > MAX_BACKUP_BYTES) throw new Error('备份超过 32 MB，无法生成可恢复的文件。');
            const partial = skipped.length ? `有 ${skipped.length} 项缺少地址或读不到密钥，无法备份。` : '';
            if (!await confirmDialog('导出备份', `${partial}文件将包含 ${count} 项配置，拿到文件的人可以直接读取其中的密钥。继续下载？`)) {
                backupMessage = '已取消导出。';
                return;
            }
            const link = document.createElement('a');
            link.href = URL.createObjectURL(blob);
            link.download = `st-api-vault-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
            document.body.append(link);
            try { link.click(); }
            finally {
                link.remove();
                setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
            }
            backupMessage = `已发起下载，共 ${count} 项。${partial}`;
        }
    } catch (err) {
        backupMessage = err.message || '操作失败，请重试。';
    } finally {
        backupBusy = false;
        if (view === 'settings') render();
    }
}

function go(next, id = null) {
    closeModelMenu();
    if (next !== 'list') {
        selecting = false;
        selected.clear();
    }
    editorEpoch++;
    queryComposing = false;
    view = next;
    editId = id;
    probeState = null;
    draftFavs = [];
    render({ force: true });
    root.querySelector('.avm-body').scrollTop = 0;
}

async function startImport() {
    const request = { loading: true };
    importState = request;
    go('import');
    try {
        const { canView, items } = await collectCandidates();
        if (request !== importState) return;
        const groups = new Map();
        const topRows = [];
        const defaults = [];
        let total = 0;
        items.forEach((it, i) => {
            total += it.copies || 1;
            if (it.choiceGroup == null) {
                topRows.push(i);
                if (!it.existing && !it.removed) defaults.push(i);
                return;
            }
            if (!groups.has(it.choiceGroup)) {
                groups.set(it.choiceGroup, []);
                topRows.push(i);
            }
            groups.get(it.choiceGroup).push(i);
        });
        importState = { canView, items, total, topRows, groups, defaults, picked: new Set(defaults),
            groupPage: 0, memberPage: 0, openGroup: null };
    } catch (err) {
        if (request !== importState) return;
        console.error('[API Vault] import scan failed', err);
        importState = { loading: false, canView: false, items: [], picked: new Set() };
        toastr.error('读取酒馆密钥失败', TITLE);
    }
    if (view === 'import') render();
}

function readForm(form) {
    const f = new FormData(form);
    const get = k => String(f.get(k) || '').trim();
    return {
        name: get('name'),
        url: get('url') ? normalizeUrl(get('url')) : '',
        key: get('key'),
        model: get('model'),
        tags: parseTags(get('tags')),
        note: String(f.get('note') || ''),
        syncTarget: get('syncTarget'),
    };
}

async function saveForm(form) {
    const data = readForm(form);
    const savingId = editId;
    const existing = editId && store.get(editId);
    if (!data.url && !data.key && !existing?.stRef) {
        toastr.warning('地址和密钥至少填一个', TITLE);
        return;
    }
    const dup = findDuplicate(store.profiles.filter(p => p.id !== editId), data);
    if (dup && !(await confirmDialog('有重复的配置', `「${dup.name}」已经是同一个${data.key ? '密钥' : '地址'}，还要再存一份吗？`))) return;
    if (form !== root.querySelector('[data-role="editor"]') || editId !== savingId) return;
    // Keep the ST-only key when the field was left empty for a profile imported with a mask.
    if (existing && !data.key && existing.stRef) delete data.key;
    // A successful test in the editor already fetched the models; keep them.
    if (testedDraftMatches(form)) Object.assign(data, { models: probeState.models, modelsAt: Date.now(), health: probeState.health });
    // A name typed by the user is never replaced by names found later in ST or extensions.
    const typedName = !!data.name && data.name !== existing?.name;
    if (typedName || !data.name) data.nameAuto = !data.name;
    // Find plugin settings still holding the old key before it is replaced, so they get the new one too.
    if (existing) {
        try {
            linkExtensionsFor(existing.id);
        } catch (err) {
            console.warn('[API Vault] linking plugin settings failed', err);
        }
    }
    // Models starred before the first save belong to the new profile.
    if (!existing && draftFavs.length) data.favModels = draftFavs;
    const p = store.upsert({ ...data, id: editId || undefined });
    go('list');

    let pushed = [];
    try {
        pushed = await pushProfile(p, { isNew: !existing });
        // Plugin windows open right now show the new URL / key at once; closed ones update on next focus.
        if (store.options.autoSync) {
            const n = await syncProfileFields(p.id);
            if (n) pushed.push(`${n} 个打开着的插件输入框`);
        }
    } catch (err) {
        toastr.error(`已保存，但同步失败：${esc(err.message || String(err))}`, TITLE);
        return;
    }
    toastr.success(pushed.length ? `已保存「${esc(p.name)}」，并更新了${esc(pushed.join('、'))}` : `已保存「${esc(p.name)}」`, TITLE, { timeOut: 2200 });
}

/**
 * What the editor currently describes. Carries the saved id only while URL and key are unchanged,
 * so a test of unsaved edits does not overwrite the saved profile's health and models.
 */
function editorDraft(form) {
    const data = readForm(form);
    const saved = editId && store.get(editId);
    if (!saved) return data;
    const sameKey = data.key === saved.key || (!data.key && !!saved.stRef);
    if (sameKey && (data.url || '') === (saved.url || '')) return { ...saved, ...data, key: data.key || saved.key };
    return { ...data, key: data.key || (sameKey ? saved.key : ''), stRef: sameKey ? saved.stRef : null, stMissing: saved.stMissing };
}

function probeSignature(form) {
    const p = editorDraft(form);
    // Reading a masked ST secret may populate the store without changing this form.
    return JSON.stringify([p.url, readForm(form).key, p.syncTarget, p.stRef?.key, p.stRef?.id, !!p.stMissing]);
}

function invalidateEditorTest() {
    editorEpoch++;
    if (probeState?.dirty) return;
    probeState = { dirty: true, models: [] };
    refreshTest();
}

function testedDraftMatches(form) {
    return probeState?.ok && probeState.signature === probeSignature(form) && probeState.key === editorDraft(form).key;
}

/** Re-renders only the test block and the model suggestions, leaving typed form values alone. */
function refreshTest() {
    const box = root.querySelector('.avm-test');
    if (!box || view !== 'edit') return;
    const p = editId ? store.get(editId) : null;
    box.outerHTML = testSection(p);
    const models = editorModels();
    const input = root.querySelector('[name="model"]');
    if (input) input.placeholder = modelPlaceholder(models);
    const toggle = root.querySelector('[data-act="model-toggle"]');
    if (toggle) toggle.hidden = !models.length;
    // A list left open from before the test now shows the fresh models.
    if (modelSheetOpen()) openModelMenu();
}

// ---------- model picker ----------
// A datalist only offers entries matching what is already typed, so a filled-in model hid the whole list
// (and on phones a picked entry often did not land in the box). This menu always opens with every model,
// filters only by what the user types after opening it, and fills the box on a tap.

function editorModels() {
    const p = editId ? store.get(editId) : null;
    return probeState ? (probeState.models || []) : (p?.models || []);
}

function modelPlaceholder(models) {
    return models.length ? `点右侧箭头，从 ${models.length} 个模型里选` : '先点上面的「连接」获取模型，或直接输入';
}

// The list is its own layer over the whole panel, not a dropdown under the box: a dropdown inside the
// narrow form column overlapped the fields below and, with a translucent theme, let them show through.
let modelSheet = null;

const modelSheetOpen = () => !!modelSheet?.isConnected;

/** The panel's own background color with its transparency dropped, so the list layer hides the form. */
function opaqueBackground() {
    for (const el of [root, document.body, document.documentElement]) {
        const m = getComputedStyle(el).backgroundColor.match(/rgba?\(([^)]+)\)/);
        if (!m) continue;
        const [r, g, b, a = '1'] = m[1].split(/[\s,/]+/).filter(Boolean);
        if (Number(a) > 0) return `rgb(${r}, ${g}, ${b})`;
    }
    return '#1e1e22';
}

function ensureModelSheet() {
    if (modelSheet) return modelSheet;
    modelSheet = document.createElement('div');
    modelSheet.className = 'avm-model-sheet';
    modelSheet.setAttribute('role', 'dialog');
    modelSheet.setAttribute('aria-label', '选择模型');
    modelSheet.innerHTML = `
        <div class="avm-subhead">
            <button type="button" class="avm-icon-btn" data-act="model-close" aria-label="返回"><i class="fa-solid fa-arrow-left"></i></button>
            <h3>选择模型</h3>
            <span class="avm-model-count"></span>
        </div>
        <label class="avm-search">
            <i class="fa-solid fa-magnifying-glass"></i>
            <input type="text" data-role="model-search" placeholder="搜索模型" autocomplete="off" spellcheck="false" aria-label="搜索模型">
        </label>
        <ul class="avm-model-list" role="listbox"></ul>`;
    return modelSheet;
}

function renderModelList() {
    if (!modelSheet) return;
    const models = editorModels();
    const q = modelSheet.querySelector('[data-role="model-search"]').value.trim().toLowerCase();
    const shown = q ? models.filter(m => m.toLowerCase().includes(q)) : models;
    const cur = root.querySelector('[name="model"]')?.value.trim() || '';
    const { fav, rest } = splitFavorites(shown, editorFavs());
    const item = (m, starred) => `<li role="option" data-model="${esc(m)}" aria-selected="${m === cur}" class="${m === cur ? 'is-on' : ''}">
        <span class="avm-model-name">${esc(m)}</span>
        <button type="button" class="avm-model-fav${starred ? ' is-fav' : ''}" data-fav="${esc(m)}" title="${starred ? '取消收藏' : '收藏，排到最上面'}" aria-label="${starred ? '取消收藏' : '收藏'} ${esc(m)}" aria-pressed="${starred}"><i class="fa-${starred ? 'solid' : 'regular'} fa-star"></i></button>
    </li>`;
    const restShown = rest.slice(0, 300);
    modelSheet.querySelector('.avm-model-count').textContent = q ? `${shown.length} / ${models.length}` : `${models.length} 个`;
    modelSheet.querySelector('.avm-model-list').innerHTML = shown.length
        ? (fav.length ? `<li class="avm-model-group"><i class="fa-solid fa-star"></i>收藏</li>${fav.map(m => item(m, true)).join('')}` : '')
            + (fav.length && restShown.length ? '<li class="avm-model-group">全部模型</li>' : '')
            + restShown.map(m => item(m, false)).join('')
            + (rest.length > 300 ? `<li class="avm-model-more">还有 ${rest.length - 300} 个，输入关键字筛选</li>` : '')
        : '<li class="avm-model-more">没有匹配的模型</li>';
}

// Starred models of a profile not saved yet live here until the first save.
let draftFavs = [];

function editorFavs() {
    const p = editId && store.get(editId);
    return p ? p.favModels : draftFavs;
}

function toggleFavModel(model) {
    const list = editorFavs();
    const next = list.includes(model) ? list.filter(m => m !== model) : [...list, model];
    const p = editId && store.get(editId);
    if (p) {
        // Written straight onto the profile: starring is not an edit of the form and must not wait for 保存.
        p.favModels = next;
        ctx.saveSettingsDebounced();
    } else {
        draftFavs = next;
    }
    const scroll = modelSheet.querySelector('.avm-model-list').scrollTop;
    renderModelList();
    modelSheet.querySelector('.avm-model-list').scrollTop = scroll;
}

function openModelMenu() {
    if (!editorModels().length || !root.querySelector('[name="model"]')) return closeModelMenu();
    ensureModelSheet();
    if (!modelSheetOpen()) {
        const search = modelSheet.querySelector('[data-role="model-search"]');
        search.value = '';
        modelSheet.style.setProperty('--avm-model-opaque', opaqueBackground());
        root.append(modelSheet);
        // On phones a focused search box would pop the keyboard over the list.
        if (!isTouch()) search.focus({ preventScroll: true });
    }
    renderModelList();
    modelSheet.querySelector('.is-on')?.scrollIntoView({ block: 'center' });
}

function closeModelMenu() {
    modelSheet?.remove();
}

function setModel(value) {
    const input = root.querySelector('[name="model"]');
    if (!input) return;
    input.value = value;
    const clear = root.querySelector('[data-act="model-clear"]');
    if (clear) clear.hidden = !value;
}

// ---------- bound fields ----------

const syncLabel = { done: '已同步', same: '已是最新', absent: '插件没打开', nodata: '没有可同步的内容' };

/**
 * One fill writes the URL and the key box of the same window, which are two bindings.
 * They are shown as one row: same plugin, same headings up to the field itself.
 */
function groupBindings(bindings) {
    const groups = new Map();
    for (const [fp, b] of bindings) {
        const place = b.place || {};
        const plugin = place.plugin || b.scope || '未知插件';
        // The last path entry is the field's own label ("API 地址"); the rest is the window it sits in.
        const where = place.path?.length ? place.path.slice(0, -1) : [];
        const id = JSON.stringify([plugin, where]);
        const g = groups.get(id) || { plugin, where, items: [] };
        g.items.push([fp, b]);
        groups.set(id, g);
    }
    return [...groups.values()];
}

function bindingsBlock(p) {
    const bindings = store.bindingsFor(p.id);
    if (!bindings.length) return '';
    const row = g => {
        const kinds = [...new Set(g.items.map(([, b]) => b.kind))].sort((a, b) => (a === 'url' ? -1 : b === 'url' ? 1 : 0));
        const what = kinds.map(k => KIND_LABEL[k] || '').filter(Boolean).join(' + ');
        const sub = [g.where.join(' › '), what].filter(Boolean).join(' · ');
        // One stale field makes the whole row stale.
        const states = g.items.map(([, b]) => bindingStatus(b, p));
        const status = states.includes('stale') ? 'stale' : states.includes('ok') ? 'ok' : '';
        const badge = status === 'stale'
            ? '<span class="avm-badge is-warn" title="插件里还是旧的地址或密钥">待同步</span>'
            : status === 'ok' ? '<span class="avm-badge is-ok" title="和当前配置一致">最新</span>' : '';
        const fps = esc(JSON.stringify(g.items.map(([fp]) => fp)));
        const full = g.items.map(([, b]) => [g.plugin, ...(b.place?.path?.length ? b.place.path : [b.label || KIND_LABEL[b.kind] || ''])].filter(Boolean).join(' › ')).join('\n');
        // A note the user typed replaces the title; the detected plugin and path move to the second line.
        const alias = g.items.map(([, b]) => b.alias).find(Boolean) || '';
        const title = alias || g.plugin;
        const detail = alias ? [g.plugin, sub].filter(Boolean).join(' · ') : sub;
        return `<li data-fps="${fps}" title="${esc(full)}">
            <span class="avm-binding-text"><b>${esc(title)}</b><small>${esc(detail)}</small></span>
            ${badge}
            <button type="button" class="avm-icon-btn" data-act="binding-rename" data-fps="${fps}" data-alias="${esc(alias)}" data-default="${esc(g.plugin)}" title="改名 / 备注" aria-label="给这一处改名或写备注"><i class="fa-solid fa-pen"></i></button>
            <button type="button" class="avm-icon-btn" data-act="binding-sync" data-fps="${fps}" title="把当前${esc(what || '地址 / 密钥')}写进这些输入框" aria-label="同步到这些输入框"><i class="fa-solid fa-rotate"></i></button>
            <button type="button" class="avm-icon-btn" data-act="unbind" data-fps="${fps}" title="解除绑定" aria-label="解除绑定"><i class="fa-solid fa-xmark"></i></button>
        </li>`;
    };
    // Plugins that keep the key in their own settings (scripts without a visible field, or filled before)
    // are listed too: the vault rewrites those settings on save, so they belong in this list.
    const refRow = r => {
        const id = extRefId(r);
        const where = ['插件设置', r.nameSeen].filter(Boolean).join(' · ');
        return `<li title="${esc(`${r.source} 设置：${id}`)}">
            <span class="avm-binding-text"><b>${esc(r.alias || r.source)}</b><small>${esc(r.alias ? `${r.source} · ${where}` : where)}</small></span>
            <span class="avm-badge" title="保存时自动改成新的地址和密钥">自动</span>
            <button type="button" class="avm-icon-btn" data-act="ref-rename" data-ref="${esc(id)}" title="改名 / 备注" aria-label="给这一处改名或写备注"><i class="fa-solid fa-pen"></i></button>
            <button type="button" class="avm-icon-btn" data-act="ref-unlink" data-ref="${esc(id)}" title="不再同步到这个插件设置" aria-label="解除关联"><i class="fa-solid fa-xmark"></i></button>
        </li>`;
    };
    const rowsHtml = groupBindings(bindings).map(row).join('') + p.extRefs.map(refRow).join('');
    if (!rowsHtml) return '';
    return `<div class="avm-label">已绑定的位置
        <ul class="avm-bindings">${rowsHtml}</ul>
        <span class="avm-hint">改了密钥后点「保存」：插件设置里的副本立即更新，插件输入框下次点进去时自动换成新的。插件窗口开着时，也可以点 <i class="fa-solid fa-rotate"></i> 马上同步。点 <i class="fa-solid fa-pen"></i> 可以给每一处改名、写备注。</span>
    </div>`;
}

/** Asks for a note / name; returns the trimmed text, '' to reset, or null when cancelled. */
async function askAlias(current, fallback) {
    let name = null;
    try {
        if (ctx.Popup?.show?.input) name = await ctx.Popup.show.input('改名 / 备注', `留空恢复为：${fallback}`, current || '');
        else name = window.prompt(`改名 / 备注（留空恢复为：${fallback}）`, current || '');
    } catch { /* cancelled */ }
    if (name === null || name === false || name === undefined) return null;
    return String(name).trim().slice(0, 40);
}

/** Fingerprints behind one bindings row (URL and key of the same window). */
function rowFps(el) {
    try {
        const list = JSON.parse(el.dataset.fps || '[]');
        return Array.isArray(list) ? list.filter(x => typeof x === 'string') : [];
    } catch {
        return [];
    }
}

/** Re-renders the bindings block only, so unsaved form edits stay. */
function refreshBindings() {
    const p = editId && store.get(editId);
    const form = root.querySelector('[data-role="editor"]');
    if (!p || !form) return;
    const box = form.querySelector('.avm-bindings')?.closest('.avm-label');
    const html = bindingsBlock(p);
    if (box) box.outerHTML = html || '';
    else if (html) form.querySelector('.avm-form-actions')?.insertAdjacentHTML('beforebegin', html);
}

async function runEditorProbe(form) {
    const draft = editorDraft(form);
    const epoch = ++editorEpoch;
    const signature = probeSignature(form);
    const isCurrent = () => {
        if (epoch !== editorEpoch || form !== root.querySelector('[data-role="editor"]')) return false;
        if (signature === probeSignature(form)) return true;
        invalidateEditorTest();
        return false;
    };
    probeState = { busy: true };
    refreshTest();
    try {
        const r = await probe(draft);
        if (!isCurrent()) return;
        if (r.stale) return invalidateEditorTest();
        const health = { ok: true, ms: r.ms, at: Date.now(), count: r.models.length, base: r.base };
        const text = `有效 · ${r.ms}ms · ${r.models.length} 个模型${r.via ? `（${r.via}）` : ''}${r.base && r.base !== normalizeUrl(draft.url) ? ` · 实际地址 ${r.base}` : ''}`;
        probeState = { busy: false, ok: true, text, models: r.models, health, signature, key: editorDraft(form).key };
    } catch (err) {
        if (!isCurrent()) return;
        if (err.stale) return invalidateEditorTest();
        probeState = { busy: false, ok: false, text: `无效 · ${err.message || String(err)}`, models: [] };
    }
    refreshTest();
}


async function runCardTest(p) {
    testing.add(p.id);
    render();
    try {
        const r = await probe(p);
        if (r.stale) return;
        toastr.success(`「${esc(p.name)}」连接正常：${r.ms}ms，${r.models.length} 个模型`, TITLE, { timeOut: 2200 });
    } catch (err) {
        if (err.stale) return;
        toastr.error(`「${esc(p.name)}」${esc(err.message || String(err))}`, TITLE);
    } finally {
        testing.delete(p.id);
        render();
    }
}

let testingAll = false;

/** The header button spins while a batch test runs. */
function updateTestAllBtn() {
    const btn = root?.querySelector('[data-act="test-all"]');
    if (!btn) return;
    btn.disabled = testingAll;
    btn.querySelector('i').className = testingAll ? 'fa-solid fa-spinner fa-spin' : 'fa-solid fa-stethoscope';
}

/**
 * Tests every profile the list shows. Different sites run at the same time; several keys on one site
 * go one after another. probe() has its own timeout, so a dead site ends as a failure instead of hanging.
 */
async function runTestAll() {
    if (testingAll) return;
    // An open editor may hold unsaved input; the results show up once the user goes back to the list.
    if (view !== 'list' && view !== 'edit') go('list');
    const list = shownProfiles().filter(p => !testing.has(p.id) && (p.url || p.key || (p.stRef && !p.stMissing)));
    if (!list.length) return toastr.info('没有可以测试的配置', TITLE, { timeOut: 1600 });
    testingAll = true;
    updateTestAllBtn();
    for (const p of list) testing.add(p.id);
    render();
    let ok = 0;
    let bad = 0;
    const one = async p => {
        try {
            const r = await probe(p);
            if (!r.stale) ok++;
        } catch (err) {
            if (!err.stale) bad++;
        } finally {
            testing.delete(p.id);
            render();
        }
    };
    try {
        await Promise.all(hostQueues(list).map(async queue => {
            for (const p of queue) await one(p);
        }));
    } finally {
        testingAll = false;
        updateTestAllBtn();
    }
    const text = `测试完成：${ok} 个正常${bad ? `，${bad} 个失败` : ''}`;
    toastr[bad ? 'warning' : 'success'](text, TITLE, { timeOut: 2600 });
}

async function onClick(e) {
    const favBtn = e.target.closest('.avm-model-list [data-fav]');
    if (favBtn) {
        e.stopPropagation();
        return toggleFavModel(favBtn.dataset.fav);
    }
    const tagBtn = e.target.closest('[data-tag]');
    if (tagBtn) {
        listPage = 0;
        tag = tagBtn.dataset.tag;
        return render();
    }
    const modelItem = e.target.closest('.avm-model-list [data-model]');
    if (modelItem) {
        setModel(modelItem.dataset.model);
        return closeModelMenu();
    }
    if (selecting && view === 'list') {
        const card = e.target.closest('.avm-card[data-id]');
        // The checkbox reports through `change`; anything else on the card (copy, 用于酒馆, test) only toggles,
        // so picking cards never copies a key or switches ST by accident.
        if (card && !e.target.closest('.avm-card-check')) {
            e.preventDefault();
            const id = card.dataset.id;
            selected.has(id) ? selected.delete(id) : selected.add(id);
            return render();
        }
    }
    const el = e.target.closest('[data-act], [data-view-btn]');
    if (!el || el.disabled) return;
    if (el.dataset.viewBtn) {
        if (el.dataset.viewBtn === 'import') return startImport();
        return go(view === el.dataset.viewBtn ? 'list' : el.dataset.viewBtn);
    }
    const id = el.closest('[data-id]')?.dataset.id;
    const p = id && store.get(id);
    const form = root.querySelector('[data-role="editor"]');

    switch (el.dataset.act) {
        case 'export-backup': return handleBackup();
        case 'restore-backup': return root.querySelector('[data-role="backup-file"]').click();
        case 'prev-page':
        case 'next-page': {
            const step = el.dataset.act === 'next-page' ? 1 : -1;
            if (view === 'list') listPage += step;
            else if (importState.openGroup === null) importState.groupPage += step;
            else importState.memberPage += step;
            render();
            root.querySelector('.avm-body').scrollTop = 0;
            return;
        }
        case 'open-group':
        case 'close-group':
            importState.openGroup = el.dataset.act === 'open-group' ? Number(el.dataset.group) : null;
            importState.memberPage = 0;
            render();
            root.querySelector('.avm-body').scrollTop = 0;
            return;
        case 'review-copies':
            reviewCopies = !reviewCopies;
            listPage = 0;
            selected.clear();
            selecting = false;
            return render();
        case 'close': return closePanel();
        case 'test-all': return runTestAll();
        case 'check-update': {
            el.disabled = true;
            const s = await checkForUpdates({ prompt: false, manual: true });
            toastr[s.error ? 'error' : s.updatable ? 'info' : 'success'](s.error ? `检查失败：${esc(s.error)}` : s.updatable ? `有新版本${s.remote ? ` ${esc(s.remote)}` : ''}` : '已是最新版本', TITLE, { timeOut: s.error ? 8000 : 2000 });
            return view === 'settings' && render();
        }
        case 'run-update': {
            el.disabled = true;
            if (!(await runUpdate())) el.disabled = false;
            return;
        }
        case 'changelog': return showChangelog();
        case 'new': return go('edit', null);
        case 'edit': return go('edit', id);
        case 'back': return go('list');
        case 'import': return startImport();
        case 'copy-url': return p && copy(p.url, '地址');
        case 'copy-key': {
            if (!p) return;
            const key = await resolveKey(p);
            if (key) return copy(key, '密钥');
            return toastr.warning('酒馆只给了掩码，复制不了原文', TITLE);
        }
        case 'sync': {
            if (!p) return;
            el.disabled = true;
            try {
                const slot = await syncToST(p);
                const cur = store.get(p.id) || p;
                toastr.success(`酒馆的「${esc(slot)}」现在使用「${esc(cur.name)}」${cur.model ? `，模型切到 ${esc(cur.model)}` : ''}`, TITLE);
            } catch (err) {
                toastr.error(esc(err.message || String(err)), TITLE);
            } finally {
                render();
            }
            return;
        }
        case 'toggle-key': {
            const input = form?.querySelector('[name="key"]');
            if (!input) return;
            // Masked with CSS, not type="password": a password field makes the browser offer to save it.
            const masked = input.classList.toggle('avm-masked');
            el.querySelector('i').className = `fa-solid ${masked ? 'fa-eye' : 'fa-eye-slash'}`;
            return;
        }
        case 'reveal': {
            const cur = store.get(editId);
            const epoch = editorEpoch;
            const signature = probeSignature(form);
            const key = cur && await resolveKey(cur);
            if (epoch !== editorEpoch || form !== root.querySelector('[data-role="editor"]') || signature !== probeSignature(form)) return;
            if (key) {
                form.querySelector('[name="key"]').value = key;
                invalidateEditorTest();
                toastr.success('已从酒馆读到密钥原文', TITLE, { timeOut: 1500 });
            } else {
                toastr.warning('酒馆不允许读取原文（config.yaml 里的 allowKeysExposure 是关的）', TITLE);
            }
            return;
        }
        case 'parse': {
            const { url, key } = parseCredentialText(form.querySelector('[data-role="paste"]').value);
            if (!url && !key) return toastr.warning('没认出地址或密钥', TITLE);
            if (url) form.querySelector('[name="url"]').value = url;
            if (key) form.querySelector('[name="key"]').value = key;
            invalidateEditorTest();
            const name = form.querySelector('[name="name"]');
            if (!name.value && url) name.placeholder = hostOf(url);
            toastr.success(`识别到${[url && '地址', key && '密钥'].filter(Boolean).join('和')}`, TITLE, { timeOut: 1500 });
            return;
        }
        case 'probe': return form && runEditorProbe(form);
        case 'test': return p && !testing.has(p.id) && runCardTest(p);
        case 'unbind': {
            for (const fp of rowFps(el)) store.unbind(fp);
            return refreshBindings();
        }
        case 'binding-rename': {
            const alias = await askAlias(el.dataset.alias, el.dataset.default);
            if (alias === null) return;
            for (const fp of rowFps(el)) store.updateBinding(fp, { alias });
            return refreshBindings();
        }
        case 'ref-rename':
        case 'ref-unlink': {
            const cur = editId && store.get(editId);
            const ref = cur?.extRefs.find(r => extRefId(r) === el.dataset.ref);
            if (!ref) return;
            if (el.dataset.act === 'ref-unlink') {
                cur.extRefs = cur.extRefs.filter(r => r !== ref);
            } else {
                const alias = await askAlias(ref.alias, ref.source);
                if (alias === null) return;
                ref.alias = alias;
            }
            store.save();
            return refreshBindings();
        }
        case 'binding-sync': {
            if (form && editorDraft(form).key !== (store.get(editId)?.key || '')) {
                return toastr.warning('密钥改了还没保存，先点「保存」再同步', TITLE);
            }
            const results = [];
            for (const fp of rowFps(el)) results.push(await syncBinding(fp));
            // Report the most useful outcome of the row: anything written wins, then "already current".
            const r = ['done', 'same', 'absent', 'nodata'].find(x => results.includes(x)) || '';
            toastr[r === 'done' || r === 'same' ? 'success' : 'info'](syncLabel[r] || '没有同步', TITLE, { timeOut: 1600 });
            return refreshBindings();
        }
        case 'model-toggle': return modelSheetOpen() ? closeModelMenu() : openModelMenu();
        case 'model-close': return closeModelMenu();
        case 'model-clear': {
            setModel('');
            root.querySelector('[name="model"]')?.focus({ preventScroll: true });
            return;
        }
        case 'delete': {
            const cur = store.get(editId);
            if (!cur) return;
            const note = cur.stRef ? '只删除管理器里的记录，酒馆里保存的密钥不受影响。' : '删除后无法恢复。';
            if (!(await confirmDialog(`删除「${cur.name}」？`, note))) return;
            store.remove(cur.id);
            return go('list');
        }
        case 'card-delete': {
            if (!p) return;
            // Two taps: the first turns the trash icon into a red "确认删除", the second deletes.
            if (armedDelete !== p.id) {
                armedDelete = p.id;
                clearTimeout(armTimer);
                armTimer = setTimeout(() => {
                    armedDelete = null;
                    render();
                }, 4000);
                return render();
            }
            armedDelete = null;
            clearTimeout(armTimer);
            store.remove(p.id);
            toastr.success(`已删除「${esc(p.name)}」${p.stRef || p.proxyRef || p.extRefs.length ? '，酒馆和插件里的原数据没动' : ''}`, TITLE, { timeOut: 2000 });
            return render();
        }
        case 'move-up':
        case 'move-down': {
            if (!p) return;
            const next = moveInOrder(store.options.order, shownProfiles(), p.id, el.dataset.act === 'move-up' ? -1 : 1);
            if (!next) return;
            store.setOption('order', next);
            // Keep focus on the same arrow of the moved card, so pressing it again keeps moving it.
            root.querySelector(`.avm-card[data-id="${CSS.escape(p.id)}"] [data-act="${el.dataset.act}"]`)?.focus({ preventScroll: false });
            return;
        }
        case 'dedupe-st': {
            if (dedupeJob) return;
            dedupeJob = { done: 0, total: 0 };
            el.disabled = true;
            const showProgress = () => {
                const b = root.querySelector('[data-act="dedupe-st"]');
                if (b) b.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i>${dedupeJob.done} / ${dedupeJob.total}`;
            };
            try {
                const { canView, groups } = await st.duplicates();
                if (!canView) {
                    toastr.warning('酒馆没开 allowKeysExposure，只能看到掩码，没法判断哪些是重复的。在 config.yaml 设为 true 并重启后再试', TITLE, { timeOut: 7000 });
                    return;
                }
                const n = groups.reduce((sum, g) => sum + g.drop.length, 0);
                if (!n) {
                    toastr.success('没有重复的密钥', TITLE, { timeOut: 2000 });
                    return;
                }
                const ok = await confirmDialog(
                    `删除 ${n} 个重复的密钥？`,
                    `共 ${groups.length} 组相同的密钥，每组保留一份（正在用的那份优先），其余 ${n} 份从酒馆的「管理密钥」里删除。不会影响能否连接。`,
                );
                if (!ok) return;
                // ST's Connection Manager profiles point at one copy by id; repoint them before deleting.
                const cmProfiles = ctx.extensionSettings?.connectionManager?.profiles || [];
                let done = 0;
                let failed = 0;
                dedupeJob.total = n;
                showProgress();
                for (const g of groups) {
                    const ids = new Set(g.drop.map(s => s.id));
                    // A profile pointing at a removed copy follows the one that stays.
                    for (const p of store.profiles) {
                        if (p.stRef?.key === g.key && ids.has(p.stRef.id)) p.stRef = { key: g.key, id: g.keep.id };
                    }
                    for (const cp of cmProfiles) {
                        if (ids.has(cp?.['secret-id'])) cp['secret-id'] = g.keep.id;
                    }
                    const r = await st.removeMany(g.key, [...ids], d => {
                        dedupeJob.done = done + d;
                        showProgress();
                    });
                    done += ids.size;
                    failed += r.failed.length;
                }
                ctx.saveSettingsDebounced();
                store.save();
                await reconcile();
                if (failed) toastr.warning(`已删除 ${n - failed} 个重复的密钥，${failed} 个没删掉，可以再点一次「检查」`, TITLE, { timeOut: 6000 });
                else toastr.success(`已删除 ${n} 个重复的密钥`, TITLE, { timeOut: 2500 });
            } catch (err) {
                toastr.error(esc(err.message || String(err)), TITLE);
            } finally {
                dedupeJob = null;
                if (view === 'settings') render();
            }
            return;
        }
        case 'select-mode': {
            selecting = !selecting;
            selected.clear();
            armedDelete = null;
            return render();
        }
        case 'select-all': {
            const ids = shownProfiles().map(x => x.id);
            const all = ids.length > 0 && ids.every(id => selected.has(id));
            for (const id of ids) all ? selected.delete(id) : selected.add(id);
            return render();
        }
        case 'delete-selected': {
            const picks = [...selected].map(id => store.get(id)).filter(Boolean);
            if (!picks.length) return;
            const names = picks.slice(0, 5).map(x => `「${x.name}」`).join('、') + (picks.length > 5 ? ` 等 ${picks.length} 个` : '');
            const ok = await confirmDialog(
                `删除选中的 ${picks.length} 个配置？`,
                `${names}

只删除管理器里的记录和输入框绑定，酒馆里的密钥、代理预设和各插件自己的设置都不会动。删除后无法恢复。`,
            );
            if (!ok) return;
            store.removeMany(picks.map(x => x.id));
            selected.clear();
            selecting = false;
            toastr.success(`已删除 ${picks.length} 个配置`, TITLE, { timeOut: 2000 });
            return render();
        }
        case 'clear-all': {
            const n = store.profiles.length;
            if (!n) return;
            const ok = await confirmDialog(
                `清空全部 ${n} 个配置？`,
                '只清空管理器里的记录和输入框绑定，酒馆里的密钥、代理预设和各插件自己的设置都不会动。清空后可以用「扫描」重新导入。',
            );
            if (!ok) return;
            store.clearAll();
            toastr.success(`已清空 ${n} 个配置`, TITLE, { timeOut: 2000 });
            return render();
        }
        case 'pick-all': {
            const s = importState;
            if (!s?.items) return;
            s.picked = s.picked.size ? new Set() : new Set(s.defaults);
            return render();
        }
        case 'do-import': {
            const s = importState;
            const { added, linked } = importItems([...s.picked].map(i => s.items[i]));
            toastr.success(`导入 ${added} 个${linked ? `，补全 ${linked} 个已有配置` : ''}`, TITLE);
            return go('list');
        }
    }
}

function onInput(e) {
    if (e.target.dataset.role === 'fab-size') {
        fabSizeEditing = true;
        const size = normalizeFabSize(Number(e.target.value));
        root.querySelector('[data-role="fab-size-value"]').textContent = `${size} px`;
        root.querySelector('[data-role="fab-size-preview"]').style.setProperty('--avm-fab-size', `${size}px`);
    } else if (e.target.dataset.role === 'query') {
        query = e.target.value;
        listPage = 0;
        if (!e.isComposing && !queryComposing) render();
    } else if (view === 'edit' && ['url', 'key'].includes(e.target.name)) {
        invalidateEditorTest();
    } else if (e.target.dataset.role === 'model-search') {
        renderModelList();
    } else if (view === 'edit' && e.target.name === 'model') {
        // Typing a model by hand is allowed; the list is opened with the arrow.
        const clear = root.querySelector('[data-act="model-clear"]');
        if (clear) clear.hidden = !e.target.value;
    }
}

function onChange(e) {
    const t = e.target;
    if (t.dataset.role === 'backup-file') {
        const file = t.files?.[0];
        t.value = '';
        if (file) void handleBackup(file);
        return;
    }
    if (t.dataset.role === 'theme' && t.checked) {
        const focused = document.activeElement === t;
        store.setOption('theme', normalizeTheme(t.value));
        if (focused) root.querySelector('[name="avm-theme"]:checked')?.focus({ preventScroll: true });
        return;
    }
    if (t.dataset.role === 'select') {
        const id = t.closest('[data-id]')?.dataset.id;
        if (id) t.checked ? selected.add(id) : selected.delete(id);
        return render();
    }
    if (t.dataset.role === 'sort') {
        listPage = 0;
        store.setOption('sort', normalizeSort(t.value));
        return;
    }
    if (t.dataset.role === 'preset-api-protection') {
        presetProtection.setEnabled(t.checked);
        return;
    }
    if (t.dataset.role === 'fab-size') {
        fabSizeEditing = false;
        const focused = document.activeElement === t;
        store.setOption('fabSize', normalizeFabSize(Number(t.value)));
        if (focused) root.querySelector('[data-role="fab-size"]')?.focus({ preventScroll: true });
        return;
    }
    if (view === 'edit' && ['url', 'key', 'syncTarget'].includes(t.name)) invalidateEditorTest();
    if (t.dataset.opt) store.setOption(t.dataset.opt, t.checked);
    if (t.dataset.pick !== undefined && importState) {
        const i = Number(t.dataset.pick);
        if (t.checked) importState.picked.add(i);
        else importState.picked.delete(i);
        render();
    }
}

// ---------- open / close ----------

let fab = null;
let panelBackdrop = null;
let panelDialog = null;
let backdropPressed = false;
let pageLayer = false;
let layerCheck = 0;

// Some Android themes leave a modal open and paint only its backdrop.
function verifyMobileLayer() {
    cancelAnimationFrame(layerCheck);
    layerCheck = requestAnimationFrame(() => {
        if (!isCompact() || !root.classList.contains('is-open') || document.hidden) return;
        const close = root.querySelector('[data-act="close"]');
        const r = close.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        const visible = el => Number(getComputedStyle(el).opacity) > 0 && getComputedStyle(el).visibility === 'visible';
        if (r.width && r.height && root.querySelector('.avm-body').clientHeight > 0 && hit && close.contains(hit) && visible(root)
            && (!panelDialog?.open || visible(panelDialog))) return;
        if (!pageLayer) {
            usePageLayer();
            verifyMobileLayer();
        } else {
            closePanel();
            globalThis.toastr?.warning('当前页面遮住了管理器，请关闭其他弹窗后重试。', TITLE);
        }
    });
}

function updatePanelLayer() {
    if (!isCompact() || !root.classList.contains('is-open')) {
        cancelAnimationFrame(layerCheck);
        pageLayer = false;
        root.classList.remove('avm-page-sheet');
        panelBackdrop?.remove();
        if (panelDialog?.open) panelDialog.close();
        if (root.parentElement !== document.body) document.body.append(root);
        return;
    }
    if (pageLayer) {
        usePageLayer();
        return;
    }
    if (!panelBackdrop) {
        panelBackdrop = Object.assign(document.createElement('div'), { className: 'avm-root avm-backdrop avm-panel-backdrop' });
        const downEvent = window.PointerEvent ? 'pointerdown' : 'touchstart';
        panelBackdrop.addEventListener(downEvent, () => { backdropPressed = true; }, { passive: true });
        if (!window.PointerEvent) panelBackdrop.addEventListener('mousedown', () => { backdropPressed = true; });
        panelBackdrop.addEventListener(window.PointerEvent ? 'pointercancel' : 'touchcancel', () => { backdropPressed = false; });
        panelBackdrop.addEventListener('click', e => {
            // The opening tap can land here more than a second after its pointerup on a slow phone.
            e.preventDefault();
            e.stopPropagation();
            if (!backdropPressed) return;
            backdropPressed = false;
            closePanel();
        });
    }
    // A modal dialog uses the browser's top layer, above host overlays regardless of z-index.
    if (!panelDialog && typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal === 'function') {
        panelDialog = Object.assign(document.createElement('dialog'), { className: 'avm-root avm-panel-layer' });
        panelDialog.setAttribute('aria-label', TITLE);
        panelDialog.addEventListener('cancel', e => {
            e.preventDefault();
            closePanel();
        });
        document.body.append(panelDialog);
    }
    if (panelDialog) {
        if (root.parentElement !== panelDialog) panelDialog.append(panelBackdrop, root);
        // The dialog spans the screen itself; drop offsets left over from a page-layer fallback.
        root.style.removeProperty('--avm-sheet-bottom');
        Object.assign(panelBackdrop.style, { top: '', height: '', bottom: '' });
        if (!panelDialog.open) {
            try {
                panelDialog.showModal();
                verifyMobileLayer();
            } catch (err) {
                // Some WebViews refuse (another modal is open, the dialog is mid-transition). The panel and its
                // backdrop are inside the dialog, so a closed dialog would show neither; fall back to body.
                console.warn('[API Vault] showModal failed, using the page layer', err);
                usePageLayer();
                verifyMobileLayer();
            }
        }
    } else {
        usePageLayer();
        verifyMobileLayer();
    }
}

/**
 * Phone sheet without a top-layer dialog (old WebViews, or showModal refused). ST puts translateZ(0) on <html>,
 * which makes it the box position:fixed is measured against, and on phones that box can be far shorter than
 * the screen. A sheet with bottom:0 then sits above the screen while its backdrop still darkens the page, so
 * the sheet and backdrop are moved by how far that box's bottom is from the screen's bottom.
 */
function usePageLayer() {
    pageLayer = true;
    if (panelDialog?.open) panelDialog.close();
    root.classList.add('avm-page-sheet');
    if (root.parentElement !== document.body || !panelBackdrop.isConnected) document.body.append(panelBackdrop, root);
    const probe = Object.assign(document.createElement('div'), { className: 'avm-root' });
    probe.style.cssText = 'position:fixed;left:0;top:0;bottom:0;width:0;visibility:hidden;pointer-events:none';
    document.body.append(probe);
    const r = probe.getBoundingClientRect();
    probe.remove();
    const h = window.innerHeight || document.documentElement.clientHeight;
    const shift = Math.round(r.bottom - h);
    root.style.setProperty('--avm-sheet-bottom', `${shift}px`);
    // The backdrop is laid out against the same box; make it cover the screen.
    Object.assign(panelBackdrop.style, { top: `${-r.top}px`, height: `${h}px`, bottom: 'auto' });
}

/** "auto" means: show the floating button only where there is no keyboard shortcut. */
function fabEnabled() {
    const v = store.options.fab;
    return v === 'auto' ? isTouch() || isCompact() : !!v;
}

function updateFab() {
    const on = fabEnabled();
    if (on && !fab) {
        fab = createFab({
            onTap: () => togglePanel(),
            getPos: () => store.options.fabPos,
            setPos: pos => store.setOption('fabPos', pos),
            getSize: () => store.options.fabSize,
        });
    }
    if (fab) {
        fab.button.hidden = !on || root.classList.contains('is-open');
        fab.refresh();
    }
}

export function openPanel() {
    backdropPressed = false;
    // The viewport may have changed while the app was in the background; size the sheet from fresh values.
    syncViewport();
    root.classList.add('is-open');
    root.setAttribute('aria-hidden', 'false');
    if (view === 'import' && !importState) view = 'list';
    render();
    updatePanelLayer();
    updateFab();
}

export function closePanel() {
    root.classList.remove('is-open');
    root.setAttribute('aria-hidden', 'true');
    root.style.transform = '';
    updatePanelLayer();
    updateFab();
}

export function togglePanel() {
    if (root.classList.contains('is-open')) closePanel();
    else openPanel();
}

export function initPanel(context) {
    ctx = context;
    applyTheme();
    root = document.createElement('div');
    root.setAttribute('role', 'region');
    root.className = 'avm-root avm-panel';
    root.setAttribute('aria-label', TITLE);
    root.setAttribute('aria-hidden', 'true');
    root.innerHTML = `
        <header class="avm-head">
            <div class="avm-grabber" aria-hidden="true"></div>
            <div class="avm-brand">
                <span class="avm-logo"><i class="fa-solid fa-vault"></i></span>
                <div><div class="avm-brand-name">通用钥匙API管理器</div><div class="avm-brand-sub">点框 · 选配置 · 自动填</div></div>
            </div>
            <nav class="avm-head-actions">
                <button type="button" class="avm-icon-btn" data-act="test-all" title="一键测试列表里显示的全部配置（只拉模型列表，不消耗额度）" aria-label="一键测试全部配置"><i class="fa-solid fa-stethoscope"></i></button>
                <button type="button" class="avm-icon-btn" data-view-btn="import" title="从酒馆导入" aria-label="从酒馆导入"><i class="fa-solid fa-file-import"></i></button>
                <button type="button" class="avm-icon-btn" data-view-btn="settings" title="设置" aria-label="设置"><i class="fa-solid fa-sliders"></i></button>
                <button type="button" class="avm-icon-btn" data-act="close" title="关闭" aria-label="关闭"><i class="fa-solid fa-xmark"></i></button>
            </nav>
        </header>
        <input type="file" accept=".json,application/json" data-role="backup-file" hidden>
        <div class="avm-body"></div>`;
    document.body.append(root);

    root.addEventListener('click', e => onClick(e).catch(err => console.error('[API Vault]', err)));
    root.addEventListener('input', onInput);
    root.addEventListener('pointerdown', e => {
        if (e.target.dataset.role === 'fab-size') fabSizeEditing = true;
    });
    const finishSizeInput = () => {
        fabSizeEditing = false;
        // Let the range's change event commit before applying a deferred background render.
        if (fabRenderPending) requestAnimationFrame(() => render());
    };
    window.addEventListener('pointerup', finishSizeInput);
    window.addEventListener('pointercancel', finishSizeInput);
    root.addEventListener('focusout', e => {
        if (e.target.dataset.role === 'fab-size') finishSizeInput();
    });
    root.addEventListener('compositionstart', e => {
        if (e.target.dataset.role === 'query') queryComposing = true;
    });
    root.addEventListener('compositionend', e => {
        if (e.target.dataset.role === 'query') {
            queryComposing = false;
            onInput(e);
        }
    });
    root.addEventListener('change', onChange);
    root.addEventListener('submit', e => {
        e.preventDefault();
        saveForm(e.target).catch(err => console.error('[API Vault]', err));
    });
    root.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            if (modelSheetOpen()) closeModelMenu();
            else if (view !== 'list') go('list');
            else closePanel();
        }
    });

    // Phones: drag the header down to close, and keep the sheet above the on-screen keyboard.
    swipeToClose(root.querySelector('.avm-head'), root, () => closePanel());
    trackViewport();
    window.addEventListener('resize', () => {
        updatePanelLayer();
        updateFab();
    });

    // The editor holds unsaved input, so only the other views follow live changes.
    store.onChange(() => {
        applyTheme();
        updateFab();
        if (view !== 'edit') render();
        else if (probeState?.ok) {
            const form = root.querySelector('[data-role="editor"]');
            if (form && !testedDraftMatches(form)) invalidateEditorTest();
        }
    });
    // The update check finishes in the background; refresh the marks and an open settings page.
    onUpdateState(() => {
        updateBadges();
        if (view === 'settings') render();
    });
    updateFab();
}
