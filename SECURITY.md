# Security Policy

## Handling Secrets & Private Configuration

Never commit secrets, personal identifiers, or runtime data to version control. The following files and directories are excluded by `.gitignore` and must remain local only:

- `.env` (Discord bot token, LLM API keys, Plane API key, search/image-gen keys, webhook URLs, channel/user IDs)
- `config/plane-members.json` (team member Discord IDs and Plane UUID mappings)
- `d2d-client/config.json` (Discord webhook URL/token, internal LAN/Tailscale IPs, Plane API key)
- `brand/brand-guideline.json` & proprietary brand assets in `brand/assets/`
- `data/`, `logs/`, `exports/` (conversation state, D2D reports, auth sessions, usage logs)

## Built-in Security Safeguards

- **Log Redaction:** Registered tokens, API keys, and webhook URLs are automatically redacted before writing logs.
- **Process Verification:** `npm stop` validates the target process command line before sending termination signals.
- **Prompt Injection Neutralization:** User-supplied text cannot forge system context headers (`[KONTEKS]`, `[METADATA LAMPIRAN]`, `[VALIDASI BRAND]`, `[PERSONA KHUSUS PENGGUNA TERVERIFIKASI]`, etc.).
- **Strict Role & Member Isolation:** Admin-only commands (`/model`), design ticket actions, D2D OTP authentication (SHA-256 hashed Bearer tokens + 5-attempt lockout), and Plane issue isolation verify identity server-side.
- **Read-Only Agent Sandboxing:** Optional Google Antigravity CLI (`agy`) calls strip sensitive environment variables and deny write/shell tools.

## Reporting a Vulnerability

If you discover a security issue or accidental credential exposure, please report it privately to the repository maintainer rather than opening a public issue. Rotate any exposed Discord tokens, webhooks, or API keys immediately.
