/**
 * 事件层：把「每 120ms 一帧的全量快照」还原成行为事件。
 *
 * 为什么不改扩展协议去推增量：全量快照天然幂等，断线重连后状态自愈，
 * 不需要处理乱序/丢帧/SW 重启的缝合。代价是桥必须自己 diff —— 就这一个文件的事。
 *
 * 两个必须守住的点：
 *   1. 屏障：启动后第一帧、快照间隔 > 30s、浏览器 session 变化时只记 baseline，
 *      不产事件。否则桥一重启就凭空多出几十条 open，看板数据直接失真。
 *   2. tab.id 会在浏览器重启后复用，所以主键是 (session, tabId)。
 */

const SKIP_SCHEME = /^(chrome|edge|devtools|about|file|view-source|chrome-extension|edge-extension|chrome-untrusted):/i;
const BARRIER_GAP_MS = 30000;

export function hostOf(url) {
  if (typeof url !== 'string' || !url) return '';
  if (SKIP_SCHEME.test(url)) return '';
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

export function isCounted(tab) {
  // 休眠标签（unloaded / discarded）不算「开着」，否则流失率虚高
  if (!tab) return false;
  if (tab.discarded) return false;
  if (tab.status === 'unloaded') return false;
  return true;
}

function dayOf(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function minuteOf(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
}

export class Tracker {
  constructor({ store, device }) {
    this.store = store;
    this.device = device;
    this.prev = new Map();     // key -> { url, active, pinned, muted }
    this.session = '';
    this.prevAt = 0;
    this.activeHost = '';
    this.activeSince = 0;
    this.minuteKey = '';
    this.minuteMax = 0;
    this.dayKey = '';
    this.dayPeak = 0;
    this.stats = { frames: 0, barriers: 0, events: 0 };
  }

  key(tab) {
    return this.session + ':' + tab.id;
  }

  bump(day, metric, dim, delta) {
    this.store.rollup.bump(day, this.device, metric, dim, delta);
  }

  emit(type, tab, at, extra) {
    const host = hostOf(tab && tab.url);
    const incognito = !!(tab && tab.incognito);
    if (incognito) return;                     // 无痕：不落库，只计数
    this.store.events.add({
      ts: at,
      type,
      session: this.session,
      tabId: tab ? tab.id : null,
      windowId: tab ? tab.windowId : null,
      host,
      groupId: tab && typeof tab.groupId === 'number' ? tab.groupId : -1,
      incognito: false
    });
    const day = dayOf(at);
    if (type === 'open') {
      this.bump(day, 'tabs_opened', '', 1);
      if (host) this.bump(day, 'host_opened', host, 1);
    } else if (type === 'close') {
      this.bump(day, 'tabs_closed', '', 1);
    } else if (type === 'activate') {
      this.bump(day, 'activate', '', 1);
    } else if (type === 'navigate') {
      this.bump(day, 'navigate', '', 1);
    }
    void extra;
    this.stats.events += 1;
  }

  /** 活跃时长：切换那一刻把上一段的时长记到上一个 host 名下 */
  switchActive(host, at) {
    if (this.activeHost && this.activeSince && at > this.activeSince) {
      const secs = Math.round((at - this.activeSince) / 1000);
      if (secs >= 1) this.bump(dayOf(at), 'host_active_seconds', this.activeHost, secs);
    }
    this.activeHost = host || '';
    this.activeSince = at;
  }

  flushActive(at) {
    if (this.activeHost && this.activeSince) {
      const secs = Math.round((at - this.activeSince) / 1000);
      if (secs >= 1) this.bump(dayOf(at), 'host_active_seconds', this.activeHost, secs);
      this.activeSince = at;
    }
  }

  /** 主入口。返回本帧产出（便于测试与 /events 推送） */
  feed(snap, now = Date.now()) {
    const at = Number(snap && snap.at) || now;
    const session = String((snap && snap.session) || '');
    const tabs = Array.isArray(snap && snap.tabs) ? snap.tabs : [];
    this.stats.frames += 1;

    const barrier = this.prevAt === 0 || session !== this.session || (at - this.prevAt) > BARRIER_GAP_MS;

    // ---- 每分钟标签数（曲线用），即使处于屏障期也要采，否则时间轴出现空洞 ----
    // 只在「刷新了该分钟的最大值」时才写库：一次快照最多一次 upsert，不会每帧都打库。
    const mk = minuteOf(at);
    if (mk !== this.minuteKey) {
      this.minuteKey = mk;
      this.minuteMax = 0;
    }
    const live = tabs.filter(isCounted).length;
    if (live > this.minuteMax) {
      this.minuteMax = live;
      this.store.rollup.setMax(dayOf(at), this.device, 'tabs_open', mk, live);
    }

    const dk = dayOf(at);
    if (dk !== this.dayKey) {
      this.dayKey = dk;
      this.dayPeak = 0;
    }
    if (live > this.dayPeak) {
      this.dayPeak = live;
      this.store.rollup.setMax(dk, this.device, 'tabs_peak', '', live);
    }

    if (barrier) {
      this.session = session;
      this.prevAt = at;
      this.prev = new Map();
      for (const t of tabs) {
        this.prev.set(this.key(t), { url: t.url || '', active: !!t.active, pinned: !!t.pinned, muted: !!t.muted });
      }
      this.stats.barriers += 1;
      const act = tabs.find((t) => t.active);
      this.activeHost = act ? hostOf(act.url) : '';
      this.activeSince = at;
      return { barrier: true, events: [] };
    }

    const out = [];
    const seen = new Set();
    for (const t of tabs) {
      const k = this.key(t);
      seen.add(k);
      const cur = { url: t.url || '', active: !!t.active, pinned: !!t.pinned, muted: !!t.muted };
      const old = this.prev.get(k);
      if (!old) {
        this.emit('open', t, at);
        out.push('open');
      } else {
        if (old.url !== cur.url) { this.emit('navigate', t, at); out.push('navigate'); }
        if (!old.active && cur.active) { this.emit('activate', t, at); out.push('activate'); }
        if (old.pinned !== cur.pinned) { this.emit('pin', t, at); out.push('pin'); }
        if (old.muted !== cur.muted) { this.emit('mute', t, at); out.push('mute'); }
      }
      this.prev.set(k, cur);
    }

    for (const [k, old] of [...this.prev.entries()]) {
      if (seen.has(k)) continue;
      this.prev.delete(k);
      const id = Number(k.slice(this.session.length + 1));
      this.emit('close', { id, url: old.url }, at);
      out.push('close');
    }

    const act = tabs.find((t) => t.active);
    const host = act ? hostOf(act.url) : '';
    if (host !== this.activeHost) this.switchActive(host, at);

    this.prevAt = at;
    return { barrier: false, events: out };
  }
}
