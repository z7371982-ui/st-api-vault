import { prepareCleanup, checkKeys, cleanupView, chosen, dropKeys, keyPlan, unchanged, setCleanupSelection, linkNote } from './cleanup.js';
let cleanup = null;
// The manager panel: a side dock that lists profiles, edits them, imports from SillyTavern
// and always shows which field a click on "填入" would go to.
import { drawerOpen, openKeys, closeKeys, updateSummary, filterKeys, addKey, removeKey } from './key-drawer.js';
import { routeFor, routeFields, changeRoute, keyFields, readKeys, keyTail, selectedInput, keyPicker } from './credentials.js';
import { keySelection, hashKey } from './vault.js';
import { store } from './store.js';
import { makeBackup, readBackup, restoreBackup, MAX_BACKUP_BYTES } from './backup.js';
import { st } from './st.js';
import { modelUsesSecret } from './model-targets.js';
import { applyChatPreset, boundPreset, presetField } from './chat-preset.js';
import { presetProtection } from './preset.js';
import { collectCandidates, importItems, syncToST, resolveKey, pushProfile, pushToExtensions, reconcile, isActiveInST, linkExtensionsFor } from './sync.js';
import { probe } from './probe.js';
import { KIND_LABEL, syncBinding, syncProfileFields } from './fill.js';
import { isCompact, isTouch, swipeToClose, trackViewport, syncViewport, createFab, normalizeFabSize } from './sheet.js';
import { updateState, onUpdateState, checkForUpdates, runUpdate, showChangelog, updateBadges } from './update.js';
import {
    esc, maskKey, hostOf, colorFor, initials, searchProfiles, sortProfiles, SORTS, normalizeSort, moveInOrder, sourceNamesHtml,
    parseTags, parseCredentialText, findDuplicate, normalizeUrl, bindingStatus, extRefId,
    tagList, tagBarHtml, splitFavorites, hostQueues,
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
    return allTags().includes(tag) ? tag : '';
}

/** Profiles the list shows right now: search and tag filter applied. */
function shownProfiles() {
    const t = activeTag();
    const found = searchProfiles(store.profiles, query);
    const list = sortProfiles(found, store.options.sort, store.options.order);
    if (store.options.pinActive && normalizeSort(store.options.sort) !== 'custom') {
        const live = new Set(list.filter(p => isActiveInST(p)));
        list.sort((a,b) => Number(live.has(b)) - Number(live.has(a)));
    }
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
let applyingConnection = false;
const switching = new Set();
function card(p, bindings) {
    const out = store.isOutOfSync(p);
    const synced = p.stRef && !out;
    const swap = selecting ? '' : keyPicker(p, switching.has(p.id));
    const keyText = maskKey(p.key) || (p.keyHint ? `${p.keyHint}` : '');
    const active = isActiveInST(p);
    const preset = boundPreset(p, store.options.bindChatPreset);
    const presetOnly = active && preset && ctx.chatCompletionSettings?.preset_settings_openai !== preset;
    const badges = [
        healthBadge(p),
        preset ? `<span class="avm-badge avm-preset-badge" title="聊天预设：${esc(preset)}"><i class="fa-solid fa-book"></i>${esc(preset)}</span>` : '',
        active ? `<span class="avm-badge is-accent" title="${esc(activeTitle(p))}"><i class="fa-solid fa-bolt"></i>酒馆在用</span>` : '',
        p.proxyRef && !p.proxyMissing ? `<span class="avm-badge is-ok" title="${esc(`酒馆的反向代理预设「${p.proxyRef.name}」，在这里改了会同步回去`)}"><i class="fa-solid fa-route"></i>代理预设</span>` : '',
        p.proxyMissing ? '<span class="avm-badge is-warn" title="酒馆里这个代理预设已被删除"><i class="fa-solid fa-unlink"></i>预设已删除</span>' : '',
        p.stMissing ? '<span class="avm-badge is-warn" title="酒馆里这条密钥已被删除，点「用于酒馆」可以重新写入"><i class="fa-solid fa-unlink"></i>酒馆已删除</span>' : '',
        p.extRefs.length ? `<span class="avm-badge" title="${esc(`同步到：${[...new Set(p.extRefs.map(r => r.source))].join('、')}`)}"><i class="fa-solid fa-puzzle-piece"></i>${p.extRefs.length} 个扩展</span>` : '',
        synced && !active && !p.stMissing ? `<span class="avm-badge is-ok" title="已存进酒馆：${esc(st.providerName(p.stRef.key))}"><i class="fa-solid fa-link"></i>酒馆</span>` : '',
        out ? '<span class="avm-badge is-warn" title="密钥改过，酒馆里还是旧的"><i class="fa-solid fa-rotate"></i>待同步</span>' : '',
        !p.key && p.stRef ? '<span class="avm-badge" title="酒馆隐藏了密钥，不能复制到其他插件"><i class="fa-solid fa-lock"></i>只能在酒馆里使用</span>' : '',
        bindings.length ? `<span class="avm-badge" title="${esc(bindings.map(([, b]) => b.place?.plugin || b.scope || b.label).filter(Boolean).join('、'))}"><i class="fa-solid fa-thumbtack"></i>${bindings.length} 处</span>` : '',
    ].join('');

    const picked = selecting && selected.has(p.id);
    return `<article class="avm-card${selecting ? ' is-selecting' : ''}${picked ? ' is-picked' : ''}" data-id="${esc(p.id)}">
        <div class="avm-card-head">
            ${selecting ? `<input type="checkbox" class="avm-card-check" data-role="select" ${picked ? 'checked' : ''} aria-label="选择 ${esc(p.name)}">` : ''}
            <span class="avm-avatar" style="--c:${colorFor(p.name)}">${esc(initials(p.name))}</span>
            <div class="avm-card-title">
                <div class="avm-card-name">${esc(p.name)}</div>
                ${sourceNamesHtml(p)}
                <div class="avm-card-host">${esc(hostOf(p.url) || '未填地址')}${(selecting || (active && p.model !== st.currentModel())) && p.model ? ` · 预设 ${esc(p.model)}` : ''}</div>
            </div>
            ${selecting ? '' : `${normalizeSort(store.options.sort) === 'custom' ? `<span class="avm-move">
                <button type="button" class="avm-icon-btn" data-act="move-up" title="上移" aria-label="上移 ${esc(p.name)}"><i class="fa-solid fa-chevron-up"></i></button>
                <button type="button" class="avm-icon-btn" data-act="move-down" title="下移" aria-label="下移 ${esc(p.name)}"><i class="fa-solid fa-chevron-down"></i></button>
            </span>` : ''}
            <button type="button" class="avm-icon-btn" ${switching.has(p.id) ? 'disabled' : ''} data-act="edit" title="编辑" aria-label="编辑 ${esc(p.name)}"><i class="fa-solid fa-pen"></i></button>
            ${armedDelete === p.id
                ? `<button type="button" class="avm-btn is-confirm" data-act="card-delete" title="再点一次删除" aria-label="确认删除 ${esc(p.name)}"><i class="fa-solid fa-trash"></i>确认删除</button>`
                : `<button type="button" class="avm-icon-btn is-danger" data-act="card-delete" title="删除" aria-label="删除 ${esc(p.name)}"><i class="fa-solid fa-trash"></i></button>`}`}
        </div>
        <div class="avm-card-fields">
            ${[['url', '地址', 'globe', p.url], ['key', '密钥', 'key', keyText]].map(([kind,label,icon,value]) => `
                <div class="avm-field">
                    ${kind === 'key' && swap ? swap : `<i class="fa-solid fa-${icon}"></i>`}<span class="${kind === 'key' ? 'avm-mono' : ''}">${esc(value || '—')}</span>
                    <button type="button" class="avm-icon-btn" data-act="copy-${kind}" ${value ? '' : 'disabled'} title="复制${label}" aria-label="复制${label}"><i class="fa-regular fa-copy"></i></button>
                </div>`).join('')}
        </div>
        ${p.keyRing.length === 1 && p.keyRing[0].note ? `<span class="avm-hint">密钥备注 · ${esc(p.keyRing[0].note)}</span>` : ''}
        ${selecting ? "" : cardModelButton(p, active)}
        ${badges || p.tags.length ? `<div class="avm-card-meta">${badges}${p.tags.map(x => `<span class="avm-tag">#${esc(x)}</span>`).join('')}</div>` : ''}
        <div class="avm-card-actions">
            <button type="button" class="avm-btn is-primary" data-act="sync" ${(p.key || (p.stRef && !p.stMissing) || (p.proxyRef && !p.proxyMissing)) && (!active || presetOnly) && !applyingConnection ? '' : 'disabled'} title="${presetOnly ? '切换到绑定的聊天预设' : active ? '酒馆已经在用这个配置' : '按此配置的「在酒馆里怎么用」设置启用'}">
                <i class="fa-solid fa-plug"></i>${presetOnly ? '切换预设' : active ? '使用中' : '用于酒馆'}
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
        <span class="avm-hint">这里只获取模型列表。取不到列表时，也可以手填模型并保存。</span>
    </div>`;
}

function listView(resultsOnly = false) {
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

    const header = resultsOnly ? '' : `
        <div class="avm-toolbar">
            <label class="avm-search">
                <i class="fa-solid fa-magnifying-glass"></i>
                <input type="text" data-role="query" enterkeyhint="search" autocapitalize="off" value="${esc(query)}" placeholder="搜索名称、备注等" autocomplete="off" spellcheck="false" aria-label="搜索名称、备注、地址、模型或标签"><button type="button" data-act="clear-search" aria-label="清空搜索" class="avm-icon-btn" ${query ? '' : 'hidden'}>×</button>
            </label>
            <button type="button" class="avm-btn" data-act="import" title="扫描酒馆和其他插件里已保存的 API，自己选要导入哪些"><i class="fa-solid fa-magnifying-glass-plus"></i><span class="avm-hide-sm">扫描</span></button>
            <button type="button" class="avm-btn is-primary" data-act="new" title="新建配置"><i class="fa-solid fa-plus"></i><span class="avm-hide-sm">新建</span></button>
        </div>`;
    return `${header}
        ${store.profiles.length ? `<div class="avm-listbar">
            <span class="avm-list-count">${list.length === store.profiles.length ? `共 ${list.length} 个` : `${list.length} / ${store.profiles.length} 个`}</span>
            <label class="avm-chip-control" title="列表排序">
                <i class="fa-solid fa-arrow-down-wide-short" aria-hidden="true"></i>
                <span aria-hidden="true">${SORTS.find(([v]) => v === normalizeSort(store.options.sort))[1]}</span>
                <i class="fa-solid fa-chevron-down" aria-hidden="true"></i>
                <select data-role="sort" aria-label="列表排序">
                    ${SORTS.map(([v, label]) => `<option value="${v}" ${normalizeSort(store.options.sort) === v ? 'selected' : ''}>${label}</option>`).join('')}
                    <option value="pin">${store.options.pinActive && store.options.sort !== "custom" ? "取消正在用的配置置顶" : "正在用的配置置顶"}</option>
                </select>
            </label>
            <button type="button" class="avm-chip-control${selecting ? ' is-on' : ''}" data-act="select-mode" aria-pressed="${selecting}" title="勾选多个配置一起删除">
                <i class="fa-solid fa-${selecting ? 'xmark' : 'list-check'}" aria-hidden="true"></i><span>${selecting ? '完成' : '批量删除'}</span>
            </button>
        </div>
        ${normalizeSort(store.options.sort) === 'custom' && !selecting ? '<span class="avm-hint avm-listbar-hint">用卡片右上的 ↑ ↓ 调整顺序，钥匙按钮弹出的列表也按这个顺序</span>' : ''}
        ${selecting ? '<span class="avm-hint avm-listbar-hint">删整条配置请勾选卡片。想保留地址，请点「测试并清理密钥」。</span>' : ''}` : ''}
        ${selecting ? `<div class="avm-clean-tabs">
            <button class="avm-btn" data-act="clean-start" ${testingAll || !list.length ? 'disabled':''}>测试并清理密钥</button>
            <button class="avm-btn is-danger" data-act="delete-every" ${query || activeTag() ? 'disabled title="请先取消筛选"':''}>删除全部 ${store.profiles.length} 条</button>
        </div>` : ''}
        ${tagBarHtml(allTags(), activeTag(), store.profiles.length)}
        <div class="avm-list">${page.length ? page.map(p => card(p, pageBindings.get(p.id))).join('') : empty}</div>
        ${pageControls(listPage, list.length)}
        ${selecting && store.profiles.length ? batchFoot(list, page) : ''}`;
}

function batchFoot(list, page) {
    for (const id of selected) if (!store.get(id)) selected.delete(id);
    const hidden = selected.size - page.filter(p => selected.has(p.id)).length;
    const toggle = (items, action, label) => `<button type="button" class="avm-btn" data-act="${action}" ${items.length ? '' : 'disabled'}>${items.length && items.every(p => selected.has(p.id)) ? '取消' : '全选'}${label} ${items.length}</button>`;
    return `<div class="avm-batch-foot">
        ${toggle(page, 'select-page', '本页')}
        ${list.length > page.length ? toggle(list, 'select-all', '结果') : ''}
        <button type="button" class="avm-btn" data-act="select-none" ${selected.size ? '' : 'disabled'}>全部取消</button>
        <span class="avm-hint">已选 ${selected.size} · 本页外 ${hidden}</span>
        <button type="button" class="avm-btn is-confirm" data-act="delete-selected" ${selected.size ? '' : 'disabled'}>删除选中 ${selected.size} 个</button>
    </div>`;
}

function editView() {
    const p = editId ? store.get(editId) : null;
    const v = p || { name: '', url: '', key: '', model: '', tags: [], note: '', syncTarget: '', keyHint: '', stRef: null };
    const route = routeFor(v);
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
            ${routeFields(v)}
            <label class="avm-label"><span data-role="address-title">${route.slot ? 'API 地址' : '代理服务器地址'}</span>
                <input name="url" data-default-url="${esc(route.slot && route.slot !== 'api_key_custom' ? st.providerUrl(route.slot) : '')}" type="text" inputmode="url" value="${esc(v.url)}" placeholder="https://api.openai.com/v1" spellcheck="false">
            </label>
            ${keyFields(v)}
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
            ${v.apiMode === 'tc' ? '' : presetField(v.chatPreset || '', store.options.bindChatPreset)}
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
    if (s.readFailed && !s.items.length) return `${head}<div class="avm-empty"><p>读取酒馆密钥失败，暂时无法判断是否有配置。</p><button class="avm-btn" data-act="import">重新扫描</button></div>`;
    if (!s.items.length) return `${head}<div class="avm-empty"><i class="fa-solid fa-inbox"></i><p>酒馆和其他扩展里都没找到已保存的密钥</p></div>`;

    const group = s.openGroup === null ? null : s.groups.get(s.openGroup);
    const groupCount = group?.filter(i => s.picked.has(i)).length || 0;
    const entries = group || s.topRows;
    const page = group ? s.memberPage : s.groupPage;
    const indices = entries.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    const row = i => {
        const it = s.items[i];
        const tail = maskKey(it.key) || it.keyHint || '—';
        if (!group && it.choiceGroup != null) {
            const members = s.groups.get(it.choiceGroup);
            return `<button type="button" class="avm-btn" data-act="open-group" data-group="${it.choiceGroup}">
                <span>${esc(it.provider)} · ${esc(tail)}</span>
                <b>疑似重复 ${members.length} 条 · 已选 ${members.filter(i => s.picked.has(i)).length} · 展开 <i class="fa-solid fa-chevron-right"></i></b></button>`;
        }
        const status = it.blocked || (it.upgrade ? '补充信息' : it.changed ? '可另存'
            : it.existing ? (it.model ? '已有' : '已有：' + it.existing.name)
                : it.removed ? '已移除' : it.urlOnly ? '仅地址' : '新');
        const label = group ? '记录编号 · ' + it.stRef.id : '';
        const detail = it.model ? [it.source, hostOf(it.url) || it.provider, it.urlOnly || it.blocked ? '' : tail].filter(Boolean).join(' · ') : '';
        return `<label class="avm-import-row${it.model ? ' avm-model-import' : ''}">
            <input type="checkbox" data-pick="${i}" ${it.blocked ? 'disabled' : ''} ${s.picked.has(i) ? 'checked' : ''}>
            <span class="avm-avatar" style="--c:${colorFor(it.name)}">${esc(initials(it.name))}</span>
            <span class="avm-row-text">
                <span class="avm-row-name">${esc(it.name)}${it.active ? ' · 酒馆在用' : ''}</span>
                ${sourceNamesHtml(it)}
                ${it.apiSource ? `<span class="avm-row-sub">${esc(st.providerName('api_key_' + it.apiSource))} · ${it.proxyRef ? '反向代理' : it.apiSource === 'custom' ? '自定义端点' : '密钥'}${it.proxyModel || it.connectionModel ? ' · ' + esc(it.proxyModel || it.connectionModel) : ''}</span>` : ''}
                ${it.model ? `<span class="avm-row-sub">${esc(it.model)}</span><span class="avm-row-sub">${esc(detail)}</span>`
                    : `<span class="avm-row-sub">${esc(it.source)} · ${esc(tail)}${it.copies > 1 ? ' · 相同密钥 ' + it.copies + ' 份' : ''}</span>`}
                ${label ? `<small>${esc(label)}</small>` : ''}
            </span><span class="avm-badge${it.blocked ? ' is-warn' : ''}">${esc(status)}</span></label>`;
    };
    return `${head}
        ${s.readFailed ? '<p class="avm-hint">本次没能读取酒馆密钥，请重新扫描。</p>'
            : s.canView || !s.items.some(it => it.stRef) ? '' : '<p class="avm-hint">密钥已隐藏，导入后仍可在酒馆里切换。要在其他插件里用，请先填入完整密钥。</p>'}
        ${!s.readFailed && s.items.some(it => it.blocked) ? '<p class="avm-hint">无法勾选的模型请先在酒馆的「API 连接配置」里检查并重新保存，再扫描。</p>' : ''}
        ${s.items.some(it => it.upgrade) ? '<p class="avm-hint">勾选「补充信息」，给已有配置补上名称和模型。</p>' : ''}
        ${s.items.some(it => it.changed) ? '<p class="avm-hint">「可另存」表示模型或连接已变。勾选导入会新增一条，保留原配置。</p>' : ''}
        <p class="avm-hint">扫描到 ${s.total} 条 · 可新增 ${s.defaults.length} · 已有 ${s.items.filter(i=>i.existing).length} · 疑似重复 ${s.groups.size} 组<br>全部已选 ${s.picked.size} 项${group ? ` · 本组 ${groupCount} 项` : ''}</p>
        ${group ? '<p class="avm-hint">尾号相同也可能是不同的密钥。请核对名称和编号，再勾选要导入的项。</p>' : ''}
        <div class="avm-import-list">${indices.map(row).join('')}</div>
        ${pageControls(page, entries.length)}
        <div class="avm-form-actions">
            ${group ? '<button type="button" class="avm-btn" data-act="unpick-group">取消本组选中</button><button type="button" class="avm-btn is-primary" data-act="close-group">返回汇总</button>' : `<button type="button" class="avm-btn" data-act="pick-all" ${!s.picked.size && !s.defaults.length ? 'disabled' : ''}>${s.picked.size ? '取消全部' : '选中新项'}</button>`}
            ${group ? '' : '<span class="avm-hint avm-hide-sm">已保存的配置只补缺少的信息</span>'}
            <span class="avm-flex"></span>
            <button type="button" class="avm-btn is-primary" data-act="do-import" ${group ? 'hidden' : ''} ${s.picked.size ? '' : 'disabled'}>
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
                <small>备份里能直接看到密钥和备注，请勿分享。恢复时只添加不重复的配置，已有配置会保留。</small>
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
                <small>想用酒馆的配色，选「跟随酒馆」。背景太透、看不清字时，选「日间」或「夜间」。</small>
            </fieldset>
            <label class="avm-switch-row">
                <span><b>换聊天预设时不换模型和密钥</b><small>${presetProtection.supported
                    ? '提示词和生成参数跟着预设换，连接不变。开启后，酒馆会关闭「将预设绑定到 API 连接」。'
                    : '你的酒馆不支持把聊天预设和连接分开设置。'}</small></span>
                <input type="checkbox" class="avm-switch" data-role="preset-api-protection" ${presetProtection.enabled ? 'checked' : ''} ${presetProtection.supported ? '' : 'disabled'}>
            </label>
            ${row('bindChatPreset', '绑定预设', '在每条配置里选好聊天预设，点「用于酒馆」时一起切换。关闭后保留绑定。')}
            ${o.pill === false ? row('pill','恢复输入框旁的小钥匙','你之前关闭了这个入口。打开后可点小钥匙选配置。') : ''}
            ${row('autoFillBound', '记住上次选的密钥', '点空白的地址或密钥框，自动填入上次在这里选的配置。已有内容不会被覆盖。')}
            <fieldset class="avm-theme-settings avm-discovery">
                <legend>发现新密钥怎么办？</legend>
                <div class="avm-theme-choices">
                    ${[['ask','先问我'],['auto','自动保存'],['manual','不自动保存']].map(([mode,label]) => `<label class="avm-theme-choice">
                        <input type="radio" name="avm-discovery" data-role="discovery" value="${mode}" ${mode === (o.autoImport ? 'auto' : o.capture ? 'ask' : 'manual') ? 'checked' : ''}>
                        <span>${label}</span>
                    </label>`).join('')}
                </div>
                <small>${o.autoImport ? '发现新配置就直接保存。打开酒馆时也会扫描，跳过疑似重复和你删过的配置。' : o.capture ? '发现新密钥时先弹窗，你同意后才会保存。' : '不会弹窗或自动保存。需要导入时，点首页搜索框右边的放大镜手动扫描。'}</small>
            </fieldset>
            ${o.autoSync === false ? row('autoSync','修改密钥时同步更新','目前保存修改只改管理器，手动换密钥时插件仍会跟着换。开启后，保存修改也会更新酒馆和插件。') : ''}
            ${row('autoConnect', '打开酒馆时自动重连', '打开酒馆后如果还没连上，就用上次的接口重试，最多 3 次。换了接口类型或服务商就跳过。')}
            <div class="avm-switch-row">
                <span><b>查找酒馆里重复的密钥</b><small>只检查酒馆里存了多份的密钥。你确认后才会删除，优先保留正在用的那份。只有尾号时无法比较。</small></span>
                <button type="button" class="avm-btn" data-act="dedupe-st" ${dedupeJob ? 'disabled' : ''}>${dedupeJob
                    ? `<i class="fa-solid fa-spinner fa-spin"></i>${dedupeJob.done} / ${dedupeJob.total}`
                    : '<i class="fa-solid fa-broom"></i>检查'}</button>
            </div>
            <label class="avm-switch-row">
                <span><b>显示悬浮钥匙</b><small>点一下打开管理器。拖到屏幕边缘再往外拖可收起，点窄条恢复。</small></span>
                <input type="checkbox" class="avm-switch" data-opt="fab" ${fabEnabled() ? 'checked' : ''}>
            </label>
            <div class="avm-fab-size-row">
                <label for="avm-fab-size"><b>悬浮钥匙大小</b><output for="avm-fab-size" data-role="fab-size-value">${normalizeFabSize(o.fabSize)} px</output></label>
                <div class="avm-fab-size-control">
                    <input id="avm-fab-size" type="range" ${fabEnabled() ? "" : "disabled"} min="36" max="80" step="2" value="${normalizeFabSize(o.fabSize)}" data-role="fab-size" aria-label="悬浮按钮大小">
                    <span class="avm-fab-preview" data-role="fab-size-preview" style="--avm-fab-size:${normalizeFabSize(o.fabSize)}px" aria-hidden="true"><i class="fa-solid fa-key"></i></span>
                </div>
            </div>
            <div class="avm-note"><i class="fa-regular fa-keyboard"></i><div>
                ${isCompact() || isTouch()
                    ? '<b>找不到悬浮钥匙？</b> 在酒馆的扩展设置里找到「通用钥匙API管理器」，点「打开通用钥匙API管理器」。'
                    : '<b>快捷键 Alt + K</b>　在地址或密钥框里按，直接选配置。在其他地方按，打开管理器。'}
            </div></div>
            ${updateSection()}
            ${store.profiles.length ? `<fieldset class="avm-theme-settings"><legend>危险操作</legend><small>只删除管理器里的配置和输入框绑定。酒馆和插件里的密钥会保留。清空后无法撤销，请先备份。</small><button type="button" class="avm-btn is-danger" data-act="clear-all" ${draft ? 'disabled title="请先处理编辑草稿"' : ''}>清空全部 ${store.profiles.length} 个配置</button></fieldset>` : ''}
        </div>`;
}

/** Version, update button, and the announcement switch / changelog on the settings page. */
function updateSection() {
    const s = updateState();
    const status = s.busy ? '正在检查…'
        : s.error ? `检查失败：${esc(s.error)}`
            : s.deferred || !s.checked ? '点「检查更新」查看有没有新版本'
                : s.updatable ? `有新版本${s.remote ? ` ${esc(s.remote)}` : ''}` : '已是最新';
    return `<div class="avm-update">
        <div class="avm-update-head">
            <span><b>${s.local ? '版本 ' + esc(s.local) : '插件更新'}</b><small>${status}</small></span>
            ${s.updatable
                ? '<button type="button" class="avm-btn is-primary" data-act="run-update"><i class="fa-solid fa-download"></i>更新</button>'
                : '<button type="button" class="avm-btn" data-act="check-update"><i class="fa-solid fa-arrows-rotate"></i>检查更新</button>'}
            <button type="button" class="avm-btn" data-act="changelog"><i class="fa-solid fa-scroll"></i>更新日志</button>
        </div>
        <label class="avm-switch-row">
            <span><b>有重要更新时弹窗提醒</b><small>关闭后仍会联网检查版本，发现更新时会在扩展设置里显示「New!」。</small></span>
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
    if (!force && view === 'keys' && body.querySelector('.avm-swap-list')) return;
    if (!force && ((view === 'edit' && body.querySelector('[data-role="editor"]')) || queryComposing)) return;
    updateTestAllBtn();
    root.querySelector('[data-view-btn=settings]').hidden = view === 'cleanup' || view === 'keys';
    root.classList.toggle('avm-browse', view === 'list' && !selecting);
    // Keep the actual focused node attached. Restoring focus after innerHTML can restart Android IME.
    const toolbar = view === 'list' && body.querySelector('.avm-toolbar');
    if (toolbar && toolbar.querySelector('[data-role="query"]') === document.activeElement) {
        const results = listView(true);
        toolbar.querySelector('[data-act="clear-search"]').hidden = !query;
        while (toolbar.nextSibling) toolbar.nextSibling.remove();
        toolbar.insertAdjacentHTML('afterend', results);
    } else {
        body.innerHTML = { list: listView, edit: editView, cleanup: () => cleanupView(cleanup), keys: keyView, import: importView, settings: settingsView }[view]();
    }
    root.querySelectorAll('[data-view-btn]').forEach(b => b.classList.toggle('is-on', b.dataset.viewBtn === view));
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
            if (added) clearUndo();
            backupMessage = `已恢复 ${added} 项，跳过 ${duplicates} 项重复配置。`;
        } else {
            const { backup, skipped } = await makeBackup(store.profiles, st);
            backupSkipped = skipped;
            const count = backup.profiles.length;
            if (!count) {
                backupMessage = '没有可导出的配置。请检查下列配置是否有地址或可读取的完整密钥。';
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

let draft = null;
let dirty = false;
function visitSettings() {
    if (view === 'edit') {
        if (drawerOpen(root) || modelSheetOpen()) return;
        const body = root.querySelector('.avm-body');
        draft = { nodes: [...body.childNodes], top: body.scrollTop, editId, draftFavs, dirty,
            probeState: probeState?.busy ? null : probeState };
        if (dirty) toastr.info('草稿暂存在本页，返回后继续编辑。刷新会丢失草稿。', TITLE);
    }
    go('settings');
}

function back() {
    if (view === 'keys') return exitKeyView();
    if (view === 'cleanup') return go('list');
    if (modelSheetOpen()) return closeModelMenu();
    if (drawerOpen(root)) return closeKeys(root.querySelector('[data-role=editor]'));
    if (view === 'settings' && draft) {
        const body = root.querySelector('.avm-body');
        view = 'edit';
        ({ editId, draftFavs, dirty, probeState } = draft);
        body.replaceChildren(...draft.nodes);
        const field = body.querySelector('.avm-preset-field');
        if (field) field.hidden = !store.options.bindChatPreset;
        body.scrollTop = draft.top;
        draft = null;
        root.querySelector('[data-view-btn=settings]').classList.remove('is-on');
        refreshTest();
        return;
    }
    if (view === 'import' && importState?.openGroup != null) {
        importState.openGroup = null;
        return render();
    }
    if (view === 'edit' && dirty && !window.confirm('配置还有未保存的修改。放弃修改并返回列表？')) return;
    if (view !== 'list') return go('list');
    if (selecting) { selecting = false; selected.clear(); return render(); }
    closePanel();
}

let undoTimer;
let pendingUndo;
function offerUndo(text, undo) {
    clearTimeout(undoTimer);
    pendingUndo = undo;
    const bar = root.querySelector('.avm-undo');
    bar.querySelector('span').textContent = text;
    bar.hidden = false;
    undoTimer = setTimeout(clearUndo, 8000);
}
function clearUndo() {
    clearTimeout(undoTimer);
    pendingUndo = null;
    root.querySelector('.avm-undo').hidden = true;
}
function removeCards(ids) {
    const undo = store.removeWithUndo(ids);
    offerUndo('已删除 ' + ids.length + ' 个配置', undo);
}
function go(next, id = null) {
    if (view === 'cleanup') {
        cleanup?.controller?.abort();
        cleanup = null;
    }
    dirty = false;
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
        const { canView, items, readFailed } = await collectCandidates();
        if (request !== importState) return;
        const groups = new Map();
        const topRows = [];
        const defaults = [];
        let total = 0;
        items.forEach((it, i) => {
            total += it.copies || 1;
            if (it.choiceGroup == null) {
                topRows.push(i);
                if (!it.blocked && !it.urlOnly && !it.changed && !it.existing && !it.removed) defaults.push(i);
                return;
            }
            if (!groups.has(it.choiceGroup)) {
                groups.set(it.choiceGroup, []);
                topRows.push(i);
            }
            groups.get(it.choiceGroup).push(i);
        });
        importState = { canView, items, readFailed, total, topRows, groups, defaults, picked: new Set(defaults),
            groupPage: 0, memberPage: 0, openGroup: null };
    } catch (err) {
        if (request !== importState) return;
        console.error('[API Vault] import scan failed', err);
        importState = { loading: false, readFailed: true, items: [], picked: new Set() };
        toastr.error('读取酒馆密钥失败', TITLE);
    }
    if (view === 'import') render();
}

function readForm(form) {
    const f = new FormData(form);
    const get = k => String(f.get(k) || '').trim();
    const saved = editId && store.get(editId);
    const target = form.elements.syncTarget.value;
    const source = form.elements.apiSource.value;
    return {
        name: get('name'),
        url: get('url') ? normalizeUrl(get('url')) : '',
        ...readKeys(form, saved),
        apiMode: form.elements.apiMode.value,
        apiSource: source.startsWith('slot:') ? '' : source,
        model: get('model'),
        chatPreset: store.options.bindChatPreset && f.has('chatPreset') ? f.get('chatPreset') : saved?.chatPreset || '',
        tags: parseTags(get('tags')),
        note: String(f.get('note') || ''),
        syncTarget: target,
        proxyProtocol: !target && ['openai', 'makersuite'].includes(source) ? source : '',
    };
}

async function saveForm(form) {
    const data = readForm(form);
    const savingId = editId;
    const existing = editId && store.get(editId);
    if (existing && switching.has(existing.id)) return toastr.warning('正在切换，请稍候', TITLE);
    if (data.keyRing.length > 1 && data.keyRing.some(k => !k.value)) return toastr.warning('请填好每一把密钥，或移除空行', TITLE);
    if (new Set(data.keyRing.map(k => k.value)).size !== data.keyRing.length) return toastr.warning('这条配置里有重复密钥', TITLE);
    const error = st.proxyTargetError(data);
    if (error) return toastr.warning(error, TITLE);
    const keySwitch = existing && existing.key !== data.key && (existing.keyRing.length > 1 || data.keyRing.length > 1);
    const sameDestination = existing && data.url === normalizeUrl(existing.url) && data.name === existing.name
        && data.model === existing.model && data.syncTarget === routeFor(existing).slot && data.apiSource === routeFor(existing).source;
    const keyOnly = keySwitch && sameDestination;
    const metadataOnly = sameDestination && data.key === existing.key;
    if (existing && data.url === normalizeUrl(existing.url)) data.url = existing.url;
    if (existing && data.syncTarget !== routeFor(existing).slot) {
        if (!data.key && existing.stRef) return toastr.warning('更换连接方式前，请先补填完整密钥', TITLE);
        Object.assign(data, { proxyRef: null, proxyMissing: false, stRef: null, stMissing: false, keyHint: '', syncedHash: '' });
        for (const row of data.keyRing) delete row.ref;
    }
    if (!data.url && !data.key && !existing?.stRef) {
        toastr.warning('地址和密钥至少填一个', TITLE);
        return;
    }
    const dup = !metadataOnly && findDuplicate(store.profiles.filter(p => p.id !== editId), data);
    if (dup && !(await confirmDialog('有重复的配置', `「${dup.name}」已经是同一个${data.key ? '密钥' : '地址'}，还要再存一份吗？`))) return;
    if (form !== root.querySelector('[data-role="editor"]') || editId !== savingId) return;
    // Keep the ST-only key when the field was left empty for a profile imported with a mask.
    if (existing && !data.key && existing.stRef) {
        data.key = existing.key;
        data.keyRing[0].value = existing.key;
    }
    // A successful test in the editor already fetched the models; keep them.
    if (testedDraftMatches(form)) Object.assign(data, { models: probeState.models, modelsAt: Date.now(), health: probeState.health });
    // A name typed by the user is never replaced by names found later in ST or extensions.
    const typedName = !!data.name && data.name !== existing?.name;
    if (typedName || !data.name) data.nameAuto = !data.name;
    // Find plugin settings still holding the old key before it is replaced, so they get the new one too.
    if (existing && !keySwitch && !metadataOnly) {
        try {
            linkExtensionsFor(existing.id);
        } catch (err) {
            console.warn('[API Vault] linking plugin settings failed', err);
        }
    }
    // Models starred before the first save belong to the new profile.
    if (!existing && draftFavs.length) data.favModels = draftFavs;
    if (existing && !metadataOnly) switching.add(existing.id);
    const p = store.upsert({ ...data, id: editId || undefined });
    if (!existing) {
        query = tag = '';
        listPage = Math.max(0, Math.floor(shownProfiles().findIndex(x => x.id === p.id) / PAGE_SIZE));
    }
    go('list');
    if (!existing) requestAnimationFrame(() => {
        const el = root.querySelector('.avm-card[data-id="' + CSS.escape(p.id) + '"]');
        el?.scrollIntoView({ block: 'center' });
        el?.classList.add('avm-saved');
    });
    if (metadataOnly) return toastr.success('已保存配置', TITLE, { timeOut: 1600 });
    await syncSaved(p, { isNew: !existing, keySwitch, keyOnly });
}

let keyChoice;
function keyView() {
    const {profile:p,ring} = keyChoice;
    return `<div class="avm-subhead">
        <button type="button" class="avm-icon-btn" data-act="back" aria-label="返回列表"><i class="fa-solid fa-arrow-left"></i></button>
        <h3>切换密钥</h3><span class="avm-hint">共 ${ring.length} 把</span>
    </div>
    <div class="avm-key-context"><b>${esc(p.name)}</b><small>${esc(hostOf(p.url))}</small></div>
    <div class="avm-hint">点一把密钥立即切换，使用这条配置的插件也会跟着换。地址和模型不变。</div>
    ${ring.length > 5 ? '<label class="avm-search"><i class="fa-solid fa-magnifying-glass"></i><input data-role="quick-key-find" placeholder="搜备注、序号或尾号" autocomplete="off"></label>' : ''}
    <div class="avm-swap-list">${ring.map((row,i) => `<button type="button" class="avm-swap-item" data-act="use-key" data-index="${i}" aria-pressed="${i===p.keyIndex}" ${i===p.keyIndex || !row.value?'disabled':''}>
        <i class="fa-solid fa-key"></i><span><b>${esc(row.note || '密钥 '+(i+1))}</b><small>第 ${i+1} 把 · ${esc(keyTail(row.value))}</small></span>
        ${i===p.keyIndex ? '<strong><i class="fa-solid fa-check"></i> 当前</strong>' : '<i class="fa-solid fa-chevron-right"></i>'}
    </button>`).join('')}<small data-role="no-keys" hidden>没有匹配的密钥</small></div>`;
}
function exitKeyView() {
    const {top,profile} = keyChoice;
    keyChoice = null;
    go('list');
    root.querySelector('.avm-body').scrollTop = top;
    root.querySelector('.avm-card[data-id="'+CSS.escape(profile.id)+'"] [data-act=choose-key]')?.focus({preventScroll:true});
}
async function switchKey(index) {
    const {profile:p,ring} = keyChoice;
    exitKeyView();
    if (store.get(p.id)!==p || JSON.stringify(p.keyRing)!==JSON.stringify(ring)) return toastr.warning('密钥列表有变化，请重新选择。', TITLE);
    if (!p || selecting || switching.has(p.id) || p.keyIndex === index || !p.keyRing[index]?.value) return;
    switching.add(p.id);
    store.upsert({ id: p.id, ...keySelection(p, index) });
    await syncSaved(p, { keySwitch: true, keyOnly: true });
}

async function syncSaved(p, { isNew = false, keySwitch = false, keyOnly = false }) {
    const pushed = [];
    try {
        // A deliberate key choice also updates registered plugins when host auto-sync is off.
        if (keySwitch) {
            const n = pushToExtensions(p, keyOnly);
            store.save();
            if (n) pushed.push(`${n} 个扩展的设置`);
        }
        if (store.options.autoSync || keySwitch) {
            const n = await syncProfileFields(p.id, { keysOnly: keyOnly });
            if (n) pushed.push(`${n} 个打开着的插件输入框`);
        }
        pushed.push(...await pushProfile(p, { isNew, keySwitch }));
    } catch (err) {
        toastr.error(`已保存，但同步失败：${esc(err.message || String(err))}`, TITLE);
        return;
    } finally {
        switching.delete(p.id);
        if (view === 'list') render();
    }
    const action = keySwitch ? '已切换密钥' : '已保存';
    toastr.success(`${action}「${esc(p.name)}」${pushed.length ? '，并更新了' + esc(pushed.join('、')) : ''}`, TITLE, { timeOut: 2200 });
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
    if (sameKey && data.syncTarget === saved.syncTarget && data.apiSource === saved.apiSource && data.proxyProtocol === saved.proxyProtocol && (data.url || '') === (saved.url || '')) return { ...saved, ...data, key: data.key || saved.key };
    return { ...data, key: data.key || (sameKey ? saved.key : ''), stRef: sameKey ? saved.stRef : null, stMissing: saved.stMissing };
}

function probeSignature(form) {
    const p = editorDraft(form);
    // Reading a masked ST secret may populate the store without changing this form.
    return JSON.stringify([p.url, readForm(form).key, p.apiSource, p.syncTarget, p.proxyProtocol, p.stRef?.key, p.stRef?.id, !!p.stMissing]);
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
    if (quickModel) {
        const { profile, current } = quickModel;
        return [...new Set([current, profile.model, ...profile.models].filter(Boolean))];
    }
    const p = editId ? store.get(editId) : null;
    return probeState ? (probeState.models || []) : (p?.models || []);
}

function modelPlaceholder(models) {
    return models.length ? `点右侧箭头，从 ${models.length} 个模型里选` : '先点上面的「连接」获取模型，或直接输入';
}

// The list is its own layer over the whole panel, not a dropdown under the box: a dropdown inside the
// narrow form column overlapped the fields below and, with a translucent theme, let them show through.

let modelSheet = null;
let quickModel = null;

function cardModelButton(p, active) {
    const value = active ? st.currentModel() : p.model;
    return `<button type="button" class="avm-field avm-quick-model ${active ? 'is-live' : ''}" data-act="quick-model"
        ${switching.has(p.id) ? 'disabled' : ''} aria-haspopup="dialog" title="${esc(value || '选择模型')}">
        <i class="fa-solid fa-cube"></i>${active ? '当前模型' : '默认模型'}
        <span>${esc(value || '选择或填写模型')}</span><i class="fa-solid fa-chevron-down"></i>
    </button>`;
}

function chooseCardModel(value) {
    const { profile, active, source, current } = quickModel;
    const model = value.trim();
    if (!model) return toastr.info('请输入完整的模型 ID', TITLE);
    if (store.get(profile.id) !== profile || switching.has(profile.id) || active !== isActiveInST(profile)
        || (active && (source !== ctx.chatCompletionSettings?.chat_completion_source || current !== st.currentModel()))) {
        closeModelMenu();
        render();
        return toastr.warning('配置或连接已变，请再选一次', TITLE);
    }
    const previous = profile.model;
    if (active && current !== model) {
        st.applyModel(model);
        if (st.currentModel() !== model) return toastr.warning('酒馆未接受该模型，请检查连接设置', TITLE);
    }
    closeModelMenu();
    store.upsert({ id: profile.id, model });
    const message = active ? '已切换至 ' + model : '已预设 ' + model;
    if (active && !current) return toastr.success(esc(message), TITLE);
    offerUndo(message, () => {
        if (store.get(profile.id) !== profile || profile.model !== model || switching.has(profile.id)) return false;
        if (active) {
            if (!isActiveInST(profile) || source !== ctx.chatCompletionSettings?.chat_completion_source || st.currentModel() !== model) return false;
            st.applyModel(current);
            if (st.currentModel() !== current) return false;
        } else if (isActiveInST(profile)) return false;
        store.upsert({ id: profile.id, model: previous });
        return true;
    });
}

function pickerProfile() {
    return quickModel?.profile || (editId && store.get(editId));
}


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
            <button class="avm-icon-btn" type="button" data-act="refresh-models" aria-label="刷新模型列表" title="刷新模型列表"><i class="fa-solid fa-arrows-rotate"></i></button>
            <span class="avm-model-count"></span>
        </div>
        <div class="avm-quick-note" hidden></div>
        <label class="avm-search">
            <i class="fa-solid fa-magnifying-glass"></i>
            <input type="text" data-role="model-search" placeholder="搜索模型" autocomplete="off" spellcheck="false" aria-label="搜索模型">
        </label>
        <button type="button" class="avm-btn" data-act="quick-manual" hidden>使用输入的模型 ID</button>
        <ul class="avm-model-list" role="listbox"></ul>`;
    return modelSheet;
}

function renderModelList() {
    if (!modelSheet) return;
    const models = editorModels();
    const typed = modelSheet.querySelector('[data-role="model-search"]').value.trim();
    const q = typed.toLowerCase();
    const shown = q ? models.filter(m => m.toLowerCase().includes(q)) : models;
    const cur = quickModel ? quickModel.current : root.querySelector('[name="model"]')?.value.trim() || '';
    modelSheet.querySelector('[data-act="quick-manual"]').hidden = !quickModel || !q || shown.length > 0;
    const { fav, rest } = splitFavorites(shown, editorFavs());
    const item = (m, starred) => `<li role="option" tabindex="0" data-model="${esc(m)}" aria-selected="${m === cur}" class="${m === cur ? 'is-on' : ''}">
        <span class="avm-model-name">${esc(m)}</span>
        <button type="button" class="avm-model-fav${starred ? ' is-fav' : ''}" data-fav="${esc(m)}" title="${starred ? '取消收藏' : '收藏，排到最上面'}" aria-label="${starred ? '取消收藏' : '收藏'} ${esc(m)}" aria-pressed="${starred}"><i class="fa-${starred ? 'solid' : 'regular'} fa-star"></i></button>
    </li>`;
    const restShown = rest.slice(0, 300);
    modelSheet.querySelector('.avm-model-count').textContent = q ? `${shown.length} / ${models.length}` : `${models.length} 个`;
    modelSheet.querySelector('.avm-model-list').scrollTop = 0;
    modelSheet.querySelector('.avm-model-list').innerHTML = shown.length
        ? (fav.length ? `<li class="avm-model-group"><i class="fa-solid fa-star"></i>收藏</li>${fav.map(m => item(m, true)).join('')}` : '')
            + (fav.length && restShown.length ? '<li class="avm-model-group">全部模型</li>' : '')
            + restShown.map(m => item(m, false)).join('')
            + (rest.length > 300 ? `<li class="avm-model-more">还有 ${rest.length - 300} 个，输入关键字筛选</li>` : '')
        : quickModel && !models.length ? '<li class="avm-model-more">还没有模型列表。可直接输入模型 ID，或返回卡片点听诊器获取列表。</li>' : '<li class="avm-model-more">没有匹配的模型</li>';
}

// Starred models of a profile not saved yet live here until the first save.
let draftFavs = [];

function editorFavs() {
    const p = pickerProfile();
    return p ? p.favModels : draftFavs;
}

function toggleFavModel(model) {
    const list = editorFavs();
    const next = list.includes(model) ? list.filter(m => m !== model) : [...list, model];
    const p = pickerProfile();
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

function openModelMenu(profile = null) {
    if (!profile && (!editorModels().length || !root.querySelector('[name="model"]'))) return closeModelMenu();
    if (profile) {
        const active = isActiveInST(profile);
        quickModel = { profile, active, current: active ? st.currentModel() : profile.model,
            source: ctx.chatCompletionSettings?.chat_completion_source };
        root.classList.add('avm-choosing');
    }
    ensureModelSheet();
    if (!modelSheetOpen()) {
        const search = modelSheet.querySelector('[data-role="model-search"]');
        search.value = '';
        search.placeholder = profile ? '搜索模型或输入完整 ID' : '搜索模型';
        const note = modelSheet.querySelector('.avm-quick-note');
        note.hidden = !profile;
        note.textContent = profile ? profile.name + (quickModel.active ? ' · 选中后立即切换并保存' : ' · 只保存预设，不切换当前连接') : '';
        modelSheet.style.setProperty('--avm-model-opaque', opaqueBackground());
        modelSheet.querySelector('[data-act=refresh-models]').hidden = !profile;
        for (const child of root.children) child.setAttribute('inert', '');
        root.append(modelSheet);
        // On phones a focused search box would pop the keyboard over the list.
        if (!isTouch()) search.focus({ preventScroll: true });
    }
    renderModelList();
    modelSheet.querySelector('.is-on')?.scrollIntoView({ block: 'center' });
}

function closeModelMenu() {
    quickModel = null;
    root?.classList.remove("avm-choosing");
    if (modelSheetOpen()) {
        modelSheet.remove();
        for (const child of root.children) child.removeAttribute('inert');
    }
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
    return `<div class="avm-label">哪些插件在用这条配置
        <ul class="avm-bindings">${rowsHtml}</ul>
        <span class="avm-hint">${store.options.autoSync ? '保存后，下面这些插件也会换用新密钥。' : '自动同步已关闭。主动切换密钥时，使用这条配置的插件仍会跟着换。'} 点旋转箭头可立即填写，点铅笔可改备注。</span>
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
let stopBatch = false;
let batchController;
let completed = 0;
let planned = 0;

/** The header button spins while a batch test runs. */
function updateTestAllBtn() {
    const btn = root?.querySelector('[data-act="test-all"]');
    if (!btn) return;
    btn.hidden = view !== 'list' && !testingAll;
    btn.disabled = testingAll && stopBatch;
    btn.querySelector('i').className = testingAll ? 'fa-solid fa-stop' : 'fa-solid fa-stethoscope';
    const bar = root.querySelector('.avm-progress');
    bar.hidden = !testingAll;
    bar.textContent = testingAll ? (stopBatch ? '正在停止' : '停止测试') + ' · ' + completed + ' / ' + planned : '';
    btn.title = testingAll ? '停止测试' : '测试全部筛选结果';
    btn.setAttribute('aria-label', btn.title);
}

/**
 * Tests every profile the list shows. Different sites run at the same time; several keys on one site
 * go one after another. probe() has its own timeout, so a dead site ends as a failure instead of hanging.
 */
async function runTestAll() {
    if (testingAll) {
        stopBatch = true;
        batchController?.abort();
        return updateTestAllBtn();
    }
    // An open editor may hold unsaved input; the results show up once the user goes back to the list.
    if (view !== 'list' && view !== 'edit') go('list');
    const list = shownProfiles().filter(p => !testing.has(p.id) && (p.url || p.key || (p.stRef && !p.stMissing)));
    if (!list.length) return toastr.info('没有可以测试的配置', TITLE, { timeOut: 1600 });
    if (list.length > 1 && !window.confirm('将向筛选结果中的 ' + list.length + ' 个配置请求模型列表，继续？')) return;
    testingAll = true;
    completed = 0;
    planned = list.length;
    stopBatch = false;
    batchController = new AbortController();
    updateTestAllBtn();
    for (const p of list) testing.add(p.id);
    render();
    let ok = 0;
    let bad = 0;
    const one = async p => {
        try {
            const r = await probe(p, batchController.signal);
            if (!r.stale) ok++;
        } catch (err) {
            if (!stopBatch && !err.stale) bad++;
        } finally {
            testing.delete(p.id);
            if (!stopBatch) completed++;
            updateTestAllBtn();
            render();
        }
    };
    try {
        await Promise.all(hostQueues(list).map(async queue => {
            for (const p of queue) {
                if (stopBatch) break;
                await one(p);
            }
        }));
    } finally {
        for (const p of list) testing.delete(p.id);
        batchController = null;
        testingAll = false;
        render();
        updateTestAllBtn();
    }
    const text = `${stopBatch ? "已停止" : "测试完成"}：${ok} 个正常${bad ? `，${bad} 个失败` : ''}`;
    toastr[bad ? 'warning' : 'success'](text, TITLE, { timeOut: 2600 });
}

async function onClick(e) {
    if (modelSheetOpen() && !modelSheet.contains(e.target)) return;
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
        if (quickModel) return chooseCardModel(modelItem.dataset.model);
        dirty = true;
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
        return view === 'settings' ? back() : visitSettings();
    }
    const id = el.closest('[data-id]')?.dataset.id;
    const p = id && store.get(id);
    const form = root.querySelector('[data-role="editor"]');

    if (view === 'edit' && ['parse','done-keys','model-clear'].includes(el.dataset.act)) dirty = true;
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
        case 'close': return closePanel();
        case 'test-all': return runTestAll();
        case 'check-update': {
            if (draft?.dirty) return toastr.warning('请先返回保存草稿，更新会刷新页面。', TITLE);
            el.disabled = true;
            const s = await checkForUpdates({ prompt: false, manual: true });
            toastr[s.error ? 'error' : s.updatable ? 'info' : 'success'](s.error ? `检查失败：${esc(s.error)}` : s.updatable ? `有新版本${s.remote ? ` ${esc(s.remote)}` : ''}` : '已是最新版本', TITLE, { timeOut: s.error ? 8000 : 2000 });
            return view === 'settings' && render();
        }
        case 'run-update': {
            if (draft?.dirty) return toastr.warning('请先返回保存草稿，更新会刷新页面。', TITLE);
            el.disabled = true;
            if (!(await runUpdate())) el.disabled = false;
            return;
        }
        case 'changelog': return showChangelog();
        case 'clear-search':
            query = '';
            listPage = 0;
            render({ force: true });
            root.querySelector('[data-role=query]')?.focus({preventScroll:true});
            return;
        case 'new': return go('edit', null);
        case 'edit': return go('edit', id);
        case 'back': return back();
        case 'undo': {
            const undo = pendingUndo;
            clearUndo();
            if (undo && !undo()) toastr.warning('配置或连接已经变化，无法撤销。', TITLE);
            return;
        }
        case 'import': return startImport();
        case 'copy-url': return p && copy(p.url, '地址');
        case 'copy-key': {
            if (!p) return;
            const key = await resolveKey(p);
            if (key) return copy(key, '密钥');
            return toastr.warning('酒馆隐藏了完整密钥，无法复制', TITLE);
        }
        case 'sync': {
            if (!p || applyingConnection) return;
            const name = boundPreset(p, store.options.bindChatPreset);
            const onlyPreset = !!name && isActiveInST(p);
            applyingConnection = true;
            el.disabled = true;
            try {
                const slot = onlyPreset ? '' : await syncToST(p);
                if (name && store.get(p.id) === p && boundPreset(p, store.options.bindChatPreset) === name) {
                    try {
                        await applyChatPreset(ctx, name);
                    } catch (err) {
                        toastr.warning((onlyPreset ? '' : 'API 已切换，预设未切换。') + esc(err.message || String(err)), TITLE);
                        return;
                    }
                    toastr.success(onlyPreset ? `已切换到预设「${esc(name)}」` : `酒馆已使用「${esc(p.name)}」，聊天预设「${esc(name)}」`, TITLE);
                    return;
                }
                const cur = store.get(p.id) || p;
                toastr.success(`酒馆的「${esc(slot)}」现在使用「${esc(cur.name)}」${cur.model ? `，模型切到 ${esc(cur.model)}` : ''}`, TITLE);
            } catch (err) {
                toastr.error(esc(err.message || String(err)), TITLE);
            } finally {
                applyingConnection = false;
                render();
            }
            return;
        }
        case 'choose-key':
            if (!p || selecting || switching.has(p.id)) return;
            keyChoice = {profile:p,ring:p.keyRing.map(r=>({...r})),top:root.querySelector('.avm-body').scrollTop};
            go('keys');
            return;
        case 'use-key': return switchKey(Number(el.dataset.index));
        case 'open-keys':
            closeModelMenu();
            form.dataset.keyStamp = hashKey(selectedInput(form).value.trim());
            return openKeys(form);
        case 'done-keys':
            if (closeKeys(form, true)) {
                if (form.dataset.keyStamp !== hashKey(selectedInput(form).value.trim())) invalidateEditorTest();
                toastr.info('密钥还没保存，点编辑页的「保存」后生效。', TITLE);
            }
            return;
        case 'cancel-keys': return closeKeys(form);
        case 'add-key': return addKey(form);
        case 'remove-key': return removeKey(form, el);
        case 'toggle-key': {
            const input = el.closest('.avm-key-row').querySelector('[name=key]');
            if (!input.value && el.parentElement.querySelector('[data-act=reveal]')) return toastr.warning('酒馆只显示了密钥尾号。点解锁图标，试试能否读取完整密钥。', TITLE);
            const show = input.type === 'password';
            input.type = show ? 'text' : 'password';
            if (show) {
                input.focus({ preventScroll: true });
                input.setSelectionRange(0, 0);
                input.scrollLeft = 0;
            }
            el.setAttribute('aria-pressed', String(show));
            el.setAttribute('aria-label', show ? '隐藏这把密钥' : '查看这把密钥');
            el.querySelector('i').className = show ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye';
            return;
        }
        case 'reveal': {
            const cur = store.get(editId);
            const epoch = editorEpoch;
            const signature = probeSignature(form);
            const key = cur && await resolveKey(cur);
            if (epoch !== editorEpoch || form !== root.querySelector('[data-role="editor"]') || signature !== probeSignature(form)) return;
            if (key) {
                el.closest('.avm-key-row').querySelector('[name=key]').value = key;
                el.closest('.avm-key-row').querySelector('.avm-key-tail').textContent = keyTail(key);
                invalidateEditorTest();
                toastr.success('已从酒馆读到完整密钥', TITLE, { timeOut: 1500 });
            } else {
                toastr.warning('酒馆不允许读取完整密钥。你可以在这里手动填入。', TITLE);
            }
            return;
        }
        case 'parse': {
            const { url, key } = parseCredentialText(form.querySelector('[data-role="paste"]').value);
            if (!url && !key) return toastr.warning('没认出地址或密钥', TITLE);
            if (url) form.querySelector('[name="url"]').value = url;
            if (key) { selectedInput(form).value = key; updateSummary(form); }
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
        case 'quick-model': return p && openModelMenu(p);
        case 'refresh-models': {
            const session = quickModel;
            if (!session || testing.has(session.profile.id)) return;
            el.disabled = true;
            el.querySelector('i').classList.add('fa-spin');
            try {
                await runCardTest(session.profile);
                if (quickModel === session) renderModelList();
            } finally {
                el.disabled = false;
                el.querySelector('i').classList.remove('fa-spin');
            }
            return;
        }
        case 'quick-manual': {
            const id = modelSheet.querySelector('input').value.trim();
            if (quickModel && id && window.confirm('列表中没有「' + id + '」，还未验证是否可用。确定使用这个模型 ID？')) chooseCardModel(id);
            return;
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
            const note = cur.stRef ? '只删除管理器里的记录，酒馆里保存的密钥不受影响。' : '删除后可在 8 秒内撤销。';
            if (!(await confirmDialog(`删除「${cur.name}」？`, note))) return;
            removeCards([cur.id]);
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
            removeCards([p.id]);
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
                    toastr.warning('酒馆隐藏了完整密钥，仅凭尾号无法判断是否重复，未删除任何记录。', TITLE, { timeOut: 7000 });
                    return;
                }
                // A model target may still need a specific copy. Keep its ID intact.
                let protectedCount = 0;
                for (const g of groups) {
                    const before = g.drop.length;
                    g.drop = g.drop.filter(s => !modelUsesSecret(ctx.extensionSettings, g.key, s.id));
                    protectedCount += before - g.drop.length;
                }
                const n = groups.reduce((sum, g) => sum + g.drop.length, 0);
                if (protectedCount) toastr.info(`已保留「仅保存模型」引用的 ${protectedCount} 条密钥`, TITLE);
                if (!n) {
                    if (!protectedCount) toastr.success('没有重复的密钥', TITLE, { timeOut: 2000 });
                    return;
                }
                const ok = await confirmDialog(
                    `删除 ${n} 个重复的密钥？`,
                    `每组保留一份（正在用的优先），并保留「仅保存模型」引用的密钥。其余 ${n} 份将从酒馆的「管理密钥」里删除。`,
                );
                if (!ok) return;
                // ST's Connection Manager profiles point at one copy by id; repoint them before deleting.
                const cmProfiles = ctx.extensionSettings?.connectionManager?.profiles || [];
                let done = 0;
                let failed = 0;
                dedupeJob.total = n;
                showProgress();
                for (const g of groups) {
                    if (!g.drop.length) continue;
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
        case 'select-none': selected.clear(); return render();
        case 'select-page':
        case 'select-all': {
            const matches = shownProfiles();
            const ids = (el.dataset.act === 'select-page' ? matches.slice(listPage * PAGE_SIZE, (listPage + 1) * PAGE_SIZE) : matches).map(x => x.id);
            const all = ids.length > 0 && ids.every(id => selected.has(id));
            for (const id of ids) all ? selected.delete(id) : selected.add(id);
            return render();
        }
        case 'delete-every': {
            if (query || activeTag() || !selecting) return;
            const ids = store.profiles.map(x=>x.id);
            if (!window.confirm('确定删除管理器里全部 ' + ids.length + ' 条配置？包括所有页面的地址、密钥和输入框绑定。酒馆和其他插件中保存的内容不变。')) return;
            removeCards(ids);
            selected.clear();
            selecting = false;
            return render();
        }
        case 'clean-start': {
            if (!selecting || testingAll) return;
            const list = shownProfiles().filter(x => !selected.size || selected.has(x.id));
            if (!list.length) return toastr.info('当前筛选结果里没有已勾选的配置。', TITLE);
            if (list.some(x=>testing.has(x.id)||switching.has(x.id))) return toastr.info('请等测试或切换完成。', TITLE);
            const job = prepareCleanup(list);
            if (!job.total) return toastr.info('没有可测试的密钥。只显示尾号的酒馆密钥会跳过。', TITLE);
            if (!window.confirm((selected.size ? '只测当前筛选结果中勾选的' : '未勾选，将测试所有筛选结果，共') + list.length + ' 条配置，逐把测试 ' + job.total + ' 把密钥。每把只向对应接口请求模型列表。测试不会删除任何内容。继续吗？')) return;
            clearUndo();
            cleanup = job;
            job.controller = new AbortController();
            go('cleanup');
            try {
                await checkKeys(job, () => {
                    const counter = root.querySelector('[data-role=clean-count]');
                    if (counter && cleanup === job) counter.textContent = job.done+' / '+job.total;
                });
            } finally {
                if (cleanup === job) {
                    job.controller = null;
                    job.changed ||= job.done !== job.total || !unchanged(job.groups);
                    render();
                }
            }
            return;
        }
        case 'clean-mode':
            cleanup.mode = el.dataset.mode;
            return render();
        case 'clean-pick':
        case 'clean-all':
        case 'clean-none': {
            if (!cleanup || cleanup.controller || cleanup.changed) return;
            const single = el.dataset.act === 'clean-pick';
            setCleanupSelection(cleanup, single ? el.getAttribute('aria-pressed') !== 'true' : el.dataset.act === 'clean-all', single ? el.dataset.clean : null);
            const body = root.querySelector('.avm-body');
            const top = body.scrollTop;
            const keyboard = e.detail === 0;
            render();
            body.scrollTop = top;
            if (keyboard) body.querySelector(single ? '[data-clean="'+el.dataset.clean+'"]' : '[data-act="'+(el.dataset.act==='clean-all'?'clean-none':'clean-all')+'"]')?.focus({preventScroll:true});
            return;
        }
        case 'clean-apply': {
            const groups = chosen(cleanup);
            if (!groups.length) return;
            const whole = cleanup.mode==='whole';
            const n = groups.reduce((sum,g)=>sum+(whole ? g.rows.length : keyPlan(g).count),0);
            const lines = groups.slice(0,6).map(g=>g.p.name + ' · ' + (whole ? '整条删除' : keyPlan(g).next));
            const caution = groups.some(g=>g.rows.some(r=>r.failed && !r.denied && (whole || r.picked)))
                ? '注意：选中了可能只是限流、超时或无权限的密钥，稍后可能还能用。\n' : '';
            const linked = groups.some(g=>g.rows.some(r=>(whole || r.picked) && linkNote(g,r)))
                ? '选中项有关联记录。只清除管理器中的对应关联，酒馆和插件里的密钥不会删除或切换。\n' : '';
            if (!window.confirm(linked + caution + (whole ? '确认连地址一起删除 '+groups.length+' 条配置、共 '+n+' 把密钥？' : '确认只删除 '+n+' 把密钥？所有地址保留。')+'\n'+lines.join('\n')+(groups.length>6?'\n…':'')+'\n只改管理器，不删除酒馆或其他插件里保存的数据。')) return;
            if (!unchanged(groups)) { cleanup.changed=true; return render(); }
            if (whole) removeCards(groups.map(g=>g.p.id));
            else offerUndo('已移除 '+n+' 把密钥，地址已保留',dropKeys(groups));
            return go('list');
        }
        case 'delete-selected': {
            const picks = [...selected].map(id => store.get(id)).filter(Boolean);
            if (!picks.length) return;
            const visible = new Set(shownProfiles().slice(listPage * PAGE_SIZE, (listPage + 1) * PAGE_SIZE));
            const names = picks.slice(0, 5).map(x => `「${x.name}」`).join('、') + (picks.length > 5 ? ` 等 ${picks.length} 个` : '');
            const ok = await confirmDialog(
                `删除选中的 ${picks.length} 个配置？`,
                `其中 ${picks.filter(x => !visible.has(x)).length} 个不在本页。\n${names}

只删除管理器里的记录和输入框绑定，酒馆里的密钥、代理预设和各插件自己的设置都不会动。删除后可在 8 秒内撤销。`,
            );
            if (!ok) return;
            removeCards(picks.map(x => x.id));
            selected.clear();
            selecting = false;
            return render();
        }
        case 'clear-all': {
            const n = store.profiles.length;
            if (!n) return;
            const ok = await confirmDialog(
                `清空全部 ${n} 个配置？`,
                '只清空管理器里的记录和输入框绑定，酒馆里的密钥、代理预设和各插件自己的设置都不会动。仅存于管理器的配置无法通过扫描找回。',
            );
            if (!ok) return;
            if (draft) return toastr.warning('请先返回处理配置草稿', TITLE);
            clearUndo();
            store.clearAll();
            toastr.success(`已清空 ${n} 个配置`, TITLE, { timeOut: 2000 });
            return render();
        }
        case 'unpick-group':
            for (const i of importState.groups.get(importState.openGroup) || []) importState.picked.delete(i);
            return render();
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
    if (e.target.dataset.role === 'quick-key-find') {
        const q = e.target.value.trim().toLowerCase();
        const rows = [...root.querySelectorAll('.avm-swap-item')];
        rows.forEach(r=>r.hidden=!r.textContent.toLowerCase().includes(q));
        root.querySelector('[data-role=no-keys]').hidden=rows.some(r=>!r.hidden);
        return;
    }
    if (e.target.dataset.role === 'filter-keys') return filterKeys(e.target.form);
    if (drawerOpen(root)) {
        if (e.target.name === 'key') e.target.parentElement.querySelector('.avm-key-tail').textContent = keyTail(e.target.value);
        return;
    }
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
    if (drawerOpen(root)) return;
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
    if (t.dataset.role === 'discovery') {
        if (!t.checked) return;
        const focused = document.activeElement === t;
        store.options.capture = t.value === 'ask';
        store.setOption('autoImport', t.value === 'auto');
        if (focused) root.querySelector('[name=avm-discovery]:checked')?.focus({preventScroll:true});
        return;
    }
    if (t.dataset.role === 'sort') {
        if (t.value === 'pin') {
            if (store.options.sort === 'custom') store.options.sort = 'recent';
            store.setOption('pinActive', !store.options.pinActive);
            return;
        }
        if (t.value === 'custom') store.options.pinActive = false;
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

    if (view === 'edit' && ['apiSource', 'syncTarget'].includes(t.name)) changeRoute(t.form, t.name === 'apiSource');
    if (view === 'edit' && ['url', 'key', 'activeKey', 'apiSource', 'syncTarget'].includes(t.name)) invalidateEditorTest();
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
        // On rotation the model picker can already cover the editor. Check its own Back button.
        const close = modelSheetOpen()
            ? modelSheet.querySelector('[data-act="model-close"]')
            : root.querySelector('[data-act="close"]');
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
            back();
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
    if (view === 'keys' || view === 'cleanup') return back();
    if (modelSheetOpen()) return closeModelMenu();
    if ((view === 'edit' && dirty && !drawerOpen(root)) || draft?.dirty) toastr.info('草稿保留在本页，重新打开可继续。刷新前请先保存。', TITLE);
    if (drawerOpen(root)) return closeKeys(root.querySelector('[data-role=editor]'));
    closeModelMenu();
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
    const presetEvent = context.eventTypes?.OAI_PRESET_CHANGED_AFTER;
    if (presetEvent) context.eventSource?.on?.(presetEvent, () => {
        if (store.options.bindChatPreset && !applyingConnection && view === 'list' && root?.isConnected) render();
    });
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
                <button type="button" class="avm-icon-btn" data-view-btn="settings" title="设置" aria-label="设置"><i class="fa-solid fa-sliders"></i></button>
                <button type="button" class="avm-icon-btn" data-act="close" title="关闭" aria-label="关闭"><i class="fa-solid fa-xmark"></i></button>
            </nav>
        </header>
        <input type="file" accept=".json,application/json" data-role="backup-file" hidden>
        <button type="button" class="avm-btn avm-progress" data-act="test-all" hidden></button>
        <div class="avm-undo" role="status" hidden><span></span><button class="avm-btn" data-act="undo">撤销</button></div>
        <div class="avm-body"></div>`;
    document.body.append(root);

    root.addEventListener('click', e => onClick(e).catch(err => console.error('[API Vault]', err)));
    const markDirty = e => { if (view === 'edit' && e.target.closest('form') && !e.target.matches('[data-role=filter-keys]')) dirty = true; };
    root.addEventListener('input', markDirty);
    root.addEventListener('change', markDirty);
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
        if (drawerOpen(root)) return;
        saveForm(e.target).catch(err => console.error('[API Vault]', err));
    });
    root.addEventListener('keydown', e => {
        if (modelSheetOpen() && !e.isComposing && !e.target.closest('button')) {
            const rows = [...modelSheet.querySelectorAll('[data-model]')];
            const i = rows.indexOf(e.target);
            if (rows.length && ['ArrowDown','ArrowUp'].includes(e.key)) {
                e.preventDefault();
                rows[e.key === 'ArrowDown' ? (i + 1) % rows.length : i <= 0 ? rows.length - 1 : i - 1].focus();
            } else if (i >= 0 && ['Enter',' '].includes(e.key)) {
                e.preventDefault();
                rows[i].click();
            }
        }
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            back();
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
