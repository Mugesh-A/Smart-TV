# Smart TV OS & Phone Remote

A locally hosted Smart TV interface and Wi-Fi Phone Remote built with **Node.js**, **Express**, **Socket.io**, **Puppeteer**, and **QRCode**. Turn an old laptop connected to a TV/monitor into a couch-friendly Smart TV controlled entirely from your phone.

## Features

- **10-Foot Smart TV Interface (`/tv`)**: Dark-mode grid with high-contrast focus glow, dynamic ambient backdrop, live clock, expandable QR code pairing card, and an **+ Add Website** modal (auto-fetches title and favicon).
- **Mobile-First Phone Remote (`/remote`)**:
  - **Nav & Trackpad Tab**: D-Pad (`Up`, `Down`, `Left`, `Right`, `OK`), Home, Back, Reload, Add URL, Send Text/Keyboard input, and a Touchpad (swipe to scroll active webpage, tap to click, plus toggleable Cursor mode).
  - **Media Deck Tab**: Auto-switches when a video starts playing; controls Play/Pause, `-10s`, `+10s`, seek bar, `Vol -`, `Vol +`, `Mute`, and `Fullscreen`.
- **Full-Screen Website Launcher**: Launches external streaming sites (YouTube, JioHotstar, Amazon Prime, and custom URLs) in Puppeteer kiosk/fullscreen mode with a persistent browser profile (`chrome-profile/`) so logins stay saved.
- **Local Persistence**: Saved shortcuts persist in `apps.json`.

## Setup & Run

```powershell
npm install
node server.js
```

On Windows, you can also double-click `launch-tv.bat` to start the server and open `http://localhost:3000/tv`.

Then:
1. Press `F11` on your laptop browser for fullscreen TV mode.
2. Scan the on-screen QR code with your phone (on the same Wi-Fi) to open `http://<your-local-ip>:3000/remote`.

> **Windows Firewall Note:** Allow inbound TCP traffic on port `3000` for **Private** networks so your phone can reach the server over Wi-Fi.
