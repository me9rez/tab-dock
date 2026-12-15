/**
 * 同步编排。
 *
 * 拓扑（见技术方案 §7）：一个共享仓库 + 每设备只写自己那个文件。
 * 于是不存在写冲突，也就不需要锁；sha 过期只是本地缓存旧了，覆盖一次即可。
 *
 * 文件：
 *   version.json                 明文 {schema, minReader, kdfSalt}
 *   peers/<deviceId>.json        密封 {deviceId, at, docks:[...]}
 *   rollup/<deviceId>-YYYY-MM.json 密封 {deviceId, month, rows:[...]}
 *
 * 注意：同步失败绝不能影响收藏本身。所有远端错误都在这里被吞成状态，不外抛。
 */

import crypto from 'node:crypto';
import { Clock } from './hlc.mjs';
import { mergeRecords, mergeRollupMax } from './merge.mjs';
import { deriveKey, seal, unseal, newSalt, isSealed } from './crypto.mjs';

export const SYNC_SCHEMA = 1;

const VERSION_PATH = 'version.json';
const BACKOFF_START = 60 * 1000;
const BACKOFF_MAX = 30 * 60 * 1000;

function monthOf(ts = Date.now()) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 判断「乐观锁过期」：不同平台的状态码不一样，Gitee 是 400 + Blob SHA does not match */
function isStaleSha(e) {
  if (!e) return false;
  if (e.status === 409 || e.status === 422) return true;
  if (e.status === 400 && /sha/i.test(String(e.platformMessage || ''))) return true;
  return false;
}

function newDeviceId() {
  return crypto.randomBytes(4).toString('hex');   // 8 位定长，直接喂给 HLC
}

export function createSyncer({ cfg, store, transport, log = () => {} }) {
  const state = {
    enabled: !!cfg.sync.enabled,
    transport: cfg.sync.transport,
    configured: !!(cfg.sync.passphrase && (cfg.sync.transport !== 'gitee' || cfg.gitee.token)),
    running: false,
    lastAttemptAt: 0,
    lastOkAt: 0,
    lastError: '',
    backoffMs: 0,
    nextAt: 0,
    peers: 0,
    pushedPath: '',
    lastResult: null
  };

  let timer = null;
  let stopped = false;

  // ---- 身份与时钟 ----
  let deviceId = store.meta.get('deviceId', '');
  if (!deviceId) {
    deviceId = newDeviceId();
    store.meta.set('deviceId', deviceId);
  }
  const clock = new Clock({ device: deviceId, last: store.meta.get('hlc.last', '') });
  store.meta.set('deviceId', deviceId);

  function persistClock() {
    store.meta.set('hlc.last', clock.peek());
  }

  function getKey(salt) {
    return deriveKey(cfg.sync.passphrase, salt);
  }

  function rememberSha(path, rev) {
    if (rev) store.meta.set('sync.rev.' + path, rev);
  }
  function knownSha(path) {
    return store.meta.get('sync.rev.' + path, '');
  }
  function changed(path, plaintextHash) {
    return store.meta.get('sync.hash.' + path, '') !== plaintextHash;
  }
  function markPushed(path, plaintextHash, rev) {
    store.meta.set('sync.hash.' + path, plaintextHash);
    if (rev) rememberSha(path, rev);
    state.pushedPath = path;
  }

  const peerPath = () => 'peers/' + deviceId + '.json';
  const rollupPath = (month) => 'rollup/' + deviceId + '-' + month + '.json';

  async function ensureVersion(dryRun) {
    const got = await transport.read(VERSION_PATH);
    if (got && got.buf) {
      let meta;
      try { meta = JSON.parse(got.buf.toString('utf8')); } catch { meta = null; }
      if (!meta || !meta.kdfSalt) {
        throw Object.assign(new Error('version-file-corrupt'), { code: 'version-file-corrupt' });
      }
      if (Number(meta.schema) > SYNC_SCHEMA) {
        const e = Object.assign(new Error('remote-schema-newer'), { code: 'remote-schema-newer' });
        e.remote = meta.schema;
        e.local = SYNC_SCHEMA;
        throw e;
      }
      store.meta.set('sync.kdfSalt', meta.kdfSalt);
      return { meta, rev: got.rev, created: false };
    }
    if (dryRun) return { meta: null, rev: '', created: false, wouldCreate: true };
    const meta = { schema: SYNC_SCHEMA, minReader: 1, kdfSalt: newSalt(), createdAt: Date.now() };
    const rev = await transport.write(VERSION_PATH, Buffer.from(JSON.stringify(meta, null, 2)), '', 'init: sync metadata');
    state.lastError = '';
    log('sync: 初始化 version.json');
    store.meta.set('sync.kdfSalt', meta.kdfSalt);
    return { meta, rev: rev.rev, created: true };
  }

  async function readSealed(path, key) {
    const got = await transport.read(path);
    if (!got || !got.buf) return null;
    if (!isSealed(got.buf)) {
      throw Object.assign(new Error('peer-file-not-sealed: ' + path), { code: 'peer-file-not-sealed' });
    }
    const buf = unseal(key, path, got.buf);
    return { json: JSON.parse(buf.toString('utf8')), rev: got.rev };
  }

  async function runOnce({ dryRun = false, reason = 'manual' } = {}) {
    if (state.running) return { skipped: 'running' };
    state.running = true;
    state.lastAttemptAt = Date.now();
    const result = { reason, dryRun, at: state.lastAttemptAt, peers: 0, merged: 0, pushed: false, pulledRollup: 0 };
    try {
      const ver = await ensureVersion(dryRun);
      if (!ver.meta) {
        result.plan = 'would-create-version';
        state.lastResult = result;
        return result;
      }
      const key = getKey(ver.meta.kdfSalt);
      const month = monthOf();

      // ---- 1. 拉所有 peer：合并批次 ----
      const peerFiles = (await transport.list('peers')).filter((f) => f.path !== peerPath());
      state.peers = peerFiles.length;
      const remoteDocks = [];
      const mergeSources = [];
      for (const f of peerFiles) {
        const got = await readSealed(f.path, key);
        if (!got) continue;
        const docks = Array.isArray(got.json && got.json.docks) ? got.json.docks : [];
        remoteDocks.push(...docks);
        mergeSources.push({ peer: f.path, docks });
        result.peers += 1;
      }

      const local = store.docks.all();
      const merged = mergeRecords(local, remoteDocks);
      result.merged = merged.stats.added + merged.stats.updated;
      if (!dryRun && merged.changed.length) {
        store.docks.putMany(merged.changed);
        store.mergeLog.add({
          at: Date.now(),
          peer: mergeSources.map((m) => m.peer).join(','),
          kind: 'sync',
          detail: { added: merged.stats.added, updated: merged.stats.updated, kept: merged.stats.kept }
        });
      }
      for (const r of merged.records) clock.observe(r.hlc);

      // ---- 2. 拉 peer 的聚合：跨设备看板靠这个 ----
      const rollupFiles = (await transport.list('rollup')).filter((f) => f.path !== rollupPath(month));
      for (const f of rollupFiles) {
        if (!f.path.endsWith('-' + month + '.json')) continue;
        const got = await readSealed(f.path, key);
        if (!got) continue;
        const rows = Array.isArray(got.json && got.json.rows) ? got.json.rows : [];
        if (rows.length && !dryRun) {
          const m = mergeRollupMax([], rows);
          store.rollup.putMany(m.rows);
          result.pulledRollup += rows.length;
        }
      }

      // 推自己的文件：sha 过期时拿最新 sha 覆盖一次（自己的文件自己有主权）。
      // Gitee 的实现不走 409/422，而是 400 + "Blob SHA does not match"，实测过才这么判。
      // peer 和 rollup 都要走这条路径——之前只有 peer 有重试，rollup 撞上过期 sha 就一直失败。
      async function pushOwn(path, buf, message) {
        try {
          const w = await transport.write(path, buf, knownSha(path), message);
          if (w && !w.rev) w.rev = await freshRev(path);   // 响应没带 sha 时别让缓存卡在旧值上
          return w;
        } catch (e) {
          if (!isStaleSha(e)) { e.syncPath = path; throw e; }
          const cur = await transport.read(path);
          const w = await transport.write(path, buf, cur ? cur.rev : '', message);
          if (w && !w.rev) w.rev = cur ? cur.rev : await freshRev(path);
          result.retried = true;
          return w;
        }
      }
      async function freshRev(path) {
        try { const cur = await transport.read(path); return cur ? cur.rev : ''; } catch { return ''; }
      }

      // ---- 3. 推自己：内容没变就不写，省调用次数 ----
      // 哈希只算批次内容：载荷里的 at 每次都不一样，把它算进哈希会导致「没变化也重传」，
      // 多花调用次数还可能撞限流。这是真仓库探针发现的，别改回去。
      const docks = store.docks.all();
      const docksHash = sha256(Buffer.from(JSON.stringify(docks), 'utf8'));
      const docksPlain = Buffer.from(JSON.stringify({ deviceId, at: Date.now(), docks }), 'utf8');
      if (dryRun) {
        result.pushed = changed(peerPath(), docksHash);
        result.plan = 'peers=' + peerFiles.length + ', push=' + result.pushed;
      } else if (changed(peerPath(), docksHash)) {
        const sealed = seal(key, peerPath(), docksPlain);
        const w = await pushOwn(peerPath(), sealed, 'sync: ' + deviceId);
        markPushed(peerPath(), docksHash, w.rev);
        result.pushed = true;
      }

      const rows = store.rollup.rows({ deviceId }).filter((r) => r.day.startsWith(month));
      if (rows.length) {
        const rollupPlain = Buffer.from(JSON.stringify({ deviceId, month, rows }), 'utf8');
        const rHash = sha256(rollupPlain);
        const rPath = rollupPath(month);
        if (!dryRun && changed(rPath, rHash)) {
          const sealed = seal(key, rPath, rollupPlain);
          const w = await pushOwn(rPath, sealed, 'sync: ' + deviceId + ' rollup');
          markPushed(rPath, rHash, w.rev);
        }
      }

      persistClock();
      state.lastOkAt = Date.now();
      state.lastError = '';
      state.backoffMs = 0;
      state.lastResult = result;
      return result;
    } catch (e) {
      state.lastError = ((e && (e.code ? e.code + (e.platformMessage ? ': ' + e.platformMessage : '') : e.message)) || String(e))
        + (e && e.syncPath ? ' [' + e.syncPath + ']' : '');
      state.backoffMs = Math.min(state.backoffMs ? state.backoffMs * 2 : BACKOFF_START, BACKOFF_MAX);
      state.lastResult = { ...result, error: state.lastError };
      throw e;
    } finally {
      state.running = false;
      if (!stopped) state.nextAt = Date.now() + (state.backoffMs || (cfg.sync.intervalMin * 60000));
    }
  }

  async function tick(reason) {
    try {
      await runOnce({ reason });
    } catch (e) {
      log('sync 失败: ' + state.lastError);
    }
    schedule();
  }

  function schedule() {
    if (stopped || !state.enabled) return;
    if (timer) clearTimeout(timer);
    const wait = Math.max(5000, state.nextAt - Date.now());
    timer = setTimeout(() => tick('timer'), wait);
    if (timer.unref) timer.unref();
  }

  function start() {
    if (!state.enabled) return;
    if (!state.configured) {
      state.lastError = 'sync-not-configured';
      return;
    }
    stopped = false;
    state.nextAt = Date.now() + 3000;   // 启动后给扩展一点时间，再跑首轮
    schedule();
  }

  function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  }

  return {
    state,
    deviceId,
    clock,
    persistClock,
    runOnce,
    start,
    stop,
    status() {
      return {
        enabled: state.enabled,
        configured: state.configured,
        transport: state.transport,
        deviceId,
        running: state.running,
        peers: state.peers,
        lastAttemptAt: state.lastAttemptAt,
        lastOkAt: state.lastOkAt,
        lastError: state.lastError,
        backoffMs: state.backoffMs,
        nextAt: state.nextAt
      };
    }
  };
}
