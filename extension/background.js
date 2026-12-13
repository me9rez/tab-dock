/**
 * TabDock — MV3 service worker
 *
 * 职责：
 *  1. 作为 WebSocket 客户端连到本机桥（ws://127.0.0.1:17890/ws）
 *  2. 首次连接 / 任何标签变化时推送全量快照
 *  3. 接收桥下发的命令（activate / close / mute / pin）并回执
 *  4. 断线指数退避重连；被 SW 回收后靠 alarms + 事件唤醒
 *
 * 设计取舍：变化用「节流后的全量快照」而不是增量事件。
 * 标签页数量通常 < 200，单次快照几 KB，全量最不容易出错（无需处理
 * 乱序、丢事件、SW 重启后的状态缝合）。节流窗口 120ms。
 */

const DEFAULT_WS = 'ws://127.0.0.1:17890/ws';

let ws = null;
let connected = false;
let retryDelay = 1000;
let retryTimer = null;
let pushTimer = null;
let keepAliveTimer = null;
let wsUrl = DEFAULT_WS;
let lastError = '';

// ---------------- 身份与批次出站队列 ----------------

// deviceId 持久（同步时要靠它区分设备）；browserSessionId 每个浏览器会话一个，
// 存在 storage.session 里 —— 浏览器关掉就没了，正好对上「tab.id 会跨重启复用」这件事。
const identity = { deviceId: '', session: '' };

async function ensureIdentity() {
  if (identity.deviceId && identity.session) return identity;
  const local = await chrome.storage.local.get('deviceId');
  let id = local.deviceId;
  if (!id) {
    const buf = crypto.getRandomValues(new Uint8Array(4));
    id = [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
    await chrome.storage.local.set({ deviceId: id });
  }
  identity.deviceId = id;

  const sess = await chrome.storage.session.get('browserSessionId');
  let sid = sess.browserSessionId;
  if (!sid) {
    sid = crypto.randomUUID();
    await chrome.storage.session.set({ browserSessionId: sid });
  }
  identity.session = sid;
  return identity;
}

const OUTBOX_KEY = 'dockOutbox';
const CONFIRMED_KEY = 'docksConfirmed';   // 上一轮桥里出现过的 id，用来区分「未同步」与「他处已删」

async function readOutbox() {
  const o = await chrome.storage.local.get(OUTBOX_KEY);
  return Array.isArray(o[OUTBOX_KEY]) ? o[OUTBOX_KEY] : [];
}

async function writeOutbox(list) {
  await chrome.storage.local.set({ [OUTBOX_KEY]: list.slice(-100) });
}

/** 把攒下的批次操作发给桥。离线时不发，等 onopen 再补 —— 这就是 outbox 的全部意义 */
async function flushOutbox() {
  if (!connected) return 0;
  const ops = await readOutbox();
  if (!ops.length) return 0;
  return send({ type: 'outbox', ops }) ? ops.length : 0;
}

function toPopupRepos(repos) {
  return (repos || []).map((p) => (typeof p === 'string' ? p : (p && p.url) || '')).filter(Boolean);
}

/**
 * 桥推来的权威批次状态 → 写进 popup 读的那个 key。
 *
 * 必须是「并集」而不是「覆盖」：桥可能还没收到本地的批次（比如刚装好、outbox 还没补传），
 * 覆盖一次就等于把用户攒的收藏全删了 —— 这是踩过的坑。桥里有的以桥为准，桥里没有的保留本地。
 */
async function applyDocksState(docks) {
  const stored = await chrome.storage.local.get(['batches', OUTBOX_KEY, CONFIRMED_KEY]);
  const ops = Array.isArray(stored[OUTBOX_KEY]) ? stored[OUTBOX_KEY] : [];
  const local = Array.isArray(stored.batches) ? stored.batches : [];
  // 上一轮桥里有的 id：本地这批如果「曾经在桥里、现在不在了」，说明是别的设备删的，应该跟着消失；
  // 从来没在桥里出现过的，才当成「还没同步出去」保留下来。
  const confirmed = new Set(Array.isArray(stored[CONFIRMED_KEY]) ? stored[CONFIRMED_KEY].map(String) : []);
  const byId = new Map();
  for (const d of docks || []) {
    byId.set(String(d.id), {
      id: d.id,
      name: d.name,
      repos: toPopupRepos(d.repos),
      at: d.createdAt || Date.now()
    });
  }
  const remoteIds = [...byId.keys()];
  for (const b of local) {
    if (!b || b.id == null) continue;
    const id = String(b.id);
    if (byId.has(id)) continue;
    if (confirmed.has(id)) continue;     // 桥里消失过 → 视为删除
    byId.set(id, b);
  }
  let list = [...byId.values()];
  for (const op of ops) {
    if (!op) continue;
    if (op.type === 'delete') list = list.filter((x) => String(x.id) !== String(op.id));
    else if (op.type === 'upsert' && op.dock) {
      const d = op.dock;
      list = list.filter((x) => String(x.id) !== String(d.id));
      list.unshift({ id: d.id, name: d.name, repos: toPopupRepos(d.repos), at: d.createdAt || Date.now() });
    }
  }
  list.sort((a, b) => (b.at || 0) - (a.at || 0));
  await chrome.storage.local.set({
    batches: list,
    [CONFIRMED_KEY]: remoteIds,
    docksSyncedAt: Date.now()
  });
}

// 一次性迁移：升级前 popup 里的批次从没走过 outbox，不主动补传就永远同步不出去。
// 用 id 幂等，重启多播几次也无害。
const SEED_KEY = 'batchesSeeded';

async function seedLocalBatches() {
  const o = await chrome.storage.local.get([SEED_KEY, 'batches']);
  if (o[SEED_KEY]) return 0;
  const list = Array.isArray(o.batches) ? o.batches : [];
  if (list.length) {
    await enqueueDockOps(list.map((b) => ({
      type: 'upsert',
      dock: {
        id: String(b.id),
        name: b.name || '',
        repos: toPopupRepos(b.repos),
        createdAt: b.at || Date.now()
      }
    })));
  }
  await chrome.storage.local.set({ [SEED_KEY]: true });
  return list.length;
}

async function enqueueDockOps(ops) {
  const box = await readOutbox();
  const cleaned = (ops || []).filter((o) => o && o.type).map((o) => ({
    ...o,
    opId: o.opId || crypto.randomUUID()
  }));
  if (!cleaned.length) return 0;
  await writeOutbox(box.concat(cleaned));
  await flushOutbox();
  return cleaned.length;
}

// ---------------- 工具 ----------------

function detectBrowser() {
  const ua = navigator.userAgent || '';
  if (/Edg\//.test(ua)) return 'edge';
  if (/OPR\//.test(ua)) return 'opera';
  if (/Chrome\//.test(ua)) return 'chrome';
  return 'unknown';
}

function truncateUrl(url) {
  return typeof url === 'string' ? url : '';
}

async function collectSnapshot() {
  const wins = await chrome.windows.getAll({ populate: true });
  const windows = [];
  const tabs = [];

  for (const w of wins) {
    const list = w.tabs || [];
    windows.push({
      id: w.id,
      focused: !!w.focused,
      state: w.state,          // normal | minimized | maximized | fullscreen
      type: w.type,            // normal | popup | panel | app | devtools
      incognito: !!w.incognito,
      tabCount: list.length,
      bounds: { left: w.left, top: w.top, width: w.width, height: w.height }
    });

    for (const t of list) {
      tabs.push({
        id: t.id,
        windowId: t.windowId,
        index: t.index,
        title: t.title || '',
        url: truncateUrl(t.url),
        active: !!t.active,
        highlighted: !!t.highlighted,
        pinned: !!t.pinned,
        audible: !!t.audible,
        muted: !!(t.mutedInfo && t.mutedInfo.muted),
        groupId: typeof t.groupId === 'number' ? t.groupId : -1,
        status: t.status || '',  // loading | complete | unloaded
        discarded: !!t.discarded,
        incognito: !!t.incognito,
        favIconUrl: t.favIconUrl || '',
        lastAccessed: t.lastAccessed || null,
        openerTabId: t.openerTabId || null
      });
    }
  }

  tabs.sort((a, b) => (a.windowId - b.windowId) || (a.index - b.index));

  return {
    browser: detectBrowser(),
    extVersion: chrome.runtime.getManifest().version,
    at: Date.now(),
    // 事件层的主键靠 (session, tabId)：tab.id 跨浏览器重启会复用
    session: identity.session || '',
    deviceId: identity.deviceId || '',
    windows,
    tabs
  };
}

// ---------------- WebSocket ----------------

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch (e) {
      return false;
    }
  }
  return false;
}

async function pushNow() {
  if (!connected) return;
  try {
    const snap = await collectSnapshot();
    if (send({ type: 'snapshot', data: snap })) lastError = '';
  } catch (e) {
    lastError = String((e && e.message) || e);
  }
}

function schedulePush(delay = 120) {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    pushNow();
  }, delay);
}

function startKeepAlive() {
  stopKeepAlive();
  // 应用层 ping：既探活也给 SW 续命（Chrome 116+ WebSocket 活动计入 idle 计时）
  keepAliveTimer = setInterval(() => {
    if (!connected) return;
    if (!send({ type: 'ping', at: Date.now() })) stopKeepAlive();
  }, 20000);
}

function stopKeepAlive() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

function scheduleRetry() {
  if (retryTimer) return;
  const wait = Math.min(retryDelay, 15000);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    retryDelay = Math.min(retryDelay * 1.6, 15000);
    connect();
  }, wait);
}

function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  let socket;
  try {
    socket = new WebSocket(wsUrl);
  } catch (e) {
    lastError = String((e && e.message) || e);
    scheduleRetry();
    return;
  }
  ws = socket;

  socket.onopen = async () => {
    connected = true;
    retryDelay = 1000;
    lastError = '';
    try { await ensureIdentity(); } catch (e) { /* 身份拿不到也能连，只是事件主键会退化 */ }
    try { await seedLocalBatches(); } catch (e) { /* 播种失败不影响连接 */ }
    send({
      type: 'hello',
      browser: detectBrowser(),
      extVersion: chrome.runtime.getManifest().version,
      pid: 'sw',
      deviceId: identity.deviceId || '',
      browserSessionId: identity.session || ''
    });
    await pushNow();
    await flushOutbox();
    startKeepAlive();
  };

  socket.onmessage = async (ev) => {
    let msg;
    try {
      msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
    } catch (e) {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'ping':
        send({ type: 'pong', at: Date.now() });
        break;
      case 'refresh':
        await pushNow();
        break;
      case 'docksState':
        await applyDocksState(msg.docks || []);
        break;
      case 'outboxAck': {
        const acked = new Set(msg.opIds || []);
        const rest = (await readOutbox()).filter((op) => !acked.has(op.opId));
        await writeOutbox(rest);
        break;
      }
      case 'cmd':
        await handleCommand(msg);
        break;
      case 'bye':
        try { socket.close(); } catch (e) { /* noop */ }
        break;
      default:
        break;
    }
  };

  socket.onclose = () => {
    if (ws === socket) {
      connected = false;
      ws = null;
    }
    stopKeepAlive();
    scheduleRetry();
  };

  socket.onerror = () => {
    lastError = 'websocket-error';
    try { socket.close(); } catch (e) { /* noop */ }
  };
}

// ---------------- 命令执行 ----------------

async function handleCommand(msg) {
  const id = msg.id;
  const action = msg.action;
  let result;

  try {
    if (action === 'activate') {
      if (msg.tabId != null) {
        const tab = await chrome.tabs.update(msg.tabId, { active: true });
        if (tab && msg.focusWindow !== false) {
          await chrome.windows.update(tab.windowId, { focused: true });
        }
      } else if (msg.windowId != null) {
        await chrome.windows.update(msg.windowId, { focused: true });
      } else {
        throw new Error('tabId or windowId required');
      }
      result = { ok: true };
    } else if (action === 'close') {
      if (msg.tabId == null) throw new Error('tabId required');
      await chrome.tabs.remove(msg.tabId);
      result = { ok: true };
    } else if (action === 'mute') {
      if (msg.tabId == null) throw new Error('tabId required');
      await chrome.tabs.update(msg.tabId, { muted: !!msg.muted });
      result = { ok: true };
    } else if (action === 'pin') {
      if (msg.tabId == null) throw new Error('tabId required');
      await chrome.tabs.update(msg.tabId, { pinned: !!msg.pinned });
      result = { ok: true };
    } else if (action === 'reload') {
      if (msg.tabId == null) throw new Error('tabId required');
      await chrome.tabs.reload(msg.tabId);
      result = { ok: true };
    } else if (action === 'open') {
      // 批次「启航」用的：后台开标签，默认不抢焦点
      if (!msg.url) throw new Error('url required');
      const tab = await chrome.tabs.create({ url: String(msg.url), active: msg.active === true });
      result = { ok: true, tabId: tab ? tab.id : null };
    } else {
      result = { ok: false, error: 'unknown-action:' + String(action) };
    }
  } catch (e) {
    result = { ok: false, error: String((e && e.message) || e) };
  }

  if (id != null) send({ type: 'cmdResult', id, ...result });
  schedulePush(40);
}

// ---------------- 事件绑定（顶层注册，SW 每次唤醒都会重新注册） ----------------

const push = () => schedulePush(120);

chrome.tabs.onCreated.addListener(push);
chrome.tabs.onUpdated.addListener(push);
chrome.tabs.onRemoved.addListener(push);
chrome.tabs.onMoved.addListener(push);
chrome.tabs.onActivated.addListener(push);
chrome.tabs.onHighlighted.addListener(push);
chrome.tabs.onAttached.addListener(push);
chrome.tabs.onDetached.addListener(push);
chrome.tabs.onReplaced.addListener(push);

if (chrome.windows && chrome.windows.onCreated) chrome.windows.onCreated.addListener(push);
if (chrome.windows && chrome.windows.onRemoved) chrome.windows.onRemoved.addListener(push);
if (chrome.windows && chrome.windows.onFocusChanged) chrome.windows.onFocusChanged.addListener(push);

chrome.runtime.onStartup.addListener(() => { connect(); pushNow(); });
chrome.runtime.onInstalled.addListener(() => { connect(); pushNow(); });

// 兜底：每分钟检查一次连接（SW 被回收后不会自动重连）
if (chrome.alarms) {
  chrome.alarms.create('tabdock-keepalive', { periodInMinutes: 1 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== 'tabdock-keepalive') return;
    if (!connected) connect();
    else schedulePush(0);
  });
}

// popup 查询状态
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'status') {
    collectSnapshot()
      .then((snap) => {
        sendResponse({
          connected,
          wsUrl,
          lastError,
          browser: snap.browser,
          tabCount: snap.tabs.length,
          windowCount: snap.windows.length,
          extVersion: snap.extVersion
        });
      })
      .catch((e) => sendResponse({ connected, wsUrl, lastError: String(e) }));
    return true; // 异步响应
  }
  if (msg && msg.type === 'reconnect') {
    try { if (ws) ws.close(); } catch (e) { /* noop */ }
    ws = null;
    connected = false;
    retryDelay = 500;
    connect();
    sendResponse({ ok: true });
    return false;
  }
  if (msg && msg.type === 'dockOp') {
    enqueueDockOps(msg.ops || (msg.op ? [msg.op] : []))
      .then((n) => sendResponse({ ok: true, queued: n, connected }))
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message) }));
    return true;
  }
  if (msg && msg.type === 'docksFlush') {
    flushOutbox()
      .then((n) => sendResponse({ ok: true, sent: n, connected }))
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message) }));
    return true;
  }
  return false;
});

// ---------------- 启动 ----------------
connect();
schedulePush(300);
