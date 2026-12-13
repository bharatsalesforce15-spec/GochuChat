# Gochuchat

A minimal black-and-white 1-on-1 chat app for **iOS and Android** as a **Progressive Web App (PWA)** — no Apple App Store or Google Play Store, and no room codes or invite links required.

## How It Works

1. **One-Time Passcode:** Open Gochuchat on each phone, enter your name and the secret passcode **once**.
   - Set `CHAT_PASSCODE` in Render Environment Variables (recommended so tokens remain valid across free-tier restarts), **or** leave it unset and the first person to open the app creates the secret passcode right on their phone.
2. **Always Connected:** After entering the passcode once, your phone saves a signed token and goes straight into your shared chat every time you open the app.
3. **Max 2 Users + Notifications:** Only 2 users can connect at once, with typing indicators, SQLite message history, and optional Web Push / browser notifications.

---

## Run Locally

```bash
python3 server.py
```

Optional environment variables:
- `PORT` (default `8080`)
- `CHAT_DB_PATH` (default `./data/chat.db`)
- `CHAT_PASSCODE` (optional fixed passcode; if omitted, first-time setup creates one in-app)

---

## Host Free on Render.com (HTTPS + Web Push)

1. Push to GitHub and connect via [Render](https://render.com) → **New +** → **Blueprint** (`render.yaml` included).
2. In your Render service **Environment**, optionally add `CHAT_PASSCODE` (4+ characters) so your one-time passcode survives Render free-tier restarts.
3. Open the Render URL on iPhone (Safari → **Share** → **Add to Home Screen**) and Android (Chrome → **Install app**), tap the **Bell** icon to allow notifications, and enter your passcode once.
