import { maskKey } from './vault.js';
import { selectedInput, readKeys, keyRow, keyTail } from './credentials.js';
import { swipeToClose } from './sheet.js';

const drafts = new WeakMap();
const wired = new WeakSet();

export function drawerOpen(root) {
    return !!root.querySelector('.avm-key-layer:not([hidden])');
}

export function updateSummary(form) {
    const input = selectedInput(form);
    const row = input.closest('.avm-key-row');
    const note = row.querySelector('[name=keyNote]').value.trim();
    const count = form.querySelectorAll('.avm-key-row').length;
    const name = note || '密钥 ' + (Array.from(row.parentElement.children).indexOf(row) + 1);
    const label = input.value.trim() ? name + '  ·  ' + maskKey(input.value) : row.querySelector('[data-act=reveal]') ? '密钥由酒馆保管，无法显示原文' : '点此填写密钥';
    form.querySelector('[data-role=key-summary]').textContent = label;
    form.querySelector('[data-role=key-count]').textContent = '共 ' + count + ' 把';
}

function setBackground(form, suspended) {
    const root = form.closest('.avm-panel');
    root.classList.toggle('avm-managing-keys', suspended);
    for (const el of root.querySelectorAll('.avm-head, .avm-subhead, .avm-form > :not(.avm-keys), .avm-keys > :not(.avm-key-layer)')) {
        if (suspended) el.setAttribute('inert', '');
        else el.removeAttribute('inert');
    }
}

function resetEyes(form) {
    for (const eye of form.querySelectorAll('[data-act=toggle-key]')) {
        eye.closest('.avm-key-row').querySelector('[name=key]').type = 'password';
        eye.setAttribute('aria-pressed', 'false');
        eye.setAttribute('aria-label', '查看这把密钥');
        eye.querySelector('i').className = 'fa-solid fa-eye';
    }
}

export function filterKeys(form, clear = false) {
    const rows = [...form.querySelectorAll('.avm-key-row')];
    const search = form.querySelector('[data-role=filter-keys]');
    if (clear || rows.length < 5) search.value = '';
    search.hidden = rows.length < 5;
    search.closest('.avm-key-drawer').classList.toggle('is-long', !search.hidden);
    const term = search.value.trim().toLowerCase();
    let shown = 0;
    rows.forEach((row, i) => {
        const note = row.querySelector('[name=keyNote]').value;
        const tail = maskKey(row.querySelector('[name=key]').value).slice(-4);
        row.hidden = ![i + 1, note, tail].some(x => String(x).toLowerCase().includes(term));
        row.querySelector('[name=activeKey]').setAttribute('aria-label', '选用密钥 ' + (i + 1));
        row.querySelector('[name=keyNote]').placeholder = '备注 ' + (i + 1);
        row.querySelector('.avm-key-tail').textContent = keyTail(row.querySelector('[name=key]').value);
        if (!row.hidden) shown++;
    });
    form.querySelector('[data-role=key-empty]').hidden = !!shown;
    form.querySelector('[data-role=drawer-count]').textContent = '共 ' + rows.length + ' 把';
}

function focusRow(row, focus) {
    if (focus) row.querySelector('[name=key]').focus({ preventScroll: true });
    row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

export function openKeys(form) {
    const layer = form.querySelector('.avm-key-layer');
    if (drafts.has(form)) return;
    drafts.set(form, form.querySelector('.avm-key-list').cloneNode(true));
    layer.querySelector('.avm-key-list').scrollTop = 0;
    if (!wired.has(layer)) {
        wired.add(layer);
        swipeToClose(layer.querySelector('.avm-drawer-title'), layer.querySelector('.avm-key-drawer'), () => closeKeys(form));
    }
    layer.hidden = false;
    setBackground(form, true);
    const trigger = form.querySelector('[data-act=open-keys]');
    trigger.setAttribute('aria-expanded', 'true');
    filterKeys(form, true);
    layer.querySelector('button[data-act=cancel-keys]').focus({ preventScroll: true });
    const active = selectedInput(form);
    focusRow(active.closest('.avm-key-row'), !active.value && !layer.querySelector('[data-act=reveal]'));
}

export function closeKeys(form, accept = false) {
    const original = drafts.get(form);
    if (!original) return false;
    const layer = form.querySelector('.avm-key-layer');
    if (accept) {
        const { keyRing } = readKeys(form);
        const seen = new Set();
        const index = keyRing.findIndex(row => {
            if (keyRing.length > 1 && (!row.value || seen.has(row.value))) return true;
            seen.add(row.value);
            return false;
        });
        if (index >= 0) {
            filterKeys(form, true);
            const row = layer.querySelectorAll('.avm-key-row')[index];
            focusRow(row, true);
            const input = row.querySelector('[name=key]');
            input.setCustomValidity(keyRing[index].value ? '密钥已重复' : '请填入密钥或移除空行');
            input.reportValidity();
            input.setCustomValidity('');
            return false;
        }
    } else {
        form.querySelector('.avm-key-list').replaceWith(original);
    }
    drafts.delete(form);
    resetEyes(form);
    filterKeys(form, true);
    layer.hidden = true;
    setBackground(form, false);
    updateSummary(form);
    const trigger = form.querySelector('[data-act=open-keys]');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.focus({ preventScroll: true });
    return true;
}

export function addKey(form) {
    const list = form.querySelector('.avm-key-list');
    const empty = [...list.children].find(row => !row.querySelector('[name=key]').value.trim());
    if (!empty) list.insertAdjacentHTML('beforeend', keyRow({ value: '' }, false));
    filterKeys(form, true);
    focusRow(empty || list.lastElementChild, true);
}

export function removeKey(form, button) {
    const row = button.closest('.avm-key-row');
    const list = row.parentElement;
    if (list.children.length < 2) return;
    const next = row.nextElementSibling || row.previousElementSibling;
    const active = row.querySelector('[name=activeKey]').checked;
    row.remove();
    if (active) next.querySelector('[name=activeKey]').checked = true;
    filterKeys(form, true);
    next.querySelector('[name=activeKey]').focus({ preventScroll: true });
}

