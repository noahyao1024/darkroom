# 暗房（Darkroom）

面向 Apple Silicon Mac 的本地优先创作工作台：用本机或 OpenAI 兼容网关的文字模型写作、用本机 `mflux`（Z-Image-Turbo）出图、调云端视频服务（Venice 或 OpenUncensored）把图片生成视频，并在「发布」区排期整理、导出素材与文案。

**零 npm 依赖**：后端完全基于 Node.js 24 内置模块（`node:http`、`node:sqlite`、`node:child_process`、`fetch`、`node:test`），前端为无构建原生 ES Module。

[English](README.md) · [设计规格](docs/design.md) · [MIT 许可证](LICENSE)

![发布区](mock/shots/8-publish.png)

## 特性

- **颜色只表达算力位置**：绿点表示本地（不联网、零费用），琥珀点表示云端（发往你选的视频服务、按次计费，提交前先看到价格）。
- **面向 16 GB 统一内存的排队调度**：本机队列并发为 1，交互式文字任务优先于尚未开始的图片任务；启动 `mflux` 出图前自动卸载 Ollama 已驻留模型，避免统一内存爆满。
- **完整溯源链路**：写作会话 →「画成图」→ 图片 →「让它动起来」→ 视频 →「做成帖子」。所有任务落 SQLite，关闭浏览器或重启服务均可恢复。
- **平台无关的「发布」工作台**：从图库挑选 1–20 个素材拖拽排序、按账号口吻生成配文、在周视图排期，按「下载编号素材 → 复制带 `#ai` 标签文案 → 打开目标发布页 → 标为已发布」四步手动发出，不保存任何第三方平台账号、密码或 Cookie。
- **写进程序的内容红线与隐私保护**：未成年人与真实人物拦截写死在 `server/guard.mjs`（无开关、无外部图片上传入口），出图默认 `--no-exif` 剥离提示词元数据；强制 `scrypt` 口令登录、校验 `Host` / `Origin` / `Sec-Fetch-Site`，日志只记任务元数据，绝不记录提示词、对话正文或 API Key。
- **支持本机 Ollama 与远程 OpenAI `/v1` 兼容网关**：既可直连本机 Ollama（`127.0.0.1:11434`），也可通过 `OPENAI_BASE_URL` + `LLM_API_KEY` 接入远程 OpenAI 兼容网关。

## 环境要求

- **macOS（Apple Silicon）**（缩略图与首帧转换使用系统自带 `sips` / `qlmanage`）。
- **Node.js 24+**（无需 `npm install`）。
- **文字后端**：本机 [Ollama](https://ollama.com/) 或任意 OpenAI `/v1` 兼容接口。
- **图片后端**：[`mflux`](https://github.com/filipstrand/mflux)（`mflux-generate-z-image-turbo`）。
- **视频后端**（可选）：[Venice](https://venice.ai/) API Key，或 [OpenUncensored](https://openuncensored.com/) 的预付额度（见[视频服务](#视频服务)；都不配置时写作、出图、图库和发布排期均可正常使用）。

## 快速启动

```sh
node server/server.mjs
# 浏览器打开 http://127.0.0.1:4310
```

首次打开会要求设置至少 6 位口令（`scrypt` 哈希存储），之后本机与局域网访问均需输入口令。若忘记口令，在宿主机终端运行：

```sh
node scripts/reset-password.mjs
```

### 安装为 macOS 常驻服务（LaunchAgent）

```sh
scripts/install.sh      # 安装并启动 ~/Library/LaunchAgents/app.darkroom.server.plist
scripts/uninstall.sh    # 移除常驻服务（保留数据库、成品与日志）
```

## 环境变量配置

| 变量 | 默认值 | 说明 |
|---|---|---|
| `DARKROOM_PORT` | `4310` | HTTP 监听端口 |
| `DARKROOM_HOME` | `~/Library/Application Support/Darkroom` | SQLite 数据库、`secrets.json`（`0600`）与缩略图目录 |
| `DARKROOM_MEDIA` | `~/Pictures/Darkroom` | 生成的图片与视频目录（`<YYYY-MM>/<id>.png\|.mp4`） |
| `DARKROOM_LOGS` | `~/Library/Logs/Darkroom` | 日志目录（仅记任务 ID、耗时、错误码） |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama 地址（若以 `/v1` 结尾则自动切换为 OpenAI 兼容模式） |
| `OPENAI_BASE_URL` | *(未设置)* | OpenAI `/v1` 兼容网关地址（优先于 `OLLAMA_URL`） |
| `LLM_API_KEY` | *(未设置)* | 访问文字网关时附带的 `Bearer` Token |
| `DARKROOM_TEXT_MODEL` | `rocinante-x:12b` | 默认文字模型（可在设置页切换） |
| `MFLUX_BIN` | `~/.local/share/imagegen/.venv/bin/mflux-generate-z-image-turbo` | `mflux` 可执行文件路径 |
| `MFLUX_MODEL` | `avlp12/CyberRealistic-Z-Image-Turbo-v4-mflux-4bit` | `mflux` `--model` 参数 |
| `MFLUX_BASE_MODEL` | `z-image-turbo` | `mflux` `--base-model` 参数 |
| `DARKROOM_VIDEO_PROVIDER` | `venice` | 新视频交给哪一家云端服务：`venice` 或 `openuncensored`（见[视频服务](#视频服务)） |
| `VENICE_URL` | `https://api.venice.ai/api/v1` | Venice API 地址 |
| `OPENUNCENSORED_URL` | `https://api.openuncensored.com/v1` | OpenUncensored API 地址（`https`，回环地址可以是 `http`） |
| `DARKROOM_ALLOWED_HOSTS` | *(未设置)* | 反向代理模式下允许的域名列表（逗号分隔） |
| `DARKROOM_TRUST_PROXY` | `0` | 设为 `1` 时信任本机 TLS 反向代理的 `X-Forwarded-Proto: https` 并启用 `Secure` Cookie |
| `DARKROOM_PUBLIC_URL` | *(未设置)* | `https://<域名>`：**公网模式**，经同一台机器上的反向代理访问（见下） |
| `DARKROOM_IMAGE_API_URL` | *(未设置)* | 出图用的 OpenAI 兼容 `/v1` 地址：**远程模型模式**（流式 `POST …/images/generations`） |
| `DARKROOM_IMAGE_API_KEY` | 同 `LLM_API_KEY` | 访问出图网关的 `Bearer` Token |
| `DARKROOM_IMAGE_MODEL` | `z-image-turbo` | 网关上的图片模型 id |
| `DARKROOM_ENV_FILE` | *(未设置)* | 给 `scripts/install.sh` 用：一个 `0600` 的配置文件，以 `node --env-file=<path>` 启动 |
| `DARKROOM_AUTH` | *(未设置)* | `cloudflare-access`：改用 **Cloudflare Access** 登录，停用口令（只能和公网模式一起用，见下） |
| `DARKROOM_CF_ACCESS_TEAM_DOMAIN` | *(配合上一项必填)* | `https://<team>.cloudflareaccess.com` |
| `DARKROOM_CF_ACCESS_AUD` | *(配合上一项必填)* | Access 应用的 AUD 标签 |
| `DARKROOM_OWNER_EMAILS` | *(配合上一项必填)* | 能进来的邮箱，逗号分隔，不分大小写 |
| `DARKROOM_CF_ACCESS_SERVICE_TOKEN_IDS` | *(空)* | 允许的 service token Client ID（`common_name`），逗号分隔，给自动化验收用 |

## 视频服务

视频是唯一会离开本机的一步。同一时间只启用一家云端服务，由 `DARKROOM_VIDEO_PROVIDER` 决定：不设就是 Venice，写了不认识的值会拒绝启动。完整规格见[设计 §5.3–5.4](docs/design.md#54-视频openuncensored)。

| | Venice（默认） | OpenUncensored（`DARKROOM_VIDEO_PROVIDER=openuncensored`） |
|---|---|---|
| 能做什么 | 图生视频、文生视频 | 只有图生视频：必须从图库选首帧 |
| 模型 | 目录里 Venice 标了 `uncensored` 的 | 它目录里的 3 个，全部转给上游（今天是 Venice） |
| 谁看得到首帧和提示词 | Venice；`anonymized` 的模型还有模型厂商 | OpenUncensored 和它的上游 |
| 成片在对方那里 | 暗房存盘后立刻删除 | **删不掉**：留 7 天，由对方删除 |
| 价格 | 报价接口 | 目录里的价格表；完成时对方报的实际扣费会替换估算 |
| 收费 | 提交时扣，被拒时退 | 完成时才扣，失败的不收费 |
| key | 在 Venice 账号里新建 | `ou-` 开头，预付额度时只显示一次（不用注册）；能查余额 |
| 成片归谁 | 账号 | **提交它的那个 key**：别的 key 取不回来 |

OpenUncensored 充值时默认会给一个**新** key，要在它的充值页勾选「Add to a key I already have」才是加到原来的 key 上。请加到暗房现在用的这个 key 上，或者等进行中的视频做完再换 key：用旧 key 提交的视频，新 key 取不回来（真遇到了，把旧 key 换回去再点「再查一次」）。

这些差别在页面上都写明了：模型标签是「成片留存 7 天」，按钮上方的外发说明写出两家，成片详情写着对方那一份留到哪天。

**切换**就是改环境变量再重启，不动任何数据。会话、图片、图库、帖子和登录方式都与它无关；两家的 key（`secrets.json`）和默认模型 / 时长 / 清晰度各存各的；每个视频任务记着自己交给了谁，切换时还在做的那一段仍然回原来那一家取，用那一家的 key。切换时还没提交出去的任务哪一家都不发：它以「视频服务换了」结束，没有收费，重新生成一次即可。切换时开着的页面会自己换成新那一家的模型、价格和外发说明；还显示着另一家的页面，服务器不接受它的提交。没在用的那一家如果还存着 key，设置页会单列出来，等没有视频要靠它取回之后可以清除。`ou-` 开头的 key 只会存成、也只会发给 OpenUncensored。

**回滚**到 Venice：去掉 `DARKROOM_VIDEO_PROVIDER`（或设成 `venice`）再重启。如果连代码也要退回到不支持 OpenUncensored 的版本，先等它的视频都做完：旧代码会拿这些任务去问 Venice，取不回来。

OpenUncensored 适配器验证到哪一步：模型目录和错误格式对着真服务核对过；提交、查询、列表、下载需要付费额度，只对着 `test/fakes/` 里的假服务跑过。

## 公网部署（公网模式、远程模型、worker）

暗房可以放在一台常开的机器上从公网经 HTTPS 打开，文字和图片仍由另一台机器（「模型机」）的本地模型生成。各部分都要显式打开，下面的变量都不设时行为不变。完整规格见[设计 §14](docs/design.md#14-公网模式远程模型worker-和配对码)。

```text
浏览器 ─HTTPS─▶ 反向代理 ─▶ 暗房（公网模式，127.0.0.1:4310）─▶ OpenAI 兼容网关 ─▶ 模型机上的 worker（127.0.0.1:4311）─▶ Ollama / mflux
```

- **公网模式**（`DARKROOM_PUBLIC_URL=https://darkroom.example.com`）没有任何开关：只监听 `127.0.0.1`，只信任同一台机器上代理的转发头（其他一律 `421`）；没设口令时远程请求一律 `403`；口令至少 12 位；失败按地址锁定（5 次锁 1 分钟，翻倍到 1 小时），全站 20 次失败冻结远程口令校验 15 分钟，被锁时不跑 scrypt；会话 cookie 是 `__Host-darkroom_session`（`Secure; HttpOnly; SameSite=Strict`，7 天）；改口令和视频服务的 key 要再输当前口令；没登录只能看到登录页，其他路径都是同一个 `401`；每个响应都带 `X-Robots-Tag: noindex` 和 `Cache-Control: private, no-store`。
- **远程模型模式**（`DARKROOM_IMAGE_API_URL`，文字仍走 `OPENAI_BASE_URL`）：出图以 `stream: true` 请求网关，进度、取消和错误（模型机不在线、正忙、连不上网关）都和本机一样显示；状态胶囊显示「模型机 在线/离线」。
- **worker**（模型机上）：`scripts/install-worker.sh` 把 `server/worker.mjs` 装成 LaunchAgent `app.darkroom.worker`，监听 `127.0.0.1:4311`。它合并 Ollama 的 `/v1/models` 和图片模型，文字请求原样转给 Ollama；出图先卸载 Ollama 再跑 mflux、流式回传进度，并对所有调用方执行内容红线。一把 FIFO 锁保证文字和图片不同时占内存；取消的出图先停掉进程（`SIGTERM`，再 `SIGKILL`）才释放锁。

步骤（示例名：`darkroom.example.com`、`model-mac`）：

1. 模型机：`scripts/install-worker.sh`，把网关在这台机器上的转发端点指向 `http://127.0.0.1:4311`，并发 1。
2. 服务器：在网关上给暗房开一个只能用文字和图片模型的 token，写一个私有配置文件（`chmod 600`）：

   ```sh
   DARKROOM_PUBLIC_URL=https://darkroom.example.com
   OPENAI_BASE_URL=http://127.0.0.1:<网关端口>/v1
   LLM_API_KEY=<暗房的 token>
   DARKROOM_IMAGE_API_URL=http://127.0.0.1:<网关端口>/v1
   ```

   然后 `DARKROOM_ENV_FILE=<path> scripts/install.sh`。
3. 反向代理：例如 Caddy，写法见[英文 README](README.md#public-deployment-public-mode-remote-models-worker)；用访客地址覆盖 `X-Forwarded-For`，设 `X-Forwarded-Proto https`，删 `Server` 和 `Via`。
4. 第一次设口令，口令不经过任何人：运行 `node --env-file=<path> scripts/setup.mjs open`；主人打开网址设口令，页面给出一个 6 位配对码（不是凭据），交给管理服务器的人运行 `scripts/setup.mjs confirm <配对码>`，主人的页面随即自动进入。`setup.mjs status` 列出待确认的请求，`close` 关闭窗口。

### Cloudflare Access 登录（可选）

设了 `DARKROOM_AUTH=cloudflare-access`，登录交给 Cloudflare Access（例如只开 Google、只放行主人的邮箱），暗房在源站逐个请求校验 Access 的 token，口令体系整个停用。完整规格见[设计 §14.8](docs/design.md#148-cloudflare-access-登录模式)。

- **每个请求**都要带有效的 `Cf-Access-Jwt-Assertion` 头，服务器本机的请求也一样；不认 `CF_Authorization` cookie。只接受 `RS256`，按 `kid` 在团队 JWKS 里找公钥（有缓存；不认识的 `kid` 每分钟最多重新拉一次，超时 5 秒；拉不到又没有缓存返回 `503`）。`iss` 等于团队域名，`aud` 包含 AUD，`exp`/`nbf`/`iat` 允许 60 秒偏差，`type` 是 `app`，`email` 在 `DARKROOM_OWNER_EMAILS` 里（或 service token 的 `common_name` 在白名单里）。不通过一律同一个 `403`，日志只记原因码，不记 token。
- **停用**：口令登录、`/api/auth/login`、首次设置配对（接口和 `scripts/setup.mjs`）、`PUT /api/settings/password` 和闲置锁定，接口返回 `404`，界面上隐藏。「锁定」换成「退出」，指向 `/cdn-cgi/access/logout`。
- **改视频服务的 key** 要求 token 在 10 分钟内签发，否则 `403 reauth_required`，设置页会说明原因并给「重新用 Google 验证」按钮；service token 永远不能改 key。只偷到 Access cookie 的人换不掉 key。
- 公网模式的其他底线照旧。

在 Cloudflare Zero Trust 里给 `darkroom.example.com` 建一个 self-hosted 应用，登录方式只开 Google，Allow 策略只放行主人的邮箱（要自动化验收再加 Service Auth 策略和一个 service token）。然后在配置文件里加上下面几行，重启：

```sh
DARKROOM_AUTH=cloudflare-access
DARKROOM_CF_ACCESS_TEAM_DOMAIN=https://<team>.cloudflareaccess.com
DARKROOM_CF_ACCESS_AUD=<应用的 AUD 标签>
DARKROOM_OWNER_EMAILS=owner@example.com
```

缺任何一项都拒绝启动。去掉这几行再重启，就回到口令模式。

回滚到单机：服务器上 `scripts/uninstall.sh`，模型机上 `scripts/uninstall-worker.sh`，把网关改回指向 Ollama，再在模型机上 `scripts/install.sh`。

## 开发与测试

全部自动化测试均基于内置假服务（`test/fakes/`）离线运行，不联网、不加载真模型、不触碰真实数据目录：

```sh
npm test
```

也就是 `node --test --test-force-exit`：每个测试文件在它的测试跑完后就结束，所以有测试失败时会直接报出来，而不是因为那条测试起的服务没关而一直等着。

## 许可证

[MIT](LICENSE)
