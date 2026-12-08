const WS_URL = 'ws://localhost:3000/ext';
let ws = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let mediaPollTimer = null;
let activeAppTabId = null;
let tvTabId = null;
const appTabIds = new Set();

function sendToServer(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function findTvTab() {
  const tabs = await chrome.tabs.query({});
  const match = tabs.find((t) => t.url && /^https?:\/\/(localhost|127\.0\.0\.1|10\.|192\.168\.|172\.)[^/]*\/tv/i.test(t.url));
  if (match) {
    tvTabId = match.id;
    return match;
  }
  return null;
}

async function getTargetAppTab() {
  if (activeAppTabId !== null) {
    try {
      const tab = await chrome.tabs.get(activeAppTabId);
      if (tab) return tab;
    } catch (_) {
      appTabIds.delete(activeAppTabId);
      activeAppTabId = null;
    }
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active && active.id !== tvTabId && active.url && !active.url.startsWith('chrome://')) {
    return active;
  }
  return null;
}

function stopMediaPoller() {
  if (mediaPollTimer) {
    clearInterval(mediaPollTimer);
    mediaPollTimer = null;
  }
}

async function pollTabMedia() {
  const tab = await getTargetAppTab();
  if (!tab || !tab.id) return;

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: () => {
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
      }
    });

    if (results && results[0] && results[0].result) {
      sendToServer({
        type: 'tab:state',
        url: tab.url || '',
        title: tab.title || '',
        mediaState: results[0].result
      });
    }
  } catch (_) {
    // Ignore restricted pages during navigation
  }
}

function startMediaPoller() {
  stopMediaPoller();
  mediaPollTimer = setInterval(pollTabMedia, 1000);
}

async function handleLaunch(app) {
  const tvTab = await findTvTab();
  for (const id of Array.from(appTabIds)) {
    if (id !== tvTabId) {
      await chrome.tabs.remove(id).catch(() => {});
    }
  }
  appTabIds.clear();

  const createOpts = { url: app.url, active: true };
  if (tvTab && tvTab.windowId !== undefined) {
    createOpts.windowId = tvTab.windowId;
  }
  const newTab = await chrome.tabs.create(createOpts);
  activeAppTabId = newTab.id;
  appTabIds.add(newTab.id);

  if (tvTab && tvTab.windowId !== undefined) {
    await chrome.windows.update(tvTab.windowId, { focused: true }).catch(() => {});
  }

  startMediaPoller();
  sendToServer({
    type: 'app:opened',
    url: app.url,
    title: app.name
  });
}

async function handleHome() {
  stopMediaPoller();
  for (const id of Array.from(appTabIds)) {
    if (id !== tvTabId) {
      await chrome.tabs.remove(id).catch(() => {});
    }
  }
  appTabIds.clear();
  activeAppTabId = null;

  const tvTab = await findTvTab();
  if (tvTab) {
    await chrome.tabs.update(tvTab.id, { active: true }).catch(() => {});
    await chrome.windows.update(tvTab.windowId, { focused: true }).catch(() => {});
  }
  sendToServer({ type: 'app:closed' });
}

async function runInActiveTab(func, args = []) {
  const tab = await getTargetAppTab();
  if (!tab || !tab.id) return null;
  try {
    const res = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func,
      args
    });
    return res && res[0] ? res[0].result : null;
  } catch (_) {
    return null;
  }
}

async function handleCommand(msg) {
  switch (msg.type) {
    case 'launch':
      await handleLaunch(msg.app);
      break;

    case 'home':
      await handleHome();
      break;

    case 'back': {
      const tab = await getTargetAppTab();
      if (tab && tab.id) {
        await chrome.tabs.goBack(tab.id).catch(async () => {
          await runInActiveTab(() => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          });
        });
      }
      break;
    }

    case 'refresh': {
      const tab = await getTargetAppTab();
      if (tab && tab.id) {
        await chrome.tabs.reload(tab.id).catch(() => {});
      }
      break;
    }

    case 'scroll':
      await runInActiveTab((dx, dy) => {
        window.scrollBy({ left: dx, top: dy, behavior: 'auto' });
      }, [msg.deltaX || 0, msg.deltaY || 0]);
      break;

    case 'pointer':
      await runInActiveTab((payload) => {
        const { action, normX, normY, dx, dy } = payload;
        if (!window.__tvCursor) {
          window.__tvCursor = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
        }
        let cx = window.__tvCursor.x;
        let cy = window.__tvCursor.y;
        if (action === 'tap') {
          cx = Math.max(0, Math.min(window.innerWidth - 1, Math.round(normX * window.innerWidth)));
          cy = Math.max(0, Math.min(window.innerHeight - 1, Math.round(normY * window.innerHeight)));
          window.__tvCursor = { x: cx, y: cy };
        } else if (action === 'delta') {
          cx = Math.max(0, Math.min(window.innerWidth - 1, cx + (dx || 0)));
          cy = Math.max(0, Math.min(window.innerHeight - 1, cy + (dy || 0)));
          window.__tvCursor = { x: cx, y: cy };
          return;
        }
        const el = document.elementFromPoint(cx, cy);
        if (el) {
          el.focus?.();
          el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
          el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
          el.click?.();
        }
      }, [msg]);
      break;

    case 'dpad':
      await runInActiveTab((dir) => {
        const active = document.activeElement;
        if (dir === 'up') {
          window.scrollBy({ top: -180, behavior: 'smooth' });
        } else if (dir === 'down') {
          window.scrollBy({ top: 180, behavior: 'smooth' });
        } else if (dir === 'left' || dir === 'right') {
          const key = dir === 'left' ? 'ArrowLeft' : 'ArrowRight';
          (active || document).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        } else if (dir === 'ok') {
          if (active && active !== document.body) {
            active.click?.();
          } else {
            const v = document.querySelector('video');
            if (v) v.paused ? v.play().catch(() => {}) : v.pause();
          }
        }
      }, [msg.direction]);
      break;

    case 'type':
      await runInActiveTab((text, key) => {
        const el = document.activeElement;
        if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) {
          if (typeof text === 'string' && text.length > 0) {
            if (el.isContentEditable) {
              el.textContent += text;
            } else {
              const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              const nextVal = (el.value || '') + text;
              if (setter) setter.call(el, nextVal);
              else el.value = nextVal;
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          if (key === 'Backspace') {
            if (!el.isContentEditable && el.value) {
              el.value = el.value.slice(0, -1);
              el.dispatchEvent(new Event('input', { bubbles: true }));
            }
          } else if (key === 'Enter') {
            el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, which: 13, bubbles: true }));
            el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', keyCode: 13, which: 13, bubbles: true }));
            el.form?.requestSubmit?.();
          }
        } else if (key) {
          document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        }
      }, [msg.text || '', msg.key || '']);
      break;

    case 'media':
      await runInActiveTab((command, value) => {
        const videos = Array.from(document.querySelectorAll('video'));
        const scored = videos.map((v) => {
          const rect = v.getBoundingClientRect();
          const area = Math.max(0, rect.width) * Math.max(0, rect.height);
          const isPlaying = !v.paused && !v.ended && v.readyState >= 2;
          return { v, score: (isPlaying ? 1e9 : 0) + area };
        });
        scored.sort((a, b) => b.score - a.score);
        const v = scored.length ? scored[0].v : null;

        if (command === 'toggleFullscreen') {
          if (document.fullscreenElement) {
            document.exitFullscreen().catch(() => {});
            return;
          }
          const fsBtn = document.querySelector(
            '.ytp-fullscreen-button, [data-uia="control-fullscreen-enter"], .vjs-fullscreen-control, [aria-label*="Full screen" i], [aria-label*="Fullscreen" i]'
          );
          if (fsBtn) {
            fsBtn.click();
            return;
          }
          v?.requestFullscreen?.().catch(() => {});
          return;
        }

        if (!v) return;
        if (command === 'togglePlay') {
          if (v.paused || v.ended) v.play().catch(() => {});
          else v.pause();
        } else if (command === 'rewind10') {
          v.currentTime = Math.max(0, (v.currentTime || 0) - 10);
        } else if (command === 'forward10') {
          v.currentTime = Math.min(Number.isFinite(v.duration) ? v.duration : Infinity, (v.currentTime || 0) + 10);
        } else if (command === 'volumeUp') {
          v.muted = false;
          v.volume = Math.min(1, Number((v.volume + 0.1).toFixed(2)));
        } else if (command === 'volumeDown') {
          v.volume = Math.max(0, Number((v.volume - 0.1).toFixed(2)));
          if (v.volume === 0) v.muted = true;
        } else if (command === 'toggleMute') {
          v.muted = !v.muted;
        } else if (command === 'seek' && typeof value === 'number') {
          v.currentTime = Math.max(0, Math.min(Number.isFinite(v.duration) ? v.duration : value, value));
        }
      }, [msg.command, msg.value ?? null]);
      await pollTabMedia();
      break;
  }
}

function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  try {
    ws = new WebSocket(WS_URL);
  } catch (_) {
    scheduleReconnect();
    return;
  }

  ws.onopen = async () => {
    await findTvTab();
    sendToServer({ type: 'ext:hello' });
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      sendToServer({ type: 'ext:ping' });
    }, 20000);
  };

  ws.onmessage = async (event) => {
    try {
      const msg = JSON.parse(event.data);
      await handleCommand(msg);
    } catch (_) {
      // Ignore malformed messages
    }
  };

  ws.onclose = () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    ws = null;
    scheduleReconnect();
  };

  ws.onerror = () => {
    try { ws?.close(); } catch (_) {}
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, 2500);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (appTabIds.has(tabId)) {
    appTabIds.delete(tabId);
    if (activeAppTabId === tabId) {
      activeAppTabId = appTabIds.size > 0 ? Array.from(appTabIds).pop() : null;
      if (!activeAppTabId) {
        stopMediaPoller();
        sendToServer({ type: 'app:closed' });
      }
    }
  }
  if (tvTabId === tabId) tvTabId = null;
});

chrome.alarms.create('keepAlive', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(() => {
  if (!ws || ws.readyState !== WebSocket.OPEN) connect();
});

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();
