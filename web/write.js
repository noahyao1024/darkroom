// 写作 (design §3.2): sessions, streaming replies, queued-behind-image notice, "画成图".
import { $, h, raw, api, ICON, spoken, relDay, jobError, autoGrow } from './util.js';
import { S, on, active, localRunning, imageRemaining, textModelName, isRemote, localWord } from './store.js';
import { openMenu, promptBox, confirmBox, toast } from './ui.js';
import { go, handoff } from './nav.js';

const PRESET_NAME = { novel: '小说', roleplay: '角色扮演', custom: '自定义' };
let root;
let chats = [];
let cur = null; // { chat, messages, forgotten_before }
let pending = { preset: 'novel', zh_only: 1, system_prompt: '' }; // settings for a chat not yet created
let focusMsg = null;
let sending = false;

export function init(section) {
  root = section;
  root.innerHTML = String(h`
    <div class="page">
      <div class="head"><h1>写作</h1><span class="sub" data-model></span>
        <button class="sess-pick" data-act="pick"><span data-title>新会话</span>${raw(ICON.down)}</button>
        <span class="sp"></span><button class="status" data-status data-sheet></button></div>
      <div class="body"><div class="write">
        <div class="sessions" data-sessions></div>
        <div class="thread">
          <div class="msgs" data-msgs></div>
          <div class="composer">
            <div class="wait" data-wait hidden><span class="dot"></span><span data-wait-text></span><span class="sp"></span><button data-act="cancel-image">取消出图</button></div>
            <div class="box">
              <textarea rows="1" placeholder="接着写…" data-input></textarea>
              <div class="ft">
                <button class="chip" data-act="preset" data-preset>设定 · 小说</button>
                <button class="chip hide-s" data-act="zh" data-zh>只用中文 ✓</button>
                <span class="sp"></span><span class="where" data-where>本机</span>
                <button class="send" data-act="send" title="发送（⌘/Ctrl + Enter）">${raw(ICON.up)}</button>
              </div>
            </div>
          </div>
        </div>
      </div></div>
    </div>
    <aside class="side" data-panel></aside>`);

  const input = $('[data-input]', root);
  input.addEventListener('input', () => autoGrow(input));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
  });
  root.addEventListener('click', onClick);

  on('token', onToken);
  on('job', ({ job }) => onJob(job));
  on('tick', () => { renderWait(); });
  on('snapshot', () => { if (root.offsetParent) refresh(); });
  on('state', () => {
    $('[data-model]', root).textContent = textModelName();
    $('[data-where]', root).textContent = localWord();
  });
}

export async function show(param) {
  $('[data-model]', root).textContent = textModelName();
  const [chatId, msgId] = (param || '').split('/');
  focusMsg = msgId || null;
  await loadChats();
  const target = chatId || cur?.chat.id || chats[0]?.id;
  if (target) await openChat(target);
  else newChat();
}

async function refresh() {
  await loadChats();
  if (cur) await openChat(cur.chat.id, { keepScroll: true });
}

async function loadChats() {
  try { chats = (await api('GET', '/api/chats')).chats; } catch { chats = []; }
  renderSessions();
}

async function openChat(id, { keepScroll = false } = {}) {
  try {
    cur = await api('GET', `/api/chats/${id}`);
  } catch {
    cur = null;
    newChat();
    return;
  }
  renderSessions();
  renderThread(keepScroll);
  renderComposer();
}

function newChat() {
  cur = null;
  pending = { preset: 'novel', zh_only: 1, system_prompt: '' };
  renderSessions();
  renderThread();
  renderComposer();
  $('[data-input]', root).focus();
}

const chatTitle = (c) => c?.title || '新会话';

function renderSessions() {
  $('[data-sessions]', root).innerHTML = String(h`
    ${chats.map((c) => h`<button class="s${cur?.chat.id === c.id ? ' on' : ''}" data-chat="${c.id}"><span>${chatTitle(c)}</span><small>${relDay(c.updated_at)}</small><span class="more" data-more="${c.id}" title="改名或删除">⋯</span></button>`)}
    <button class="s new" data-act="new">＋ 新会话</button>`);
  $('[data-title]', root).textContent = cur ? chatTitle(cur.chat) : '新会话';
}

const activeJobFor = (messageId) => active().find((j) => j.kind === 'chat' && j.message_id === messageId);
const chatBusy = () => cur && active().some((j) => j.kind === 'chat' && cur.messages.some((m) => m.id === j.message_id));

function paragraphs(text) {
  return text.split(/\n+/).filter((p) => p.trim()).map((p) => h`<p>${p}</p>`);
}

function assistantBody(m) {
  const job = activeJobFor(m.id);
  const lr = localRunning();
  if (m.status === 'queued') {
    if (lr?.kind === 'image') return h`<div class="state"><span class="dot"></span>排队中，出图后回复</div>`;
    return h`<div class="state"><span class="dot"></span>排队中</div>`;
  }
  if (m.status === 'streaming' && !m.content) {
    if (job?.progress?.phase === 'loading') return h`<div class="state"><span class="dot"></span>正在加载文字模型…</div>`;
    return h`<p><span class="caret"></span></p>`;
  }
  const paras = paragraphs(m.content);
  if (m.status === 'streaming') {
    const last = paras.pop() || h``;
    return h`${paras}${raw(String(last).replace(/<\/p>$/, '<span class="caret"></span></p>'))}`;
  }
  if (m.status === 'failed') {
    const j = [...S.jobs.values()].find((x) => x.message_id === m.id);
    return h`${paras}<div class="state bad">${j ? jobError(j) : '回复失败了。'}<button data-act="regen" data-id="${m.id}">重试</button></div>`;
  }
  const busy = chatBusy();
  return h`${paras.length ? paras : h`<div class="state">（没有内容）</div>`}
    ${m.status === 'stopped' ? h`<div class="state" style="margin-bottom:6px">已停止</div>` : ''}
    <div class="acts">
      <button data-act="copy" data-id="${m.id}">复制</button>
      <button data-act="regen" data-id="${m.id}" ${busy ? 'disabled' : ''}>重写</button>
      <button data-act="more" data-id="${m.id}" ${busy ? 'disabled' : ''}>续写</button>
      <button class="draw" data-act="draw" data-id="${m.id}">${raw(ICON.image)}画成图</button>
    </div>`;
}

function msgHtml(m) {
  if (m.role === 'user') return h`<div class="me" data-mid="${m.id}"><p>${m.content}</p></div>`;
  return h`<div class="ai" data-mid="${m.id}">${assistantBody(m)}</div>`;
}

function renderThread(keepScroll = false) {
  const box = $('[data-msgs]', root);
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  if (!cur || !cur.messages.length) {
    $('[data-where]', root).textContent = localWord();
    const where = isRemote() ? `在你自己的模型机上用 ${textModelName()} 写作。` : `在本机用 ${textModelName()} 写作，不联网。`;
    box.innerHTML = String(h`<div class="empty-thread">${where}<br>先说说想写什么，比如「写一段故事开场：雨夜咖啡馆，两个陌生人相遇。」</div>`);
    return;
  }
  box.innerHTML = String(h`${cur.messages.map((m) => h`${m.id === cur.forgotten_before ? h`<div class="forgot">更早的内容模型已经不记得</div>` : ''}${msgHtml(m)}`)}`);
  if (focusMsg) {
    const el = box.querySelector(`[data-mid="${CSS.escape(focusMsg)}"]`);
    focusMsg = null;
    if (el) { el.scrollIntoView({ block: 'center' }); return; }
  }
  if (!keepScroll || atBottom) box.scrollTop = box.scrollHeight;
}

function renderMessage(m) {
  const box = $('[data-msgs]', root);
  const el = box.querySelector(`[data-mid="${CSS.escape(m.id)}"]`);
  if (!el) return renderThread(true);
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  el.outerHTML = String(msgHtml(m));
  if (atBottom) box.scrollTop = box.scrollHeight;
}

function renderComposer() {
  const preset = cur ? cur.chat.preset : pending.preset;
  const zh = cur ? cur.chat.zh_only : pending.zh_only;
  $('[data-preset]', root).textContent = `设定 · ${PRESET_NAME[preset] || '小说'}`;
  const zhChip = $('[data-zh]', root);
  zhChip.textContent = zh ? '只用中文 ✓' : '只用中文';
  zhChip.classList.toggle('on', false);
  const sendBtn = $('[data-act="send"]', root);
  const busy = chatBusy();
  sendBtn.classList.toggle('stop', !!busy);
  sendBtn.innerHTML = busy ? ICON.stop : ICON.up;
  sendBtn.title = busy ? '停止' : '发送（⌘/Ctrl + Enter）';
  renderWait();
}

/** "出图还要约 1 分 28 秒，这条回复排在它后面。" while a reply waits behind an image. */
function renderWait() {
  const wait = $('[data-wait]', root);
  if (!wait) return;
  const lr = localRunning();
  const queued = cur && active().find((j) => j.kind === 'chat' && j.status === 'queued' && cur.messages.some((m) => m.id === j.message_id));
  const show = !!(lr?.kind === 'image' && queued);
  if (wait.hidden === show) {
    // The banner takes height from the thread; stay pinned to the newest message.
    const box = $('[data-msgs]', root);
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    wait.hidden = !show;
    if (atBottom) box.scrollTop = box.scrollHeight;
  }
  if (show) {
    const ms = imageRemaining(lr);
    $('[data-wait-text]', root).textContent = `${ms >= 500 ? `出图还要约 ${spoken(ms)}` : '出图即将完成'}，这条回复排在它后面。`;
  }
}

async function ensureChat() {
  if (cur) return cur.chat;
  const { chat } = await api('POST', '/api/chats', pending);
  cur = { chat, messages: [], forgotten_before: null };
  chats.unshift(chat);
  history.replaceState(null, '', `#write/${chat.id}`);
  return chat;
}

async function send(text) {
  if (sending) return;
  if (chatBusy()) {
    const j = active().find((x) => x.kind === 'chat' && cur.messages.some((m) => m.id === x.message_id));
    if (j) api('DELETE', `/api/jobs/${j.id}`).catch((e) => toast(e.message, true));
    return;
  }
  const input = $('[data-input]', root);
  const content = (text ?? input.value).trim();
  if (!content) return;
  sending = true;
  try {
    const chat = await ensureChat();
    const r = await api('POST', `/api/chats/${chat.id}/messages`, { content });
    if (text === undefined) { input.value = ''; autoGrow(input); }
    cur.messages.push(...r.messages);
    cur.chat = r.chat;
    const i = chats.findIndex((c) => c.id === chat.id);
    if (i >= 0) chats[i] = r.chat;
    chats.sort((a, b) => b.updated_at - a.updated_at);
    renderSessions();
    renderThread();
    renderComposer();
  } catch (e) {
    toast(e.message, true);
  } finally {
    sending = false;
  }
}

function onToken(t) {
  if (!cur || !t.message_id) return;
  const m = cur.messages.find((x) => x.id === t.message_id);
  if (!m) return;
  m.content += t.delta;
  m.status = 'streaming';
  renderMessage(m);
}

async function onJob(job) {
  if (job.kind === 'image' && cur) {
    // Queued replies say "出图后回复" only while an image runs.
    for (const m of cur.messages) if (m.status === 'queued') renderMessage(m);
    renderWait();
    return;
  }
  if (job.kind !== 'chat' || !cur) return;
  const m = cur.messages.find((x) => x.id === job.message_id);
  if (!m) return;
  if (['done', 'failed', 'cancelled'].includes(job.status)) {
    await openChat(cur.chat.id, { keepScroll: true });
    loadChats();
    return;
  }
  if (job.status === 'running' && m.status === 'queued') { m.status = 'streaming'; m.content = ''; }
  renderMessage(m);
  renderComposer();
}

async function onClick(e) {
  const t = e.target.closest('[data-act], [data-chat], [data-more]');
  if (!t) return;
  if (t.dataset.more) {
    e.stopPropagation();
    const c = chats.find((x) => x.id === t.dataset.more);
    openMenu(t, [
      { label: '改名', onClick: () => rename(c) },
      { label: '删除', danger: true, onClick: () => remove(c) },
    ]);
    return;
  }
  if (t.dataset.chat) { go('write', t.dataset.chat); return; }
  const act = t.dataset.act;
  const msg = cur?.messages.find((m) => m.id === t.dataset.id);
  if (act === 'new') newChat();
  if (act === 'send') send();
  if (act === 'pick') {
    openMenu(t, [...chats.map((c) => ({ label: chatTitle(c), sub: relDay(c.updated_at), on: cur?.chat.id === c.id, onClick: () => go('write', c.id) })),
      { label: '＋ 新会话', onClick: () => { go('write'); newChat(); } },
      ...(cur ? [{ label: '改名', onClick: () => rename(cur.chat) }, { label: '删除这个会话', danger: true, onClick: () => remove(cur.chat) }] : [])], { width: 260 });
  }
  if (act === 'preset') presetMenu(t);
  if (act === 'zh') setChat({ zh_only: !(cur ? cur.chat.zh_only : pending.zh_only) });
  if (act === 'cancel-image') {
    const lr = localRunning();
    if (lr?.kind === 'image') api('DELETE', `/api/jobs/${lr.id}`).catch((er) => toast(er.message, true));
  }
  if (act === 'copy' && msg) {
    try { await navigator.clipboard.writeText(msg.content); toast('已复制'); } catch { toast('浏览器不让复制，选中文字手动复制吧。', true); }
  }
  if (act === 'regen' && msg) {
    try {
      await api('POST', `/api/chats/${cur.chat.id}/messages`, { regenerate: msg.id });
      msg.content = ''; msg.status = 'queued';
      renderMessage(msg); renderComposer();
    } catch (er) { toast(er.message, true); }
  }
  if (act === 'more') send('继续');
  if (act === 'draw' && msg) {
    const index = cur.messages.filter((m) => m.role === 'assistant').findIndex((m) => m.id === msg.id) + 1;
    handoff('draw', { message_id: msg.id, text: msg.content, chat_title: chatTitle(cur.chat), index });
    go('image');
  }
}

function presetMenu(anchor) {
  const preset = cur ? cur.chat.preset : pending.preset;
  const zh = cur ? cur.chat.zh_only : pending.zh_only;
  openMenu(anchor, [
    { header: '这个会话的设定' },
    { label: '小说', on: preset === 'novel', onClick: () => setChat({ preset: 'novel' }) },
    { label: '角色扮演', on: preset === 'roleplay', onClick: () => setChat({ preset: 'roleplay' }) },
    { label: '自定义…', on: preset === 'custom', onClick: editCustom },
    { header: '语言' },
    { label: '只用中文', on: !!zh, onClick: () => setChat({ zh_only: !zh }) },
  ], { width: 220 });
}

async function editCustom() {
  const s = S.settings;
  const start = (cur?.chat.system_prompt || pending.system_prompt) || s.preset_novel || '';
  const v = await promptBox({ title: '自定义设定', text: '这段话会作为这个会话的 system prompt。内容红线总是附加在后面，改不掉。', value: start, multiline: true, okLabel: '保存' });
  if (v === null) return;
  setChat({ preset: 'custom', system_prompt: v });
}

async function setChat(fields) {
  if (!cur) { pending = { ...pending, ...fields }; renderComposer(); return; }
  try {
    cur.chat = (await api('PATCH', `/api/chats/${cur.chat.id}`, fields)).chat;
    renderComposer();
  } catch (e) { toast(e.message, true); }
}

async function rename(c) {
  const v = await promptBox({ title: '改名', value: chatTitle(c), okLabel: '保存', validate: (x) => (x.trim() ? null : '名字不能是空的。') });
  if (v === null) return;
  await api('PATCH', `/api/chats/${c.id}`, { title: v.trim() });
  await loadChats();
  if (cur?.chat.id === c.id) { cur.chat.title = v.trim(); renderSessions(); }
}

async function remove(c) {
  if (!await confirmBox('删除这个会话？', `「${chatTitle(c)}」和里面的所有消息都会删掉。用它画的图会保留。`, '删除', true)) return;
  await api('DELETE', `/api/chats/${c.id}`);
  if (cur?.chat.id === c.id) cur = null;
  await loadChats();
  if (!cur) { if (chats[0]) go('write', chats[0].id); else newChat(); }
}
