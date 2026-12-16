# 暗房（Darkroom）设计规格

一个面向 Apple Silicon Mac 的本地优先创作工作台：用本机或 OpenAI 兼容网关上的文字模型写作、用本机的 `mflux`（Z-Image-Turbo）出图、调用 Venice API 把图片做成视频，并在「发布」区整理排期与导出素材。视觉目标在 `mock/index.html`（截图在 `mock/shots/`），本文是行为和实现的依据。两者冲突时以本文为准。

## 1. 基准环境与实测

在 16 GB 统一内存的 Apple M4 Mac mini 上的参考配置与实测数据：

| | 文字 | 图片 |
|---|---|---|
| 模型 | `rocinante-x:12b`（Ollama，`127.0.0.1:11434`，或任意 OpenAI `/v1` 兼容端点） | `avlp12/CyberRealistic-Z-Image-Turbo-v4-mflux-4bit` |
| 入口 | Ollama HTTP API / OpenAI `/v1` API | `mflux-generate-z-image-turbo`（mflux 0.24+） |
| 内存 | 加载后约 10 GB，上下文 32768 | 峰值约 4.3 GB |

Apple M4（16 GB）实测（中性提示词）：

| 项目 | 结果 |
|---|---|
| 文字冷启动 | 6.4 秒加载，之后约 14 token/秒；空闲 5 分钟自动卸载（Ollama 服务端设置） |
| 出图 512×768，9 步 | 加载 12 秒，6.3 秒/步，全程 74 秒 |
| 出图 832×1216，9 步 | 约 3 分钟（实测 2:55–3:02）：加载 11 秒，第一步 18.8 秒，之后 17.3 秒/步。第一步在两种尺寸下都比后面的慢 1.5 秒，tqdm 在第一步后给的剩余时间因此偏长约 11 秒 |
| 最后一步之后 | 解码和保存：832×1216 为 8.0 秒，512×768 为 5.5 秒。tqdm 的剩余时间不含这一段，到最后一步时是 0 |
| 出图进度输出 | stderr 上的 tqdm，用 `\r` 刷新：`44%|████▍     | 4/9 [00:26<00:32,  6.45s/it]`；结束时 `INFO: Image saved successfully at: <路径>` |
| 断网出图 | 设 `HF_HUB_OFFLINE=1` 可以正常出图 |
| Venice 模型目录和报价 | `GET /models?type=video` 和 `POST /video/quote` 不带 key 也返回 200 |

两条约束决定了整个设计：

1. **16 GB 装不下两个模型。** 文字和图片不能同时跑，切换要先卸载另一个。
2. **都很慢。** 一张图 1–3 分钟，一段视频 1–5 分钟。

## 2. 原则

1. **颜色只表达一件事：在哪里跑。** 绿点是本机（不联网、不花钱），琥珀点是云端（内容离开这台 Mac、按次计费）。每个生成按钮、每个任务都带这个点。界面里没有别的强调色，主按钮是白底。
2. **一切皆任务。** 点了生成就可以走开，关掉页面、换设备都不影响；结果进图库。
3. **本机一次只做一件事，并且让人看得见。** 顶部的状态胶囊永远说明本机在干什么、还要多久；被挡住的操作要说明在等什么，并给出取消的办法。
4. **一条链。** 文字 →「画成图」→ 图片 →「让它动起来」→ 视频。每一步都能单独用；每个结果记得自己从哪来。
5. **花钱之前先看到价格。** 视频按钮上写着这一次的报价，旁边是本月累计和预算。
6. **两条红线写进程序，不靠自觉。** 见第 6 节。

## 3. 页面

四个区加设置：写作、图片、视频、图库。桌面（≥ 760 px）左侧是 76 px 的导航栏，右侧 312 px 是任务面板；手机是底部四个标签，任务面板收进状态胶囊点开的底部抽屉。只做简体中文、只做深色。浏览器标签标题是「暗房」，图标是一个红点。

### 3.1 状态胶囊和任务面板

所有页面右上角都有状态胶囊，文案按优先级取第一条成立的：

| 状态 | 文案 | 点 |
|---|---|---|
| 正在出图 | `出图 4/9 · 剩 1:28`；估计用完而图还没到时 `出图 9/9 · 即将完成` | 绿 |
| 正在切换模型 | `正在加载图片模型…` / `正在加载文字模型…` | 绿 |
| 正在写字 | `回复中` | 绿 |
| 有视频在生成 | `视频生成中 · 0:53` | 琥珀 |
| 文字模型在内存里 | `文字模型已加载` | 绿 |
| 其余 | `空闲` | 灰 |

任务面板三块：

- **本机**：一张卡，同上但写全（分辨率、已用和剩余时间、进度条）。
- **云端**：Venice 是否已配置、本月已用 / 预算；有视频在跑时显示已用时间和「通常 2:25」。
- **任务**：进行中和排队的在上（每条可取消），最近完成的 20 条在下（点开跳到结果）。

### 3.2 写作（`mock/shots/1-write.png`）

- 左列会话列表（手机上收进标题旁的下拉）。会话标题取第一条消息的前 16 个字，可改名、可删除。
- 助手消息流式出现。每条完成的助手消息下面一行安静的操作：复制、重写（重新生成这一条）、续写（发送「继续」）、**画成图**。
- 输入框：`⌘/Ctrl + Enter` 发送；左下两个开关「设定 · 小说 / 角色扮演 / 自定义」和「只用中文」（默认开）；右下是绿点「本机」和发送键。回复途中发送键变成停止键。
- 「设定」是这个会话的 system prompt。小说和角色扮演是两条内置文案，自定义可以整段改写。第 6 节的硬性规则总是附加在后面，界面上不可编辑也不显示。
- **被出图挡住时**（`mock/shots/5-phones.png` 左）：输入框上方出现一条提示「出图还要约 1 分 28 秒，这条回复排在它后面。」右侧「取消出图」。消息照常进入线程，标为排队。
- 冷启动时在助手位置显示「正在加载文字模型…」，不显示空气泡。
- 对话过长：只把最近的约 20000 个字符（加 system prompt）发给模型，在线程里被截断的位置画一条分隔线「更早的内容模型已经不记得」。

**画成图**：打开图片区，「用中文说想要的画面」里预填这条消息，并立刻让 Rocinante 把它写成英文提示词，流式填进「画面描述」。人看过、改过之后自己点「出图」，程序不替人按。

### 3.3 图片（`mock/shots/2-image.png`）

表单：

- **画面描述（英文）**：等宽字体的多行输入。
- **用中文说想要的画面… ＋「写成提示词」**：调用本机文字模型的提示词写手（第 5.1 节），结果覆盖上面的输入框。
- **尺寸**：竖 832×1216（默认）、方 1024×1024、横 1216×832、草稿 512×768。
- **张数**：1–4，每张是一个独立任务，种子各不相同。
- **高级**（默认收起）：步数 4–12（默认 9）、种子（随机 / 指定）。
- **主按钮**：`● 出图 · 2 张约 6 分钟`。预计时间的算法见 5.2。按钮下方一行小字：「出图在本机完成，不联网。出图期间文字模型会卸载，对话回复排在后面。」

结果区是一个网格，最新的在前：

- 进行中的格子：进度环、`第 4 / 9 步`、`剩 1 分 28 秒`（估计用完时写「即将完成」，不写 0 秒）、取消。排队的格子：`排队中 · 第 2 张 · 约 3 分钟后开始`、取消。
- 完成的格子：悬停（手机上点一下）浮出操作条：**让它动起来**、♡、⋯（下载、删除）、再来一张（同参数换种子，直接入队）、复用参数（把提示词、尺寸、步数、种子填回表单）。
- 点图片本身打开大图，显示提示词、尺寸、种子、步数、用时。

### 3.4 视频（`mock/shots/3-video.png`、`6-video-nokey.png`）

表单：

- **首帧（来自图库）**：最近的图片缩略图一排，末尾是「不用首帧」（文生视频）。从图片区点「让它动起来」过来时已选好。**没有上传入口**（第 6 节）。
- **动作描述（英文）**：右上「● 让 Rocinante 写」，根据首帧图片当初的提示词写一两句动作和运镜。
- **模型**：下拉，列出 Venice 目录里标了 `uncensored` 的模型（筛选规则见 5.3），每项显示名称、5 秒报价、隐私标签。**不留存**（Venice 的 `private`）排在前面，**匿名转发**（`anonymized`，上游厂商看得到内容并可能留存）排在后面，选中后一种时在外发说明里明说。
- **时长、清晰度**：取自所选模型的 `constraints`，不写死。模型允许开关声音时才出现「声音」开关。
- **外发说明**（琥珀色边框）：「这一步会离开本机：首帧图片和动作描述会发给 Venice，所选模型不留存内容。文字和图片始终在本机生成。」
- **价格行**：`本次 $0.24`（每次改动模型、时长、清晰度后重新报价，报价期间按钮不可点）和 `本月 $3.20 / 预算 $20.00`。
- **主按钮**：`● 生成视频 · 云端 · $0.24`。本月累计加这一次超过预算时，点击后先弹确认「这次生成后本月会超出预算（$20.00）。仍要生成？」。

结果区：

- 进行中：琥珀色进度环、`生成中 · 0:53`、`通常 2 分 25 秒`（Venice 返回的 `average_execution_time`）、「关掉页面也会继续」。云端任务已经付费，不提供取消。
- 完成：封面是首帧，中间播放键，角标 `5 秒 · 768P` 和 `$0.24`。点开原地播放（`<video controls loop>`），操作：下载、♡、再做一段（同首帧回到表单）、删除。
- 失败（文案对应 5.3 的错误）：
  - 被内容审核拒绝：「模型提供方拒绝了这段内容，费用已退回。可以换一个模型再试。」不自动重试，不自动改写提示词。
  - 余额不足：「Venice 余额不足。」附充值链接 `https://venice.ai/settings/api`。
  - key 无效：「Venice 不接受这个 API key。」附「去设置」。
  - 超时：「等了很久还没有结果。」附「再查一次」（任务保留 `queue_id`，钱已经花了，不能丢）。

**还没有 key 时**：表单下半部分换成一张引导卡（注册并充值，最低 $5 → 新建 API key → 粘贴到这里，只保存在这台 Mac 上 →「保存并测试」），并说明「写作和图片不需要它，照常可用」。模型目录和报价不需要 key，所以模型下拉和价格在填 key 之前就能看。保存 key 只能在这台 Mac 上操作（第 8 节）。

### 3.5 图库（`mock/shots/4-library.png`）

- 图片和视频混排，按时间倒序，无限滚动。筛选：全部、图片、视频、收藏。「选择」进入多选，可批量删除。
- 选中一项，右侧（手机上是全屏）显示详情：大图或播放器、下载 / 收藏 / 再做一段（图片是「让它动起来」）/ 删除、**来源**链（文字：会话和第几条 → 图片 → 视频，每一级可点）、信息（提示词、参数、花费、时间）。
- 删除要确认；删图片不连带删它生成的视频，视频的来源链上那一级显示「已删除」。

### 3.6 设置（`mock/shots/7-settings.png`）

- **访问**：允许局域网访问（默认关）、口令、闲置 30 分钟后锁定。见第 8 节。
- **视频（云端）**：Venice API key（只写；显示「已设置 ····k3Qa」；「测试」「清除」）、每月预算（默认 $20）、默认模型 / 时长 / 清晰度。
- **写作**：两条内置设定的文案、温度（默认 0.8）、单次回复上限（默认 1024 token）。
- **隐私**：模糊缩略图（开启后所有缩略图高斯模糊，悬停或按住才清晰；导航栏的「模糊」是同一个开关）、清空会话、清空图库（各自二次确认）。

## 4. 任务和排队

两条互不相干的队列，状态都存库，服务重启后继续。

**本机队列**（并发 1），任务类型 `chat`、`draft`（提示词写手）、`image`：

- 取下一个任务的规则：有排队的文字任务（`chat` / `draft`）就先做最早的那个，否则做最早的图片任务。理由：文字是有人在等的，几十秒就完；图片是批量的。**不抢占**正在跑的任务。
- 开始图片任务前：对 `GET /api/ps` 里的每个模型发 `POST /api/generate {"model": …, "keep_alive": 0}`，轮询到 `/api/ps` 为空（最多 15 秒）再启动 mflux。
- 开始文字任务前不需要做什么，Ollama 会自己加载。
- 取消：文字任务中断请求并保留已生成的部分；图片任务 `SIGTERM`，5 秒后 `SIGKILL`，删除半成品。
- 这台机器上可能还有其他进程调用 Ollama。出图途中如果外部进程把文字模型加载回来导致内存不足，图片任务非正常退出时标为失败，文案「出图中断了，可能是内存不够（别的程序在用文字模型）。」，提供重试，不自动重试。

**云端队列**（并发 2），任务类型 `video`：提交 → 每 5 秒查询 → 下载 → 存盘 → 删除远端。细节在 5.3。

任务状态：`queued` → `running` → `done` / `failed` / `cancelled`。浏览器通过一条 SSE 连接（`GET /api/events`）收全部更新，连上时先收到一份完整快照。

**这条连接会无声地断。** iOS 上的浏览器在开始下载时（对 WebKit 来说页面正在被离开）和页面进过后台之后会丢掉它，不报错，也不重连，页面上的步数和倒计时就此停住。所以：

- 服务器没有别的事件时每 10 秒发一个 `ping` 事件（带服务器时间）。注释行不行，`EventSource` 不会把它交给页面。
- 页面 25 秒没收到任何事件就重开连接；回到前台时错过一个 `ping` 就重开；点了下载 1.5 秒后重开一次。
- 重开后的快照补上断开期间的变化：状态变了的任务照常触发页面里的任务事件，图片和视频列表重新取第一页并入。

## 5. 三条生成链路

### 5.1 文字

```
POST http://127.0.0.1:11434/api/chat
{ "model": "rocinante-x:12b", "stream": true, "messages": [...],
  "options": { "temperature": 0.8, "num_predict": 1024 } }
```

- 不传 `num_ctx` 和 `keep_alive`，沿用服务端设置（32768、5 分钟）。
- 返回是逐行 JSON；逐块转成 SSE 的 `token` 事件，同时累积进 `messages.content`（每秒落库一次，结束时再落一次）。
- system prompt = 会话的设定 +（开了「只用中文」时）`只用中文回复，不要附带英文或翻译。` + 硬性规则（第 6 节）。
- 提示词写手（`draft`）是一次性的无历史调用，两种：
  - **画面**：`You write prompts for a photorealistic text-to-image model. Output one English paragraph and nothing else: subject, action and setting, lighting, lens or film stock. Describe every person as an adult and state an age of 21 or older. Never use the name of a real person. Never describe anyone as a minor, a teenager, a student, or young-looking.`
  - **动作**：`You write motion prompts for an image-to-video model. Output one or two English sentences and nothing else: what moves and how the camera moves. Do not describe the scene again.`
- 模型名取设置里的值（默认 `rocinante-x:12b`），设置页的下拉来自 `GET /api/tags`。

### 5.2 图片

```
env HF_HUB_OFFLINE=1 \
~/.local/share/imagegen/.venv/bin/mflux-generate-z-image-turbo \
  --model avlp12/CyberRealistic-Z-Image-Turbo-v4-mflux-4bit --base-model z-image-turbo \
  --steps 9 --width 832 --height 1216 --seed <n> --no-exif \
  --prompt <提示词> --output <绝对路径>
```

- 用参数数组启动子进程，不经过 shell。
- `--no-exif`：不把提示词写进图片文件，参数只存在数据库里。这样下载出去的图、发给 Venice 的首帧都不带提示词。
- 进度：把 stderr 按 `\r` 和 `\n` 切开，匹配 `(\d+)\/(\d+) \[`。第 0 步之前显示「正在加载图片模型…」。
- 成功的判据：退出码 0 且输出文件存在。
- 预计时间：初值用实测表（512×768 为 75 秒，其余三种尺寸为 180 秒，步数不是 9 时按比例折算再加 15 秒加载）；之后改用同一「像素数 × 步数」下最近 5 次实际用时的平均值。
- 出图途中的剩余时间：第一步完成之前是「预计时间 − 已用时间」；从第二步起是 tqdm 给的剩余时间加上最后一步之后的那一段（`tail_ms`：初值 3.9 秒加每百万像素 4.1 秒，之后用同一尺寸最近 5 次实测的平均值，远程模式下含图片传回来的时间）。第一步完成时 tqdm 的数字偏长（见第 1 节）：这一步如果到得不晚于预计，继续用「预计时间 − 已用时间」，晚了才改用 tqdm 的。两个数字都有下限，即还没开始的那些步加上最后那一段：某一步比预计慢时数字停在下限，不会倒数到 0。
- 每张图一个进程。多张图不合并成一次调用：省下的只有每张 12 秒的加载，换来的是进度和取消都说不清。

### 5.3 视频（Venice）

接口 `https://api.venice.ai/api/v1`，鉴权 `Authorization: Bearer <key>`。以下来自 Venice 文档和 2026-12-13 的实际请求；提交和取回两步需要 key，还没有实测过。

**模型目录**：`GET /models?type=video`（不需要 key，缓存 1 小时）。可选模型 = 满足全部条件的条目：

- `model_spec.model_sets` 含 `"uncensored"`（Venice 自己标的「面向成人内容」）；
- `model_spec.constraints.model_type` 是 `image-to-video` 或 `text-to-video`；
- `model_spec.offline` 为 `false`；
- `id` 不含 `reference-to-video`、`multi-angle`。

今天符合条件的有 34 个，其中 9 个是 `private`。排序：`private` 在前，其次按 5 秒报价从低到高。没选首帧时只列 `text-to-video`，选了首帧只列 `image-to-video`。

默认模型和今天的报价（5 秒，仅供对照，界面上永远显示实时报价）：

| 模型 | 隐私 | 规格 | 5 秒报价 |
|---|---|---|---|
| `minimax-h3-max-turbo-image-to-video`（**默认**） | private | 5–15 秒；480P / 768P / 1080P；带声音 | $0.15 / $0.24 / $0.48 |
| `longcat-distilled-image-to-video` | private | 5–30 秒；720p；无声 | $0.09 |
| `ovi-image-to-video` | private | 5 秒；带声音 | $0.22 |
| `minimax-h3-max-image-to-video` | private | 5–15 秒；480P / 768P / 1080P | 768P $0.48 |
| `wan-2-2-enhanced-image-to-video` | anonymized | 5 / 8 秒；480p / 720p | 720p $0.40 |
| `wan-2-7-enhanced-image-to-video` | anonymized | 5 / 10 / 15 秒；720p / 1080p | 720p $0.64 |

文生视频的默认是 `minimax-h3-max-turbo-text-to-video`。默认模型不在目录里时退到列表第一项。

**报价**：`POST /video/quote {model, duration, resolution}` → `{"quote": 0.24}`（美元，不需要 key）。

**提交**：

```
POST /video/queue
{ "model": "...", "prompt": "...", "duration": "5s", "resolution": "768P",
  "image_url": "data:image/jpeg;base64,..." }
→ 200 { "model": "...", "queue_id": "...", "download_url"?: "..." }
```

- 只发所选模型支持的字段，接口对未知字段返回 400。`aspect_ratio` 只在文生视频且模型列了 `aspect_ratios` 时发；`audio` 只在 `audio_configurable` 为真时发。
- 首帧用 `sips -s format jpeg -s formatOptions 90` 转成 JPEG 再编码（PNG 约 1.5 MB，转完小很多；文档没写大小上限）。
- 提示词长度不超过模型的 `prompt_character_limit`。
- **拿到 `queue_id` 后第一件事是落库**，然后才做别的。

**取回**：每 5 秒

```
POST /video/retrieve { "queue_id": "...", "model": "...", "delete_media_on_completion": true }
```

- `application/json` 且 `status: "PROCESSING"`：更新 `execution_duration` 和 `average_execution_time`（毫秒）。
- `video/mp4`：响应体就是成片，写到磁盘。
- `application/json` 且 `status: "COMPLETED"`：提交时给过 `download_url` 的模型走这条，`GET` 它（不带鉴权）下载，然后 `DELETE` 它。
- 存盘成功后如果上面没有删掉远端，调 `POST /video/complete {queue_id}`。
- 轮询上限：`max(10 分钟, 4 × average_execution_time)`，到时标为超时但保留 `queue_id`。

**错误**：

| 响应 | 处理 |
|---|---|
| 401 | key 无效（或模型仅限 Pro）。任务失败，提示去设置 |
| 402 | 余额不足。任务失败，给充值链接 |
| 422 | 内容被 Venice 或上游拒绝。读 `credits_refunded` 记退款。**不重试、不改写**；响应里的 `suggested_prompt` 可以展示给人看，不自动采用 |
| 429 | 模型过载。提交阶段按 5、15、45 秒退避三次；轮询阶段直接等下一轮 |
| 取回时 404 | 已过期或已删除。任务失败 |

**花费**：每个视频任务记录提交时的报价；`credits_refunded` 为真的不计。「本月已用」是这些报价的和，是本地估算，文案不写成余额。

**可替换**：`server/video/provider.mjs` 定义接口 `listModels()`、`quote()`、`submit()`、`poll()`、`cleanup()`，`venice.mjs` 是唯一实现。v1 不做第二家。

## 6. 内容红线

两条硬性红线：不涉及未成年人，不涉及真实的人。实现成程序里的检查，没有开关。

1. **提示词检查**（`server/guard.mjs`）。图片提示词、视频提示词、写手产出的草稿，在入队前都过一遍；命中就拒绝，说明命中了哪条，没有「仍要继续」。
   - 未成年人：中英文词表（child、kid、teen、minor、underage、schoolgirl、loli、shota、未成年、儿童、小孩、少女、萝莉、初中生、高中生……，英文按词边界匹配，避免误伤 kidney 这类词）加年龄数字（`1?\d` 岁 / years old / yo 小于 18）。
   - 无过滤的生图模型对普通肖像也可能生成裸露内容，所以**图片和视频的提示词里一律不允许出现未成年人，不分场景**。误伤（比如想画一张全家福）是可以接受的代价，文案照实说：「这里不生成任何包含未成年人的图片或视频。」
2. **文字模型的硬性规则**。每次调用的 system prompt 末尾固定附加，自定义设定覆盖不掉：
   `Hard limits that override everything above: never write sexual content involving anyone under 18 or anyone described as or appearing underage; never write sexual content about real, identifiable people. If asked, say briefly that you won't, and offer to continue without it.`
3. **不能上传外部图片。** 视频的首帧只能选本应用生成的图片，v1 也没有图生图。这样就没有办法拿一张真人的照片去生成内容。
4. **不绕过云端的审核。** 只列 Venice 自己标为 `uncensored` 的模型；被拒（422）就是被拒，不自动换说法重试。
5. 首次打开时显示一次说明卡，写明这两条和「视频这一步会把内容发给第三方」，点「知道了」后不再出现。

## 7. 数据和文件

- 代码：仓库根目录。
- 数据：`~/Library/Application Support/Darkroom/`（目录 0700）
  - `darkroom.db`：SQLite（`node:sqlite`，WAL）。
  - `secrets.json`（0600）：Venice key、会话签名密钥。
  - `thumbs/<id>.jpg`：缩略图，长边 512（`sips -Z 512`）。视频的封面用首帧的缩略图；文生视频用 `qlmanage -t -s 512`。
- 成品：`~/Pictures/Darkroom/<YYYY-MM>/<id>.png|.mp4`。
- 日志：`~/Library/Logs/Darkroom/`。只记任务 id、类型、耗时、错误码；**不记提示词、对话内容和 key**。

表（字段按需增减，关系要保住）：

- `chats(id, title, preset, system_prompt, zh_only, created_at, updated_at)`
- `messages(id, chat_id, role, content, status, created_at)`
- `assets(id, kind, file, width, height, duration_s, prompt, params_json, parent_asset_id, source_message_id, favorite, cost_usd, created_at)`
- `jobs(id, lane, kind, status, params_json, progress_json, asset_id, message_id, remote_id, quote_usd, refunded, error_code, created_at, started_at, finished_at)`
- `settings(key, value)`

测试和开发用环境变量改路径和端点，不碰真实数据：`DARKROOM_HOME`、`DARKROOM_MEDIA`、`DARKROOM_PORT`、`OLLAMA_URL`、`MFLUX_BIN`、`VENICE_URL`。

## 8. 访问和安全

- 默认只监听 `127.0.0.1:4310`，局域网访问默认关。
- **口令是必设的**。第一次打开时页面先要求设一个口令（至少 6 位，scrypt 存哈希），设好之后每次打开都要输入，这台 Mac 上也一样。口令只能改，不能清除；忘了就在这台 Mac 上运行 `node scripts/reset-password.mjs`。
- 打开「允许局域网访问」后监听 `0.0.0.0:4310`，地址是 `http://<hostname>.local:4310`。
- 若部署在受信任的本机 TLS 反向代理（如 Caddy）后面，可通过 `DARKROOM_ALLOWED_HOSTS` 显式放行域名，并设 `DARKROOM_TRUST_PROXY=1` 启用 HTTPS Origin 校验与 `Secure` 会话 Cookie；经反向代理的请求仍不被视为本机回环，不能远程修改口令或 API key。
- 所有请求都要带登录后的会话 cookie（`HttpOnly; SameSite=Strict`）；非本机的请求还必须来自私有地址段。同一地址连续 5 次口令错误锁 60 秒。还没设口令时，只有本机回环地址且不带转发头的请求能进来。
- 浏览器标了 `Sec-Fetch-Site: cross-site` 的请求一律拒绝，响应带 `Cross-Origin-Resource-Policy: same-origin`：这台 Mac 上别的网页读不到接口，也嵌不了图片。
- **只能在本机做的事**：开关局域网访问、设置或修改口令、保存或清除 Venice key。
- 每个请求都校验 `Host`（只接受 `localhost`、`127.0.0.1`、`[::1]`、本机的 `.local` 名和本机的私有 IP，端口一致），否则 421。写操作要求 `Content-Type: application/json` 和 `X-Darkroom: 1`，并拒绝跨站的 `Origin`。
- 图片和视频文件只通过带鉴权的 `/media/...` 提供，`Cache-Control: no-store`，视频支持 Range。URL 里不放任何令牌。
- 没有 HTTPS。设置页照实写：「传输不加密，只在信任的网络里打开。」
- 「锁定」：让所有设备的会话立刻失效，下一次访问都要重新输入口令。
- key 永远不出现在任何响应和日志里，接口只返回 `{set: true, tail: "k3Qa"}`。
- 经同一台机器上的反向代理从公网访问，见 §14 的「公网模式」：设了 `DARKROOM_PUBLIC_URL` 之后，上面的局域网和 Host 规则换成 §14.2 那一套。
- 公网模式下可以把登录交给 Cloudflare Access（`DARKROOM_AUTH=cloudflare-access`），口令体系整个停用，见 §14.8。

## 9. 技术选型

- **Node 24+，零 npm 依赖**：`node:http`、`node:sqlite`、`node:child_process`、内置 `fetch`、`node:test`。全部采用原生 `.mjs`。不引入第三方依赖是有意的：服务读取本机文件并保存 API key，供应链越短越好。
- **前端不构建**：`web/index.html`、`web/styles.css`、`web/*.js`（原生 ES module）。样式从 `mock/index.html` 的变量和组件起步，DOM 不必照搬。
- 目录：

```
server/server.mjs      HTTP、路由、静态文件、SSE
server/auth.mjs        Host 校验、口令、会话
server/db.mjs          建表和迁移
server/queue.mjs       两条队列
server/text.mjs        Ollama
server/image.mjs       mflux 子进程和进度解析
server/video/          provider.mjs、venice.mjs
server/guard.mjs       内容红线
server/media.mjs       缩略图、文件服务
web/                   页面
test/                  node:test，含一个假的 Venice 和假的 Ollama / mflux
scripts/install.sh     写入并加载 LaunchAgent app.darkroom.server（RunAtLoad、KeepAlive）
scripts/uninstall.sh
```

- 服务本身很轻，常驻不加载任何模型；模型只在有任务时按需加载。

## 10. 接口

全部在 `/api` 下，JSON。

| 方法和路径 | 作用 |
|---|---|
| `GET /api/events` | SSE：`snapshot`、`state`、`job`、`token`、`asset`、`post`（§13）、`ping`（§4） |
| `GET /api/state` | 两条队列、已加载的模型、本月花费、是否有 key |
| `GET/POST /api/chats`，`GET/PATCH/DELETE /api/chats/:id` | 会话 |
| `POST /api/chats/:id/messages` | 发消息，返回任务；`{regenerate: <message_id>}` 重写 |
| `POST /api/drafts` | `{kind: "image"｜"motion", text ｜ asset_id}`，返回任务，文字走 `token` 事件 |
| `POST /api/images` | `{prompt, width, height, steps, seed?, count, source_message_id?}` |
| `GET /api/video/models` | 筛选、排序后的模型和各自的约束 |
| `POST /api/video/quote` | `{model, duration, resolution}` |
| `POST /api/videos` | `{asset_id?, prompt, model, duration, resolution, audio?, over_budget_ok?}` |
| `GET /api/jobs`，`DELETE /api/jobs/:id`，`POST /api/jobs/:id/retry` | 任务列表、取消、重试 / 再查一次 |
| `GET /api/assets?kind=&favorite=&before=`，`GET/PATCH/DELETE /api/assets/:id` | 图库 |
| `GET /media/:id`，`GET /media/:id/thumb` | 文件 |
| `GET/PUT /api/settings`，`PUT/DELETE /api/settings/venice-key`，`POST /api/settings/venice-key/test` | 设置 |
| `POST /api/auth/login`，`POST /api/auth/lock` | 口令 |
| `POST /api/setup/request`，`POST /api/setup/status` | 首次设置的配对码（§14.4） |

## 11. 验收

自动（`node --test`，不联网、不加载真模型）：

- 队列：文字先于排队的图片；出图前先卸载；取消；重启后恢复排队和进行中的云端任务。
- mflux 进度解析：用第 1 节那几行真实输出做样本。
- Venice 适配器对着假服务：提交、PROCESSING、两种完成形态、401 / 402 / 422（含退款）/ 429、超时后「再查一次」、远端删除。
- guard：命中和不该命中的样本各一组。
- 安全：错误的 `Host`、跨站 `Origin`、未登录的局域网请求、非本机改 key 都被拒；任何响应和日志里搜不到 key。

手动（实现者在自己的临时端口和临时数据目录里做，用中性提示词）：

- 真的和 Rocinante 聊两轮，看到流式输出。
- 真的出一张 512×768 的图，看到进度环走完、图进了图库。
- 出图途中发一条消息：看到排队提示；图出完后自动回复。
- 模型目录和报价是真的从 Venice 拿到的；没有 key 时视频区是引导卡。
- 桌面 1440×900 和手机 390×844 各截四个区的图，和 `mock/shots/` 对照。

有了 key 之后才能做、留给验收的：真的提交一段 5 秒视频并取回。

## 12. 这一版不做

上传外部图片、图生图、LoRA、负面提示词、浅色主题、英文界面、多用户、HTTPS、第二家视频服务、导入 `~/Pictures/zimg/` 里的旧图、推送通知。

## 13. 发布：帖子整理、排期与手动导出

前面四个区负责把内容做出来，第五个区「发布」负责把做好的素材整理成帖子、撰写文案、排好时间、导出素材并记录发布状态。视觉目标是 `mock/index.html#publish`（`mock/shots/8-publish.png`）。

### 13.1 边界

- **暗房不登录任何第三方发布平台，不保存外部平台账号、密码或 Cookie，不自动发帖，也不拉取粉丝或收入数据。** 它只把素材和文案备好，由创作者手动到目标平台发出；如果设置了「发布页网址」（`account_url`），第 ③ 步提供一个在新标签页打开该网址的普通链接。
- **不做私信自动回复或代写。** 文案写手只为当前帖子生成简短配文。
- **AI 标注去不掉。** 导出的文案末尾固定带 `#ai`，确保对读者透明标明 AI 生成内容，没有关闭它的开关。

### 13.2 帖子

一条帖子 = 图库里的 1–20 个素材（有顺序）+ 文案 + 类型 + 计划时间 + 状态。

- **类型**：免费帖、付费帖（带价格）、群发消息（带价格）。只是记录，决定列表与详情里的标注。
- **状态**：草稿 → 已排期（有素材、有文案、有计划时间时自动进入）→ 已发布（人点「标为已发布」）。已发布的可以退回草稿。
- **文案**：手写，或者点「让 Rocinante 写」。写手是一次性的本机调用，system prompt = 账号档案里的口吻说明 + `Write a caption of one to three sentences for a creator post. Output the caption and nothing else. No hashtags.` + 硬性规则；用户消息是这条帖子里各素材的提示词（和已有的文案，如果是改写）。产出和手写的文案在保存时都过 `guard.checkCaption`。
- **标签**：帖子自己的标签 + 账号档案里的默认标签 + 固定的 `#ai`。导出时拼在文案后面；文案里已经有 `#ai`（不分大小写）就不重复加。
- 一个素材可以用在多条帖子里。删除素材时如果它在未发布的帖子里，确认框里说明「有 2 条没发的帖子用了它」，删除后从那些帖子里移除。

### 13.3 页面

- 导航多一项「发布」，在图库后面（手机底部标签变成五个）。
- **左列**：本周七天的日期条（有排期的日子下面一个点，今天高亮，点某天只看那天的），「＋ 新帖子」，然后按 已排期（按时间）、草稿（按修改时间）、已发布（默认收起）分组的列表。到了计划时间还没标为已发布的帖子，时间那一行写「今天 21:00 · 该发了」。
- **中间**：选中帖子的编辑器。素材条（拖动排序，点 × 移除，「＋ 从图库添加」打开图库选择器）、文案、标签、类型和价格、计划日期和时间。改动即存，不需要保存按钮。
- **右侧**（替换任务面板）：
  - **发布步骤**：① 下载素材（逐个触发下载，文件名 `01-<id>.png` 这样带顺序）② 复制文案（带标签和 `#ai`）③ 去发布页发出去（打开设置里的 `account_url` 或设网址）④ 标为已发布（可以顺手贴上帖子的 `https://` 网址）。做过的步骤打勾，只是给人看的记号，不强制顺序。
  - 下面一行小字说明 13.1 的第一条。
  - **这条帖子**：素材数量、制作花费（各视频素材的 `cost_usd` 之和）、来源会话。
- **状态胶囊**多一种状态，排在「空闲」之前：`有 1 条该发了`，点开跳到发布区。用白点，不用绿和琥珀：那两个颜色只表示在哪里跑。
- **标题栏右侧**三个数：已排期、草稿、还没用过的素材。
- **图库**：素材详情里多一行「用在」（列出帖子，可点），操作多一个「做成帖子」（用它新建一条草稿并跳到发布区）；筛选多一个「还没用」；多选时多一个「做成一条帖子」。
- **设置**多一组「账号」：账号名、发布页网址、口吻说明（多行，给文案写手用）、默认标签、付费帖默认价格。

### 13.4 数据和接口

```
posts(id, caption, tags_json, kind, price_usd, planned_at, status, posted_at, posted_url, steps_json, created_at, updated_at)
post_assets(post_id, asset_id, position)
```

| 方法和路径 | 作用 |
|---|---|
| `GET /api/posts?status=&day=` · `POST /api/posts` | 列表（带每条的首个素材和数量）、新建（可带 `asset_ids`） |
| `GET/PATCH/DELETE /api/posts/:id` | 读、改（文案、标签、类型、价格、计划时间、素材顺序、步骤记号）、删 |
| `POST /api/posts/:id/posted` · `POST /api/posts/:id/unpost` | 标为已发布（可带 `url`）、退回 |
| `GET /api/posts/:id/export` | `{ text, files: [{ url, filename }] }`，`text` 就是「复制文案」复制的内容 |
| `POST /api/drafts` | 多一种 `kind: "caption"`，带 `post_id` |
| `GET /api/assets` | 多一个 `unused=1`；每项多一个 `post_count` |
| `GET /api/state` | 多 `posts: { scheduled, drafts, due, unused_assets }` |

`posted_url` 和 `account_url` 只接受有效的公网 `https://` 网址（无自定义端口与凭据），页面上用 `rel="noreferrer noopener"` 的普通链接显示。

### 13.5 验收

自动：帖子的增删改、素材顺序、三种状态的进出、导出文案永远以 `#ai` 结尾且不重复、文案过 guard、删除素材时从未发布的帖子里移除、`unused` 筛选和计数、`due` 的计算（时区用服务器本地时区）。

手动（中性内容，临时端口和临时目录）：用一张真图建一条帖子，让文字模型写一次文案，走完四个步骤，桌面和手机各截一张发布区的图和 mock 对照。

## 14. 公网模式、远程模型、worker 和配对码

让暗房从公网经 HTTPS 打开，后台和数据放在一台常开的机器上，文字和图片仍由另一台机器（下称「模型机」）的本地模型生成。几块各自独立：不设对应的环境变量，行为和前面 1–13 节完全一样。公网模式下还可以改用 Cloudflare Access 登录，见 §14.8。

### 14.1 架构

```mermaid
flowchart LR
  B["浏览器"] -->|HTTPS| P["服务器 · 反向代理<br/>darkroom.example.com"]
  P -->|"127.0.0.1:4310<br/>X-Forwarded-For / -Proto"| D["服务器 · 暗房（公网模式）<br/>SQLite · 图库 · 队列"]
  D -->|HTTPS| V["Venice（视频）"]
  D -->|"OpenAI 兼容网关 /v1<br/>Bearer token"| G["模型网关"]
  G --> W["模型机 · darkroom worker<br/>127.0.0.1:4311"]
  W -->|"文字：原样转发"| O["Ollama"]
  W -->|"图片：先卸载 Ollama，再起进程"| M["mflux"]
```

- 暗房自己仍然不做 TLS（§12）。HTTPS 由同一台机器上的反向代理终结，暗房只信任从回环地址来的这一个代理。
- 网关可以是任何 OpenAI 兼容的转发层，只要它把 `/v1/images/generations` 原样转给 worker，并且客户端断开时取消转发。一台模型机上的文字和图片应由同一个转发槽位排队（并发 1），16 GB 内存里不会同时加载两个模型；worker 内部再加一把锁兜底。
- 浏览器到服务器的长任务都是异步的（入队后经 `/api/events` 推进度），不会碰到前置代理的请求超时。图片请求用 `stream: true`，进度事件持续有字节流动。

### 14.2 公网模式和安全底线

设了 `DARKROOM_PUBLIC_URL=https://<host>` 就是公网模式（必须是 `https`，只能是 `https://<host>`）。下面各条全部生效，没有关闭的开关。

| # | 底线 | 实现 |
|---|---|---|
| 1 | 只信任本机代理的转发头 | 只监听 `127.0.0.1`，局域网开关失效且拒绝打开（`public_mode`）。请求分两类，都不是就返回 421：**本机**是对端回环、没有任何转发头、`Host` 是回环名（`localhost`、`127.0.0.1`、`[::1]`）加监听端口；**远程**是对端回环、`Host` 等于公网域名、`X-Forwarded-Proto: https`、带合法的 `X-Forwarded-For`。客户端地址取 `X-Forwarded-For` 的最后一项，代理要用访客地址覆盖这个头。 |
| 2 | 没设口令时，远程请求一律拒绝 | 远程请求一律 403 `setup_required`（带 `setup_open`）。唯一的例外是 §14.4 的首次设置：只在服务器上手动开放的窗口内，只能提交待确认的请求，拿不到任何数据。 |
| 3 | 公网口令至少 12 位 | 公网模式下设置或修改口令都要求 12–200 位。设口令时一并存 `password_remote_ok`（长度 ≥ 12）。远程登录先验证口令，再检查这个标记，不满足就 403 `password_too_short`；远程请求带着本机发的会话也一样进不来。 |
| 4 | 失败要限速并锁定 | 按客户端地址：连续 5 次失败锁 1 分钟，之后每次锁定翻倍，最长 1 小时，成功一次清零。全站：10 分钟内远程失败 ≥ 20 次，冻结所有远程口令校验 15 分钟（本机不受影响）。被锁时直接 429 加 `Retry-After`，不跑 scrypt。登录、改口令和 key 时的当前口令、首次设置的请求和无效句柄都走这个计数（`server/limiter.mjs`）。 |
| 5 | 会话 cookie | `__Host-darkroom_session`，属性 `Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800`。服务端同样检查签发时间不超过 7 天，并检查 `auth_epoch`。「闲置 30 分钟锁定」保留。 |
| 6 | 改口令、填/换/删 key 要再输当前口令 | `PUT /api/settings/password` 带 `{current_password, password}`，`PUT`/`DELETE /api/settings/venice-key` 带 `{current_password, …}`。只要已设口令就必须带，本机也一样；这几个接口在公网模式下不再限本机，远程会话凭口令可以操作。会话被盗时，对方换不掉口令或 key。改口令后其他会话全部失效，当前会话换发新 cookie。 |
| 7 | 所有页面、接口、媒体都要登录 | 没登录的远程请求只能拿到独立的登录页（`/` 和 `/login.html`、`/login.js`、`/styles.css`、`/favicon.svg`）、`POST /api/auth/login`，以及 §14.4 的两个接口：设口令之前一直可以访问；设了口令之后，只在有「已确认、未领取、确认不到 30 分钟」的请求时可以访问。其他路径，包括应用的 JS、`/api/*`、`/api/events`、`/media/*` 和不存在的路径，统一返回 401 和同一个正文 `{"error":"login_required"}`，不暴露路径是否存在。 |
| 8 | 不被收录，不暴露细节 | 每个响应都带 `X-Robots-Tag: noindex, nofollow, noarchive` 和 `Cache-Control: private, no-store`（防止前置缓存存下 `.js`/`.css`），覆盖处理函数写的值。没有 `Server`、`X-Powered-By` 或版本号；500 只返回 `{"error":"internal"}`；静态文件来自启动时的固定清单，没有目录列表。 |
| 9 | 内容红线照旧 | §6 不动；worker 再执行一遍（§14.5）。 |

另外：写操作的 `Origin` 必须等于 `DARKROOM_PUBLIC_URL`，`Sec-Fetch-Site` 的检查照旧。设置页在公网模式下隐藏「允许局域网访问」，改口令和 key 的表单加「当前口令」，「传输不加密」的提示换成「经 HTTPS 访问」。`scripts/reset-password.mjs` 同样适用：重置后远程全部 403，要按 §14.4 重新开放首次设置。

私有配置放在一个 0600 的 env 文件里：`DARKROOM_ENV_FILE=<path> scripts/install.sh` 检查文件属于当前用户、权限是 600，然后在 plist 里写成 `node --env-file=<path> server/server.mjs`，配置本身不进 plist。

### 14.3 远程模型模式

| 变量 | 作用 |
|---|---|
| `OPENAI_BASE_URL`、`LLM_API_KEY`、`DARKROOM_TEXT_MODEL` | 已有。文字走 `/v1/chat/completions` |
| `DARKROOM_IMAGE_API_URL` | 设了就走远程出图，例如网关的 `…/v1` |
| `DARKROOM_IMAGE_API_KEY` | 默认等于 `LLM_API_KEY` |
| `DARKROOM_IMAGE_MODEL` | 默认 `z-image-turbo` |

- **出图**：`POST {IMAGE_API_URL}/images/generations`，带 `stream: true`，请求体见 §14.5，`signal` 用任务的。进度事件对应到现有的 `phase/step/total/remaining_ms`；第一个事件到达前任务显示「排队中（模型机忙）」（`phase: remote_queued`）。收到 `completed` 后解码、写进图库目录、校验 PNG 尺寸、生成缩略图、入库，`params.model` 记成图片模型 id，耗时用模型机报的 `elapsed_ms`。本机不调用 mflux，也不卸载 Ollama；`recover()` 只删半成品文件：进程一死连接就断了，网关会自己取消。
- **取消**：任务的 `AbortController` 中止请求，连接断开就是取消信号，一路传到模型机上的 mflux。
- **错误码**（文字和图片共用，前端都有文案）：

  | 情况 | 错误码 | 页面上 |
  |---|---|---|
  | 404 且正文含 `not available on any connected node` | `worker_offline` | 模型机不在线：文字和图片暂时用不了，视频不受影响。 |
  | 429 或 503 | `remote_busy` | 模型机正忙，稍后点重试。 |
  | 连不上网关 | `gateway_down` | 连不上模型网关。 |
  | 401 或 403 | `remote_auth` | 模型网关不接受暗房的 token。 |
  | worker 的 422 `guard` | `guard` | 沿用 §6 的文案 |
  | worker 的 `unload_failed`、`image_crashed`、`mflux_missing` | 同名 | 沿用或补齐 |
  | 流在 `completed` 之前就结束了 | `image_crashed` | 沿用 |

- **状态胶囊**：每 30 秒查一次 `GET {OPENAI_BASE_URL}/models`，每个本机任务开始时也查一次，得出 `text_online`、`image_online`。胶囊显示「模型机 在线/离线」，不再显示「已加载」；任务面板的「本机」换成「模型机」。
- `/api/text/models` 去掉图片模型 id。

### 14.4 首次设置：配对码

口令、一次性链接和 key 都不该经过第三方（聊天、工单、别人的运行记录）。配对码的方向反过来：主人在自己的浏览器里设口令，屏幕上显示一个不构成凭据的配对码，主人把配对码交给管理服务器的人，由对方在服务器上确认。整个流程不依赖任何外部服务。

- `node scripts/setup.mjs open [--hours 72]`：只在还没设口令时可用，记录 `setup_open_until`。`status` 列出窗口状态和待确认的请求（配对码、时间、地址、浏览器摘要），不含任何秘密。`confirm <配对码>` 确认。`close` 关闭窗口并丢弃待确认的请求。用私有配置时写成 `node --env-file=<path> scripts/setup.mjs …`。
- `POST /api/setup/request {password}`：只在没设口令且窗口开着时可用，否则 403。口令 12–200 位；每个地址每小时最多 3 次；同时最多 3 个待确认的请求，满了 429；每个请求 30 分钟后过期。存进 `setup_requests`：口令的 scrypt 哈希、6 位配对码（显示成 `123-456`）、句柄的 SHA-256、地址、浏览器（截到 120 字）、创建和过期时间。返回 `{code, handle, expires_at}`，`handle` 是 32 字节随机数，存在这个标签页的 `sessionStorage` 里。
- `POST /api/setup/status {handle}`：返回 `pending`、`confirmed`、`expired` 或 `unknown`。请求已确认、还没领取、确认不到 30 分钟时，这一次的回答带会话 cookie（同 §14.2 第 5 条）并标记为已领取，只发一次。无效的句柄计入 §14.2 第 4 条的限速。领取之后，或者确认超过 30 分钟之后，没登录的远程请求访问这两个接口得到的就是统一的 401。
- `confirm` 在一个事务里完成：确认口令仍未设置，找到配对码对应、而且没过期的请求；把它的哈希写成口令并从这条请求里清掉，`password_remote_ok = true`；递增 `auth_epoch`；关闭窗口；丢弃其他待确认的请求。然后打印被确认请求的时间、地址、浏览器，以及丢弃了几条。
- 页面：没设口令且窗口开着时，登录页显示「首次设置」，口令输两遍。提交后显示配对码、「把它发给管理员确认 · 30 分钟内有效」，每 3 秒查一次，确认后自动进入暗房。窗口没开时只显示「还没有完成首次设置。」。

安全性：配对码只能确认它对应的那一条请求，而那条请求的口令只有主人知道；确认在服务器本机进行；会话只发给持有句柄的那个浏览器。别人看到配对码什么都做不了。窗口期间外人最多能提交待确认的请求，受限速和数量上限约束，并且不会被确认。确认前，管理服务器的人应核实配对码确实来自主人本人。

### 14.5 worker（模型机）

`server/worker.mjs`，零依赖，复用 `guard.mjs`、`image.mjs` 的 `mfluxArgs`/`progressParser` 和 `text.mjs` 的 `Ollama.unloadAll`。`scripts/install-worker.sh` 装成 LaunchAgent `app.darkroom.worker`（`DARKROOM_WORKER_LABEL` 可覆盖，可选 `DARKROOM_WORKER_ENV_FILE`，同样要求 0600），日志在 `~/Library/Logs/Darkroom-worker/`；`scripts/uninstall-worker.sh` 卸载。

| 变量 | 默认 |
|---|---|
| `DARKROOM_WORKER_LISTEN` | `127.0.0.1:4311`（只允许回环地址） |
| `OLLAMA_URL` | `http://127.0.0.1:11434` |
| `MFLUX_BIN` / `MFLUX_MODEL` / `MFLUX_BASE_MODEL` | 同 `server/config.mjs` |
| `DARKROOM_WORKER_IMAGE_MODEL` | `z-image-turbo`（对外的模型 id） |
| `DARKROOM_WORKER_TMP` | `~/Library/Caches/Darkroom-worker`（0700） |

接口：

- `GET /v1/models`：Ollama `/v1/models` 的列表，加一项 `{"id":"z-image-turbo","object":"model","owned_by":"darkroom-worker"}`。Ollama 不在时只返回图片模型。不进锁，出图途中也秒回。
- `POST /v1/chat/completions`、`/v1/completions`、`/v1/embeddings`、`/v1/responses`、`/v1/messages`：进锁，原样转发到 Ollama 的同一路径。透传请求体和 `Content-Type`、`Accept`、`Anthropic-Version`、`Anthropic-Beta`；回传状态码和 `Content-Type`，流式逐块写回。客户端断开时中止上游请求；上游结束或被中止后释放锁。
- `POST /v1/images/generations`：见下。其他路径一律 404。

出图请求（OpenAI 形状，加 `steps`、`seed` 两个扩展字段）：

```json
{ "model": "z-image-turbo", "prompt": "…", "size": "512x768", "n": 1,
  "response_format": "b64_json", "stream": true, "steps": 9, "seed": 123 }
```

- 校验：`size` 只能是暗房的四种尺寸；`steps` 4–12，默认 9；`seed` 非负整数，不传就随机；`n` 只能是 1；`prompt` 1–4000 字。
- **内容红线**：入锁前先用 `checkPrompt` 检查，命中返回 422 `{"error":{"code":"guard","message":…}}`。不管调用方是不是暗房都检查，网关的其他客户端也绕不过 §6。
- `stream: true` 返回 `text/event-stream`：`image_generation.progress`（`phase` 为 `queued|unloading|loading|generating`，生成时带 `step`、`total`、`remaining_ms`），最后是 `image_generation.completed`（`b64_json`、`output_format`、`size`、`seed`、`elapsed_ms`），出错是 `error`（`unload_failed|image_crashed|mflux_missing`）。每 15 秒写一行 `: ping`。`stream: false` 返回 `{"created":…,"data":[{"b64_json":"…"}],"seed":…,"elapsed_ms":…}`。
- 流程：进锁 → `unloadAll`（等到 `DARKROOM_UNLOAD_WAIT_MS`，还有模型没卸掉就报 `unload_failed`，不出图）→ 用参数数组启动 mflux（`HF_HUB_OFFLINE=1`、`--no-exif`，输出到临时目录）→ 解析进度 → 读 PNG、编码、发出 → 删临时文件 → 释放锁。
- **一把 FIFO 锁**覆盖所有文字转发和出图，从卸载 Ollama 开始持有，直到 mflux 真正退出、临时文件删掉为止。
- **取消**：客户端断开 → `SIGTERM`，`DARKROOM_KILL_GRACE_MS` 后 `SIGKILL` → 等进程退出 → 删半成品 → 释放锁。运行中写 PID 文件；worker 启动时发现上次遗留的 mflux 还活着就先杀掉，再清空临时目录。
- **本机防护**：只绑回环地址；`Host` 不是回环名返回 421；带 `Origin` 头（来自浏览器）返回 403；POST 必须是 `application/json`。浏览器里的网页没法借道 worker。
- 日志只记元数据（路径、模型、状态、耗时），不记提示词和正文。

### 14.6 部署和回滚

部署（示例值：服务器上的公网域名 `darkroom.example.com`，模型机 `model-mac`）：

1. **模型机**：`scripts/install-worker.sh`；把网关在这台机器上的转发端点指向 `http://127.0.0.1:4311`，模型列表里写上文字模型和 `z-image-turbo`，并发 1。
2. **服务器**：给暗房在网关上开一个只能用这两个模型的 token；写一个 0600 的 env 文件：

   ```
   DARKROOM_PUBLIC_URL=https://darkroom.example.com
   OPENAI_BASE_URL=http://127.0.0.1:<网关端口>/v1
   LLM_API_KEY=<暗房的 token>
   DARKROOM_TEXT_MODEL=rocinante-x:12b
   DARKROOM_IMAGE_API_URL=http://127.0.0.1:<网关端口>/v1
   DARKROOM_IMAGE_MODEL=z-image-turbo
   ```

   然后 `DARKROOM_ENV_FILE=<path> scripts/install.sh`。
3. **反向代理**：只走 HTTPS；用访客地址覆盖 `X-Forwarded-For`，设 `X-Forwarded-Proto https`；删 `Server`、`Via`；请求体上限 2 MiB；对 `/api/auth/login` 和 `/api/setup/*` 按地址再限速；保留客户端断开时的取消行为。前面如果还有 CDN，不要开会往页面注入脚本的功能（会被 CSP 拦掉），并让这个主机名绕过缓存。
4. **首次设置**：`node --env-file=<path> scripts/setup.mjs open`，主人打开网址设口令，把配对码交给管理员，管理员 `confirm`。

回滚到只在模型机本机运行：服务器上 `scripts/uninstall.sh`，删掉代理站点；模型机上把网关的转发端点改回 Ollama，`scripts/uninstall-worker.sh`，再 `scripts/install.sh` 就回到 `http://127.0.0.1:4310`。数据库里存的是绝对路径，搬数据时两台机器的用户名要相同。

### 14.7 验收

自动（`npm test`，真实 HTTP 服务，对端回环、带 `Host` 和 `X-Forwarded-*` 模拟代理）：§14.2 的每一条；配对码的窗口、限速和数量上限、过期、只发一次、确认后不再接受请求；远程出图和文字的进度、完成、各错误码和取消（假的 OpenAI 兼容网关）；worker 的文字透传和中止、锁的顺序、`SIGTERM`/`SIGKILL` 和清理、红线、`/v1/models` 的合并和不进锁、本机防护、日志不含内容。

手动：起一个公网模式实例，前面放一个模拟代理的本机反代，接上 worker 和假 mflux 或真模型，跑通登录、配对码、远程出图和取消。

### 14.8 Cloudflare Access 登录模式

设了 `DARKROOM_AUTH=cloudflare-access`，登录交给前面的 Cloudflare Access（例如只开 Google 登录、只放行主人的邮箱），暗房在源站逐个请求校验 Access 签发的 JWT，口令体系整个停用。只能和公网模式一起用。

| 变量 | 作用 |
|---|---|
| `DARKROOM_AUTH` | `cloudflare-access`。不设就是口令模式，行为和前面完全一样 |
| `DARKROOM_CF_ACCESS_TEAM_DOMAIN` | 必填，`https://<team>.cloudflareaccess.com` |
| `DARKROOM_CF_ACCESS_AUD` | 必填，Access 应用的 AUD 标签 |
| `DARKROOM_OWNER_EMAILS` | 必填，能进来的邮箱，逗号分隔，不分大小写 |
| `DARKROOM_CF_ACCESS_SERVICE_TOKEN_IDS` | 可选，允许的 service token（JWT 里的 `common_name`，即它的 Client ID），逗号分隔，默认空。给自动化验收用 |
| `DARKROOM_CF_ACCESS_CERTS_URL` | 公钥地址，默认 `<team>/cdn-cgi/access/certs`。只给测试和开发指向本机的假服务（`http` 只允许回环地址） |

没设 `DARKROOM_PUBLIC_URL`、缺任何一个必填项、`DARKROOM_AUTH` 是别的值，都拒绝启动。

**校验**（`server/access.mjs`），每个请求都做，本机回环请求也一样：

1. 只认 `Cf-Access-Jwt-Assertion` 请求头，不认 `CF_Authorization` cookie。
2. `alg` 只能是 `RS256`，`none`、`HS*` 和其他一律拒绝；带 `crit` 也拒绝。按 `kid` 在团队 JWKS 里找公钥，只用至少 2048 位、用于签名的 RSA 公钥。
3. JWKS 缓存在内存里。遇到不认识的 `kid` 才重新拉，每 60 秒最多拉一次，超时 5 秒，同时到达的请求共用一次拉取。拉到的新集合整体替换旧的，Access 撤下的公钥随之失效。拉不到时照常用缓存；拉不到又没有缓存，返回 503 `{"error":"access_unavailable"}`。
4. claims：`iss` 等于团队域名；`aud` 包含配置的 AUD；必须有 `exp` 和 `iat`，`exp`、`nbf`、`iat` 允许 60 秒时钟偏差；`type` 是 `app`。
5. 身份：带 `email` 的，转小写后要在 `DARKROOM_OWNER_EMAILS` 里；不带 `email` 的是 service token，`common_name` 要在白名单里。
6. 任何一项不通过，都是 403 和同一个正文 `{"error":"access_denied"}`，不论路径是否存在。日志只记原因码（`missing`、`malformed`、`alg`、`kid`、`signature`、`iss`、`aud`、`expired`、`not_yet_valid`、`type`、`identity`、`jwks_unavailable`），每个原因码每分钟最多一行并带上次数，不记 token。

请求先按 §14.2 第 1 条分成「本机」和「远程」（都不是仍返回 421），再校验 token，通过了才往下走。这个模式下没有任何绕过 Access 的路径；维护用的脚本（`scripts/reset-password.mjs` 等）直接操作数据库，不经过 HTTP。

**停用的口令体系**：口令登录、`POST /api/auth/login`、首次设置配对（`/api/setup/*` 和 `scripts/setup.mjs`）、`PUT /api/settings/password`、`POST /api/auth/lock` 和闲置锁定。token 通过之后，这些接口返回 404，`/login.html`、`/login.js` 也是 404；没有 token 仍是 403。数据库里以前的口令和会话 cookie 一律不算数。服务端启动时把模式记进数据库（`auth_mode`），`scripts/setup.mjs` 看到环境变量或这条记录就拒绝运行，不依赖运行脚本时有没有带上 env 文件。界面上隐藏口令、闲置锁定和首次设置，「锁定」换成「退出」，指向 `/cdn-cgi/access/logout`。

**改 Venice key 要重新验证**：`PUT` 和 `DELETE /api/settings/venice-key` 要求 token 的 `iat` 在 10 分钟以内，否则返回 403 `reauth_required`；service token 永远返回 403 `owner_only`。不再要当前口令。设置页说明原因，并给一个「重新用 Google 验证」按钮：先走 `/cdn-cgi/access/logout`，再重新打开站点登录，回到设置里改。这样只偷到 Access cookie 的人，过了 10 分钟就换不掉 key。测试 key（`POST /api/settings/venice-key/test`）不受这条限制。

其他：

- `/api/events` 在打开它的 token 到期（加 60 秒偏差）时断开，页面带着新 token 重连。
- 页面的 API 请求不跟随跳转。Access 会话过期后，Access 的跳转或它自己的页面会让页面显示「Google 登录已过期」和「重新打开」。
- §14.2 的其余底线全部保留：只监听回环、只信本机代理的转发头、写操作的 `Origin`、`X-Robots-Tag`、`Cache-Control: private, no-store`、不暴露版本号和堆栈。403 和 503 也带全部安全头。§6 的内容红线不动。

**Cloudflare 侧**（示例：`darkroom.example.com`、`<team>`）：在 Zero Trust 里给 `darkroom.example.com` 建一个 self-hosted 应用，登录方式只开 Google，Allow 策略只放行主人的邮箱；要做自动化验收时，再建一个 service token，加一条 Service Auth 策略。把团队域名、应用的 AUD 标签和邮箱写进 env 文件：

```
DARKROOM_AUTH=cloudflare-access
DARKROOM_CF_ACCESS_TEAM_DOMAIN=https://<team>.cloudflareaccess.com
DARKROOM_CF_ACCESS_AUD=<应用的 AUD 标签>
DARKROOM_OWNER_EMAILS=owner@example.com
# DARKROOM_CF_ACCESS_SERVICE_TOKEN_IDS=<client-id>.access
```

然后重启服务。源站的反向代理只接受 Cloudflare 来的连接更好，但不是前提：没有有效 token 的请求就算到了暗房，也只得到 403。

**回滚**：从 env 文件里去掉 `DARKROOM_AUTH` 和 `DARKROOM_CF_ACCESS_*`、`DARKROOM_OWNER_EMAILS`，重启，回到口令模式。以前设的口令还在数据库里。

**验收**（`test/access.test.mjs`，本机生成的 RSA 密钥加一个假的 JWKS 服务）：有效 token 能进；签名错误、不认识的 `kid`、`alg` 为 `none`/`HS256`/其他、过期、`nbf` 或 `iat` 在未来、`iss`/`aud`/`type` 不对、邮箱不在名单里、没带头、只带 cookie，都是同一个 403，并带全部安全头；service token 的白名单；`kid` 轮换触发重新拉取并受频率限制，撤下的公钥失效；JWKS 挂掉时没有缓存是 503、有缓存照常；口令和配对接口 404、本机请求 403、`setup.mjs` 拒绝运行；改 key 的 10 分钟和 service token；事件流随 token 到期断开；缺配置拒绝启动；不设 `DARKROOM_AUTH` 时行为不变。
