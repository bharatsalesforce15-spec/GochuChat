# Gochuchat

A simple, free 1-on-1 chat app that runs on **iOS and Android** as a **Progressive Web App (PWA)** — no Apple App Store or Google Play Store required.

## Features

- **1-on-1 rooms (max 2 connected users)** with a short 6-character room code or shareable invite link
- **Real-time messaging, presence, and typing indicator** via Server-Sent Events (SSE) with automatic reconnect & auto-resume
- **Notifications**:
  - In-app chime + OS notifications when a tab/app is in the background
  - Full **Web Push notifications** (via `pywebpush` + auto-generated VAPID keys) so Android & iPhone (iOS 16.4+ added to Home Screen) can alert you when a message arrives
- **Recent message history** saved in SQLite

---

## Option 1: Run Locally on Your Wi-Fi

1. *(Optional for Web Push testing)* Install `pywebpush`:
   ```bash
   python3 -m pip install -r requirements.txt
   ```
   *(Works without `pywebpush` too — server boots with zero dependencies using browser notifications.)*
2. Start the server:
   ```bash
   python3 server.py
   ```
3. Open the printed **Wi-Fi URL** on your iPhone (Safari) and Android (Chrome).

---

## Option 2: Host 24/7 for Free on Render.com (HTTPS + Web Push)

This repo includes [render.yaml](render.yaml) and [requirements.txt](requirements.txt):

1. Push this repository to GitHub.
2. Create a free account at [Render](https://render.com) → **New +** → **Blueprint** (or **Web Service**), connect your repo, and select the **Free** plan.
3. Render installs `pywebpush`, runs `python3 server.py`, and gives you a permanent `https://...onrender.com` URL.

---

## Install & Enable Notifications on iPhone & Android

- **iPhone (iOS 16.4+ Safari):**
  1. Open the Gochuchat HTTPS link in Safari → tap **Share** → **Add to Home Screen**.
  2. Open **Gochuchat** from your Home Screen → enter a chat → tap the **Bell icon** in the top right and tap **Allow**.
- **Android (Chrome):**
  1. Open the Gochuchat HTTPS link → tap **⋮ menu** → **Install app** (or tap **Install Gochuchat App**).
  2. Enter a chat → tap the **Bell icon** in the top right and tap **Allow**.
