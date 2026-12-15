/**
 * 新增的 HTTP 面：收藏批次、统计、看板页、手动同步。
 *
 * 单独成文件的原因：server.mjs 已经有 WS 协议、SSE、标签路由、CSRF 防护一堆东西，
 * 再往里塞会变难读。这里只依赖注入进来的 ctx，不改动既有路由的行为。
 *
 * 路由：
 *   GET    /docks                  可见批次（?all=1 含墓碑）
 *   POST   /docks                  新建（可带 id 做幂等 upsert）
 *   PATCH  /docks/:id              改名字 / 页面清单 / 软删
 *   DELETE /docks/:id              墓碑删除（同步才不会复活）
 *   POST   /docks/:id/sail         整批启航（让扩展开标签）
 *   GET    /docks/summary          积压统计
 *   GET    /stats/overview?range=7d
 *   GET    /stats/timeseries?range=7d
 *   GET    /stats/hosts?range=30d&limit=20
 *   GET    /stats/devices
 *   GET    /dashboard              看板页
 *   POST   /sync                   手动同步（?dry=1 只出计划）
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { overview, timeseries, topHosts, devices, liveCount, collections, repoRanking } from './stats.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_FILE = path.join(__dirname, 'public', 'dashboard.html');
const MAX_BODY = 1 << 20;
const MAX_BATCHES = 200;
const SEEN_OPS_KEY = 'outbox.seen';
const SEEN_OPS_MAX = 200;

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body-too-large'), { code: 'body-too-large' }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('bad-json'), { code: 'bad-json' }));
      }
    });
    req.on('error', reject);
  });
}

/** ?range=12w | 6m | 1y | 30d | 365d → 天数；缺省一年 */
function parseRangeDays(raw) {
  const s = String(raw || '1y').trim().toLowerCase();
  const m = s.match(/^(\d+)\s*([dwmy])$/);
  if (!m) {
    const n = Number(s.replace(/[^0-9]/g, ''));
    return n > 0 ? n : 365;
  }
  const n = Number(m[1]);
  const unit = m[2];
  return unit === 'd' ? n : unit === 'w' ? n * 7 : unit === 'm' ? n * 30 : n * 365;
}

function normalizeRepos(input) {
  if (!Array.isArray(input)) return null;
  const out = [];
  for (const it of input) {
    const url = typeof it === 'string' ? it : (it && it.url) || '';
    if (!url) continue;
    const title = typeof it === 'object' && it ? String(it.title || '') : '';
    out.push({ url: String(url), title });
  }
  return out;
}

export function createApi(ctx) {
  const { store, syncer, sendJson, getState, runCommand, broadcastSse, cfg } = ctx;
  const tracker = ctx.tracker;

  function requireStore(res) {
    if (store) return true;
    sendJson(res, 503, { ok: false, error: 'storage-unavailable', detail: ctx.storageError || '' });
    return false;
  }

  function dockView(d) {
    return {
      id: d.id,
      name: d.name,
      repos: d.repos,
      pages: Array.isArray(d.repos) ? d.repos.length : 0,
      createdAt: d.created_at,
      origin: d.origin,
      deleted: d.deleted
    };
  }

  function newHlc() {
    const hlc = syncer.clock.next();
    syncer.persistClock();
    return hlc;
  }

  function upsert(input) {
    const now = Date.now();
    const id = String(input.id || crypto.randomUUID());
    const cur = store.docks.get(id);
    const repos = normalizeRepos(input.repos);
    const rec = {
      id,
      name: input.name != null ? String(input.name) : (cur ? cur.name : stamp()),
      repos: repos || (cur ? cur.repos : []),
      created_at: cur ? cur.created_at : Number(input.createdAt) || now,
      hlc: newHlc(),
      deleted: input.deleted === true ? true : (cur ? cur.deleted : false),
      origin: syncer.deviceId
    };
    if (rec.repos.length > MAX_BATCHES) rec.repos = rec.repos.slice(0, MAX_BATCHES);
    store.docks.put(rec);
    return rec;
  }

  function seenOps() {
    try { return new Set(JSON.parse(store.meta.get(SEEN_OPS_KEY, '[]'))); } catch { return new Set(); }
  }
  function rememberOps(ids) {
    if (!ids.length) return;
    const seen = [...seenOps()];
    for (const id of ids) seen.push(id);
    store.meta.set(SEEN_OPS_KEY, JSON.stringify(seen.slice(-SEEN_OPS_MAX)));
  }

  function applyOps(ops) {
    const seen = seenOps();
    const applied = [];
    const acked = [];
    for (const op of ops || []) {
      const opId = String((op && op.opId) || '');
      if (opId && seen.has(opId)) { acked.push(opId); continue; }
      if (!op || typeof op !== 'object') continue;
      try {
        if (op.type === 'delete') {
          const cur = store.docks.get(String(op.id || ''));
          if (cur) {
            store.docks.put({ ...cur, hlc: newHlc(), deleted: true, origin: syncer.deviceId });
            applied.push('delete:' + cur.id);
          }
        } else if (op.type === 'upsert') {
          const rec = upsert(op.dock || op);
          applied.push('upsert:' + rec.id);
        }
        if (opId) acked.push(opId);
      } catch (e) {
        // 失败就不 ack：ack 了扩展会立刻清空 outbox，这条数据就真丢了。
        // 宁可让它在下一轮重试，也不要静默吞掉用户的收藏。
        ctx.log && ctx.log('outbox 单条失败（不 ack，等重试）: ' + (e && e.message));
      }
    }
    if (acked.length) rememberOps(acked);
    return { applied, acked };
  }

  function dockState() {
    return store ? store.docks.live().map(dockView) : [];
  }

  /** 批次变了：广播给 SSE 订阅者，并把权威状态直接推给扩展（否则 popup 会一直显示旧缓存） */
  function announce(reason) {
    broadcastSse({ type: 'docks', reason, at: Date.now(), count: store ? store.docks.count() : 0 });
    if (ctx.pushDocksState) ctx.pushDocksState();
  }

  const handlers = {
    'GET /docks': (res, q) => {
      if (!requireStore(res)) return;
      const all = q.get('all') === '1';
      const list = all ? store.docks.all() : store.docks.live();
      return sendJson(res, 200, { ok: true, count: list.length, docks: list.map(dockView) });
    },

    'GET /docks/summary': (res) => {
      if (!requireStore(res)) return;
      const live = store.docks.live();
      const oldest = live.length ? Math.min(...live.map((d) => d.created_at)) : 0;
      return sendJson(res, 200, {
        ok: true,
        count: live.length,
        pages: live.reduce((s, d) => s + (d.repos ? d.repos.length : 0), 0),
        oldestAgeDays: oldest ? Math.floor((Date.now() - oldest) / 86400000) : 0,
        sync: syncer.status()
      });
    },

    'POST /docks': async (res, q, req) => {
      if (!requireStore(res)) return;
      const body = await readJson(req);
      if (!Array.isArray(body.repos) && !body.id) {
        return sendJson(res, 400, { ok: false, error: 'repos-required' });
      }
      const rec = upsert(body);
      announce('create');
      return sendJson(res, 201, { ok: true, dock: dockView(rec) });
    },

    'PATCH /docks/:id': async (res, q, req, params) => {
      if (!requireStore(res)) return;
      const id = params.id;
      const cur = store.docks.get(id);
      if (!cur) return sendJson(res, 404, { ok: false, error: 'dock-not-found', id });
      const body = await readJson(req);
      const patch = { id, name: body.name, repos: body.repos, createdAt: cur.created_at };
      if (body.deleted === true) patch.deleted = true;
      if (body.deleted === false) patch.deleted = false;
      const rec = upsert(patch);
      announce('update');
      return sendJson(res, 200, { ok: true, dock: dockView(rec) });
    },

    'DELETE /docks/:id': (res, q, req, params) => {
      if (!requireStore(res)) return;
      const cur = store.docks.get(params.id);
      if (!cur) return sendJson(res, 404, { ok: false, error: 'dock-not-found', id: params.id });
      store.docks.put({ ...cur, hlc: newHlc(), deleted: true, origin: syncer.deviceId });
      announce('delete');
      return sendJson(res, 200, { ok: true, deleted: params.id });
    },

    'POST /docks/:id/sail': async (res, q, req, params) => {
      if (!requireStore(res)) return;
      const cur = store.docks.get(params.id);
      if (!cur) return sendJson(res, 404, { ok: false, error: 'dock-not-found', id: params.id });
      const urls = (cur.repos || []).map((p) => (typeof p === 'string' ? p : p.url)).filter(Boolean);
      let opened = 0;
      const failures = [];
      for (const url of urls) {
        const r = await runCommand({ action: 'open', url }, 4000);
        if (r.ok) opened += 1;
        else failures.push({ url, error: r.error });
      }
      return sendJson(res, opened ? 200 : 502, { ok: opened > 0, id: params.id, opened, total: urls.length, failures });
    },

    'GET /stats/overview': (res, q) => {
      if (!requireStore(res)) return;
      const days = Number(String(q.get('range') || '7d').replace(/[^0-9]/g, '')) || 7;
      const st = getState();
      return sendJson(res, 200, {
        ok: true,
        ...overview(store, days),
        liveTabs: ctx.liveCount ? ctx.liveCount() : (st.tabs ? liveCount(st.tabs) : 0)
      });
    },

    'GET /stats/timeseries': (res, q) => {
      if (!requireStore(res)) return;
      const days = Number(String(q.get('range') || '7d').replace(/[^0-9]/g, '')) || 7;
      return sendJson(res, 200, { ok: true, ...timeseries(store, days) });
    },

    'GET /stats/hosts': (res, q) => {
      if (!requireStore(res)) return;
      const days = Number(String(q.get('range') || '30d').replace(/[^0-9]/g, '')) || 30;
      const limit = Number(q.get('limit')) || 20;
      return sendJson(res, 200, { ok: true, ...topHosts(store, days, limit) });
    },

    'GET /stats/collections': (res, q) => {
      if (!requireStore(res)) return;
      const days = parseRangeDays(q.get('range'));
      return sendJson(res, 200, { ok: true, ...collections(store, days) });
    },

    'GET /stats/repos': (res, q) => {
      if (!requireStore(res)) return;
      const days = parseRangeDays(q.get('range'));
      const query = String(q.get('q') || '').trim();
      const limit = Math.min(500, Number(q.get('limit')) || (query ? 200 : 24));
      return sendJson(res, 200, { ok: true, ...repoRanking(store, days, limit, query) });
    },

    'GET /stats/devices': (res) => {
      if (!requireStore(res)) return;
      return sendJson(res, 200, {
        ok: true,
        self: syncer.deviceId,
        sync: syncer.status(),
        devices: devices(store)
      });
    },

    'GET /dashboard': (res) => {
      let html = '';
      try {
        html = fs.readFileSync(DASHBOARD_FILE, 'utf8');
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: 'dashboard-missing', detail: String(e.message) });
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(html)
      });
      return res.end(html);
    },

    'POST /sync': async (res, q) => {
      if (!syncer) return sendJson(res, 503, { ok: false, error: 'sync-unavailable' });
      const dry = q.get('dry') === '1';
      try {
        const result = await syncer.runOnce({ dryRun: dry, reason: 'manual' });
        announce('sync');
        return sendJson(res, 200, { ok: true, ...result, status: syncer.status() });
      } catch (e) {
        return sendJson(res, 502, {
          ok: false,
          error: (e && e.code) || 'sync-failed',
          detail: (e && e.platformMessage) || (e && e.message),
          status: syncer.status()
        });
      }
    }
  };

  // 路径带参数的几条单独匹配，避免写一套迷你路由
  const patterns = [
    { re: /^\/docks\/([A-Za-z0-9-]+)\/sail$/, method: 'POST', key: 'POST /docks/:id/sail' },
    { re: /^\/docks\/([A-Za-z0-9-]+)$/, method: 'PATCH', key: 'PATCH /docks/:id' },
    { re: /^\/docks\/([A-Za-z0-9-]+)$/, method: 'DELETE', key: 'DELETE /docks/:id' }
  ];

  return {
    /** 返回 true 表示这个请求已经被接管 */
    async handle(req, res, pathname, method, params) {
      const direct = handlers[method + ' ' + pathname];
      if (direct) {
        await direct(res, params, req);
        return true;
      }
      for (const p of patterns) {
        if (p.method !== method) continue;
        const m = pathname.match(p.re);
        if (!m) continue;
        await handlers[p.key](res, params, req, { id: m[1] });
        return true;
      }
      return false;
    },
    applyOps,
    dockState,
    announce,
    upsert,
    tracker: () => tracker,
    dockView,
    getConfig: () => cfg
  };
}
