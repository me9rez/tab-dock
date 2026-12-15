/**
 * 看板查询层。
 *
 * 口径（技术方案 §9.1 写死的那几条，这里就是唯一实现）：
 *   - 活跃标签数：status !== 'unloaded' && !discarded
 *   - Top 站点按活跃秒数排，不按打开次数
 *   - 跨设备聚合是各设备数值相加，同一 URL 在两地打开算两次（明确接受的近似）
 */

import { hostOf, isCounted } from './events.mjs';

function dayStr(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function daysAgo(n) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - n);
  return d;
}

function sumMetric(rows, metric) {
  let v = 0;
  for (const r of rows) if (r.metric === metric) v += Number(r.value) || 0;
  return v;
}

export function overview(store, days = 7) {
  const from = daysAgo(days - 1);
  const fromDay = dayStr(from);
  const toDay = dayStr(new Date());
  const rows = store.rollup.rows({ fromDay, toDay });

  const dwellRows = store.events.dwell(from.getTime());
  const dwellTotal = dwellRows.reduce((s, r) => s + (r.closed - r.opened), 0);
  const avgDwellSeconds = dwellRows.length ? Math.round(dwellTotal / dwellRows.length / 1000) : 0;

  const docks = store.docks.live();
  const now = Date.now();
  const oldest = docks.length ? Math.min(...docks.map((d) => d.created_at)) : 0;

  return {
    range: { fromDay, toDay, days },
    tabsOpened: sumMetric(rows, 'tabs_opened'),
    tabsClosed: sumMetric(rows, 'tabs_closed'),
    activates: sumMetric(rows, 'activate'),
    navigates: sumMetric(rows, 'navigate'),
    activeSeconds: sumMetric(rows, 'host_active_seconds'),
    peak: sumMetric(rows, 'tabs_peak'),
    avgDwellSeconds,
    dwellSamples: dwellRows.length,
    docks: {
      count: docks.length,
      pages: docks.reduce((s, d) => s + (d.repos ? d.repos.length : 0), 0),
      oldestAgeDays: oldest ? Math.floor((now - oldest) / 86400000) : 0
    },
    events: store.events.total()
  };
}

/**
 * 标签数时序：读聚合表里每分钟的峰值（dim = HH:MM），按设备相加。
 * 用聚合而不是原始事件，是为了跨设备也能出曲线（原始事件不出本机）。
 */
export function timeseries(store, days = 7) {
  const fromDay = dayStr(daysAgo(days - 1));
  const toDay = dayStr(new Date());
  const rows = store.rollup.rows({ fromDay, toDay, metric: 'tabs_open' });

  const buckets = new Map();
  for (const r of rows) {
    const key = r.day + ' ' + r.dim;
    buckets.set(key, (buckets.get(key) || 0) + (Number(r.value) || 0));
  }
  const points = [...buckets.entries()]
    .map(([key, value]) => {
      const [day, hm] = key.split(' ');
      const [y, m, d] = day.split('-').map(Number);
      const [hh, mm] = hm.split(':').map(Number);
      return { t: new Date(y, m - 1, d, hh, mm, 0, 0).getTime(), value };
    })
    .sort((a, b) => a.t - b.t);

  return { fromDay, toDay, points };
}

export function topHosts(store, days = 30, limit = 20) {
  const fromDay = dayStr(daysAgo(days - 1));
  const toDay = dayStr(new Date());
  const rows = store.rollup.rows({ fromDay, toDay });

  const secs = new Map();
  const opens = new Map();
  for (const r of rows) {
    if (r.metric === 'host_active_seconds') secs.set(r.dim, (secs.get(r.dim) || 0) + (Number(r.value) || 0));
    if (r.metric === 'host_opened') opens.set(r.dim, (opens.get(r.dim) || 0) + (Number(r.value) || 0));
  }
  const hosts = [...new Set([...secs.keys(), ...opens.keys()])]
    .map((host) => ({ host, activeSeconds: Math.round(secs.get(host) || 0), opens: opens.get(host) || 0 }))
    .sort((a, b) => b.activeSeconds - a.activeSeconds || b.opens - a.opens)
    .slice(0, limit);

  return { fromDay, toDay, hosts };
}

export function devices(store) {
  const rows = store.rollup.rows({});
  const map = new Map();
  for (const r of rows) {
    const cur = map.get(r.device_id) || { deviceId: r.device_id, activeSeconds: 0, tabsOpened: 0, lastDay: '' };
    if (r.metric === 'host_active_seconds') cur.activeSeconds += Number(r.value) || 0;
    if (r.metric === 'tabs_opened') cur.tabsOpened += Number(r.value) || 0;
    if (r.day > cur.lastDay) cur.lastDay = r.day;
    map.set(r.device_id, cur);
  }
  return [...map.values()].sort((a, b) => (b.lastDay > a.lastDay ? 1 : -1));
}

/**
 * 仓库收藏榜 / 收藏热力图。
 *
 * 「收藏次数」的定义：一个仓库出现在多少个批次里。因为你每次点「收藏当前」都是把当时开着的
 * GitHub 页面存一批，同一个仓库在不同批次里反复出现，就是这个项目被你收藏了几次。
 * 页面数（pages）另算：同一批里可能有该仓库的 issue/PR 多个子页。
 */

const NOT_REPO_OWNERS = new Set([
  'orgs', 'features', 'topics', 'collections', 'marketplace', 'sponsors',
  'settings', 'notifications', 'explore', 'pricing', 'security', 'customer-stories',
  'readme', 'about', 'site', 'enterprises', 'team', 'enterprise', 'industries', 'login', 'join'
]);
const NOT_REPO_SUBPAGES = new Set([
  'repositories', 'tab', 'followers', 'following', 'stars', 'packages',
  'projects', 'hooks', 'deploy', 'achievements'
]);

/** https://github.com/<owner>/<repo>/... → owner/repo（只认仓库身份，不认子页） */
export function repoOf(url) {
  const m = String(url || '').match(/^https?:\/\/(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)/i);
  if (!m) return '';
  const owner = m[1];
  const repo = m[2].replace(/\.git$/i, '');
  if (NOT_REPO_OWNERS.has(owner.toLowerCase())) return '';
  if (NOT_REPO_SUBPAGES.has(repo.toLowerCase())) return '';
  return owner + '/' + repo;
}

function pageUrl(p) {
  return typeof p === 'string' ? p : ((p && p.url) || '');
}

function liveDocksIn(store, fromTs) {
  return store.docks.live().filter((d) => (d.created_at || 0) >= fromTs);
}

/**
 * 收藏热力图 + 总量。
 * 强度用「页面数」而不是批次数：一批 30 页和一批 2 页的工作量差得远，但都算 1 次点击。
 */
export function collections(store, days = 365) {
  const fromTs = Date.now() - days * 86400000;
  const all = store.docks.live();
  const win = liveDocksIn(store, fromTs);

  const byDay = new Map();
  const reposAll = new Set();
  const reposWin = new Set();
  let pagesAll = 0;
  let pagesWin = 0;

  for (const d of all) {
    const urls = (d.repos || []).map(pageUrl);
    pagesAll += urls.length;
    for (const u of urls) {
      const r = repoOf(u);
      if (r) reposAll.add(r);
    }
  }
  for (const d of win) {
    const urls = (d.repos || []).map(pageUrl);
    pagesWin += urls.length;
    const day = dayStr(new Date(d.created_at || Date.now()));
    const cur = byDay.get(day) || { day, batches: 0, pages: 0 };
    cur.batches += 1;
    cur.pages += urls.length;
    byDay.set(day, cur);
    for (const u of urls) {
      const r = repoOf(u);
      if (r) reposWin.add(r);
    }
  }

  const heatmap = [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
  // 第一次收藏是哪天：前端拿它把热力图起点夹过去，否则窗口比历史长时左半边全是空格子
  const firstTs = all.length ? Math.min.apply(null, all.map((d) => d.created_at || Date.now())) : 0;
  return {
    range: { days, fromDay: dayStr(new Date(fromTs)), toDay: dayStr(new Date()), firstDay: firstTs ? dayStr(new Date(firstTs)) : '' },
    totals: { batches: win.length, pages: pagesWin, repos: reposWin.size, activeDays: byDay.size },
    allTime: { batches: all.length, pages: pagesAll, repos: reposAll.size },
    heatmap
  };
}

/** 仓库收藏榜：times = 出现在多少个批次里，pages = 该仓库的页面条目数
 *  query 非空时按仓库名（owner/name，不区分大小写）做子串过滤，匹配后再截断 limit */
export function repoRanking(store, days = 365, limit = 24, query = '') {
  const fromTs = Date.now() - days * 86400000;
  const map = new Map();
  for (const d of liveDocksIn(store, fromTs)) {
    const seenInThisBatch = new Set();
    for (const p of d.repos || []) {
      const repo = repoOf(pageUrl(p));
      if (!repo) continue;
      const cur = map.get(repo) || {
        repo,
        url: 'https://github.com/' + repo,
        times: 0,
        pages: 0,
        firstAt: d.created_at || 0,
        lastAt: 0
      };
      cur.pages += 1;
      if (!seenInThisBatch.has(repo)) {
        seenInThisBatch.add(repo);
        cur.times += 1;          // 同一批里出现多个子页只算一次收藏
      }
      if ((d.created_at || 0) > cur.lastAt) cur.lastAt = d.created_at || 0;
      if ((d.created_at || 0) < cur.firstAt) cur.firstAt = d.created_at || 0;
      map.set(repo, cur);
    }
  }
  const q = String(query || '').trim().toLowerCase();
  const matched = q
    ? [...map.values()].filter((r) => r.repo.toLowerCase().includes(q))
    : [...map.values()];
  const repos = matched
    .sort((a, b) => b.times - a.times || b.pages - a.pages || (a.repo < b.repo ? -1 : 1))
    .slice(0, limit);
  return { range: { days }, count: map.size, matched: matched.length, query: q, repos };
}

/** 当前这一刻的标签数（来自桥内存里的最新快照） */
export function liveCount(tabs) {
  return (tabs || []).filter(isCounted).length;
}

export { hostOf, dayStr, daysAgo };
