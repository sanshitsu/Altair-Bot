# D2D Member Launcher & LAN Hub (`d2d-client`)

<p align="center">
  <img src="../docs/images/altair-d2d-client-ui.jpg" alt="D2D Member Launcher with Discord DM OTP & Plane Sync" width="95%" />
</p>

A lightweight standalone desktop application and local Team Sync / OTA Update server for daily-to-daily (D2D) task reporting synchronized with the **Altair Discord Bot** and **Plane** — without distributing the Discord bot token, `.env`, or AI API keys to team members.

## Key Features

- **1-List Daily Task Management:** Create, categorize, prioritize, and update daily tasks (`Plan`, `On Progress`, `Blocker`, `Done`) with deadline urgency indicators and automatic unfinished-task carryover (Auto-Backlog).
- **Discord DM OTP Authentication & RBAC:** Members sign in with their Discord User ID and a 6-digit OTP delivered via Discord DM (with 5-attempt lockout, SHA-256 hashed Bearer sessions, and auto-deleting OTP DMs). Leaders/co-leaders gain read/delegation views while members can only modify their own workspace.
- **Bidirectional Plane Sync with Strict Isolation:** Pulls only issues assigned to the logged-in member's verified Plane UUID (`config/plane-members.json`) and supports pushing status transitions back to Plane with assignee verification.
- **Discord Webhook Publishing & Live Edits:** Posts formatted D2D reports directly to a configured Discord Webhook and edits the same daily message on revisions.
- **Standalone LAN / Tailscale OTA Update Server:** Hosts live UI/logic updates on port `3847` with SHA-256 checksum verification and automatic rollback on corruption (never serves `.env`, `config.json`, or host entrypoints).

## Setup & Packaging

1. **Install dependencies and build `D2D-Multimedia.exe`:**
   ```powershell
   cd d2d-client
   npm install
   npm run build:exe
   ```
   *(Or double-click `build-exe.cmd` on Windows.)* Outputs appear in `d2d-client/dist/`.

2. **Configure `config.json` (never commit this file):**
   - Create a Discord Webhook in your D2D channel (*Server Settings → Integrations → Webhooks*).
   - Copy `config.example.json` to `config.json` (and into `dist/config.json` when packaging).
   - Fill in your `webhookUrl`, `updateServerUrls`, team `members`/`memberDiscordIds`/`memberRoles`, and optional `plane` settings.
   - Add `D2D_WEBHOOK_ID=<your_webhook_id>` to the main Altair bot's `.env` so Altair verifies incoming webhook reports.

3. **Start the LAN Hub & OTA Server on the host PC:**
   Run `D2D-Server.cmd` (or `start-update-server.cmd`). For remote WFH access over Tailscale, see [`TAILSCALE-GUIDE.md`](./TAILSCALE-GUIDE.md).

## Running Tests

```powershell
cd d2d-client
node --test tests/d2dClient.test.cjs tests/otaUpdate.test.cjs tests/planeIsolation.test.cjs tests/teamHubRbac.test.cjs
```
