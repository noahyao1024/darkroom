// 设置 (design §3.6, §8, §13.3).
import { $, h, api, money, secs, ACCESS_LOGOUT } from './util.js';
import { S, on } from './store.js';
import { openDialog, promptBox, confirmBox, toast } from './ui.js';
import { keyWhere, keyTestText, keyNote } from './provider.js';

let root;
let data = null; // GET /api/settings
let textModels = null;
let catalog = null;

export function init(section) {
  root = section;
  root.innerHTML = String(h`<div class="page"><div class="head"><h1>设置</h1><span class="sp"></span><button class="status" data-status data-sheet></button></div><div class="body"><div class="set" data-set></div></div></div>`);
  root.addEventListener('click', onClick);
  on('state', () => { if (root.offsetParent && data) { data.video_key.set = S.state.cloud.configured; } });
}

export async function show() {
  await load();
  api('GET', '/api/text/models').then((r) => { textModels = r.models; }).catch(() => { textModels = null; });
  api('GET', '/api/video/models').then((r) => { catalog = r; renderAll(); }).catch(() => {});
}

async function load() {
  try { data = await api('GET', '/api/settings'); S.settings = data.settings; } catch (e) { toast(e.message, true); return; }
  renderAll();
}

const sw = (on_, act, disabled) => h`<button class="sw${on_ ? ' on' : ''}" data-act="${act}" ${disabled ? 'disabled' : ''} role="switch" aria-checked="${on_ ? 'true' : 'false'}"></button>`;

function modelName(id) {
  return catalog?.models.find((m) => m.id === id)?.name || id;
}

function renderAll() {
  if (!data) return;
  const s = data.settings;
  const L = data.local;
  const pub = data.public_mode;
  const acc = data.auth_mode === 'cloudflare-access';
  // Public mode: password and key change from anywhere signed in, with the current password (design §14.2).
  // Cloudflare Access mode: the key changes for an owner signed in with Google, never a service token (§14.8).
  const canEdit = acc ? !data.access.service : L || pub;
  const k = data.video_key;
  const pv = data.video_provider;
  const localNote = canEdit || acc ? '' : '（只能在这台 Mac 上改）';
  $('[data-set]', root).innerHTML = String(h`
    <div class="label">访问</div>
    ${acc ? h`<div class="line"><div>Google 登录（Cloudflare Access）<small>只有名单里的 Google 账号能打开。Cloudflare Access 负责登录，暗房在服务器上再逐个请求校验。${data.access.email ? ` 当前：${data.access.email}` : ''}</small></div></div>`
    : pub ? h`<div class="line"><div>经 HTTPS 访问<small>暗房在公网模式下运行：只经服务器本机的反向代理访问，局域网访问不可用。</small></div></div>`
    : h`<div class="line${L ? '' : ' off'}"><div>允许局域网访问<small>默认只有这台 Mac 能打开。打开后同一网络的设备凭口令访问，传输不加密，只在信任的网络里打开。${s.lan_access ? ` 地址：${data.lan_url}` : ''}${localNote}</small></div><span class="sp"></span>${sw(s.lan_access, 'lan', !L)}</div>`}
    ${acc ? '' : h`<button class="line${canEdit ? '' : ' off'}" data-act="password" ${canEdit ? '' : 'disabled'}><div>口令<small>每次打开暗房都要输入，这台 Mac 上也一样。至少 ${pub ? 12 : 6} 位。${localNote}</small></div><span class="sp"></span><span class="v">${data.password_set ? '已设置 · 修改 ›' : '未设置 ›'}</span></button>
    <div class="line"><div>闲置 30 分钟后锁定<small>锁定后所有设备都要重新输入口令。</small></div><span class="sp"></span>${sw(s.idle_lock, 'idle')}</div>`}

    <div class="label">视频（云端）</div>
    <button class="line${canEdit ? '' : ' off'}" data-act="key"><div>${pv.name} API key<small>只保存在${pub ? '服务器' : '这台 Mac '}上，页面读不回来${acc ? '。改 key 前要在 10 分钟内用 Google 验证过' : ''}${localNote}</small></div><span class="sp"></span><span class="v">${k.set ? `已设置 ····${k.tail} ›` : '未设置 ›'}</span></button>
    ${data.other_video_keys.map((o) => h`<button class="line${canEdit ? '' : ' off'}" data-act="other-key" data-provider="${o.id}"><div>${o.name} API key（没在用）<small>新视频由 ${pv.name} 做。这个 key 只用来取回以前交给 ${o.name} 的视频，或者换回 ${o.name} 时用；都用不上了再清除。</small></div><span class="sp"></span><span class="v">已设置 ····${o.tail} ›</span></button>`)}
    <button class="line" data-act="budget"><div>每月预算<small>超过后每次生成都要再确认一次。「本月已用」是按报价估算的，不是余额。</small></div><span class="sp"></span><span class="v">${money(s.budget_usd)} ›</span></button>
    <button class="line" data-act="video-defaults"><div>默认模型</div><span class="sp"></span><span class="v">${modelName(s.video_model)} · ${secs(s.video_duration)} 秒 · ${s.video_resolution} ›</span></button>

    <div class="label">写作</div>
    <button class="line" data-act="text-model"><div>文字模型<small>来自 Ollama 或 OpenAI 兼容网关</small></div><span class="sp"></span><span class="v">${s.text_model} ›</span></button>
    <button class="line" data-act="preset-novel"><div>内置设定 · 小说</div><span class="sp"></span><span class="v">编辑 ›</span></button>
    <button class="line" data-act="preset-roleplay"><div>内置设定 · 角色扮演</div><span class="sp"></span><span class="v">编辑 ›</span></button>
    <button class="line" data-act="temperature"><div>温度</div><span class="sp"></span><span class="v">${s.temperature} ›</span></button>
    <button class="line" data-act="num-predict"><div>单次回复上限</div><span class="sp"></span><span class="v">${s.num_predict} token ›</span></button>

    <div class="label">账号</div>
    <button class="line" data-act="account-name"><div>账号名<small>只显示在发布区的标题里</small></div><span class="sp"></span><span class="v">${s.account_name || '未填'} ›</span></button>
    <button class="line" data-act="account-url"><div>发布页网址<small>发布步骤第 3 步的「打开」会跳转到这里</small></div><span class="sp"></span><span class="v">${s.account_url ? s.account_url.replace(/^https:\/\//, '').slice(0, 24) : '未设'} ›</span></button>
    <button class="line" data-act="account-voice"><div>口吻说明<small>文案写手照着它写。可以写用什么语言、什么语气、怎么称呼读者。</small></div><span class="sp"></span><span class="v">${s.account_voice ? `${s.account_voice.slice(0, 14)}${s.account_voice.length > 14 ? '…' : ''}` : '未填'} ›</span></button>
    <button class="line" data-act="account-tags"><div>默认标签<small>每条帖子导出时都带上。#ai 总在最后，不在这里设。</small></div><span class="sp"></span><span class="v">${s.account_tags?.length ? s.account_tags.map((t) => `#${t}`).join(' ') : '无'} ›</span></button>
    <button class="line" data-act="account-price"><div>付费帖默认价格<small>新的付费帖和群发消息先用这个价格</small></div><span class="sp"></span><span class="v">${s.account_price ? money(s.account_price) : '未设'} ›</span></button>
    <p class="note" style="margin-top:10px">暗房不保存任何第三方平台的账号、密码或 cookie，不登录，也不替你自动发帖。这里的内容只给文案写手和导出用。</p>

    <div class="label">隐私</div>
    <div class="line"><div>模糊缩略图<small>悬停或点按才显示；导航栏的「模糊」是同一个开关</small></div><span class="sp"></span>${sw(s.blur, 'blur')}</div>
    <button class="line" data-act="clear-chats"><div>清空会话</div><span class="sp"></span><span class="v" style="color:var(--danger)">清空… ›</span></button>
    <button class="line" data-act="clear-library"><div>清空图库</div><span class="sp"></span><span class="v" style="color:var(--danger)">清空… ›</span></button>
    <p class="note" style="margin-top:18px">数据在这台 Mac 的「~/Library/Application Support/Darkroom」，成品在「~/Pictures/Darkroom」。日志里不记提示词、对话和 key。</p>`);
}

async function put(body) {
  try {
    const r = await api('PUT', '/api/settings', body);
    data = r;
    S.settings = r.settings;
    document.body.classList.toggle('blur', !!r.settings.blur);
    renderAll();
    return true;
  } catch (e) { toast(e.message, true); return false; }
}

async function onClick(e) {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!act || !data) return;
  const s = data.settings;
  if (act === 'lan') {
    if (!s.lan_access && !data.password_set) { toast('先设口令，再打开局域网访问。', true); return passwordDialog(); }
    if (!s.lan_access && !await confirmBox('允许局域网访问？', `同一网络里的设备可以凭口令打开暗房（${data.lan_url}）。传输不加密，只在信任的网络里打开。`, '打开')) return;
    await put({ lan_access: !s.lan_access });
  }
  if (act === 'idle') await put({ idle_lock: !s.idle_lock });
  if (act === 'blur') await put({ blur: !s.blur });
  if (act === 'password') passwordDialog();
  if (act === 'key') keyDialog();
  if (act === 'other-key') otherKeyDialog(e.target.closest('[data-provider]').dataset.provider);
  if (act === 'budget') {
    const v = await promptBox({ title: '每月预算（美元）', value: String(s.budget_usd), type: 'number', okLabel: '保存', validate: (x) => (Number(x) >= 0 && Number(x) <= 10000 ? null : '要是 0 到 10000 之间的数字。') });
    if (v !== null) await put({ budget_usd: Number(v) });
  }
  if (act === 'temperature') {
    const v = await promptBox({ title: '温度', text: '越高越发散，默认 0.8。', value: String(s.temperature), type: 'number', okLabel: '保存', validate: (x) => (Number(x) >= 0 && Number(x) <= 2 ? null : '要在 0 到 2 之间。') });
    if (v !== null) await put({ temperature: Number(v) });
  }
  if (act === 'num-predict') {
    const v = await promptBox({ title: '单次回复上限（token）', text: '默认 1024。', value: String(s.num_predict), type: 'number', okLabel: '保存', validate: (x) => (Number.isInteger(Number(x)) && Number(x) >= 64 && Number(x) <= 8192 ? null : '要是 64 到 8192 之间的整数。') });
    if (v !== null) await put({ num_predict: Number(v) });
  }
  if (act === 'preset-novel' || act === 'preset-roleplay') {
    const key = act === 'preset-novel' ? 'preset_novel' : 'preset_roleplay';
    const v = await promptBox({ title: act === 'preset-novel' ? '内置设定 · 小说' : '内置设定 · 角色扮演', text: '内容红线总是附加在后面，改不掉，也不在这里显示。', value: s[key], multiline: true, okLabel: '保存' });
    if (v !== null) await put({ [key]: v });
  }
  if (act === 'text-model') {
    const list = textModels || [s.text_model];
    openDialog({
      title: '文字模型',
      body: h`<select data-v>${list.map((m) => h`<option value="${m}" ${m === s.text_model ? 'selected' : ''}>${m}</option>`)}</select>${textModels ? '' : h`<p class="note" style="margin-top:8px">暂时连不上 Ollama，只能选当前的。</p>`}`,
      actions: [{ label: '取消' }, { label: '保存', kind: 'primary', onClick: ({ el }) => put({ text_model: $('[data-v]', el).value }) }],
    });
  }
  if (act === 'video-defaults') videoDefaults();
  if (act === 'account-name') {
    const v = await promptBox({ title: '账号名', value: s.account_name, placeholder: '例如 @yourname', okLabel: '保存' });
    if (v !== null) await put({ account_name: v });
  }
  if (act === 'account-url') {
    const v = await promptBox({ title: '发布页网址', text: '留空则隐藏直达链接，只支持 https:// 网址。', value: s.account_url || '', placeholder: 'https://…', okLabel: '保存', validate: (x) => (!x.trim() || /^https:\/\/[^\s]+$/i.test(x.trim()) ? null : '只接受 https:// 开头的有效网址。') });
    if (v !== null) await put({ account_url: v.trim() });
  }
  if (act === 'account-voice') {
    const v = await promptBox({ title: '口吻说明', text: '给文案写手看的。内容红线总是附加在后面，改不掉。', value: s.account_voice, multiline: true, placeholder: '例如：亲切、俏皮，句子短，用英文写，称呼订阅的人 babe。', okLabel: '保存' });
    if (v !== null) await put({ account_voice: v });
  }
  if (act === 'account-tags') {
    const v = await promptBox({ title: '默认标签', text: '用空格分开。#ai 是固定的，不用写。', value: (s.account_tags || []).map((t) => `#${t}`).join(' '), placeholder: '#cozy #rainynight', okLabel: '保存' });
    if (v !== null) await put({ account_tags: v });
  }
  if (act === 'account-price') {
    const v = await promptBox({ title: '付费帖默认价格（美元）', value: s.account_price ? String(s.account_price) : '', type: 'number', placeholder: '例如 8', okLabel: '保存', validate: (x) => (x === '' || (Number(x) > 0 && Number(x) <= 1000) ? null : '要在 0 到 1000 之间，或者留空。') });
    if (v !== null) await put({ account_price: v === '' ? null : Number(v) });
  }
  if (act === 'clear-chats') {
    if (!await confirmBox('清空所有会话？', '所有会话和消息都会删掉，不能恢复。图库里的图和视频会保留。', '继续', true)) return;
    if (!await confirmBox('再确认一次', '真的清空所有会话？', '清空会话', true)) return;
    try { await api('DELETE', '/api/chats', { confirm: true }); toast('会话已清空'); } catch (er) { toast(er.message, true); }
  }
  if (act === 'clear-library') {
    if (!await confirmBox('清空图库？', '所有图片和视频文件都会从这台 Mac 上删掉，不能恢复。帖子会留下，里面的素材会被移除。', '继续', true)) return;
    if (!await confirmBox('再确认一次', '真的删掉所有图片和视频？', '清空图库', true)) return;
    try { const r = await api('DELETE', '/api/assets', { confirm: true }); toast(`已删除 ${r.deleted} 项`); } catch (er) { toast(er.message, true); }
  }
}

// In public mode a change needs the current password, wherever it is made (design §14.2 row 6).
// Not in Cloudflare Access mode: there a recent Google sign-in stands in for it (design §14.8).
const accessMode = () => data.auth_mode === 'cloudflare-access';
const needCurrent = () => data.public_mode && data.password_set && !accessMode();
/** Why the key cannot change yet, and the way to sign in with Google again. Hidden until it applies. */
const reauthNote = (show) => (accessMode() ? h`<div class="note" data-reauth ${show ? '' : 'hidden'} style="margin:10px 0">
  <p style="margin-bottom:8px">改 key 前要重新用 Google 验证：只认 10 分钟内的登录，这样只偷到登录 cookie 的人换不掉 key。点下面的按钮会先退出，再重新打开 ${location.origin}，用 Google 登录后回到「设置」改。</p>
  <a class="btn" href="${ACCESS_LOGOUT}">重新用 Google 验证</a></div>` : '');
/** A 403 reauth_required shows the note instead of a bare error. */
function keyError(el, er) {
  const note = $('[data-reauth]', el);
  if (er.code === 'reauth_required' && note) { note.hidden = false; $('.err', el).hidden = true; return; }
  $('.err', el).textContent = er.message; $('.err', el).hidden = false;
}
const currentField = () => (needCurrent() ? h`<input class="field small" type="password" data-cur placeholder="当前口令" autocomplete="current-password" style="margin-bottom:8px">` : '');
const currentValue = (el) => (needCurrent() ? { current_password: $('[data-cur]', el).value } : {});

function passwordDialog() {
  if (!data.local && !data.public_mode) { toast('设置口令只能在这台 Mac 上操作。', true); return; }
  const min = data.public_mode ? 12 : 6;
  openDialog({
    title: data.password_set ? '修改口令' : '设置口令',
    body: h`<p>至少 ${min} 位。用 scrypt 存成哈希，不存原文。修改后其他设备都要重新登录。</p>
      ${currentField()}
      <input class="field small" type="password" data-p1 placeholder="新口令" autocomplete="new-password">
      <input class="field small" type="password" data-p2 placeholder="再输一次" autocomplete="new-password" style="margin-top:8px">
      <p class="err" hidden></p>`,
    actions: [
      { label: '取消' },
      { label: '保存', kind: 'primary', onClick: async ({ el }) => {
        const p1 = $('[data-p1]', el).value; const p2 = $('[data-p2]', el).value;
        const err = $('.err', el);
        if (p1.length < min) { err.textContent = `口令至少 ${min} 位。`; err.hidden = false; return false; }
        if (p1 !== p2) { err.textContent = '两次输入不一样。'; err.hidden = false; return false; }
        try { data = await api('PUT', '/api/settings/password', { ...currentValue(el), password: p1 }); renderAll(); toast('口令已保存'); return true; } catch (er) { err.textContent = er.message; err.hidden = false; return false; }
      } },
    ],
  });
}

function keyDialog() {
  const k = data.video_key;
  const L = accessMode() ? !data.access.service : data.local || data.public_mode;
  const where = data.public_mode ? '服务器' : '这台 Mac ';
  openDialog({
    title: `${data.video_provider.name} API key`,
    body: h`<p>${k.set ? `已设置 ····${k.tail}。key 只保存在${where}上，页面读不回来。` : keyWhere()}</p>
      ${k.set && keyNote() ? h`<p class="note">${keyNote()}</p>` : ''}
      ${L ? h`${reauthNote(accessMode() && !data.access.fresh)}${currentField()}<input class="field small" type="password" data-key placeholder="${k.set ? '粘贴新的 key 替换' : '粘贴 API key'}" autocomplete="off">` : h`<p class="note">${accessMode() ? '只有用 Google 登录的主人才能保存或清除 key。' : '保存或清除 key 只能在这台 Mac 上操作。'}</p>`}
      <p class="err" hidden></p><p class="note" data-test-result></p>`,
    actions: [
      ...(k.set ? [{ label: '测试', onClick: async ({ el }) => {
        const r = await api('POST', '/api/settings/video-key/test', {}).catch((er) => ({ ok: false, code: er.code }));
        $('[data-test-result]', el).textContent = keyTestText(r);
        return false;
      } }] : []),
      ...(k.set && L ? [{ label: '清除', kind: 'danger', onClick: async ({ el }) => {
        const err = $('.err', el);
        if (needCurrent() && !$('[data-cur]', el).value) { err.textContent = '先输入当前口令。'; err.hidden = false; return false; }
        const cur = currentValue(el);
        if (!await confirmBox('清除 key？', '清除后视频区不可用，写作和图片照常。', '清除', true)) return false;
        try {
          const r = await api('DELETE', '/api/settings/video-key', cur);
          data.video_key = r.video_key; renderAll(); toast('key 已清除'); return true;
        } catch (er) { keyError(el, er); return false; }
      } }] : []),
      { label: '关闭' },
      ...(L ? [{ label: '保存并测试', kind: 'primary', onClick: async ({ el }) => {
        const key = $('[data-key]', el).value.trim();
        const err = $('.err', el);
        if (!key) { err.textContent = '先粘贴 key。'; err.hidden = false; return false; }
        try {
          const r = await api('PUT', '/api/settings/video-key', { ...currentValue(el), key });
          data.video_key = r.video_key;
          renderAll();
          const t = await api('POST', '/api/settings/video-key/test', {});
          toast(keyTestText(t, { saved: true }), !t.ok, 5000);
          return true;
        } catch (er) { keyError(el, er); return false; }
      } }] : []),
    ],
  });
}

/** A key kept for a provider that is not the active one (design §5.4): all there is to do with it is clear it. */
function otherKeyDialog(id) {
  const o = data.other_video_keys.find((x) => x.id === id);
  if (!o) return;
  const L = accessMode() ? !data.access.service : data.local || data.public_mode;
  const where = data.public_mode ? '服务器' : '这台 Mac ';
  openDialog({
    title: `${o.name} API key（没在用）`,
    body: h`<p>已设置 ····${o.tail}，保存在${where}上。新视频由 ${data.video_provider.name} 做，这个 key 不会发给它。它还有两个用处：取回以前交给 ${o.name}、还没取回的视频；服务器换回 ${o.name} 时接着用。</p>
      ${L ? h`${reauthNote(accessMode() && !data.access.fresh)}${currentField()}` : h`<p class="note">${accessMode() ? '只有用 Google 登录的主人才能清除 key。' : '清除 key 只能在这台 Mac 上操作。'}</p>`}
      <p class="err" hidden></p>`,
    actions: [
      { label: '关闭' },
      ...(L ? [{ label: '清除', kind: 'danger', onClick: async ({ el }) => {
        const err = $('.err', el);
        if (needCurrent() && !$('[data-cur]', el).value) { err.textContent = '先输入当前口令。'; err.hidden = false; return false; }
        const cur = currentValue(el);
        if (!await confirmBox('清除 key？', `清除后，以前交给 ${o.name}、还没取回的视频就取不回来了（这里没有地方把它填回去），换回 ${o.name} 时也要重新填。交给 ${data.video_provider.name} 的视频不受影响。`, '清除', true)) return false;
        try {
          await api('DELETE', '/api/settings/video-key', { ...cur, provider: o.id });
          data.other_video_keys = data.other_video_keys.filter((x) => x.id !== o.id); renderAll(); toast('key 已清除'); return true;
        } catch (er) { keyError(el, er); return false; }
      } }] : []),
    ],
  });
}

const PRIVACY_NOTE = { private: ' · 不留存', anonymized: ' · 匿名转发' };

function videoDefaults() {
  const s = data.settings;
  const models = catalog?.models || [];
  const i2v = models.filter((m) => m.model_type === 'image-to-video');
  const t2v = models.filter((m) => m.model_type === 'text-to-video');
  const opt = (list, sel) => list.map((m) => h`<option value="${m.id}" ${m.id === sel ? 'selected' : ''}>${m.name}${PRIVACY_NOTE[m.privacy] || ''}${m.quote5 !== null ? ` · ${money(m.quote5)}` : ''}</option>`);
  // Venice has dozens of models: a short fixed list. Elsewhere, what the catalog's models actually take.
  const venice = data.video_provider.id === 'venice';
  const all = (key) => [...new Set(models.flatMap((m) => m[key]))].sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
  const durs = venice ? ['5s', '6s', '8s', '10s', '15s'] : all('durations');
  const ress = venice ? ['480P', '720p', '768P', '1080P'] : all('resolutions');
  openDialog({
    title: '视频默认值',
    body: catalog ? h`<div class="grid2">
      <span>图生视频</span><select data-i2v>${opt(i2v, s.video_model)}</select>
      ${t2v.length ? h`<span>文生视频</span><select data-t2v>${opt(t2v, s.video_model_t2v)}</select>` : ''}
      <span>时长</span><select data-dur>${durs.map((d) => h`<option value="${d}" ${d === s.video_duration ? 'selected' : ''}>${secs(d)} 秒</option>`)}</select>
      ${ress.length ? h`<span>清晰度</span><select data-res>${ress.map((r) => h`<option value="${r}" ${r === s.video_resolution ? 'selected' : ''}>${r}</option>`)}</select>` : ''}
      </div><p class="note" style="margin-top:10px">所选模型不支持的时长或清晰度，会自动换成它支持的最接近的一项。</p>` : h`<p>暂时拿不到 ${data.video_provider.name} 的模型目录。</p>`,
    actions: catalog ? [{ label: '取消' }, { label: '保存', kind: 'primary', onClick: ({ el }) => put({ video_model: $('[data-i2v]', el).value, video_model_t2v: $('[data-t2v]', el)?.value, video_duration: $('[data-dur]', el).value, video_resolution: $('[data-res]', el)?.value }) }] : [{ label: '关闭' }],
  });
}
