# Altair Launcher

<p align="center">
  <img src="../docs/images/feature-altair-launcher.jpg" alt="Altair Launcher Windows Electron Control Panel" width="95%" />
</p>

Windows Electron control panel for managing the **Altair Discord Bot** locally with zero terminal friction.

## Key Capabilities

- **Bot Lifecycle Control:** Start (`node src/index.js`), Dev (`node --watch src/index.js`), and graceful Stop (with 5-second fallback process-tree termination), live stdout/stderr streaming, duplicate-instance guard, and auto-restart support.
- **Embedded Terminal (`Ctrl+2`):** Lazy-loaded pseudo-terminal powered by `node-pty` + `@xterm/xterm` over Windows ConPTY (Windows 10 1809+ / 11). Supports multi-tab shells (PowerShell, CMD, Git Bash, WSL), one-click Google Antigravity CLI (`agy`) launch, search (`Ctrl+Shift+F`), font scaling, copy/paste, and clean PTY process-tree shutdown.
- **API Key & Model Manager:** Masked API key switcher (keeps all configured pool keys intact), one-click **Test Key** verification, and runtime `LLM_MODEL` selection.
- **Local Rate-Limit Tracker:** Tracks bot request attempts and token counts (`[[USAGE]]` events persisted to `data/usage.jsonl`) for rolling-minute RPM/TPM and Pacific Time calendar-day RPD against editable per-model quota values in `models.config.json`.
- **Announcements Drafter:** Generates formatted Discord announcements through the managed bot over IPC and delivers them to channel IDs configured in `ANNOUNCEMENT_CHANNEL_IDS` after human review.
- **Daily Reminders & D2D Monitor:** Configure scheduled daily reminders, monitor team D2D submission status, and export plain-text recaps.
- **Bilingual UI:** Instant English (`en`) and Indonesian (`id`) interface switching with `BOT_LANG` sync.

## Development Setup

1. Install **Node.js 22+** (Windows 10 1809+ required for ConPTY).
2. Install dependencies and launch:
   ```powershell
   cd altair-launcher
   npm install
   npm start
   ```
3. On first launch, select the root Altair bot folder containing `Altair.cmd`, `.env`, `package.json`, and `node_modules`.

## Building Windows Executables

```powershell
cd altair-launcher
npm install
npm run build:win
```

Outputs are generated in `altair-launcher/dist/`:
- `Altair-Launcher.exe` (portable executable)
- `Altair-Launcher-Setup.exe` (NSIS installer)

## Running Tests

```powershell
cd altair-launcher
node --test tests/botEnv.test.cjs tests/locales.test.cjs tests/usageMetrics.test.cjs
```
