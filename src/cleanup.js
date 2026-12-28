import { esc, maskKey, hostOf } from './vault.js';
import { store } from './store.js';
import { probe } from './probe.js';

// Keep results in this view only. A probe must never rotate the saved key or
// overwrite another key's cached models. Compare the whole profile before commit.
const snapshot = p => JSON.stringify(p);
export function prepareCleanup(profiles) {
    const groups = profiles.map((p, g) => ({
        p, before: snapshot(p), g, whole: false,
        rows: p.keyRing.map((key,i) => ({ i, key, picked: false,
            status: key.value ? '待测试' : '没有可直接测试的密钥' })),
    }));
    return { groups, mode: 'keys', done: 0, total: groups.flatMap(g=>g.rows).filter(r=>r.key.value).length };
}
export function unchanged(groups) {
    return groups.every(({p,before}) => p === store.get(p.id) && snapshot(p) === before);
}
export function locked(g,r) {
    const p = g.p;
    return r.i === p.keyIndex && !!(p.stRef || p.proxyRef || p.extRefs.length ||
        Object.values(store.settings.bindings).some(b => b.profileId === p.id));
}
const allFailed = g => g.rows.length && g.rows.every(r => r.failed);
export async function checkKeys(job, tick) {
    const signal = job.controller.signal;
    for (const g of job.groups) {
        for (const r of g.rows) {
            if (signal.aborted) return;
            if (!r.key.value) continue;
            if (!unchanged([g])) { job.changed = true; return; }
            try {
                await probe({ ...g.p, id: '', key: r.key.value, keyIndex: r.i }, signal);
                if (signal.aborted) return;
                r.status = '能获取模型';
            } catch (e) {
                if (signal.aborted) return;
                r.failed = true;
                r.denied = e.status === 401;
                r.status = r.denied ? '密钥验证失败（401）' : e.status === 403 ? '没有访问权限（403）' :
                    e.status === 429 ? '请求太频繁（429）' : e.status ? '请求失败 ' + e.status :
                    e.message?.includes('超时') ? '连接超时' : '未能获取模型';
                r.picked = r.denied && !locked(g,r);
            }
            job.done++;
            tick(job);
        }
        g.whole = g.rows.every(r => r.denied);
    }
}
export function chosen(job) {
    return job.groups.filter(g => job.mode === 'whole' ? allFailed(g) && g.whole :
        g.rows.some(r=>r.failed && r.picked && !locked(g,r)));
}
export function keyPlan(g) {
    const {p,rows} = g;
    const keep = rows.filter(r => !(r.failed && r.picked && !locked(g,r)));
    const current = keep.find(r => r.i === p.keyIndex) || keep.find(r => !r.failed) || keep[0];
    const keyRing = keep.length ? keep.map(r=>r.key) : [{value:'',note:''}];
    const keyIndex = current ? keep.indexOf(current) : 0;
    return { id:p.id, keyRing, keyIndex, key:keyRing[keyIndex].value, count:rows.length - keep.length,
        next: !current ? '只留地址' : current.i !== p.keyIndex ? '改用第 ' + (current.i+1) + ' 把' : '当前密钥不变' };
}
export function dropKeys(groups) {
    const old = groups.map(g => ({p:g.p, data:{...g.p}}));
    store.batch(() => {
        for (const g of groups) {
            const {count,next,...patch} = keyPlan(g);
            store.upsert(patch);
        }
    });
    const after = old.map(({p}) => ({p,before:snapshot(p)}));
    return () => {
        if (!unchanged(after)) return false;
        old.forEach(({p,data}) => Object.assign(p,data));
        store.save();
        return true;
    };
}
export function cleanupView(job) {
    const whole = job.mode === 'whole';
    const picks = chosen(job);
    const count = whole ? picks.length : picks.reduce((n,g)=>n+keyPlan(g).count,0);
    const unit = whole ? '条配置' : '把密钥';
    const header = `<div class="avm-subhead"><button type="button" class="avm-icon-btn" data-act="back" aria-label="返回"><i class="fa-solid fa-arrow-left"></i></button><h3>清理测试失败的密钥</h3></div>`;
    if (job.controller) return header + `<p>正在逐把测试 <b data-role="clean-count">${job.done} / ${job.total}</b></p><button class="avm-btn" data-act="back">停止并返回</button>`;
    if (job.changed) return header + '<p>配置已变化。为防止误删，请返回重新测试。</p>';
    const rows = job.groups.filter(g=> whole ? allFailed(g) : g.rows.some(r=>r.failed));
    const checkbox = (key,checked,disabled=false) => `<input type="checkbox" data-clean="${key}" ${checked?'checked':''} ${disabled?'disabled':''}>`;
    return header + `<div class="avm-clean">
        <div class="avm-clean-tabs">${[['keys','只删密钥'],['whole','连地址一起删']].map(([v,l]) => `<button class="avm-btn ${job.mode===v?'is-primary':''}" data-act="clean-mode" data-mode="${v}">${l}</button>`).join('')}</div>
        <div class="avm-hint">已测 ${job.done} 把 · ${whole?'只列出每把密钥都测试失败的配置，删除后地址和密钥都会移除。':'保留地址。删掉最后一把后，可在原配置里添加新密钥。'}<br>默认只勾选${whole?'每把密钥都验证失败（401）的配置':'验证失败（401）的密钥'}。测试失败也可能是网络或权限问题。</div>
        ${rows.map(g=>`<section class="avm-clean-group"><label>${whole?checkbox(g.g,g.whole):''}<b>${esc(g.p.name)}</b></label>
            <small>${esc(hostOf(g.p.url) || '未填地址')}</small>
            ${g.rows.map(r=>`<label>${whole?'':checkbox(g.g+'-'+r.i,r.picked,!r.failed||locked(g,r))}
                <span>${r.i+1} · ${esc(r.key.note || '密钥')} ${esc(maskKey(r.key.value))}${r.i===g.p.keyIndex?'（当前）':''}
                <small>${r.status}${!whole && r.failed && locked(g,r)?' · 已关联酒馆或插件，请先换一把再删':''}</small></span></label>`).join('')}
            ${!whole && keyPlan(g).count ? '<small>删除后：'+keyPlan(g).next+'</small>':''}</section>`).join('') || '<p>没有符合条件的项目。</p>'}
        </div>
        <div class="avm-batch-foot"><button class="avm-btn" data-act="clean-none">取消全选</button><button class="avm-btn is-confirm" data-act="clean-apply" ${count?'':'disabled'}>删除 ${count} ${unit}</button></div>`;
}
