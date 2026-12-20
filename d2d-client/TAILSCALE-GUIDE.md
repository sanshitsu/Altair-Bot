# Remote Access Guide via Tailscale (D2D LAN Hub)

Tailscale lets remote / WFH team members connect securely to your host PC running the **D2D LAN Hub & OTA Update Server** (Team Sync, Discord DM OTP login, and automatic OTA updates) without exposing ports to the public internet.

## 1. Host PC Setup (Server Admin)

1. **Install & sign in to [Tailscale](https://tailscale.com/download/windows)** on the host PC running `D2D-Server.cmd`.
2. Ensure **port `3847`** is allowed in Windows Firewall (handled automatically by `setup-firewall-server.cmd` / `D2D-Server.cmd`).
3. Note your host PC's Tailscale IPv4 address (e.g., `100.64.0.10`) from the Tailscale tray menu or admin console.
4. **Share the host PC with team members** in the [Tailscale Admin Console](https://login.tailscale.com/admin/machines):
   - **Option A (Recommended — Share Machine):** Open the machine menu (`...`) → **Share...** → copy the invite link and send it to team members. Each member can sign in with their own personal Tailscale account and only sees the shared host.
   - **Option B (Single Tailnet):** Invite team members into the same tailnet (note free-plan user limits).
5. **Add your Tailscale URL to `d2d-client/config.json`** (and `dist/config.json`):
   ```json
   {
     "updateServerUrl": "http://your-server-host:3847",
     "updateServerUrls": [
       "http://your-server-host:3847",
       "http://192.0.2.10:3847",
       "http://100.64.0.10:3847"
     ]
   }
   ```
   The D2D client automatically probes all listed URLs and selects the fastest reachable endpoint (local LAN in-office, Tailscale when remote).

## 2. Team Member PC Setup

1. Install Tailscale for Windows and sign in.
2. Accept the machine share link sent by your admin.
3. Verify connectivity by opening `http://<HOST_TAILSCALE_IP>:3847/health` in a browser — it should return JSON with `"ok": true`.
4. Launch `D2D-Multimedia.exe` with the updated `config.json` in the same folder.

## Troubleshooting

- **Cannot reach `/health`:** Confirm the host PC is awake, Tailscale is **Connected** on both machines, `D2D-Server.cmd` is running, and Windows Firewall allows TCP port `3847`.
- **Keep `config.json` private:** Never publish your real Discord Webhook URL, Tailscale IP, or Plane API key in public repositories.
