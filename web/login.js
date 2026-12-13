// The sign-in page for visitors over the internet (design §14.2 row 7), and before a password exists,
// the first-run setup with a pairing code (§14.4). Before signing in a visitor can reach nothing but
// this page, the login call and the two setup calls, so it is self-contained: no app modules.
const root = document.getElementById('root');
const KEY = 'darkroom-setup'; // { handle, code, expires_at } for this tab only
const POLL_MS = 3000;

async function call(method, path, body) {
  const opts = { method, credentials: 'same-origin', headers: {} };
  if (method !== 'GET') {
    opts.headers['Content-Type'] = 'application/json';
    opts.headers['X-Darkroom'] = '1';
    opts.body = JSON.stringify(body ?? {});
  }
  let res;
  try { res = await fetch(path, opts); } catch { return { status: 0, data: { message: '连不上暗房服务。' } }; }
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  return { status: res.status, data };
}

const enter = () => location.replace('/');

/** Replace the card. `html` is fixed markup; anything from the server goes in with textContent. */
function card(html, tag = 'div') {
  root.innerHTML = `<${tag} class="dialog"><div class="logo"><i></i></div>${html}</${tag}>`;
  return root.firstElementChild;
}

function message(text) {
  card('<h3>暗房</h3><p></p>').querySelector('p').textContent = text;
}

function loginForm() {
  const form = card(`<h3>暗房</h3><p>输入口令继续。</p>
    <input class="field small" type="password" autocomplete="current-password" placeholder="口令" required>
    <p class="err" hidden></p>
    <button class="btn primary" type="submit" style="justify-content:center">进入</button>
    <p class="note">经 HTTPS 访问。</p>`, 'form');
  const input = form.querySelector('input');
  const err = form.querySelector('.err');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const r = await call('POST', '/api/auth/login', { password: input.value });
    if (r.status === 200) return enter();
    err.textContent = r.data.message || '口令不对。';
    err.hidden = false;
    input.select();
  };
  input.focus();
}

function setupForm() {
  const form = card(`<h3>首次设置</h3><p>给暗房设一个口令，至少 12 位。提交后会显示一个配对码，把它发给管理员确认。</p>
    <input class="field small" type="password" data-p1 autocomplete="new-password" placeholder="口令" required>
    <input class="field small" type="password" data-p2 autocomplete="new-password" placeholder="再输一次" required>
    <p class="err" hidden></p>
    <button class="btn primary" type="submit" style="justify-content:center">提交</button>
    <p class="note">配对码不是口令，别人拿到它也进不来。</p>`, 'form');
  const p1 = form.querySelector('[data-p1]');
  const err = form.querySelector('.err');
  const fail = (text) => { err.textContent = text; err.hidden = false; };
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (p1.value.length < 12) return fail('口令至少 12 位。');
    if (p1.value !== form.querySelector('[data-p2]').value) return fail('两次输入不一样。');
    const r = await call('POST', '/api/setup/request', { password: p1.value });
    if (r.status !== 200) return fail(r.data.message || '没有提交成功。');
    sessionStorage.setItem(KEY, JSON.stringify(r.data));
    waiting(r.data);
  };
  p1.focus();
}

/** Show the code and poll until the server confirms it; the confirmed answer signs this browser in. */
function waiting(req) {
  const el = card(`<h3>等待确认</h3><p>配对码</p>
    <p data-code style="font: 600 30px/1.2 var(--mono); color: var(--text); letter-spacing: 2px"></p>
    <p>把它发给管理员确认 · 30 分钟内有效</p>
    <p class="note" data-state>确认后会自动进入暗房，不用刷新。</p>`);
  el.querySelector('[data-code]').textContent = req.code;
  const state = el.querySelector('[data-state]');
  const again = (text) => {
    sessionStorage.removeItem(KEY);
    const box = card('<h3>首次设置</h3><p></p><button class="btn primary" type="button" style="justify-content:center">重新开始</button>');
    box.querySelector('p').textContent = text;
    box.querySelector('button').onclick = () => boot();
  };
  const poll = async () => {
    const r = await call('POST', '/api/setup/status', { handle: req.handle });
    const s = r.data.status;
    if (r.status === 200 && s === 'confirmed') {
      sessionStorage.removeItem(KEY);
      return enter();
    }
    if (r.status === 200 && s === 'expired') return again('配对码过期了，没有被确认。');
    if (r.status === 200 && s === 'unknown') return again('这个请求已经不在了：可能被管理员关闭，或者别的请求先被确认了。');
    // 401: a password exists and nothing is waiting to be claimed any more. Start over from the top.
    if (r.status === 401) { sessionStorage.removeItem(KEY); return boot(); }
    if (r.status !== 200) state.textContent = r.data.message || '暂时连不上，稍后会再试。';
    setTimeout(poll, r.data.retry_after ? r.data.retry_after * 1000 : POLL_MS);
  };
  setTimeout(poll, POLL_MS);
}

async function boot() {
  // A request made in this tab: keep waiting for it, even if the password was set meanwhile.
  let mine = null;
  try { mine = JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch { /* ignore */ }
  if (mine?.handle) return waiting(mine);
  const r = await call('GET', '/api/state');
  if (r.status === 200) return enter();
  if (r.status === 401) return loginForm();
  if (r.status === 403 && r.data.error === 'setup_required') return r.data.setup_open ? setupForm() : message('还没有完成首次设置。');
  message('现在打不开，稍后再试。');
}

boot();
