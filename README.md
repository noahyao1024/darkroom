# Darkroom (暗房)

Local-first creative studio for Apple Silicon Macs: write with a local or OpenAI-compatible LLM, generate images locally via `mflux` (MLX), turn frames into video through a cloud video API (Venice or OpenUncensored), and organize scheduled posts for manual publishing.

**Zero npm dependencies.** Built entirely on Node.js 24 built-ins (`node:http`, `node:sqlite`, `node:child_process`, `fetch`, `node:test`) and buildless browser ES modules.

[中文说明](README.zh-CN.md) · [Design Spec (中文)](docs/design.md) · [MIT License](LICENSE)

![Publish Desk](mock/shots/8-publish.png)

## Highlights

- **Clear execution boundary by color** — green dot means local (offline, free, never leaves your machine); amber dot means cloud (sent to the video provider you chose, pay-per-run with the price shown before submission).
- **16 GB Apple Silicon memory-aware queue** — a single local queue (`concurrency: 1`) prioritizes interactive text jobs ahead of queued image jobs and automatically unloads Ollama models from unified memory before spawning `mflux`.
- **Full provenance chain** — Chat message → *"Draw"* → Image → *"Animate"* → Video → *"Publish"*. Every asset remembers where it came from, and everything runs as a resumable SQLite-backed background job.
- **Platform-neutral publishing desk** — group 1–20 library assets into posts, draft captions in your configured voice, schedule dates on a weekly strip, and export numbered files + `#ai`-tagged captions in four steps without handing credentials to any third-party platform.
- **Hardcoded safety & privacy guardrails** — minor/real-person red lines enforced in code (`server/guard.mjs`) with no external image upload path, `--no-exif` stripped outputs, mandatory scrypt password login, `Host` / `Origin` / `Sec-Fetch-Site` checks, and zero prompt/chat/key logging.
- **Local Ollama or remote OpenAI-compatible `/v1` gateway** — talk directly to local Ollama (`127.0.0.1:11434`) or point `OPENAI_BASE_URL` + `LLM_API_KEY` at an OpenAI-compatible `/v1` gateway.

## Requirements

- **macOS on Apple Silicon** (uses `sips` and `qlmanage` for thumbnails/JPEG conversion; `launchctl` for optional per-user service).
- **Node.js 24+** (`node -v`, no `npm install` needed).
- **Text backend**: [Ollama](https://ollama.com/) running locally, or any OpenAI-compatible `/v1` endpoint.
- **Image backend**: [`mflux`](https://github.com/filipstrand/mflux) (`mflux-generate-z-image-turbo`).
- **Video backend** *(optional)*: a [Venice](https://venice.ai/) API key, or prepaid [OpenUncensored](https://openuncensored.com/) credit (see [Video Providers](#video-providers); writing, image generation, library, and post scheduling work without either).

## Quick Start

```sh
node server/server.mjs
# Open http://127.0.0.1:4310
```

On first launch, Darkroom asks you to set a password (at least 6 characters, hashed with `scrypt`). Every subsequent session requires that password, including on localhost. If you forget it, run on the host Mac:

```sh
node scripts/reset-password.mjs
```

### Install as a macOS LaunchAgent

```sh
scripts/install.sh      # Installs & starts ~/Library/LaunchAgents/app.darkroom.server.plist
scripts/uninstall.sh    # Stops & removes LaunchAgent (keeps database, media, and logs)
```

## Configuration

All paths, endpoints, and models can be configured with environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `DARKROOM_PORT` | `4310` | HTTP listen port |
| `DARKROOM_HOME` | `~/Library/Application Support/Darkroom` | SQLite DB (`darkroom.db`), `secrets.json` (`0600`), thumbnails |
| `DARKROOM_MEDIA` | `~/Pictures/Darkroom` | Generated `.png` and `.mp4` files (`<YYYY-MM>/<id>`) |
| `DARKROOM_LOGS` | `~/Library/Logs/Darkroom` | Metadata-only logs (no prompts, chat bodies, or API keys) |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Local Ollama endpoint (switches to OpenAI `/v1` mode if ending in `/v1`) |
| `OPENAI_BASE_URL` | *(unset)* | OpenAI-compatible `/v1` base URL (overrides `OLLAMA_URL` and enables `/v1` mode) |
| `LLM_API_KEY` | *(unset)* | Optional `Bearer` token for `OPENAI_BASE_URL` / `OLLAMA_URL` |
| `DARKROOM_TEXT_MODEL` | `rocinante-x:12b` | Default text model ID (changeable in Settings) |
| `MFLUX_BIN` | `~/.local/share/imagegen/.venv/bin/mflux-generate-z-image-turbo` | Path to `mflux-generate-z-image-turbo` |
| `MFLUX_MODEL` | `avlp12/CyberRealistic-Z-Image-Turbo-v4-mflux-4bit` | `mflux` `--model` value |
| `MFLUX_BASE_MODEL` | `z-image-turbo` | `mflux` `--base-model` value |
| `DARKROOM_VIDEO_PROVIDER` | `venice` | Which cloud video service new videos go to: `venice` or `openuncensored` (see [Video Providers](#video-providers)) |
| `VENICE_URL` | `https://api.venice.ai/api/v1` | Venice API base URL |
| `OPENUNCENSORED_URL` | `https://api.openuncensored.com/v1` | OpenUncensored API base URL (`https`, or `http` on loopback) |
| `DARKROOM_ALLOWED_HOSTS` | *(unset)* | Comma-separated domain names allowed through a local reverse proxy |
| `DARKROOM_TRUST_PROXY` | `0` | Set `1` behind a local TLS reverse proxy (enables `https://` Origin check & `Secure` cookie) |
| `DARKROOM_PUBLIC_URL` | *(unset)* | `https://<host>`: **public mode** behind a reverse proxy on the same machine (see below) |
| `DARKROOM_IMAGE_API_URL` | *(unset)* | OpenAI-compatible `/v1` base for pictures: **remote model mode** (`POST …/images/generations`, streamed) |
| `DARKROOM_IMAGE_API_KEY` | `LLM_API_KEY` | `Bearer` token for `DARKROOM_IMAGE_API_URL` |
| `DARKROOM_IMAGE_MODEL` | `z-image-turbo` | Picture model id on that gateway |
| `DARKROOM_ENV_FILE` | *(unset)* | For `scripts/install.sh`: a `0600` settings file run as `node --env-file=<path>` |
| `DARKROOM_AUTH` | *(unset)* | `cloudflare-access`: sign in through **Cloudflare Access** instead of the password (public mode only, see below) |
| `DARKROOM_CF_ACCESS_TEAM_DOMAIN` | *(required with it)* | `https://<team>.cloudflareaccess.com` |
| `DARKROOM_CF_ACCESS_AUD` | *(required with it)* | The Access application's AUD tag |
| `DARKROOM_OWNER_EMAILS` | *(required with it)* | Comma-separated addresses allowed in (case-insensitive) |
| `DARKROOM_CF_ACCESS_SERVICE_TOKEN_IDS` | *(empty)* | Comma-separated service-token client IDs (`common_name`) allowed in, for automated checks |

> **Security note on reverse proxies:** Even when `DARKROOM_ALLOWED_HOSTS` and `DARKROOM_TRUST_PROXY=1` are enabled, forwarded requests are never treated as local loopback — password changes, video API key changes, and LAN binding toggles remain restricted to direct localhost access on the host machine.

## Video Providers

Video is the one step that leaves the machine. Exactly one cloud service is active at a time, chosen by `DARKROOM_VIDEO_PROVIDER`: unset means Venice, and an unknown value stops the server from starting. Full specification: [design §5.3–5.4](docs/design.md#54-视频openuncensored).

| | Venice (default) | OpenUncensored (`DARKROOM_VIDEO_PROVIDER=openuncensored`) |
|---|---|---|
| What it makes | image-to-video and text-to-video | image-to-video only: a first frame from the library is required |
| Models | the catalog entries Venice marks `uncensored` | the three in its catalog, all relayed to an upstream (Venice today) |
| Who sees the frame and the prompt | Venice, plus the model vendor for `anonymized` models | OpenUncensored and its upstream |
| Their copy of the clip | deleted as soon as Darkroom has saved it | **cannot be deleted**: kept 7 days, then removed by them |
| Price | quote endpoint | the price table in the catalog; the charge reported on completion replaces the estimate |
| Charged | at submit, refunded on rejection | on completion; a failed clip is free |
| Key | created in the Venice account | `ou-…`, shown once when buying prepaid credit (no account); its balance can be read |
| A clip belongs to | the account | **the key that created it**: no other key can fetch it |

Topping up OpenUncensored issues a *new* key unless you tick "Add to a key I already have" on its credits page. Add credit to the key Darkroom already has, or let running clips finish before you replace the key: a clip sent with the old key cannot be collected with the new one (put the old key back and press 「再查一次」 if that happens).

The page says this where it matters: the model tag reads 「成片留存 7 天」, the notice above the button names both parties, and a clip's details show until when the remote copy exists.

**Switching** is the environment variable plus a restart, and touches no data. Chats, pictures, the library, posts and sign-in have nothing to do with it. Each provider keeps its own key (in `secrets.json`) and its own default model, duration and resolution. Every video job remembers the provider it was sent to, so a clip still in progress when you switch is collected from the service that is making it, with that service's key. A job that had not been sent yet is sent to neither service: it ends as "the provider changed" with nothing charged, and you generate it again. A page left open across the switch picks up the new provider's models, prices and notice by itself, and the server refuses a submission from a page that still shows the other one. A key left over for the provider not in use is listed in Settings so it can be cleared, once nothing is waiting to be collected with it. An `ou-` key is only ever saved for, and sent to, OpenUncensored.

**Rolling back** to Venice: remove `DARKROOM_VIDEO_PROVIDER` (or set it to `venice`) and restart. If you also go back to a version of the code from before OpenUncensored support, let its running videos finish first: the older code would ask Venice about them and lose them.

How far the OpenUncensored adapter has been checked: the catalog and the error format against the real service; create, status, list and download only against the fake in `test/fakes/` (they need paid credit).

## Public Deployment (public mode, remote models, worker)

Darkroom can run on an always-on machine, reachable over HTTPS, while text and pictures are still made by local models on a second machine (the "model machine"). Each piece is opt-in; with none of the variables below set, nothing changes. Full specification: [design §14](docs/design.md#14-公网模式远程模型worker-和配对码).

```text
browser ─HTTPS─▶ reverse proxy ─▶ Darkroom (public mode, 127.0.0.1:4310) ─▶ OpenAI-compatible gateway ─▶ worker on the model machine (127.0.0.1:4311) ─▶ Ollama / mflux
```

**Public mode** (`DARKROOM_PUBLIC_URL=https://darkroom.example.com`) has no switches: it listens on `127.0.0.1` only and trusts forwarding headers only from the proxy on the same machine (anything else is `421`); remote requests are `403` until a password exists; passwords are at least 12 characters; failed attempts lock the address (5 → 1 min, doubling to 1 h) and 20 failures site-wide freeze remote password checks for 15 min, without running scrypt; the session cookie is `__Host-darkroom_session` (`Secure; HttpOnly; SameSite=Strict`, 7 days); changing the password or the video API key needs the current password; signed-out visitors get only the login page and one identical `401` for every other path; every response carries `X-Robots-Tag: noindex` and `Cache-Control: private, no-store`.

**Remote model mode** (`DARKROOM_IMAGE_API_URL`, with text on `OPENAI_BASE_URL`): pictures are requested from the gateway with `stream: true`; progress, cancellation and errors (model machine offline, busy, gateway down) show up as they do locally. The status pill shows 「模型机 在线/离线」.

**Worker** (on the model machine): `scripts/install-worker.sh` installs `server/worker.mjs` as the LaunchAgent `app.darkroom.worker` on `127.0.0.1:4311`. It merges Ollama's `/v1/models` with the picture model, passes text requests to Ollama untouched, and for pictures unloads Ollama first, runs mflux, streams progress, and enforces the content red line for every caller. One FIFO lock keeps text and pictures from sharing memory; a cancelled picture is stopped (`SIGTERM`, then `SIGKILL`) before the lock is released.

Steps (example names: `darkroom.example.com`, `model-mac`):

1. On the model machine: `scripts/install-worker.sh`, and point your gateway's endpoint for this machine at `http://127.0.0.1:4311` with concurrency 1.
2. On the server: create a gateway token limited to the text and picture models, then a private settings file (`chmod 600`):

   ```sh
   DARKROOM_PUBLIC_URL=https://darkroom.example.com
   OPENAI_BASE_URL=http://127.0.0.1:<gateway-port>/v1
   LLM_API_KEY=<darkroom-token>
   DARKROOM_IMAGE_API_URL=http://127.0.0.1:<gateway-port>/v1
   ```

   and install with `DARKROOM_ENV_FILE=<path> scripts/install.sh`.
3. Reverse proxy, for example Caddy (if a CDN sits in front, set Caddy's `trusted_proxies` so `{client_ip}` is the visitor):

   ```caddy
   darkroom.example.com {
     header {
       X-Robots-Tag "noindex, nofollow, noarchive"
       -Server
       -Via
     }
     request_body {
       max_size 2MiB
     }
     reverse_proxy 127.0.0.1:4310 {
       header_up X-Forwarded-For {client_ip}
       header_up X-Forwarded-Proto https
     }
   }
   ```

4. First password, set by the owner without it passing through anyone else: run `node --env-file=<path> scripts/setup.mjs open`; the owner opens the site, sets a password and gets a 6-digit pairing code (not a credential) to hand to whoever runs the server, who runs `scripts/setup.mjs confirm <code>`; the owner's page then signs in by itself. `setup.mjs status` lists pending requests, `close` ends the window.

### Cloudflare Access sign-in (optional)

With `DARKROOM_AUTH=cloudflare-access`, Cloudflare Access signs people in (for example Google only, for the owner's address) and Darkroom checks Access's token on every request; the password goes away. Full specification: [design §14.8](docs/design.md#148-cloudflare-access-登录模式).

- **Every request** needs a valid `Cf-Access-Jwt-Assertion` header, requests from the server itself included; the `CF_Authorization` cookie is not accepted. Only `RS256`; the key is looked up by `kid` in the team's JWKS (cached; an unknown `kid` refetches it at most once a minute, 5 s timeout; unreachable with nothing cached → `503`). `iss` must be the team domain, `aud` must contain the AUD, `exp`/`nbf`/`iat` allow 60 s of clock skew, `type` must be `app`, and the `email` must be on `DARKROOM_OWNER_EMAILS` (or a service token's `common_name` on the allow list). Anything else is one identical `403`; the log records a reason code, never the token.
- **Gone:** password login, `/api/auth/login`, first-run pairing (the endpoints and `scripts/setup.mjs`), `PUT /api/settings/password` and the idle lock all answer `404` and are hidden in the UI. 「锁定」 becomes 「退出」, which goes to `/cdn-cgi/access/logout`.
- **Changing the video API key** needs a token issued in the last 10 minutes (`403 reauth_required` otherwise; the settings page explains and offers 「重新用 Google 验证」), and a service token can never change it. Someone holding only a stolen Access cookie cannot swap the key.
- Everything else in public mode stays as it is.

In Cloudflare Zero Trust, add a self-hosted application for `darkroom.example.com` with Google as the only login method and an Allow policy for the owner's address (plus a Service Auth policy and a service token if you want automated checks). Then add to the settings file and restart:

```sh
DARKROOM_AUTH=cloudflare-access
DARKROOM_CF_ACCESS_TEAM_DOMAIN=https://<team>.cloudflareaccess.com
DARKROOM_CF_ACCESS_AUD=<application-aud-tag>
DARKROOM_OWNER_EMAILS=owner@example.com
```

Darkroom refuses to start if any of these is missing. Remove them and restart to go back to the password.

To roll back to a single Mac: `scripts/uninstall.sh` on the server, `scripts/uninstall-worker.sh` on the model machine, point the gateway back at Ollama, and run `scripts/install.sh` there.

## Testing & Local Fakes

The test suite runs offline against in-process fake Ollama, `mflux`, OpenAI `/v1` (including a gateway that streams pictures), Venice and OpenUncensored servers without touching real user data. Public-mode tests send real HTTP requests shaped like a reverse proxy's; Cloudflare Access tests sign tokens with RSA keys made on the spot and serve them from a fake JWKS endpoint:

```sh
npm test
```

That is `node --test --test-force-exit`: each test file ends once its tests have, so a failing test is reported instead of leaving the run waiting on whatever that test had started.

You can also run the standalone fake Venice server for UI development without an API key (`vk-test-GOOD-key-k3Qa` is accepted; prompt tags like `[422]`, `[402]`, `[slow]` simulate edge cases):

```sh
node test/fakes/venice.mjs --serve 4399
DARKROOM_PORT=4377 DARKROOM_HOME=/tmp/dr DARKROOM_MEDIA=/tmp/dr/media VENICE_URL=http://127.0.0.1:4399 node server/server.mjs
```

The same for OpenUncensored (`ou-test-GOOD-key-7xQz` is accepted; tags like `[rejected]`, `[402]`, `[fail]`, `[slow]`):

```sh
node test/fakes/openuncensored.mjs --serve 4398
DARKROOM_PORT=4377 DARKROOM_HOME=/tmp/dr DARKROOM_MEDIA=/tmp/dr/media DARKROOM_VIDEO_PROVIDER=openuncensored OPENUNCENSORED_URL=http://127.0.0.1:4398 node server/server.mjs
```

## Project Layout

```text
server/server.mjs      HTTP server, security headers, static assets, /media, SSE
server/api.mjs         JSON routes under /api
server/app.mjs         App wiring, queues, model polling, live status snapshot
server/auth.mjs        Host allowlist, public-mode request classes, scrypt password, HMAC sessions, idle lock
server/access.mjs      Cloudflare Access mode: JWT checks against the team's JWKS (cached, rate-limited refetch)
server/limiter.mjs     Per-address lockout and site-wide freeze for password attempts (public mode)
server/setup.mjs       First-run setup over the internet with a pairing code
server/remote.mjs      Remote model mode: gateway error codes, SSE reader
server/worker.mjs      The model machine's worker: Ollama pass-through, mflux behind one FIFO lock
server/db.mjs          SQLite schema and migrations (node:sqlite, WAL)
server/queue.mjs       Local (concurrency 1, text-first) & cloud (concurrency 2) queues
server/text.mjs        Ollama & OpenAI /v1 streaming client, chat & draft writers
server/image.mjs       mflux subprocess runner, tqdm progress parser, time estimator
server/posts.mjs       Post scheduling, tag normalization, #ai export formatter
server/video/          Video provider interface, Venice and OpenUncensored adapters, resumable cloud job
server/guard.mjs       Hardcoded content red-line checks
server/media.mjs       Thumbnails, first-frame JPEG encoding, Range media streaming
server/secrets.mjs     0600 secrets.json store
web/                   Zero-build ES module frontend (login.html/login.js: the public-mode sign-in page)
test/                  node:test suite and fake backends
scripts/               LaunchAgent install/uninstall (server and worker), password reset, setup.mjs (pairing code)
```

## License

[MIT](LICENSE)
