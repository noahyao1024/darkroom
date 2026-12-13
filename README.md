# Darkroom (暗房)

Local-first creative studio for Apple Silicon Macs: write with a local or OpenAI-compatible LLM, generate images locally via `mflux` (MLX), turn frames into video with the Venice API, and organize scheduled posts for manual publishing.

**Zero npm dependencies.** Built entirely on Node.js 24 built-ins (`node:http`, `node:sqlite`, `node:child_process`, `fetch`, `node:test`) and buildless browser ES modules.

[中文说明](README.zh-CN.md) · [Design Spec (中文)](docs/design.md) · [MIT License](LICENSE)

![Publish Desk](mock/shots/8-publish.png)

## Highlights

- **Clear execution boundary by color** — green dot means local (offline, free, never leaves your machine); amber dot means cloud (sent to Venice, pay-per-run with live quote before submission).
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
- **Video backend** *(optional)*: a [Venice](https://venice.ai/) API key (writing, image generation, library, and post scheduling work without it).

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
| `VENICE_URL` | `https://api.venice.ai/api/v1` | Venice API base URL |
| `DARKROOM_ALLOWED_HOSTS` | *(unset)* | Comma-separated domain names allowed through a local reverse proxy |
| `DARKROOM_TRUST_PROXY` | `0` | Set `1` behind a local TLS reverse proxy (enables `https://` Origin check & `Secure` cookie) |

> **Security note on reverse proxies:** Even when `DARKROOM_ALLOWED_HOSTS` and `DARKROOM_TRUST_PROXY=1` are enabled, forwarded requests are never treated as local loopback — password changes, Venice API key changes, and LAN binding toggles remain restricted to direct localhost access on the host machine.

## Testing & Local Fakes

The test suite runs offline against in-process fake Ollama, `mflux`, OpenAI `/v1`, and Venice servers without touching real user data:

```sh
node --test
```

You can also run the standalone fake Venice server for UI development without an API key (`vk-test-GOOD-key-k3Qa` is accepted; prompt tags like `[422]`, `[402]`, `[slow]` simulate edge cases):

```sh
node test/fakes/venice.mjs --serve 4399
DARKROOM_PORT=4377 DARKROOM_HOME=/tmp/dr DARKROOM_MEDIA=/tmp/dr/media VENICE_URL=http://127.0.0.1:4399 node server/server.mjs
```

## Project Layout

```text
server/server.mjs      HTTP server, security headers, static assets, /media, SSE
server/api.mjs         JSON routes under /api
server/app.mjs         App wiring, queues, model polling, live status snapshot
server/auth.mjs        Host allowlist, scrypt password, HMAC sessions, idle lock
server/db.mjs          SQLite schema and migrations (node:sqlite, WAL)
server/queue.mjs       Local (concurrency 1, text-first) & cloud (concurrency 2) queues
server/text.mjs        Ollama & OpenAI /v1 streaming client, chat & draft writers
server/image.mjs       mflux subprocess runner, tqdm progress parser, time estimator
server/posts.mjs       Post scheduling, tag normalization, #ai export formatter
server/video/          Video provider interface, Venice adapter, resumable cloud job
server/guard.mjs       Hardcoded content red-line checks
server/media.mjs       Thumbnails, first-frame JPEG encoding, Range media streaming
server/secrets.mjs     0600 secrets.json store
web/                   Zero-build ES module frontend
test/                  node:test suite and fake backends
scripts/               macOS LaunchAgent install/uninstall & password reset
```

## License

[MIT](LICENSE)
