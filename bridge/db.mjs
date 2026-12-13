/**
 * TabDock 存储层：内置 node:sqlite，单写者 = 桥进程。
 *
 * 为什么不用 JSON 文件堆：事件层要按时间窗聚合、按站点排名，SQL 比手写数组省事得多；
 * 为什么是 node:sqlite 而不是 better-sqlite3：项目承诺零依赖，Node 22.5+ 自带。
 *
 * 三层数据：
 *   docks       收藏批次（跨设备同步的权威源，一条记录 = 一整批，含墓碑）
 *   tab_events  标签行为事件（只在本机，30 天保留）
 *   daily_rollup 日/分钟聚合（跨设备同步的单位，只有计数，没有 URL）
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 1;
export const RETAIN_EVENT_DAYS = 30;

const DDL = [
  `CREATE TABLE IF NOT EXISTS meta(
     k TEXT PRIMARY KEY,
     v TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS docks(
     id         TEXT PRIMARY KEY,
     name       TEXT NOT NULL,
     repos      TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     hlc        TEXT NOT NULL,
     deleted    INTEGER NOT NULL DEFAULT 0,
     origin     TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS tab_events(
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     ts INTEGER NOT NULL,
     type TEXT NOT NULL,
     session TEXT,
     tab_id INTEGER,
     window_id INTEGER,
     host TEXT,
     group_id INTEGER,
     incognito INTEGER NOT NULL DEFAULT 0
   )`,
  'CREATE INDEX IF NOT EXISTS ix_ev_ts ON tab_events(ts)',
  'CREATE INDEX IF NOT EXISTS ix_ev_host ON tab_events(host, ts)',
  `CREATE TABLE IF NOT EXISTS daily_rollup(
     day TEXT NOT NULL,
     device_id TEXT NOT NULL,
     metric TEXT NOT NULL,
     dim TEXT NOT NULL,
     value REAL NOT NULL,
     PRIMARY KEY (day, device_id, metric, dim)
   )`,
  `CREATE TABLE IF NOT EXISTS merge_log(
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at INTEGER NOT NULL,
     peer TEXT,
     kind TEXT,
     detail TEXT
   )`
];

// ---------------- 文件锁 ----------------
// 计划任务每 5 分钟兜底拉起，可能与常驻实例并存；同一 deviceId 双写会互相打架，
// 所以用 pid 锁挡住第二个实例。

function pidAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export function acquireLock(dir, name = 'bridge') {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name + '.lock');
  let holder = 0;
  try {
    holder = Number(fs.readFileSync(file, 'utf8').trim());
  } catch {
    holder = 0;
  }
  if (holder && holder !== process.pid && pidAlive(holder)) {
    const err = new Error('bridge-lock-held');
    err.code = 'bridge-lock-held';
    err.pid = holder;
    throw err;
  }
  fs.writeFileSync(file, String(process.pid), 'utf8');
  const release = () => {
    try {
      if (Number(fs.readFileSync(file, 'utf8').trim()) === process.pid) fs.unlinkSync(file);
    } catch {
      /* 别人接手了就算了 */
    }
  };
  return { file, release };
}

// ---------------- 打开 ----------------

export function openStore(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA synchronous = NORMAL');
  for (const sql of DDL) raw.exec(sql);

  const cache = new Map();
  const S = (sql) => {
    let s = cache.get(sql);
    if (!s) {
      s = raw.prepare(sql);
      cache.set(sql, s);
    }
    return s;
  };

  const metaGet = (k, dflt = null) => {
    const row = S('SELECT v FROM meta WHERE k = ?').get(k);
    return row ? row.v : dflt;
  };
  const metaSet = (k, v) => {
    S('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v));
  };

  const prevVersion = Number(metaGet('schemaVersion', '0'));
  if (prevVersion > SCHEMA_VERSION) {
    raw.close();
    const err = new Error('schema-newer-than-code');
    err.code = 'schema-newer-than-code';
    err.remote = prevVersion;
    err.local = SCHEMA_VERSION;
    throw err;
  }
  metaSet('schemaVersion', SCHEMA_VERSION);

  const dayOf = (ts) => {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  };

  const store = {
    file,
    raw,
    close() {
      try { raw.close(); } catch { /* noop */ }
    },

    meta: { get: metaGet, set: metaSet },

    // ---------------- 收藏批次 ----------------

    docks: {
      all() {
        return S('SELECT * FROM docks').all().map(rowToDock);
      },
      live() {
        return S('SELECT * FROM docks WHERE deleted = 0 ORDER BY created_at DESC').all().map(rowToDock);
      },
      get(id) {
        const row = S('SELECT * FROM docks WHERE id = ?').get(id);
        return row ? rowToDock(row) : null;
      },
      put(d) {
        // repos 允许传数组或已经序列化好的字符串：调用方来自三处（popup、peer 文件、本机 API），
        // 统一在这里收敛成 TEXT，省得每个调用点各判一次。
        const repos = typeof d.repos === 'string' ? d.repos : JSON.stringify(d.repos || []);
        S(`INSERT INTO docks(id, name, repos, created_at, hlc, deleted, origin)
           VALUES(?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name, repos = excluded.repos, created_at = excluded.created_at,
             hlc = excluded.hlc, deleted = excluded.deleted, origin = excluded.origin`)
          .run(String(d.id), String(d.name ?? ''), repos, Number(d.created_at) || Date.now(),
               String(d.hlc || ''), d.deleted ? 1 : 0, String(d.origin || ''));
      },
      putMany(list) {
        for (const d of list) store.docks.put(d);
      },
      count() {
        return S('SELECT COUNT(*) AS n FROM docks WHERE deleted = 0').get().n;
      }
    },

    // ---------------- 事件 ----------------

    events: {
      add(e) {
        S(`INSERT INTO tab_events(ts, type, session, tab_id, window_id, host, group_id, incognito)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(e.ts, e.type, e.session || '', e.tabId ?? null, e.windowId ?? null,
               e.host || '', e.groupId ?? -1, e.incognito ? 1 : 0);
      },
      countByType(fromTs, toTs) {
        return S(`SELECT type, COUNT(*) AS n FROM tab_events
                   WHERE ts >= ? AND ts < ? GROUP BY type`).all(fromTs, toTs);
      },
      seriesMinutes(fromTs, toTs) {
        // 每分钟净增（open - close），再在调用侧累加成曲线
        return S(`SELECT CAST(ts / 60000 AS INTEGER) AS bucket,
                         SUM(CASE WHEN type = 'open' THEN 1 WHEN type = 'close' THEN -1 ELSE 0 END) AS delta
                   FROM tab_events WHERE ts >= ? AND ts < ?
                   GROUP BY bucket ORDER BY bucket`).all(fromTs, toTs);
      },
      hostCounts(fromTs, toTs) {
        return S(`SELECT host, COUNT(*) AS n FROM tab_events
                   WHERE ts >= ? AND ts < ? AND host <> '' AND type = 'open'
                   GROUP BY host ORDER BY n DESC`).all(fromTs, toTs);
      },
      dwell(fromTs) {
        // 粗略驻留：同 session+tab 的 open 与紧随的 close 之间的间隔
        return S(`SELECT session, tab_id,
                          MIN(CASE WHEN type = 'open' THEN ts END) AS opened,
                          MAX(CASE WHEN type = 'close' THEN ts END) AS closed
                   FROM tab_events
                   WHERE ts >= ? AND type IN ('open', 'close') AND tab_id IS NOT NULL
                   GROUP BY session, tab_id
                   HAVING opened IS NOT NULL AND closed IS NOT NULL AND closed > opened`).all(fromTs);
      },
      pruneBefore(ts) {
        S('DELETE FROM tab_events WHERE ts < ?').run(ts);
      },
      total() {
        return S('SELECT COUNT(*) AS n FROM tab_events').get().n;
      }
    },

    // ---------------- 聚合 ----------------

    rollup: {
      bump(day, deviceId, metric, dim, delta = 1) {
        S(`INSERT INTO daily_rollup(day, device_id, metric, dim, value) VALUES(?, ?, ?, ?, ?)
           ON CONFLICT(day, device_id, metric, dim) DO UPDATE SET value = value + excluded.value`)
          .run(day, deviceId, metric, dim, delta);
      },
      setMax(day, deviceId, metric, dim, value) {
        S(`INSERT INTO daily_rollup(day, device_id, metric, dim, value) VALUES(?, ?, ?, ?, ?)
           ON CONFLICT(day, device_id, metric, dim) DO UPDATE SET value = MAX(value, excluded.value)`)
          .run(day, deviceId, metric, dim, value);
      },
      rows(filter = {}) {
        const where = [];
        const args = [];
        if (filter.fromDay) { where.push('day >= ?'); args.push(filter.fromDay); }
        if (filter.toDay) { where.push('day <= ?'); args.push(filter.toDay); }
        if (filter.deviceId) { where.push('device_id = ?'); args.push(filter.deviceId); }
        if (filter.metric) { where.push('metric = ?'); args.push(filter.metric); }
        const sql = 'SELECT day, device_id, metric, dim, value FROM daily_rollup'
          + (where.length ? ' WHERE ' + where.join(' AND ') : '')
          + ' ORDER BY day, dim';
        return S(sql).all(...args);
      },
      sumDay(day) {
        return S(`SELECT metric, SUM(value) AS v FROM daily_rollup
                   WHERE day = ? GROUP BY metric`).all(day);
      },
      putMany(rows) {
        for (const r of rows) {
          // 远端聚合行按 MAX 合并，重复同步不会翻倍。
          // 行可能带 device_id（来自 SQL/JSON）或 device（来自内存构造），统一取一个。
          const dev = r.device_id != null ? r.device_id : r.device;
          if (!dev) continue;
          store.rollup.setMax(r.day, String(dev), r.metric, r.dim, Number(r.value));
        }
      }
    },

    // ---------------- 合并日志 ----------------

    mergeLog: {
      add(entry) {
        S('INSERT INTO merge_log(at, peer, kind, detail) VALUES(?, ?, ?, ?)')
          .run(entry.at || Date.now(), entry.peer || '', entry.kind || '', JSON.stringify(entry.detail || {}));
      },
      recent(limit = 20) {
        return S('SELECT * FROM merge_log ORDER BY id DESC LIMIT ?').all(limit).map((r) => ({
          at: r.at,
          peer: r.peer,
          kind: r.kind,
          detail: safeJson(r.detail)
        }));
      }
    },

    // ---------------- 维护 ----------------

    prune() {
      const cutoff = Date.now() - RETAIN_EVENT_DAYS * 86400000;
      store.events.pruneBefore(cutoff);
      S('DELETE FROM merge_log WHERE at < ?').run(Date.now() - 90 * 86400000);
    }
  };

  return store;
}

function safeJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}

function rowToDock(r) {
  return {
    id: r.id,
    name: r.name,
    repos: safeJson(r.repos) || [],
    created_at: r.created_at,
    hlc: r.hlc,
    deleted: !!r.deleted,
    origin: r.origin
  };
}
