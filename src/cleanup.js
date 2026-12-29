import { esc, maskKey, hostOf, hashKey, profileImportRefs } from './vault.js';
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
// A saved reference is history, not evidence that the key is in use.
function matchesKey(p,r,hash) {
    return hash ? hash === hashKey(r.key.value) : r.i === p.keyIndex;
}
export function linkNote(g,r) {
    const p = g.p;
    const notes = [];
    if (r.key.ref || (r.i === p.keyIndex && (p.stRef || p.proxyRef))) notes.push('酒馆');
    if (p.extRefs.some(e=>matchesKey(p,r,e.hash))) notes.push('插件');
    if (Object.values(store.settings.bindings).some(b=>b?.profileId === p.id && b.kind !== 'url' && matchesKey(p,r,b.valueHash))) notes.push('密钥框');
    return notes.length ? '有' + notes.join('、') + '关联记录' : '';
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
                r.picked = r.denied && !linkNote(g,r);
            }
            job.done++;
            tick(job);
        }
        g.whole = g.rows.every(r => r.denied && !linkNote(g,r));
    }
}
export function chosen(job) {
    return job.groups.filter(g => job.mode === 'whole' ? allFailed(g) && g.whole :
        g.rows.some(r=>r.failed && r.picked));
}
export function keyPlan(g) {
    const {p,rows} = g;
    const keep = rows.filter(r => !(r.failed && r.picked));
    const current = keep.find(r => r.i === p.keyIndex) || keep.find(r => !r.failed) || keep[0];
    const keyRing = keep.length ? keep.map(r=>r.key) : [{value:'',note:''}];
    const keyIndex = current ? keep.indexOf(current) : 0;
    return { id:p.id, keyRing, keyIndex, key:keyRing[keyIndex].value, count:rows.length - keep.length,
        next: !current ? '只留地址' : current.i !== p.keyIndex ? '改用第 ' + (current.i+1) + ' 把' : '当前密钥不变' };
}
export function dropKeys(groups) {
    const settings = store.settings;
    const old = groups.map(g => ({p:g.p, data:{...g.p}}));
    const detached = [];
    const suppressed = new Set();
    store.batch(() => {
        for (const g of groups) {
            const {p} = g;
            const {count,next,...patch} = keyPlan(g);
            const removed = g.rows.filter(r=>r.failed && r.picked && !patch.keyRing.some(k=>k.value===r.key.value));
            const lost = hash => removed.some(r=>matchesKey(p,r,hash));
            // Do not leave a fallback to the deleted secret or rewrite a proxy on the next save.
            if (lost(null)) Object.assign(patch, {stRef:null, stMissing:false, stLabel:'', keyHint:'', syncedHash:'', proxyRef:null, proxyMissing:false});
            patch.extRefs = p.extRefs.filter(e=>!lost(e.hash));
            for (const [fp,b] of Object.entries(settings.bindings)) {
                if (b?.profileId!==p.id || b.kind==='url' || !lost(b.valueHash)) continue;
                detached.push([fp,b]);
                delete settings.bindings[fp];
            }
            const before = profileImportRefs(p);
            store.upsert(patch);
            const keep = profileImportRefs({...p,importRefs:[]});
            for (const ref of before) {
                if (!keep.has(ref) && !settings.removedRefs.includes(ref) &&
                    (lost(null) || removed.some(r=>r.key.ref && ref===r.key.ref.key+':'+r.key.ref.id))) suppressed.add(ref);
            }
        }
        settings.removedRefs.push(...suppressed);
    });
    const after = old.map(({p}) => ({p,before:snapshot(p)}));
    return () => {
        if (settings !== store.settings || !unchanged(after) || detached.some(([fp])=>settings.bindings[fp])) return false;
        old.forEach(({p,data}) => Object.assign(p,data));
        for (const [fp,b] of detached) settings.bindings[fp]=b;
        settings.removedRefs=settings.removedRefs.filter(ref=>!suppressed.has(ref));
        store.save();
        return true;
    };
}
export function setCleanupSelection(job, checked, target = null) {
    for (const g of job.groups) {
        if (job.mode === 'whole') {
            if (allFailed(g) && (target === null || target === String(g.g))) g.whole = checked;
            continue;
        }
        for (const r of g.rows) {
            if (r.failed && (target === null || target === g.g+'-'+r.i)) r.picked = checked;
        }
    }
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
    const possible = whole ? rows.length : rows.reduce((n,g)=>n+g.rows.filter(r=>r.failed).length,0);
    const choice = (id, checked, text) => `<button type="button" class="avm-clean-choice" data-act="clean-pick" data-clean="${id}" aria-pressed="${checked}">
        <i aria-hidden="true" class="${checked?'fa-solid fa-square-check':'avm-empty-box'}"></i><span>${text}</span></button>`;
    const group = g => {
        const title = `<b>${esc(g.p.name)}</b><small>${esc(hostOf(g.p.url) || '未填地址')}</small>`;
        const lines = g.rows.map(r=>{
            const allowed = r.failed;
            const text = `${r.i+1} · ${esc(r.key.note || '密钥')} ${esc(maskKey(r.key.value))}${r.i===g.p.keyIndex?'（本配置已选）':''}
                <small>${r.status}${!allowed?' · 保留':linkNote(g,r)?' · '+linkNote(g,r):''}</small>`;
            if (whole) return `<span class="avm-clean-detail">${text}</span>`;
            return allowed ? choice(g.g+'-'+r.i,r.picked,text) : `<div class="avm-clean-keep"><i class="fa-solid fa-lock" aria-hidden="true"></i><span>${text}</span></div>`;
        }).join('');
        if (whole) return choice(g.g,g.whole,title+lines);
        const plan=keyPlan(g);
        return `<section class="avm-clean-group">${title}${lines}<small>删除后：${plan.count?plan.next:'不变'}</small></section>`;
    };
    return header + `<div class="avm-clean">
        <div class="avm-clean-tabs">${[['keys','只删密钥'],['whole','连地址一起删']].map(([v,l]) => `<button class="avm-btn ${job.mode===v?'is-primary':''}" data-act="clean-mode" data-mode="${v}">${l}</button>`).join('')}</div>
        <div class="avm-hint">已测 ${job.done} 把 · ${whole?'点整张卡片选择。只列出所有密钥都测试失败的配置。删除后地址和密钥都会移除。':'点密钥所在行选择，地址会保留。带锁的密钥不会删除。'}<br>有关联记录的项需手动选。默认只选${whole?'所有密钥都验证失败（401）的配置':'验证失败（401）的密钥'}。全选包括有关联记录和被限流的失败项。</div>
        ${rows.map(group).join('') || '<p>没有符合条件的项目。</p>'}
        </div>
        <div class="avm-batch-foot">
            <button type="button" class="avm-btn" data-act="clean-all" ${count>=possible?'disabled':''}>全选 ${possible}</button>
            <button type="button" class="avm-btn" data-act="clean-none" ${count?'':'disabled'}>取消全选</button>
            <button type="button" class="avm-btn is-confirm" data-act="clean-apply" ${count?'':'disabled'}>删除 ${count} ${unit}</button>
        </div>`;
}
