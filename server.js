const express = require('express');
const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Server } = require('socket.io');
const { WebSocketServer } = require('ws');
const puppeteer = require('puppeteer');
const QRCode = require('qrcode');
const { WinInputController } = require('./win-input');

const winInput = new WinInputController();

const PORT = parseInt(process.env.PORT || '3000', 10);
const APPS_FILE = path.join(__dirname, 'apps.json');
const CHROME_PROFILE_DIR = path.join(__dirname, 'chrome-profile');

const DEFAULT_APPS = [
  {
    id: 'youtube',
    name: 'YouTube',
    url: 'https://www.youtube.com',
    icon: 'https://www.google.com/s2/favicons?domain=youtube.com&sz=128',
    accent: '#FF0033'
  },
  {
    id: 'jiohotstar',
    name: 'JioHotstar',
    url: 'https://www.hotstar.com',
    icon: 'https://www.google.com/s2/favicons?domain=hotstar.com&sz=128',
    accent: '#1F80E0'
  },
  {
    id: 'primevideo',
    name: 'Amazon Prime',
    url: 'https://www.primevideo.com',
    icon: 'https://www.google.com/s2/favicons?domain=primevideo.com&sz=128',
    accent: '#00A8E1'
  }
];

function defaultMediaState() {
  return {
    hasVideo: false,
    playing: false,
    muted: false,
    volume: 1,
    currentTime: 0,
    duration: 0,
    isFullscreen: false,
    title: ''
  };
}

/**
 * Pick the most likely LAN/Wi-Fi IPv4 address for phone pairing.
 */
function getLocalIpAddress() {
  if (process.env.HOST_IP) {
    return process.env.HOST_IP.trim();
  }

  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    for (const iface of addrs) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      if (iface.address.startsWith('169.254.')) continue; // APIPA link-local

      const lowerName = name.toLowerCase();
      let score = 0;

      if (/wi-?fi|wlan|wireless|airport/.test(lowerName)) score += 50;
      else if (/ethernet|en0|eth0/.test(lowerName)) score += 30;

      if (iface.address.startsWith('192.168.')) score += 40;
      else if (iface.address.startsWith('10.')) score += 25;
      else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(iface.address)) score += 20;

      if (/vethernet|virtual|vmware|vbox|wsl|hyper-v|docker|tailscale|zerotier|tun|tap/.test(lowerName)) {
        score -= 100;
      }

      candidates.push({ name, address: iface.address, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.length > 0 ? candidates[0].address : '127.0.0.1';
}

function loadApps() {
  try {
    if (!fs.existsSync(APPS_FILE)) {
      fs.writeFileSync(APPS_FILE, JSON.stringify(DEFAULT_APPS, null, 2), 'utf8');
      return [...DEFAULT_APPS];
    }
    const raw = fs.readFileSync(APPS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed;
    }
  } catch (err) {
    console.error('[apps.json] Failed to load, resetting to defaults:', err.message);
  }
  fs.writeFileSync(APPS_FILE, JSON.stringify(DEFAULT_APPS, null, 2), 'utf8');
  return [...DEFAULT_APPS];
}

function saveApps(apps) {
  const tmpFile = `${APPS_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(apps, null, 2), 'utf8');
  fs.renameSync(tmpFile, APPS_FILE);
}

function normalizeAndValidateUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    throw new Error('URL must be a string.');
  }
  let trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('URL cannot be empty.');
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are allowed.');
  }
  return parsed;
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function deriveAccentFromHost(hostname) {
  const palette = ['#38BDF8', '#818CF8', '#F472B6', '#34D399', '#FBBF24', '#FB7185', '#A78BFA', '#2DD4BF'];
  let hash = 0;
  for (let i = 0; i < hostname.length; i++) {
    hash = (hash * 31 + hostname.charCodeAt(i)) >>> 0;
  }
  return palette[hash % palette.length];
}

async function fetchSiteMetadata(parsedUrl) {
  const fallbackName = parsedUrl.hostname.replace(/^www\./i, '');
  const fallbackIcon = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(parsedUrl.hostname)}&sz=128`;

  let title = '';
  let icon = '';

  try {
    const response = await fetch(parsedUrl.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(4500),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml'
      }
    });

    const contentType = response.headers.get('content-type') || '';
    if (response.ok && contentType.includes('text/html')) {
      const html = (await response.text()).slice(0, 150000);

      const ogTitleMatch =
        html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i);
      const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);

      const rawTitle = (ogTitleMatch && ogTitleMatch[1]) || (titleMatch && titleMatch[1]) || '';
      if (rawTitle) {
        title = decodeHtmlEntities(rawTitle).replace(/\s+/g, ' ').trim().slice(0, 48);
      }

      const iconMatches = [...html.matchAll(/<link[^>]+rel=["'][^"']*(?:apple-touch-icon|icon)[^"']*["'][^>]*>/gi)];
      for (const m of iconMatches) {
        const hrefMatch = m[0].match(/href=["']([^"']+)["']/i);
        if (hrefMatch && hrefMatch[1]) {
          try {
            icon = new URL(hrefMatch[1], parsedUrl.toString()).toString();
            break;
          } catch (_) {
            // ignore malformed href
          }
        }
      }
    }
  } catch (_) {
    // Graceful fallback to hostname & Google favicon service
  }

  return {
    name: title || fallbackName,
    icon: icon || fallbackIcon,
    accent: deriveAccentFromHost(parsedUrl.hostname)
  };
}

// --- Express, Socket.io & Extension WebSocket Setup ---
const app = express();
const server = http.createServer(app);
server.setMaxListeners(50);
const io = new Server(server, {
  cors: { origin: '*' },
  destroyUpgrade: false
});
io.setMaxListeners(50);
const extWss = new WebSocketServer({ noServer: true });
extWss.setMaxListeners(50);
let extSocket = null;

function isExtensionConnected() {
  return Boolean(extSocket && extSocket.readyState === 1);
}

function sendToExtension(payload) {
  if (!isExtensionConnected()) return false;
  extSocket.send(JSON.stringify(payload));
  return true;
}

server.on('upgrade', (req, socket, head) => {
  const pathname = (req.url || '').split('?')[0];
  if (pathname === '/ext') {
    extWss.handleUpgrade(req, socket, head, (ws) => {
      extWss.emit('connection', ws, req);
    });
  } else if (!pathname.startsWith('/socket.io')) {
    socket.destroy();
  }
});

extWss.on('connection', (ws) => {
  extSocket = ws;
  tvState.extensionConnected = true;
  broadcastState();

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'app:opened') {
        tvState.mode = 'browser';
        tvState.isLaunching = false;
        tvState.currentUrl = msg.url || tvState.currentUrl;
        tvState.pageTitle = msg.title || tvState.pageTitle;
        broadcastState();
      } else if (msg.type === 'app:closed') {
        tvState.mode = 'home';
        tvState.activeApp = null;
        tvState.currentUrl = null;
        tvState.pageTitle = '';
        tvState.isLaunching = false;
        tvState.mediaState = defaultMediaState();
        broadcastState();
      } else if (msg.type === 'tab:state') {
        const prevJson = JSON.stringify(tvState.mediaState);
        const nextJson = JSON.stringify(msg.mediaState || defaultMediaState());
        const urlChanged = msg.url && msg.url !== tvState.currentUrl;
        const titleChanged = msg.title && msg.title !== tvState.pageTitle;

        if (msg.mediaState) tvState.mediaState = msg.mediaState;
        if (msg.url) tvState.currentUrl = msg.url;
        if (msg.title) tvState.pageTitle = msg.title;

        if (prevJson !== nextJson) {
          io.emit('media:state', tvState.mediaState);
        }
        if (urlChanged || titleChanged) {
          broadcastState();
        }
      }
    } catch (_) {
      // Ignore malformed extension messages
    }
  });

  ws.on('close', () => {
    if (extSocket === ws) {
      extSocket = null;
      tvState.extensionConnected = false;
      broadcastState();
    }
  });
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.redirect('/tv');
});

app.get('/tv', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'tv.html'));
});

app.get('/remote', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'remote.html'));
});

// --- Application State ---
let apps = loadApps();
let tvState = {
  mode: 'home', // 'home' | 'browser'
  selectedIndex: 0,
  gridColumns: 4,
  activeApp: null,
  currentUrl: null,
  pageTitle: '',
  isLaunching: false,
  launchError: null,
  mediaState: defaultMediaState(),
  connectedRemotes: 0,
  connectedTVs: 0,
  extensionConnected: false
};

let activeBrowser = null;
let tvPage = null;
let tvBrowserPromise = null;
let activePage = null;
const appPages = new Set();
let openedNativeTab = false;
let mediaPollTimer = null;
let cursorPos = { x: 640, y: 360 };
let cachedPairInfo = null;

function findSystemChromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium'
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return puppeteer.executablePath();
}

async function getPairInfo() {
  const localIp = getLocalIpAddress();
  const tvUrl = `http://${localIp}:${PORT}/tv`;
  const remoteUrl = `http://${localIp}:${PORT}/remote`;

  if (!cachedPairInfo || cachedPairInfo.remoteUrl !== remoteUrl) {
    const qrDataUrl = await QRCode.toDataURL(remoteUrl, {
      width: 320,
      margin: 1,
      color: {
        dark: '#0A0E17',
        light: '#FFFFFF'
      }
    });
    cachedPairInfo = {
      localIp,
      port: PORT,
      tvUrl,
      remoteUrl,
      qrDataUrl,
      extensionPath: path.join(__dirname, 'extension')
    };
  }
  return cachedPairInfo;
}

function getPublicState() {
  return {
    ...tvState,
    apps
  };
}

function broadcastState() {
  io.emit('tv:state', getPublicState());
}

function updateClientCounts() {
  let remotes = 0;
  let tvs = 0;
  for (const socket of io.sockets.sockets.values()) {
    if (socket.data.role === 'remote') remotes++;
    if (socket.data.role === 'tv') tvs++;
  }
  tvState.connectedRemotes = remotes;
  tvState.connectedTVs = tvs;
  broadcastState();
}

// --- Puppeteer Helpers ---
async function evaluateWithUserGesture(page, expression) {
  const client = await page.createCDPSession();
  try {
    const result = await client.send('Runtime.evaluate', {
      expression,
      userGesture: true,
      awaitPromise: true,
      returnByValue: true
    });
    return result?.result?.value;
  } finally {
    await client.detach().catch(() => {});
  }
}

async function inspectPageMediaState(page) {
  if (!page || page.isClosed()) return defaultMediaState();

  return page.evaluate(() => {
    const videos = Array.from(document.querySelectorAll('video'));
    if (videos.length === 0) {
      return {
        hasVideo: false,
        playing: false,
        muted: false,
        volume: 1,
        currentTime: 0,
        duration: 0,
        isFullscreen: Boolean(document.fullscreenElement),
        title: document.title || ''
      };
    }

    // Prefer an actively playing video, or the largest visible video element
    const scored = videos.map((v) => {
      const rect = v.getBoundingClientRect();
      const area = Math.max(0, rect.width) * Math.max(0, rect.height);
      const isPlaying = !v.paused && !v.ended && v.readyState >= 2;
      return { v, score: (isPlaying ? 1e9 : 0) + area };
    });
    scored.sort((a, b) => b.score - a.score);
    const v = scored[0].v;

    return {
      hasVideo: true,
      playing: !v.paused && !v.ended && v.readyState >= 2,
      muted: Boolean(v.muted),
      volume: typeof v.volume === 'number' ? Number(v.volume.toFixed(2)) : 1,
      currentTime: Number.isFinite(v.currentTime) ? Math.floor(v.currentTime) : 0,
      duration: Number.isFinite(v.duration) ? Math.floor(v.duration) : 0,
      isFullscreen: Boolean(document.fullscreenElement),
      title: document.title || ''
    };
  });
}

function startMediaPoller() {
  stopMediaPoller();
  mediaPollTimer = setInterval(async () => {
    if (tvState.mode !== 'browser' || !activePage || activePage.isClosed()) {
      return;
    }
    try {
      const [media, url, title] = await Promise.all([
        inspectPageMediaState(activePage),
        Promise.resolve(activePage.url()),
        activePage.title().catch(() => tvState.pageTitle)
      ]);

      const prevJson = JSON.stringify(tvState.mediaState);
      const nextJson = JSON.stringify(media);
      const urlChanged = url && url !== tvState.currentUrl;
      const titleChanged = title && title !== tvState.pageTitle;

      tvState.mediaState = media;
      if (url) tvState.currentUrl = url;
      if (title) tvState.pageTitle = title;

      if (prevJson !== nextJson) {
        io.emit('media:state', media);
      }
      if (urlChanged || titleChanged) {
        broadcastState();
      }
    } catch (_) {
      // Ignore transient errors during page navigations
    }
  }, 1000);
}

function stopMediaPoller() {
  if (mediaPollTimer) {
    clearInterval(mediaPollTimer);
    mediaPollTimer = null;
  }
}

function attachPageListeners(page) {
  page.on('close', async () => {
    appPages.delete(page);
    if (page === tvPage) {
      tvPage = null;
    }
    if (activeBrowser && activePage === page) {
      if (appPages.size > 0) {
        const remaining = Array.from(appPages).filter((p) => !p.isClosed());
        if (remaining.length > 0) {
          activePage = remaining[remaining.length - 1];
          await activePage.bringToFront().catch(() => {});
          return;
        }
      }
      await closeActiveBrowser();
    }
  });
}

async function closeActiveBrowser(closeWholeWindow = false) {
  stopMediaPoller();
  const pagesToClose = Array.from(appPages);
  appPages.clear();
  activePage = null;

  tvState.mode = 'home';
  tvState.activeApp = null;
  tvState.currentUrl = null;
  tvState.pageTitle = '';
  tvState.isLaunching = false;
  tvState.mediaState = defaultMediaState();
  broadcastState();

  for (const p of pagesToClose) {
    if (p && p !== tvPage && !p.isClosed()) {
      await p.close().catch(() => {});
    }
  }

  if (closeWholeWindow) {
    const browserToClose = activeBrowser;
    activeBrowser = null;
    tvPage = null;
    if (browserToClose) {
      await browserToClose.close().catch(() => {});
    }
    return;
  }

  if (tvPage && !tvPage.isClosed()) {
    await tvPage.bringToFront().catch(() => {});
  }
}

async function ensureTvBrowser() {
  if (activeBrowser && activeBrowser.connected) {
    if (!tvPage || tvPage.isClosed()) {
      const pages = await activeBrowser.pages().catch(() => []);
      tvPage = pages.find((p) => !appPages.has(p)) || (await activeBrowser.newPage());
      if (!tvPage.url().includes(`localhost:${PORT}/tv`)) {
        await tvPage.goto(`http://localhost:${PORT}/tv`, { waitUntil: 'domcontentloaded' }).catch(() => {});
      }
    }
    return activeBrowser;
  }

  if (tvBrowserPromise) {
    return tvBrowserPromise;
  }

  tvBrowserPromise = (async () => {
    const executablePath = findSystemChromePath();
    console.log(`[Browser] Launching ${executablePath}`);

    const browser = await puppeteer.launch({
      executablePath,
      headless: false,
      defaultViewport: null,
      userDataDir: CHROME_PROFILE_DIR,
      ignoreDefaultArgs: ['--enable-automation'],
      args: [
        '--start-fullscreen',
        '--no-first-run',
        '--no-default-browser-check',
        '--autoplay-policy=no-user-gesture-required',
        '--disable-infobars',
        '--disable-session-crashed-bubble',
        '--disable-features=TranslateUI'
      ]
    });

    activeBrowser = browser;

    browser.on('disconnected', () => {
      if (activeBrowser === browser) {
        stopMediaPoller();
        activeBrowser = null;
        tvPage = null;
        activePage = null;
        appPages.clear();
        tvState.mode = 'home';
        tvState.activeApp = null;
        tvState.currentUrl = null;
        tvState.pageTitle = '';
        tvState.isLaunching = false;
        tvState.mediaState = defaultMediaState();
        broadcastState();
      }
    });

    browser.on('targetcreated', async (target) => {
      if (target.type() !== 'page') return;
      if (tvState.mode !== 'browser' && !tvState.isLaunching) return;
      try {
        const newPage = await target.page();
        if (newPage && newPage !== tvPage && !appPages.has(newPage)) {
          appPages.add(newPage);
          activePage = newPage;
          attachPageListeners(newPage);
          await newPage.bringToFront().catch(() => {});
        }
      } catch (_) {
        // Ignore transient target errors
      }
    });

    const pages = await browser.pages();
    tvPage = pages[0] || (await browser.newPage());
    attachPageListeners(tvPage);
    await tvPage.goto(`http://localhost:${PORT}/tv`, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
    await tvPage.bringToFront().catch(() => {});

    return browser;
  })();

  try {
    return await tvBrowserPromise;
  } finally {
    tvBrowserPromise = null;
  }
}

function openTabInExistingChrome(url) {
  const chromePath = findSystemChromePath();
  const child = spawn(chromePath, [url], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false
  });
  child.unref();
}

async function launchApp(appItem) {
  if (!appItem || tvState.isLaunching) return;

  // Priority 1: Chrome Extension Bridge (opens a new tab in the user's exact existing Chrome with full remote control)
  if (isExtensionConnected()) {
    tvState.isLaunching = true;
    tvState.launchError = null;
    tvState.activeApp = appItem;
    tvState.currentUrl = appItem.url;
    tvState.pageTitle = appItem.name;
    broadcastState();

    sendToExtension({ type: 'launch', app: appItem });
    return;
  }

  // Priority 2: Open directly as a new tab in the user's already-installed Google Chrome (no Chrome for Testing)
  if (process.env.USE_PUPPETEER !== 'true') {
    openTabInExistingChrome(appItem.url);
    openedNativeTab = true;
    tvState.mode = 'home';
    tvState.isLaunching = false;
    tvState.activeApp = appItem;
    io.emit('tv:toast', { message: `Opened ${appItem.name} in a new Chrome tab` });
    broadcastState();
    return;
  }

  // Optional Puppeteer mode (only when USE_PUPPETEER=true)
  tvState.isLaunching = true;
  tvState.launchError = null;
  tvState.activeApp = appItem;
  broadcastState();

  try {
    const browser = await ensureTvBrowser();

    // Close any previously opened streaming app tabs while keeping the TV home tab open
    if (appPages.size > 0) {
      for (const oldPage of Array.from(appPages)) {
        if (oldPage && oldPage !== tvPage && !oldPage.isClosed()) {
          await oldPage.close().catch(() => {});
        }
      }
      appPages.clear();
    }

    const page = await browser.newPage();
    appPages.add(page);
    activePage = page;
    attachPageListeners(page);

    // Prevent automation detection quirks on streaming platforms
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    tvState.mode = 'browser';
    tvState.isLaunching = false;
    tvState.currentUrl = appItem.url;
    tvState.pageTitle = appItem.name;
    broadcastState();

    await page.goto(appItem.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.bringToFront().catch(() => {});

    const vp = await page.evaluate(() => ({
      w: window.innerWidth || 1280,
      h: window.innerHeight || 720
    })).catch(() => ({ w: 1280, h: 720 }));
    cursorPos = { x: Math.round(vp.w / 2), y: Math.round(vp.h / 2) };

    startMediaPoller();
  } catch (err) {
    console.error('[Puppeteer] Launch error:', err);
    tvState.launchError = err.message || 'Failed to launch browser.';
    await closeActiveBrowser();
  }
}

async function executeMediaCommand(command, value) {
  if (tvState.mode !== 'browser' || !activePage || activePage.isClosed()) {
    return;
  }

  const script = `(() => {
    const cmd = ${JSON.stringify(command)};
    const val = ${JSON.stringify(value ?? null)};
    const videos = Array.from(document.querySelectorAll('video'));
    const scored = videos.map((v) => {
      const rect = v.getBoundingClientRect();
      const area = Math.max(0, rect.width) * Math.max(0, rect.height);
      const isPlaying = !v.paused && !v.ended && v.readyState >= 2;
      return { v, score: (isPlaying ? 1e9 : 0) + area };
    });
    scored.sort((a, b) => b.score - a.score);
    const v = scored.length ? scored[0].v : null;

    if (cmd === 'toggleFullscreen') {
      if (document.fullscreenElement) {
        return document.exitFullscreen().then(() => ({ handled: true })).catch(() => ({ handled: false }));
      }
      const fsBtn = document.querySelector(
        '.ytp-fullscreen-button, [data-uia="control-fullscreen-enter"], .vjs-fullscreen-control, [aria-label*="Full screen" i], [aria-label*="Fullscreen" i]'
      );
      if (fsBtn) {
        fsBtn.click();
        return { handled: true };
      }
      if (v && v.requestFullscreen) {
        return v.requestFullscreen().then(() => ({ handled: true })).catch(() => ({ handled: false }));
      }
      return { handled: false };
    }

    if (!v) return { handled: false };

    switch (cmd) {
      case 'togglePlay':
        if (v.paused || v.ended) {
          return v.play().then(() => ({ handled: true })).catch(() => ({ handled: false }));
        } else {
          v.pause();
          return { handled: true };
        }
      case 'rewind10':
        v.currentTime = Math.max(0, (v.currentTime || 0) - 10);
        return { handled: true };
      case 'forward10':
        v.currentTime = Math.min(Number.isFinite(v.duration) ? v.duration : Infinity, (v.currentTime || 0) + 10);
        return { handled: true };
      case 'volumeUp':
        v.muted = false;
        v.volume = Math.min(1, Number((v.volume + 0.1).toFixed(2)));
        return { handled: true };
      case 'volumeDown':
        v.volume = Math.max(0, Number((v.volume - 0.1).toFixed(2)));
        if (v.volume === 0) v.muted = true;
        return { handled: true };
      case 'toggleMute':
        v.muted = !v.muted;
        return { handled: true };
      case 'seek':
        if (typeof val === 'number' && Number.isFinite(val)) {
          v.currentTime = Math.max(0, Math.min(Number.isFinite(v.duration) ? v.duration : val, val));
          return { handled: true };
        }
        return { handled: false };
      default:
        return { handled: false };
    }
  })()`;

  try {
    const res = await evaluateWithUserGesture(activePage, script);
    if (!res || !res.handled) {
      // Fallback keyboard shortcuts for players that intercept keys (YouTube/Vimeo/etc.)
      const keyMap = {
        togglePlay: 'k',
        rewind10: 'j',
        forward10: 'l',
        toggleMute: 'm',
        toggleFullscreen: 'f',
        volumeUp: 'ArrowUp',
        volumeDown: 'ArrowDown'
      };
      if (keyMap[command]) {
        await activePage.keyboard.press(keyMap[command]);
      }
    }

    const media = await inspectPageMediaState(activePage);
    tvState.mediaState = media;
    io.emit('media:state', media);
  } catch (err) {
    console.error('[Media] Command failed:', err.message);
  }
}

async function addAppShortcut({ url, name, icon }) {
  const parsed = normalizeAndValidateUrl(url);
  const meta = await fetchSiteMetadata(parsed);

  const cleanName = (typeof name === 'string' && name.trim()) ? name.trim().slice(0, 48) : meta.name;
  const cleanIcon = (typeof icon === 'string' && icon.trim()) ? icon.trim() : meta.icon;

  const newApp = {
    id: `app_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    name: cleanName,
    url: parsed.toString(),
    icon: cleanIcon,
    accent: meta.accent,
    custom: true
  };

  apps.push(newApp);
  saveApps(apps);
  tvState.selectedIndex = apps.length - 1;
  broadcastState();
  return newApp;
}

function removeAppShortcut(id) {
  const idx = apps.findIndex((a) => a.id === id);
  if (idx === -1) return false;
  apps.splice(idx, 1);
  saveApps(apps);
  if (tvState.selectedIndex >= apps.length) {
    tvState.selectedIndex = Math.max(0, apps.length - 1);
  }
  broadcastState();
  return true;
}

// --- REST API ---
app.get('/api/info', async (req, res) => {
  try {
    const pairInfo = await getPairInfo();
    res.json({
      ...pairInfo,
      state: getPublicState()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/apps', async (req, res) => {
  try {
    const created = await addAppShortcut(req.body || {});
    res.status(201).json(created);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/apps/:id', (req, res) => {
  const removed = removeAppShortcut(req.params.id);
  if (!removed) {
    return res.status(404).json({ error: 'App not found.' });
  }
  res.json({ ok: true });
});

// --- Socket.io Events ---
io.on('connection', async (socket) => {
  socket.on('client:register', async ({ role }) => {
    socket.data.role = role === 'tv' ? 'tv' : 'remote';
    updateClientCounts();
    const pairInfo = await getPairInfo();
    socket.emit('tv:pair', pairInfo);
    socket.emit('tv:state', getPublicState());
  });

  socket.on('tv:layout', ({ columns }) => {
    if (Number.isInteger(columns) && columns >= 1 && columns <= 12) {
      tvState.gridColumns = columns;
    }
  });

  socket.on('tv:focus', ({ index }) => {
    const maxIndex = apps.length; // apps.length is the "+ Add Website" card
    if (Number.isInteger(index) && index >= 0 && index <= maxIndex) {
      tvState.selectedIndex = index;
      broadcastState();
    }
  });

  socket.on('app:add', async (payload, ack) => {
    try {
      const created = await addAppShortcut(payload || {});
      if (typeof ack === 'function') ack({ ok: true, app: created });
    } catch (err) {
      if (typeof ack === 'function') ack({ ok: false, error: err.message });
    }
  });

  socket.on('app:remove', ({ id }, ack) => {
    const removed = removeAppShortcut(id);
    if (typeof ack === 'function') ack({ ok: removed });
  });

  socket.on('app:launch', async ({ id, index }) => {
    let targetApp = null;
    if (id) {
      targetApp = apps.find((a) => a.id === id);
    } else if (Number.isInteger(index) && apps[index]) {
      targetApp = apps[index];
    }
    if (targetApp) {
      const idx = apps.findIndex((a) => a.id === targetApp.id);
      if (idx !== -1) tvState.selectedIndex = idx;
      await launchApp(targetApp);
    }
  });

  socket.on('remote:dpad', async ({ direction }) => {
    if (tvState.mode === 'browser' && isExtensionConnected()) {
      sendToExtension({ type: 'dpad', direction });
      return;
    }

    if (tvState.mode === 'browser' && activePage && !activePage.isClosed()) {
      const keyMap = {
        up: 'ArrowUp',
        down: 'ArrowDown',
        left: 'ArrowLeft',
        right: 'ArrowRight',
        ok: 'Enter'
      };
      const key = keyMap[direction];
      if (key) {
        try {
          await activePage.keyboard.press(key);
        } catch (_) {
          // Ignore transient page errors
        }
      }
      return;
    }

    // Home TV grid navigation (includes "+ Add Website" tile at index apps.length)
    const totalCards = apps.length + 1;
    const cols = Math.max(1, tvState.gridColumns || 4);
    let idx = tvState.selectedIndex;

    if (direction === 'left') {
      idx = idx > 0 ? idx - 1 : totalCards - 1;
    } else if (direction === 'right') {
      idx = idx < totalCards - 1 ? idx + 1 : 0;
    } else if (direction === 'up') {
      idx = idx - cols >= 0 ? idx - cols : idx;
    } else if (direction === 'down') {
      idx = idx + cols < totalCards ? idx + cols : totalCards - 1;
    } else if (direction === 'ok') {
      if (idx === apps.length) {
        io.emit('tv:open-add-modal');
      } else if (apps[idx]) {
        await launchApp(apps[idx]);
      }
      return;
    }

    tvState.selectedIndex = idx;
    broadcastState();
  });

  socket.on('remote:action', async ({ action }) => {
    if (action === 'home') {
      if (isExtensionConnected()) {
        sendToExtension({ type: 'home' });
      } else if (openedNativeTab && process.platform === 'win32') {
        openedNativeTab = false;
        winInput.pressKeys(0x11, 0x57); // Ctrl+W closes active app tab
      }
      await closeActiveBrowser();
      return;
    }

    if (action === 'back') {
      if (isExtensionConnected()) {
        sendToExtension({ type: 'back' });
        io.emit('tv:close-modals');
        return;
      }
      if (tvState.mode === 'browser' && activePage && !activePage.isClosed()) {
        try {
          const wentBack = await activePage.goBack({ waitUntil: 'domcontentloaded', timeout: 8000 });
          if (!wentBack) {
            await activePage.keyboard.press('Escape');
          }
        } catch (_) {
          await activePage.keyboard.press('Escape').catch(() => {});
        }
        return;
      }
      if (process.platform === 'win32') {
        winInput.pressKeys(0x12, 0x25); // Alt+Left browser Back
      }
      io.emit('tv:close-modals');
      return;
    }

    if (action === 'refresh') {
      if (isExtensionConnected()) {
        sendToExtension({ type: 'refresh' });
      } else if (tvState.mode === 'browser' && activePage && !activePage.isClosed()) {
        await activePage.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
      } else if (process.platform === 'win32') {
        winInput.pressKeys(0x74); // F5 reloads active browser tab
      } else {
        io.emit('tv:reload');
      }
      return;
    }

    if (action === 'closeTab') {
      if (isExtensionConnected()) {
        sendToExtension({ type: 'closeTab' });
      } else if (tvState.mode === 'browser' && activePage && !activePage.isClosed()) {
        await activePage.close().catch(() => {});
      } else if (process.platform === 'win32') {
        openedNativeTab = false;
        winInput.pressKeys(0x11, 0x57); // Ctrl+W closes active Chrome tab
      }
    }
  });

  socket.on('remote:scroll', async ({ deltaX = 0, deltaY = 0 }) => {
    if (isExtensionConnected()) {
      sendToExtension({ type: 'scroll', deltaX, deltaY });
      return;
    }
    if (tvState.mode === 'browser' && activePage && !activePage.isClosed()) {
      try {
        await activePage.mouse.wheel({ deltaX, deltaY });
      } catch (_) {
        // Ignore transient scroll errors
      }
      return;
    }
    if (process.platform === 'win32') {
      winInput.scroll(deltaX, deltaY);
      return;
    }
    io.emit('tv:scroll', { deltaY });
  });

  socket.on('remote:pointer', async ({ type, normX, normY, dx, dy }) => {
    if (isExtensionConnected()) {
      sendToExtension({ type: 'pointer', action: type, normX, normY, dx, dy });
      return;
    }
    if (tvState.mode === 'browser' && activePage && !activePage.isClosed()) {
      try {
        const vp = await activePage.evaluate(() => ({
          w: window.innerWidth || 1280,
          h: window.innerHeight || 720
        }));

        if (type === 'delta') {
          cursorPos.x = Math.max(0, Math.min(vp.w - 1, cursorPos.x + (dx || 0)));
          cursorPos.y = Math.max(0, Math.min(vp.h - 1, cursorPos.y + (dy || 0)));
          await activePage.mouse.move(cursorPos.x, cursorPos.y);
        } else if (type === 'click-cursor') {
          await activePage.mouse.click(cursorPos.x, cursorPos.y);
        } else if (type === 'tap' && typeof normX === 'number' && typeof normY === 'number') {
          const x = Math.round(Math.max(0, Math.min(1, normX)) * vp.w);
          const y = Math.round(Math.max(0, Math.min(1, normY)) * vp.h);
          cursorPos = { x, y };
          await activePage.mouse.click(x, y);
        }
      } catch (_) {
        // Ignore transient pointer errors
      }
      return;
    }
    if (process.platform === 'win32') {
      if (type === 'delta') {
        winInput.moveBy(dx || 0, dy || 0);
      } else if (type === 'click-cursor') {
        winInput.click();
      } else if (type === 'tap' && typeof normX === 'number' && typeof normY === 'number') {
        winInput.tapNormalized(normX, normY);
      }
    }
  });

  socket.on('remote:type', async ({ text, key }) => {
    if (isExtensionConnected()) {
      sendToExtension({ type: 'type', text, key });
      return;
    }
    if (tvState.mode === 'browser' && activePage && !activePage.isClosed()) {
      try {
        if (typeof text === 'string' && text.length > 0) {
          await activePage.keyboard.type(text, { delay: 10 });
        }
        if (typeof key === 'string' && key.length > 0) {
          await activePage.keyboard.press(key);
        }
      } catch (_) {
        // Ignore transient keyboard errors
      }
      return;
    }
    if (process.platform === 'win32') {
      if (typeof text === 'string' && text.length > 0) {
        winInput.typeText(text);
      }
      if (key === 'Enter') winInput.pressKeys(0x0D);
      else if (key === 'Backspace') winInput.pressKeys(0x08);
      else if (key === 'Escape') winInput.pressKeys(0x1B);
    }
  });

  socket.on('remote:media', async ({ command, value, percent }) => {
    if (isExtensionConnected()) {
      sendToExtension({ type: 'media', command, value, percent });
      return;
    }
    if (tvState.mode === 'browser' && activePage && !activePage.isClosed()) {
      await executeMediaCommand(command, value);
      return;
    }
    if (process.platform === 'win32') {
      if (command === 'seek' && typeof percent === 'number' && Number.isFinite(percent)) {
        // YouTube & many players jump to 0%-90% with keys '0'-'9'
        const digit = Math.max(0, Math.min(9, Math.round(percent / 10)));
        winInput.pressKeys(0x30 + digit);
        return;
      }
      const vkMap = {
        togglePlay: 0xB3, // VK_MEDIA_PLAY_PAUSE
        volumeUp: 0xAF,   // VK_VOLUME_UP
        volumeDown: 0xAE, // VK_VOLUME_DOWN
        toggleMute: 0xAD, // VK_VOLUME_MUTE
        rewind10: 0x4A,   // J
        forward10: 0x4C,  // L
        toggleFullscreen: 0x46 // F
      };
      if (vkMap[command]) {
        winInput.pressKeys(vkMap[command]);
      }
    }
  });

  socket.on('disconnect', () => {
    updateClientCounts();
  });
});

// Graceful shutdown
let isShuttingDown = false;
async function shutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  winInput.dispose();
  await closeActiveBrowser(true);
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(PORT, '0.0.0.0', async () => {
  const pairInfo = await getPairInfo();
  console.log('');
  console.log('====================================================');
  console.log('   Smart TV OS & Phone Remote Server is Running');
  console.log('====================================================');
  console.log(`  TV Display (Laptop):   http://localhost:${PORT}/tv`);
  console.log(`  TV Display (LAN):      ${pairInfo.tvUrl}`);
  console.log(`  Phone Remote (Wi-Fi):  ${pairInfo.remoteUrl}`);
  console.log('====================================================');
  console.log('');

  if (process.env.USE_PUPPETEER === 'true' && process.env.AUTO_OPEN_TV !== 'false') {
    ensureTvBrowser().catch((err) => {
      console.error('[Browser] Auto-open TV failed:', err.message);
    });
  }
});
