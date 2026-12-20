# Changelog

All notable changes to the **Altair** ecosystem are documented here.

## [2.1.0] — Public Open-Source Release

### Added
- **Multimodal Creative QC & Brand Validation:** Automated CIEDE2000 color palette verification, reference logo attachment, typography/layout review, and unlimited-size media processing (auto-resizing + Gemini Files API for videos).
- **Multi-Provider LLM Engine:** Auto-detection and cross-provider failover across Google AI Studio (`gemini`), Groq (`groq`), OpenRouter (`openrouter`), and OpenAI-compatible endpoints with per-(key, model) rate-limit cooldowns.
- **Design Ticketing & Local Python Intent Router:** Fast local intent classification (`python/intent_router.py`), cross-channel attachment forwarding, and role-gated thread workflow buttons.
- **Autonomous Code & AI Media Tools:** `/kode` standalone code/game file attachment generator, multi-provider image generation (`buat_gambar`), web/image search (`cari_gambar`), and curated Altair + anime Tenor GIFs (`/gif`).
- **D2D Reporting & Plane Integration:** Private daily D2D threads (`/d2d`), automated cron reminders & plain-text recaps (`/rekap-d2d`), and strict per-member Plane task isolation (`/plane`).
- **Altair Launcher (`altair-launcher/`):** Windows Electron desktop control panel with embedded ConPTY terminal, API key/model manager, local RPM/TPM/RPD rate-limit tracker, announcement drafter, and D2D monitor.
- **D2D Member Launcher & LAN Hub (`d2d-client/`):** Standalone desktop client with Discord DM OTP authentication, RBAC, bidirectional Plane sync, Discord Webhook publishing, and LAN/Tailscale OTA updates.
- **GitHub Actions CI:** Automated offline test execution across Core Bot, Altair Launcher, and D2D Client.
