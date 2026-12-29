import { createProfile } from './vault.js';

const FORMAT = 'st-api-vault';
export const MAX_BACKUP_BYTES = 32 * 1024 * 1024;
const textFields = ['name', 'url', 'key', 'model', 'note', 'syncTarget'];
const listFields = ['tags', 'favModels'];

// Only user configuration travels between installations. Local IDs and field bindings do not.
function portable(p) {
    return {
        name: p.name, url: p.url, key: p.key, model: p.model, chatPreset: p.chatPreset || '', note: p.note,
        syncTarget: p.syncTarget || ((!p.key || !p.url) && p.stRef?.key) || '',
        proxyProtocol: p.proxyProtocol || '',
        apiMode: p.apiMode || 'cc', apiSource: p.apiSource || '',
        keyIndex: p.keyIndex || 0,
        keyRing: (p.keyRing || [{ value: p.key }]).map(r => ({ value: r.value, note: r.note || '', ...(r.fromSync ? {fromSync:true} : {}) })),
        tags: [...p.tags], favModels: [...p.favModels],
    };
}

export async function makeBackup(profiles, secrets) {
    const rows = profiles.map(p => ({
        data: portable(p), ref: p.stRef && { ...p.stRef }, missing: p.stMissing, hint: p.keyHint,
    }));
    const entries = [], skipped = [];
    let canRead;
    for (const { data, ref, missing, hint } of rows) {
        if (!data.key && (ref || hint)) {
            if (ref?.id && !missing) {
                canRead ??= await secrets.canView();
                if (canRead) {
                    try {
                        const value = await secrets.find(ref.key, ref.id);
                        if (typeof value === 'string' && !value.includes('*')) data.key = value;
                    } catch { /* Leave the entry in the list of unreadable keys. */ }
                }
            }
            if (!data.key) {
                skipped.push(data.name);
                continue;
            }
        }
        data.keyRing[data.keyIndex].value = data.key;
        if (data.key || data.url) entries.push(data);
        else skipped.push(data.name);
    }
    return { backup: { format: FORMAT, version: 1, profiles: entries }, skipped };
}

export function readBackup(text) {
    let data;
    try { data = JSON.parse(text.replace(/^\uFEFF/, '')); }
    catch { throw new Error('文件内容损坏或不是 JSON。'); }
    if (data?.format !== FORMAT) throw new Error('请选择通用钥匙 API 管理器导出的备份。');
    if (data.version !== 1) throw new Error('当前管理器不支持这个备份版本。');
    if (!Array.isArray(data.profiles) || !data.profiles.length) throw new Error('备份里没有配置。');
    return data.profiles.map((row, i) => {
        if (!row || (row.chatPreset !== undefined && typeof row.chatPreset !== "string") || !textFields.every(k => typeof row[k] === 'string')
            || !listFields.every(k => Array.isArray(row[k]) && row[k].every(v => typeof v === 'string'))
            || (row.keyRing !== undefined && (!Array.isArray(row.keyRing)
                || !Number.isInteger(row.keyIndex) || row.keyRing[row.keyIndex]?.value !== row.key
                || row.keyRing.some(k => typeof k?.value !== 'string' || typeof k.note !== 'string'
                    || (row.keyRing.length > 1 && !k.value.trim()))))
            || !(row.url.trim() || row.key.trim())) {
            throw new Error(`第 ${i + 1} 项配置不完整，已取消恢复。`);
        }
        return portable(createProfile(Object.fromEntries([...textFields, ...listFields, 'chatPreset', 'proxyProtocol', 'apiMode', 'apiSource', 'keyIndex', 'keyRing'].map(k => [k, row[k]]))));
    });
}

// Different names, models or notes on the same endpoint are distinct configurations.
export function restoreBackup(rows, store) {
    const known = new Set(store.profiles.map(p => JSON.stringify(portable(p))));
    const additions = [];
    for (const row of rows) {
        const signature = JSON.stringify(row);
        if (known.has(signature)) continue;
        known.add(signature);
        additions.push(createProfile(row));
    }
    if (additions.length) {
        store.settings.profiles = store.profiles.concat(additions);
        store.save();
    }
    return { added: additions.length, duplicates: rows.length - additions.length };
}
