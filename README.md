# Smart TV OS & Phone Remote

A locally hosted Smart TV interface and Wi-Fi Phone Remote built with **Node.js**, **Express**, **Socket.io**, **Puppeteer**, and **QRCode**. Turn an old laptop connected to a TV/monitor into a couch-friendly Smart TV controlled entirely from your phone.

## Features

- **10-Foot Smart TV Interface (`/tv`)**: Dark-mode grid with high-contrast focus glow, dynamic ambient backdrop, live clock, expandable QR code pairing card, and an **+ Add Website** modal (auto-fetches title and favicon).
- **Mobile-First Phone Remote (`/remote`)**:
  - **Nav & Trackpad Tab**: D-Pad (`Up`, `Down`, `Left`, `Right`, `OK`), Home, Back, Reload, Add URL, Send Text/Keyboard input, and a Touchpad (swipe to scroll active webpage, tap to click, plus toggleable Cursor mode).
  - **Media Deck Tab**: Auto-switches when a video starts playing; controls Play/Pause, `-10s`, `+10s`, seek bar, `Vol -`, `Vol +`, `Mute`, and `Fullscreen`.
- **Existing Chrome Tab Control**: Opens apps as new tabs inside your already-installed Google Chrome browser (no separate Chrome for Testing window). Load the included `extension/` folder once in `chrome://extensions` for full tab-level media, scroll, click, and Home/Back remote control.
- **Local Persistence**: Saved shortcuts persist in `apps.json`.

## Setup & Run

```powershell
npm install
node server.js
```

On Windows, you can also double-click `launch-tv.bat` to start the server and open `http://localhost:3000/tv`.

### Optional (Recommended): Enable Full Remote Control in Your Existing Chrome Tabs
1. Open `chrome://extensions` in your Google Chrome browser.
2. Enable **Developer mode** (top-right).
3. Click **Load unpacked** and select the `extension` folder inside `smart-tv-remote`.

Once loaded, pressing **OK** opens YouTube, JioHotstar, Amazon Prime, or any added site as a new tab in your existing Chrome window, and **Home** closes that tab and returns to `/tv`.

Then:
1. Press `F11` on your laptop browser for fullscreen TV mode.
2. Scan the on-screen QR code with your phone (on the same Wi-Fi) to open `http://<your-local-ip>:3000/remote`.

> **Windows Firewall Note:** Allow inbound TCP traffic on port `3000` for **Private** networks so your phone can reach the server over Wi-Fi.
