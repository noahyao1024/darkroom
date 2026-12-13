// The sign-in page for visitors over the internet (design §14.2 row 7). Before signing in they can
// reach nothing but this page and the login call, so it is self-contained: no app modules.
const root = document.getElementById('root');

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

async function boot() {
  const r = await call('GET', '/api/state');
  if (r.status === 200) return enter();
  if (r.status === 401) return loginForm();
  if (r.status === 403 && r.data.error === 'setup_required') return message('还没有完成首次设置。');
  message('现在打不开，稍后再试。');
}

boot();
