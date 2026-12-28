import { st, SLOT_SOURCE, PROXY_SOURCES } from './st.js';
import { esc, maskKey } from './vault.js';

export function routeFor(p) {
    const slot = p.syncTarget || (!p.proxyRef && !p.key && p.stRef?.key) || '';
    const source = SLOT_SOURCE[slot] || p.apiSource || st.localProxyInfo(p).source || (slot ? 'slot:' + slot : '');
    return { source, slot };
}

function methodOptions(source, slot) {
    if (!source) return '<option value="">反向代理预设（沿用原设置）</option>';
    if (source === 'custom') return '<option value="api_key_custom">自定义 API 地址</option>';
    const direct = source.startsWith('slot:') ? source.slice(5) : 'api_key_' + source;
    const proxy = PROXY_SOURCES.has(source) ? '<option value="">反向代理</option>' : '';
    return proxy + `<option value="${esc(direct)}" ${slot ? 'selected' : ''}>直连 · API 密钥</option>`;
}

export function routeFields(p) {
    const { source, slot } = routeFor(p);
    const tc = p.apiMode === 'tc';
    const choices = new Map([['', '沿用酒馆当前设置'], ['custom', '自定义（兼容 OpenAI）']]);
    for (const [key, api] of Object.entries(SLOT_SOURCE)) if (!choices.has(api)) choices.set(api, st.providerName(key));
    for (const k of st.secretKeys()) if (!SLOT_SOURCE[k]) choices.set('slot:' + k, st.providerName(k));
    if (!choices.has(source)) choices.set(source, slot ? st.providerName(slot) : source);
    return `<div class="avm-route">
        <label class="avm-label">API
            <select name="apiMode" disabled><option value="${tc ? 'tc' : 'cc'}">${tc ? '文本补全' : '聊天补全'}</option></select>
        </label>
        <label class="avm-label">${tc ? '文本' : '聊天'}补全来源
            <select name="apiSource" ${tc ? 'disabled' : ''}>${[...choices].map(([id, label]) =>
                `<option value="${esc(id)}" ${id === source ? 'selected' : ''}>${esc(label)}</option>`).join('')}</select>
        </label>
        <label class="avm-label">连接方式
            <select name="syncTarget" ${tc ? 'disabled' : ''}>${tc ? `<option value="${esc(slot)}">保留酒馆配置</option>` : methodOptions(source, slot)}</select>
        </label>
    </div>`;
}

export function changeRoute(form, sourceChanged) {
    const fields = form.elements;
    const source = fields.apiSource.value;
    if (sourceChanged) fields.syncTarget.innerHTML = methodOptions(source, '');
    const target = fields.syncTarget.value;
    const url = fields.url;
    const old = url.dataset.defaultUrl;
    const provider = target && target !== 'api_key_custom' ? st.providerUrl(target) : '';
    if (!url.value || url.value === old) url.value = provider;
    url.dataset.defaultUrl = provider;
    form.querySelector('[data-role="address-title"]').textContent = !target ? '代理服务器地址' : 'API 地址';
    form.querySelector('[data-role="key-title"]').textContent = !target ? '代理密码' : '密钥';
    url.placeholder = source === 'makersuite' && !target ? 'http://127.0.0.1:8080' : 'https://api.openai.com/v1';
}

export function keyTail(value) {
    const raw = String(value || '').trim();
    return raw.length > 8 ? '•••• ' + raw.slice(-4) : maskKey(raw);
}

export function keyRow(row, checked, hint = '') {
    return `<div class="avm-key-row">
        <label class="avm-pick-key" title="选用"><input type="radio" name="activeKey" aria-label="选用密钥" ${checked ? 'checked' : ''}></label>
        <input type="text" name="keyNote" value="${esc(row.note || '')}" placeholder="备注" aria-label="密钥备注" autocomplete="off">
        <div class="avm-key-value">
            <input name="key" type="password" aria-label="密钥" value="${esc(row.value)}" placeholder="${hint ? '仅显示尾号' : '输入密钥'}" spellcheck="false" autocomplete="new-password" autocapitalize="off" data-lpignore="true" data-1p-ignore data-bwignore data-form-type="other">
            <span class="avm-key-tail" aria-hidden="true">${esc(keyTail(row.value))}</span>
        </div>
        <button type="button" class="avm-icon-btn" data-act="toggle-key" aria-label="查看这把密钥" aria-pressed="false"><i class="fa-solid fa-eye"></i></button>
        ${hint ? '<button type="button" class="avm-icon-btn" data-act="reveal" aria-label="尝试从酒馆读取完整密钥"><i class="fa-solid fa-unlock"></i></button>' : ''}
        <button type="button" class="avm-icon-btn" data-act="remove-key" aria-label="移除这把密钥"><i class="fa-solid fa-trash-can"></i></button>
    </div>`;
}


export function keyFields(v) {
    const hint = !v.key && v.stRef ? `只能在酒馆里使用（${v.keyHint || '已隐藏'}）` : '';
    const rows = v.keyRing || [{ value: '' }];
    const current = rows[v.keyIndex || 0];
    const label = current.value ? (current.note || '密钥 ' + ((v.keyIndex || 0) + 1)) + '  ·  ' + maskKey(current.value)
        : hint ? '密钥由酒馆保管，无法显示原文' : '点此填写密钥';
    return `<section class="avm-keys">
        <div class="avm-key-head"><strong data-role="key-title">${routeFor(v).slot ? '密钥' : '代理密码'}</strong>
            <span class="avm-hint" data-role="key-count">共 ${rows.length} 把</span>
        </div>
        <button type="button" class="avm-key-summary" data-act="open-keys" aria-haspopup="dialog" aria-expanded="false">
            <i class="fa-solid fa-key"></i><span data-role="key-summary">${esc(label)}</span>
            <b>管理</b><i class="fa-solid fa-chevron-up"></i>
        </button>
        <div class="avm-key-layer" hidden>
            <div class="avm-drawer-shade" data-act="cancel-keys" aria-hidden="true"></div>
            <section class="avm-key-drawer" role="dialog" aria-modal="true" aria-label="密钥管理">
                <div class="avm-drawer-title">
                    <strong>密钥管理</strong><span class="avm-hint" data-role="drawer-count"></span>
                    <button type="button" class="avm-icon-btn" data-act="cancel-keys" aria-label="取消密钥改动"><i class="fa-solid fa-xmark"></i></button>
                </div>
                <input type="search" data-role="filter-keys" aria-label="搜索密钥备注、序号或尾号" placeholder="搜索备注、序号或后四位" hidden>
                <div class="avm-key-list">${rows.map((row, i) => keyRow(row, i === (v.keyIndex || 0), hint)).join('')}</div>
                <div class="avm-hint" data-role="key-empty" hidden>没有匹配的密钥</div>
                <div class="avm-hint">${hint ? '酒馆隐藏了完整密钥。先读取或填入这把密钥，再添加其他密钥。' : '选中一把，点「完成」返回编辑页，再点「保存」。关联插件也会换用这把密钥。'}</div>
                <div class="avm-key-footer">
                    <button type="button" class="avm-btn" data-act="add-key"><i class="fa-solid fa-plus"></i> 添加密钥</button>
                    <button type="button" class="avm-btn is-primary" data-act="done-keys"><i class="fa-solid fa-check"></i> 完成</button>
                </div>
            </section>
        </div>
    </section>`;
}


export function keyPicker(p, disabled) {
    const choices = new Set(p.keyRing.filter(k => !k.fromSync && k.value?.trim()).map(k => k.value.trim()));
    if (choices.size < 2) return '';
    return `<button type="button" class="avm-icon-btn avm-swap" data-act="choose-key" title="切换密钥" aria-label="切换密钥，共 ${p.keyRing.length} 把" ${disabled ? 'disabled' : ''}><i class="fa-solid fa-right-left" aria-hidden="true"></i></button>`;
}

export function selectedInput(form) {
    return form.querySelector('[name=activeKey]:checked').closest('.avm-key-row').querySelector('[name=key]');
}

export function readKeys(form, saved) {
    const rows = [...form.querySelectorAll('.avm-key-row')];
    const keyIndex = rows.findIndex(row => row.querySelector('[name=activeKey]').checked);
    const keyRing = rows.map(row => {
        const value = row.querySelector('[name=key]').value.trim();
        const note = row.querySelector('[name=keyNote]').value.trim();
        const previous = saved?.keyRing.find(k => k.value === value);
        return { value, note, ...(previous?.ref ? { ref: previous.ref } : {}), ...(previous?.fromSync ? { fromSync:true } : {}) };
    });
    return { keyIndex, keyRing, key: keyRing[keyIndex]?.value || '' };
}

