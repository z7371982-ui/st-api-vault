import { esc } from './vault.js';

export function boundPreset(profile, enabled) {
    return enabled && profile.apiMode !== 'tc' ? profile.chatPreset || '' : '';
}

export function presetField(name, enabled) {
    const list = document.getElementById('settings_preset_openai');
    const names = [...new Set(Array.from(list?.options || [], o => o.textContent).filter(Boolean))];
    const missing = name && !names.includes(name);
    return `<label class="avm-label avm-preset-field" ${enabled ? '' : 'hidden'}>绑定聊天预设
        <span class="avm-preset-menu"><select name="chatPreset">
            <option value="">不切换预设</option>
            ${missing ? `<option selected value="${esc(name)}">${esc(name)}（未找到）</option>` : ''}
            ${names.map(n => `<option value="${esc(n)}" ${n === name ? 'selected' : ''}>${esc(n)}</option>`).join('')}
        </select><i class="fa-solid fa-chevron-down" aria-hidden="true"></i></span>
        <small class="avm-hint">${!names.length ? '暂时读不到聊天预设，请等酒馆加载完成后再打开。' : '点「用于酒馆」时一起切换。只改模型或密钥时，预设不变。'}</small>
    </label>`;
}

export async function applyChatPreset(ctx, name) {
    if (!name) return;
    const manager = ctx.getPresetManager?.('openai');
    const settings = ctx.chatCompletionSettings;
    if (!manager?.findPreset || !manager.selectPreset || !manager.getSelectedPresetName ||
        typeof settings?.bind_preset_to_connection !== 'boolean') {
        throw new Error('当前酒馆不支持单独切换聊天预设。');
    }
    const value = manager.findPreset(name);
    if (value == null) throw new Error(`找不到聊天预设「${name}」，请编辑配置重新选择。`);
    if (manager.getSelectedPresetName() === name) return;
    // ST applies preset fields asynchronously. Skip its connection fields for this call only.
    const original = settings.bind_preset_to_connection;
    try {
        settings.bind_preset_to_connection = false;
        await manager.selectPreset(value);
        if (manager.getSelectedPresetName() !== name) throw new Error('聊天预设未切换，请重新选择。');
    } finally {
        if (original) {
            settings.bind_preset_to_connection = original;
            ctx.saveSettingsDebounced?.();
        }
    }
}
