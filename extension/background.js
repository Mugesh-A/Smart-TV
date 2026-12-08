const WS_URL = 'ws://localhost:3000/ext';
let ws = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let mediaPollTimer = null;
let activeAppTabId = null;
let tvTabId = null;
let activeVideoFrameId = null;
const appTabIds = new Set();

async function restoreSessionState() {
  try {
    const data = await chrome.storage.session.get(['activeAppTabId', 'tvTabId', 'appTabIds']);
    if (typeof data.activeAppTabId === 'number') activeAppTabId = data.activeAppTabId;
    if (typeof data.tvTabId === 'number') tvTabId = data.tvTabId;
    if (Array.isArray(data.appTabIds)) {
      appTabIds.clear();
      for (const id of data.appTabIds) appTabIds.add(id);
    }
  } catch (_) {}
}

function persistSessionState() {
  chrome.storage.session.set({
    activeAppTabId,
    tvTabId,
    appTabIds: Array.from(appTabIds)
  }).catch(() => {});
}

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
    persistSessionState();
    return match;
  }
  return null;
}

async function getTargetTab(allowTvTab = false) {
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active && active.url && !active.url.startsWith('chrome://')) {
    if (allowTvTab || active.id !== tvTabId) {
      return active;
    }
  }
  if (activeAppTabId !== null) {
    try {
      const tab = await chrome.tabs.get(activeAppTabId);
      if (tab && tab.url && !tab.url.startsWith('chrome://')) return tab;
    } catch (_) {
      appTabIds.delete(activeAppTabId);
      activeAppTabId = null;
      persistSessionState();
    }
  }
  if (!allowTvTab) {
    const audibleTabs = await chrome.tabs.query({ audible: true }).catch(() => []);
    const playingTab = audibleTabs.find((t) => t.id !== tvTabId && t.url && !t.url.startsWith('chrome://'));
    if (playingTab) return playingTab;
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
  const tab = await getTargetTab(false);
  if (!tab || !tab.id) {
    activeVideoFrameId = null;
    sendToServer({
      type: 'tab:state',
      url: '',
      title: '',
      mediaState: {
        hasVideo: false,
        playing: false,
        muted: false,
        volume: 1,
        currentTime: 0,
        duration: 0,
        isFullscreen: false,
        title: ''
      }
    });
    return;
  }

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      world: 'MAIN',
      func: () => {
        function collectVideos(root, out = []) {
          if (!root) return out;
          for (const v of root.querySelectorAll('video')) out.push(v);
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) collectVideos(el.shadowRoot, out);
          }
          return out;
        }

        const videos = collectVideos(document);
        if (videos.length === 0) {
          return {
            hasVideo: false,
            playing: false,
            muted: false,
            volume: 1,
            currentTime: 0,
            duration: 0,
            isFullscreen: Boolean(document.fullscreenElement),
            title: document.title || '',
            score: 0
          };
        }
        const scored = videos.map((v) => {
          const rect = v.getBoundingClientRect();
          const area = Math.max(0, rect.width) * Math.max(0, rect.height);
          const isPlaying = !v.paused && !v.ended && v.readyState >= 2;
          return { v, score: (isPlaying ? 1e9 : 0) + area };
        });
        scored.sort((a, b) => b.score - a.score);
        const best = scored[0];
        const v = best.v;
        return {
          hasVideo: true,
          playing: !v.paused && !v.ended && v.readyState >= 2,
          muted: Boolean(v.muted),
          volume: typeof v.volume === 'number' ? Number(v.volume.toFixed(2)) : 1,
          currentTime: Number.isFinite(v.currentTime) ? Math.floor(v.currentTime) : 0,
          duration: Number.isFinite(v.duration) ? Math.floor(v.duration) : 0,
          isFullscreen: Boolean(document.fullscreenElement),
          title: document.title || '',
          score: best.score
        };
      }
    });

    if (Array.isArray(results) && results.length > 0) {
      const videoFrames = results
        .filter((r) => r && r.result && r.result.hasVideo)
        .sort((a, b) => (b.result.score || 0) - (a.result.score || 0));

      const chosen = videoFrames[0] || results[0];
      if (chosen && chosen.result) {
        activeVideoFrameId = chosen.result.hasVideo ? chosen.frameId : null;
        const { score, ...mediaState } = chosen.result;
        if (!mediaState.title) mediaState.title = tab.title || '';
        sendToServer({
          type: 'tab:state',
          url: tab.url || '',
          title: tab.title || '',
          mediaState
        });
      }
    }
  } catch (_) {}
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
  persistSessionState();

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
  persistSessionState();

  const tvTab = await findTvTab();
  if (tvTab) {
    await chrome.tabs.update(tvTab.id, { active: true }).catch(() => {});
    await chrome.windows.update(tvTab.windowId, { focused: true }).catch(() => {});
  }
  sendToServer({ type: 'app:closed' });
}

async function runInTab(func, args = [], allowTvTab = false) {
  const tab = await getTargetTab(allowTvTab);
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
  await restoreSessionState();

  switch (msg.type) {
    case 'launch':
      await handleLaunch(msg.app);
      break;

    case 'home':
      await handleHome();
      break;

    case 'back': {
      const tab = await getTargetTab(false);
      if (tab && tab.id) {
        try {
          await chrome.tabs.goBack(tab.id);
        } catch (_) {
          await runInTab(() => {
            if (window.history.length > 1) window.history.back();
            else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          }, [], false);
        }
      }
      break;
    }

    case 'refresh': {
      const tab = await getTargetTab(true);
      if (tab && tab.id) {
        await chrome.tabs.reload(tab.id).catch(() => {});
      }
      break;
    }

    case 'closeTab': {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const targetTab = (active && active.id !== tvTabId) ? active : await getTargetTab(false);
      if (targetTab && targetTab.id && targetTab.id !== tvTabId) {
        await chrome.tabs.remove(targetTab.id).catch(() => {});
      }
      break;
    }

    case 'scroll':
      await runInTab((dx, dy) => {
        const cur = window.__tvCursor || { x: window.innerWidth / 2, y: window.innerHeight / 2 };
        let target = document.elementFromPoint(cur.x, cur.y);
        while (target && target !== document.body && target !== document.documentElement) {
          const st = getComputedStyle(target);
          if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && target.scrollHeight > target.clientHeight + 4) {
            target.scrollBy({ left: dx, top: dy, behavior: 'auto' });
            return;
          }
          target = target.parentElement;
        }
        window.scrollBy({ left: dx, top: dy, behavior: 'auto' });
      }, [msg.deltaX || 0, msg.deltaY || 0], true);
      break;

    case 'pointer':
      await runInTab((payload) => {
        const { action, normX, normY, dx, dy } = payload;
        if (!window.__tvCursor) {
          window.__tvCursor = { x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 2) };
        }
        let dot = document.getElementById('__tv-remote-cursor');
        if (!dot) {
          dot = document.createElement('div');
          dot.id = '__tv-remote-cursor';
          Object.assign(dot.style, {
            position: 'fixed',
            width: '18px',
            height: '18px',
            borderRadius: '50%',
            background: 'rgba(56, 189, 248, 0.9)',
            border: '2px solid #ffffff',
            boxShadow: '0 0 14px rgba(56, 189, 248, 0.9), 0 2px 8px rgba(0,0,0,0.6)',
            pointerEvents: 'none',
            zIndex: '2147483647',
            transform: 'translate(-50%, -50%)',
            transition: 'opacity 0.2s ease'
          });
          document.documentElement.appendChild(dot);
        }

        let cx = window.__tvCursor.x;
        let cy = window.__tvCursor.y;
        if (action === 'tap') {
          cx = Math.max(0, Math.min(window.innerWidth - 1, Math.round(normX * window.innerWidth)));
          cy = Math.max(0, Math.min(window.innerHeight - 1, Math.round(normY * window.innerHeight)));
        } else if (action === 'delta') {
          cx = Math.max(0, Math.min(window.innerWidth - 1, cx + (dx || 0)));
          cy = Math.max(0, Math.min(window.innerHeight - 1, cy + (dy || 0)));
        }
        window.__tvCursor = { x: cx, y: cy };
        dot.style.left = `${cx}px`;
        dot.style.top = `${cy}px`;
        dot.style.opacity = '1';

        clearTimeout(window.__tvCursorHideTimer);
        window.__tvCursorHideTimer = setTimeout(() => {
          dot.style.opacity = '0.25';
        }, 4000);

        const el = document.elementFromPoint(cx, cy);
        if (action === 'delta') {
          el?.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: cx, clientY: cy }));
          return;
        }

        if (el) {
          dot.style.transform = 'translate(-50%, -50%) scale(1.4)';
          setTimeout(() => { dot.style.transform = 'translate(-50%, -50%) scale(1)'; }, 140);
          el.focus?.();
          el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
          el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
          el.click?.();
        }
      }, [msg], true);
      break;

    case 'dpad':
      await runInTab((dir) => {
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
      }, [msg.direction], false);
      break;

    case 'type':
      await runInTab((text, key) => {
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
      }, [msg.text || '', msg.key || ''], true);
      break;

    case 'media': {
      const tab = await getTargetTab(false);
      if (tab && tab.id) {
        const target = (typeof activeVideoFrameId === 'number' && msg.command !== 'toggleFullscreen')
          ? { tabId: tab.id, frameIds: [activeVideoFrameId] }
          : { tabId: tab.id, allFrames: true };

        await chrome.scripting.executeScript({
          target,
          world: 'MAIN',
          args: [msg.command, msg.value ?? null, msg.percent ?? null],
          func: (command, value, percent) => {
            function collectVideos(root, out = []) {
              if (!root) return out;
              for (const v of root.querySelectorAll('video')) out.push(v);
              for (const el of root.querySelectorAll('*')) {
                if (el.shadowRoot) collectVideos(el.shadowRoot, out);
              }
              return out;
            }

            const videos = collectVideos(document);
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
            } else if (command === 'seek') {
              if (typeof value === 'number' && Number.isFinite(value)) {
                v.currentTime = Math.max(0, Math.min(Number.isFinite(v.duration) ? v.duration : value, value));
              } else if (typeof percent === 'number' && Number.isFinite(v.duration) && v.duration > 0) {
                v.currentTime = Math.max(0, Math.min(v.duration, (percent / 100) * v.duration));
              }
            }
          }
        }).catch(() => {});
      }
      await pollTabMedia();
      break;
    }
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
    await restoreSessionState();
    await findTvTab();
    sendToServer({ type: 'ext:hello' });
    startMediaPoller();
    pollTabMedia();
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      sendToServer({ type: 'ext:ping' });
    }, 20000);
  };

  ws.onmessage = async (event) => {
    try {
      const msg = JSON.parse(event.data);
      await handleCommand(msg);
    } catch (_) {}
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
  }, 2000);
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await restoreSessionState();
  if (appTabIds.has(tabId)) {
    appTabIds.delete(tabId);
    if (activeAppTabId === tabId) {
      activeAppTabId = appTabIds.size > 0 ? Array.from(appTabIds).pop() : null;
      if (!activeAppTabId) {
        stopMediaPoller();
        sendToServer({ type: 'app:closed' });
      }
    }
    persistSessionState();
  }
  if (tvTabId === tabId) {
    tvTabId = null;
    persistSessionState();
  }
});

chrome.tabs.onActivated.addListener(() => {
  pollTabMedia();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'complete') {
    pollTabMedia();
  }
});

chrome.alarms.create('keepAlive', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(() => {
  if (!ws || ws.readyState !== WebSocket.OPEN) connect();
});

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
restoreSessionState().then(connect);
