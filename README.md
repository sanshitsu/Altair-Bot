<p align="center">
  <img src="./docs/images/altair-hero-banner.jpg" alt="Altair — Multimedia Creative QC, Task & Team Productivity Discord Bot" width="100%" />
</p>

<h1 align="center">Altair</h1>

<p align="center">
  <strong>Multimedia Creative QC, Brand Validation, Task Ticketing, D2D Reporting &amp; Plane Sync Discord Bot + Electron Desktop Companions</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Tests-592%20passing-3fb950?logo=checkmarx&logoColor=white" alt="Tests: 592 passing" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=node.js&logoColor=white" alt="Node.js 22+" />
  <img src="https://img.shields.io/badge/Python-3.8%2B-3776AB?logo=python&logoColor=white" alt="Python 3.8+" />
  <img src="https://img.shields.io/badge/discord.js-v14-5865F2?logo=discord&logoColor=white" alt="discord.js v14" />
  <img src="https://img.shields.io/badge/Electron-Desktop%20Companions-47848F?logo=electron&logoColor=white" alt="Electron Companions" />
  <img src="https://img.shields.io/badge/License-ISC-blue.svg" alt="License: ISC" />
</p>

<p align="center">
  <a href="#ecosystem-overview">Ecosystem</a> •
  <a href="#key-features">Features</a> •
  <a href="#desktop-companions-preview">Desktop Apps</a> •
  <a href="#slash-commands--context-menus">Commands</a> •
  <a href="#architecture">Architecture</a> •
  <a href="#quick-start">Quick Start</a> •
  <a href="#testing">Testing</a> •
  <a href="#security--secret-hygiene">Security</a>
</p>

---

**Altair** (*Gunpuku no Princess* — inspired by *Re:Creators*) is a modular Discord bot and desktop companion ecosystem built for creative/multimedia teams and communities. Powered by Node.js 22+, Python 3.8+, and multi-provider LLMs, Altair combines **visual Creative QC**, **automated brand guideline validation**, **design ticketing**, **daily-to-daily (D2D) reporting with Plane sync**, **AI image search & generation**, **autonomous code/game file delivery**, and two dedicated Windows Electron desktop companions.

> **Security & Privacy First:** This repository contains zero credentials, API keys, webhooks, or personal server IDs. All tokens, channel/role IDs, brand guidelines, and team mappings are loaded strictly from local configuration files ignored by Git (`.env`, `config/plane-members.json`, `d2d-client/config.json`, `brand/brand-guideline.json`).

---

## Ecosystem Overview

| Component | Path | Description |
|---|---|---|
| **Altair Core Bot** | [`src/`](./src) & [`python/`](./python) | Main Discord bot with slash commands, `@mention` conversations, multimedia QC, task ticketing, D2D reporting, Plane sync, and scheduled reminders. |
| **Altair Launcher** | [`altair-launcher/`](./altair-launcher) | Windows Electron desktop control panel with live bot lifecycle controls, embedded ConPTY terminal (`node-pty` + `xterm.js`), API key/model switcher, local rate-limit tracker, announcement drafter, reminder scheduler, and D2D monitor. |
| **D2D Member Launcher & LAN Hub** | [`d2d-client/`](./d2d-client) | Lightweight standalone Electron client for team members to manage daily D2D tasks, sync bidirectionally with Plane, authenticate via Discord DM OTP (RBAC), and receive live LAN/Tailscale OTA updates—without needing the bot token or AI API keys. |

---

## Key Features

### 1. Creative QC & Multimedia Media Analysis
- **Image & Video Inspection:** Reviews typography/typos, visual hierarchy, contrast, safe zones, composition, and brief compliance across single or multi-slide uploads.
- **No Artificial File Size Cap:** Large images are automatically resized (JPEG 2560px → 896px) to fit inline model budgets while reporting original dimensions; images >64 MB stream to disk. Videos use inline payloads for small clips or the **Gemini Files API** for larger files, with MP4/MOV duration parsed directly from `mvhd` atoms.
- **Unsupported Raw File Detection:** Detects `.PSD`, `.PSB`, `.AI`, and `.FIG` uploads and prompts designers to export raster previews for visual inspection.
- **Brief Auditor & Design Sparring:** Evaluates creative briefs against 5 mandatory elements (dimensions/format, final copy, objective, required assets, references/deadline) and provides layout/palette/font-pairing/technical software guidance.

### 2. Automated Brand Guideline Validation
- Configurable via `brand/brand-guideline.json` (hot-reloaded automatically without restarting the bot).
- **Color Palette Matching (CIEDE2000 ΔE):** Extracts dominant colors from uploaded artwork and compares them against official brand Hex/CMYK swatches.
- **Logo & Visual Asset Fingerprinting:** Compares and attaches up to 3 official brand reference assets so the model can inspect visual consistency.
- **Font Policy Context:** Injects licensed fonts and forbidden font rules into the review context.

<p align="center">
  <img src="./docs/images/altair-creative-qc.jpg" alt="Altair Creative QC & CIEDE2000 Brand Validation in Discord" width="92%" />
  <br />
  <em>Visual Creative QC, CIEDE2000 brand palette verification, prioritized revisions, and interactive follow-up buttons inside Discord.</em>
</p>

### 3. Multi-Provider AI Engine & Resilience
- **Supported Providers:**
  - **Google AI Studio (`gemini`)** — supports multi-key rotation, per-model fallback, and video analysis.
  - **Groq (`groq`)** — auto-detected from `gsk_*` key prefix with automatic vision-model routing when images are attached.
  - **OpenRouter (`openrouter`)** — auto-detected from `sk-or-v1-*` key prefix.
  - **OpenAI-Compatible (`openai`)** — connect local or custom endpoints via `LLM_BASE_URL` (e.g., Ollama).
- **Cross-Provider Failover & Key Pooling:** Comma-separated API keys rotate automatically; rate-limited keys cool down **per (key, model)** while rejected keys cool down globally before failing over to backup providers (`GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`).
- **Real Timeouts & Streaming:** End-to-end `AbortSignal` timeouts cover both headers and response bodies; answers stream progressively and switch cleanly to formatted embeds or chunked Markdown without breaking code fences or Unicode surrogate pairs (emoji).
- **Optional Google Antigravity CLI (`agy`) Bridge:** Supports `auto`, `always`, `tool`, and `direct` reasoning companion modes with read-only sandboxing and secret env stripping.

### 4. Design Ticketing & Local Python Intent Router
- **Zero-Latency Routing:** Casual greetings and general chat go straight to conversation mode; explicit task keywords create tickets immediately; ambiguous work requests are classified locally by [`python/intent_router.py`](./python/intent_router.py) with a safe fallback to chat.
- **Automated Ticket Threads:** Creates structured public threads in the configured `TASK_CHANNEL_ID`, copies cross-channel briefs/attachments (up to 10 files / 25 MB each / 50 MB total), and links back to the origin channel.
- **Role-Gated Workflow Controls:** Interactive **Assign To**, **Mark Done**, and **Close Ticket** (lock & archive) buttons restricted to the requester, server admins, or members with roles in `DESIGN_TEAM_ROLE_IDS`.

### 5. Autonomous Code & Game File Generator (`/kode` & `@mention`)
- Generates complete, runnable code files (HTML, CSS, JS, TS, Python, JSON, SVG, SQL, PHP, Markdown, etc.) and offline single-file HTML5 canvas/Web Audio games via the `buat_file_kode` tool.
- Delivers generated files directly as Discord attachments with size validation and safety guardrails.

<p align="center">
  <img src="./docs/images/altair-tools-tickets.jpg" alt="Altair Design Ticketing, Autonomous Code File Delivery & AI Image Generation" width="92%" />
  <br />
  <em>Automated design ticket threads with role-gated buttons (left) alongside autonomous <code>/kode</code> file attachments and AI image generation (right).</em>
</p>

### 6. Image Search, AI Image Generation & Expressive GIFs
- **Web & Image Search:** Supports Brave Search (strict SafeSearch), Openverse, Wikimedia Commons, and Indonesian Wikipedia topic summaries, delivering images as Discord attachments with source links.
- **AI Image Generation:** Multi-provider pipeline (`auto` → Antigravity / Gemini Image / Pollinations.ai / OpenAI-compatible) supporting aspect ratios (`1:1`, `16:9`, `9:16`, `4:3`, `3:4`) and safety filtering.
- **Contextual GIFs & Stickers (`/gif`):** Curated Altair (*Re:Creators*) reaction catalog plus Tenor anime GIF/sticker search with per-conversation cooldowns (`GIF_REPLY_COOLDOWN_MS`) and automatic suppression during formal QC/audit reports.

### 7. Daily-to-Daily (D2D) Reporting, Reminders & Plane Sync
- **Private D2D Threads (`/d2d`):** Opens per-member daily private threads (including yesterday's report before the 09:30 cutoff), groups tasks under Main Tasks, tracks statuses (`Plan`, `On Progress`, `Blocker`, `Done`), and publishes formatted individual reports.
- **Automated Daily Schedules (`node-cron`):**
  - `09:00`, `12:00`, `18:00`, `19:00` — Persona-generated daily work reminders.
  - `09:30` — Automated team D2D recap (embeds + plain-text `.txt` attachment) sent via DM to `D2D_RECAP_DM_USER_IDS`, plus morning deadline reminders.
  - `15:30` — Afternoon deadline check-in.
  - `18:50` — Evening D2D report prompt with attachment & quick-open button.
- **Plane REST API Integration (`/plane`):** Strict per-member task isolation mapped via `config/plane-members.json` (members see only their own assigned issues; leads can view team summaries), with idempotent D2D sync and bidirectional status updates in `d2d-client`.
- **D2D Webhook Sync:** Listens for verified D2D Member Launcher webhooks (`D2D_WEBHOOK_ID`) to keep Discord, D2D storage, and recaps synchronized.

### Desktop Companions Preview

#### Altair Launcher (Admin Control Panel & ConPTY Terminal)
<p align="center">
  <img src="./docs/images/altair-launcher-ui.jpg" alt="Altair Launcher Windows Electron Control Panel" width="92%" />
  <br />
  <em>Manage bot lifecycle, masked API key pools, local RPM/TPM/RPD rate-limit tracking, D2D status, and embedded ConPTY terminal sessions from one desktop dashboard.</em>
</p>

#### D2D Member Launcher & LAN/Tailscale Hub
<p align="center">
  <img src="./docs/images/altair-d2d-client-ui.jpg" alt="D2D Member Launcher with Discord DM OTP & Plane Sync" width="92%" />
  <br />
  <em>Standalone daily task workspace with Discord DM OTP authentication, strict per-member Plane isolation, Discord Webhook publishing, and automatic OTA updates.</em>
</p>

### 8. Conversation Memory, Interactive Controls & Hardening
- **Sliding-Window Memory + Rolling Topic Archive:** Configurable per-user or shared per-channel (`SESSION_SCOPE`), with TTL/LRU cleanup, optional atomic disk persistence (`SESSION_PERSIST`), and token-efficient `[Ctx: ...]` channel history.
- **Interactive Follow-up Buttons:** **Retry**, **Revision Checklist** (distills QC findings into a designer checklist), and **Reset Memory** (requester-only, 30-minute expiry).
- **Security & Single-Instance Protection:** Exclusive PID lockfile with command-line process verification on `npm stop`, 5-minute duplicate event deduplication, atomic concurrency limiter, prompt-label injection sanitization, and automatic secret redaction in logs.

---

## Slash Commands & Context Menus

### Creative QC & Channel Task Commands
| Command | Purpose |
|---|---|
| `/kolase` | QC & guidance for multi-product collages, censoring, or image cutout revisions |
| `/digital-design` | QC for social feeds (4:5, 1:1, 9:16), announcements, and monthly calendars |
| `/single-printing` | QC for acrylic standees, X-banners/roll-ups, store displays, and wall graphics |
| `/promo-design` | QC for thematic sales, flash sales, pre-order campaigns, and giveaways |
| `/offset-printing` | QC for packaging boxes, folded brochures, paper bags, postcards, and promo fans |
| `/event-design` | QC for stage backdrops, booth branding, signage/wayfinding, and event key visuals |
| `/cek-desain` | Create a design QC ticket thread with notes, file, and optional deadline |
| `/buat-task` | Create a new design task ticket thread with brief, reference, and deadline |
| `/task-ticket` | Create a quick task ticket from a brief and/or image attachment |
| **Right-click → Apps → QC Gambar Ini** | Context menu to run visual Creative QC on any message containing images |

### General, AI Tools & Productivity Commands
| Command | Purpose |
|---|---|
| `/audit-brief` | Audit a creative brief for missing requirements and clarity |
| `/brainstorm` | Generate visual concepts, color palettes (Hex), and typography pairings |
| `/teknis` | Step-by-step design software troubleshooting (Photoshop, Illustrator, Figma, etc.) |
| `/chat` | Direct conversation with Altair (supports web/image search, image gen, code files, mentions) |
| `/kode` | Generate complete code files or standalone HTML5 mini-games attached directly to Discord |
| `/gif` | Send curated Altair reaction GIFs or anime Tenor GIFs/stickers by topic |
| `/d2d` | Open or submit your daily D2D private thread report |
| `/rekap-d2d` | Generate a plain-text (`.txt`) team D2D recap (with optional immediate DM delivery) |
| `/plane` | Inspect or sync your Plane tasks to today's D2D report (team view for leads) |
| `/model` | *(Admin only)* View key pool status or hot-switch the active LLM model at runtime |
| `/status` | Display bot health, active provider/model, memory stats, and concurrency status |
| `/reset` | Clear your active conversation memory |
| `/help` | Show Altair's command and usage guide |

---

## Architecture

```mermaid
flowchart LR
    U["Discord Server\n(@mention / Slash / Context Menu)"] <--> BOT["Altair Core Bot\n(Node.js 22 + discord.js v14)"]
    BOT --> PY["Python Intent Router\n(python/intent_router.py)"]
    BOT --> LLM["Multi-Provider LLM Router\n(Gemini · Groq · OpenRouter · OpenAI)"]
    BOT --> BRAND["Brand QC & Media Engine\n(CIEDE2000 · sharp · Gemini Files)"]
    BOT <--> PLANE["Plane REST API\n(Strict Per-Member Isolation)"]
    LAUNCHER["Altair Launcher\n(Electron Admin Panel + ConPTY)"] <-->|IPC & Usage Stream| BOT
    D2D["D2D Member Launcher\n(Standalone Electron App)"] <-->|Discord DM OTP + OTA| HUB["D2D LAN / Tailscale Hub\n(RBAC & Team Sync)"]
    D2D -->|Verified Webhook| U
    D2D <--> PLANE
```

```text
Altair/
├── src/
│   ├── index.js                 # Bot bootstrap, single-instance lock, IPC & scheduler startup
│   ├── config.js                # Environment loader, provider auto-detection & secret registration
│   ├── bot/                     # Command registration & PID lifecycle guards
│   ├── commands/                # Modular slash & context-menu command definitions
│   ├── events/                  # Discord messageCreate & interactionCreate routers
│   ├── handlers/                # Mention flow, LLM interaction runner, buttons, D2D, task workflow, AI tools
│   ├── services/                # LLM router, providers (Gemini/OpenAI-compat), media, brand QC, Plane, D2D, GIFs, image search/gen
│   ├── prompts/                 # Altair persona prompt, task checklists & code/game module
│   ├── locales/                 # Indonesian (id) & English (en) localization bundles
│   ├── ui/                      # Embeds, interactive components, responder & reply store
│   └── utils/                   # Logger (with redaction), message splitter, sanitizer, timing
├── python/
│   └── intent_router.py         # Local Python intent classifier for ambiguous work vs. chat routing
├── scripts/                     # CLI helpers (deploy-commands, manage, stop, fetch-plane-members)
├── brand/                       # Brand guideline example & reference assets folder
├── config/                      # Plane member mapping example (`plane-members.example.json`)
├── altair-launcher/             # Windows Electron control panel + embedded ConPTY terminal
├── d2d-client/                  # Standalone Electron D2D client + LAN/Tailscale OTA & RBAC Team Hub server
└── tests/                       # Comprehensive offline Node.js unit & integration test suites
```

---

## Quick Start

### Prerequisites
- **Node.js 22+** (22.15+ recommended)
- **Python 3.8+** available in `PATH` (`python` or configured via `PYTHON_EXECUTABLE`)
- A Discord Bot Application with **Message Content Intent** enabled, invited using scopes `bot` and `applications.commands`.

### 1. Install & Configure the Core Bot
```bash
npm install
cp .env.example .env
```
Edit `.env` and fill in at minimum:
- `DISCORD_TOKEN`
- `LLM_API_KEY` (supports Gemini `AIza*`, Groq `gsk_*`, OpenRouter `sk-or-v1-*`, or OpenAI-compatible keys)
- Optional channel/role IDs (`TARGET_CHANNEL_ID`, `TASK_CHANNEL_ID`, `D2D_REMINDER_CHANNEL_ID`, `D2D_RECAP_DM_USER_IDS`, `DESIGN_TEAM_ROLE_IDS`, `ADMIN_USER_IDS`, `ANNOUNCEMENT_CHANNEL_IDS`)

Optional setup files:
- **Brand Validation:** Copy `brand/brand-guideline.example.json` → `brand/brand-guideline.json` and add your brand colors, fonts, and reference logos in `brand/assets/`.
- **Plane Integration:** Copy `config/plane-members.example.json` → `config/plane-members.json` and map Discord User IDs to Plane User UUIDs (or use `node scripts/fetch-plane-members.cjs` after setting `PLANE_API_KEY` and `PLANE_WORKSPACE_SLUG` in `.env`).

### 2. Run Tests & Start the Bot
```bash
# Run offline unit & integration tests
npm test

# Start the bot
npm start

# Development mode (auto-reload)
npm run dev

# Interactive terminal menu / graceful stop
npm run manage
npm stop
```
On Windows, you can also run `Altair.cmd` directly (`Altair.cmd aktif`, `Altair.cmd dev`, `Altair.cmd stop`).

### 3. Desktop Companions (Optional)
- **Altair Launcher (Admin Control Panel):** See [`altair-launcher/README.md`](./altair-launcher/README.md).
- **D2D Member Launcher & LAN Hub:** See [`d2d-client/README.md`](./d2d-client/README.md) and [`d2d-client/TAILSCALE-GUIDE.md`](./d2d-client/TAILSCALE-GUIDE.md).

---

## Testing

All test suites run completely offline with mocked Discord/AI/HTTP clients and do not require real tokens or network access:

```bash
# Core Discord bot tests
npm test

# Altair Launcher tests
cd altair-launcher && node --test tests/botEnv.test.cjs tests/locales.test.cjs tests/usageMetrics.test.cjs

# D2D Member Launcher & RBAC/Plane isolation tests
cd d2d-client && node --test tests/d2dClient.test.cjs tests/otaUpdate.test.cjs tests/planeIsolation.test.cjs tests/teamHubRbac.test.cjs
```

---

## Security & Secret Hygiene

- Never commit `.env`, `config/plane-members.json`, `d2d-client/config.json`, `brand/brand-guideline.json`, `data/`, or `exports/`.
- All registered API keys, Discord tokens, webhook URLs, and Plane keys are automatically masked in application logs.
- See [`SECURITY.md`](./SECURITY.md) for deployment hardening tips and vulnerability reporting.

## Documentation & Community

- [`CHANGELOG.md`](./CHANGELOG.md) — Release history and feature highlights
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) — Development workflow and how to add slash commands
- [`SECURITY.md`](./SECURITY.md) — Secret hygiene, safeguards, and vulnerability reporting

## License

Released under the **ISC License** — see [`LICENSE`](./LICENSE) for details.
