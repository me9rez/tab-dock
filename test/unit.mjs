#!/usr/bin/env node
/**
 * 纯逻辑单测：HLC / 合并 / 加密封装 / 事件差 / 同步编排。
 * 全部离线，用一个内存 transport 顶替 Gitee，不碰网络。
 *
 *   node test/unit.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { Clock, compare, compose, parse, shortDevice } from '../bridge/hlc.mjs';
import { mergeRecords, mergeRollupMax, pickWinner } from '../bridge/merge.mjs';
import { deriveKey, newSalt, seal, unseal, isSealed } from '../bridge/crypto.mjs';
import { openStore } from '../bridge/db.mjs';
import { Tracker, hostOf, isCounted } from '../bridge/events.mjs';
import { overview, timeseries, topHosts, collections, repoRanking, repoOf } from '../bridge/stats.mjs';
import { createSyncer } from '../bridge/sync.mjs';

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ✓ ' + name); }
  else { failed++; console.log('  ✗ ' + name + (extra ? '  → ' + JSON.stringify(extra) : '')); }
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tabdock-unit-'));

// ---------------- HLC ----------------
console.log('▶ HLC');
{
  const clock = new Clock({ device: 'ab12cd34' });
  const a = clock.next(1000);
  const b = clock.next(1000);
  check('同一毫秒内计数递增', compare(a, b) < 0, [a, b]);
  check('格式定宽 30 字符', a.length === 30, a);
  check('设备号规整 8 位', parse(a).device === 'ab12cd34' && shortDevice('zz') === '000000zz');
  const c = clock.next(999);            // 时钟回拨
  check('时钟回拨仍单调', compare(b, c) < 0, [b, c]);
  const c2 = new Clock({ device: 'aaaaaaaa' });
  c2.observe(c);
  const d = c2.next(999);
  check('observe 后本地被拉齐', compare(d, c) > 0, [c, d]);
  const s = compose(0x18f3a2b1c000, 7, 'dev');
  check('compose/parse 往返', JSON.stringify(parse(s).ms) === JSON.stringify(0x18f3a2b1c000), parse(s));
}

// ---------------- 合并 ----------------
console.log('▶ 合并');
{
  const local = [{ id: 'x', hlc: 'a', origin: 'dev1', deleted: false, name: '本地' }];
  const remote = [{ id: 'x', hlc: 'b', origin: 'dev2', deleted: false, name: '远端' }];
  const m = mergeRecords(local, remote);
  check('hlc 大者胜', m.records[0].name === '远端', m.records[0]);
  check('统计到一次更新', m.stats.updated === 1, m.stats);

  const tieDelete = pickWinner(
    { id: 'y', hlc: 'q', origin: 'a', deleted: false },
    { id: 'y', hlc: 'q', origin: 'b', deleted: true }
  );
  check('同 hlc 时墓碑优先', tieDelete.deleted === true, tieDelete);

  const tieOrigin = pickWinner(
    { id: 'z', hlc: 'q', origin: 'aaa', deleted: false },
    { id: 'z', hlc: 'q', origin: 'zzz', deleted: false }
  );
  check('同 hlc 同态时 origin 决定性', tieOrigin.origin === 'zzz', tieOrigin);

  const rm = mergeRollupMax(
    [{ day: '2026-12-13', device: 'd', metric: 'm', dim: '', value: 5 }],
    [
      { day: '2026-12-13', device: 'd', metric: 'm', dim: '', value: 3 },
      { day: '2026-12-13', device: 'd', metric: 'm', dim: '', value: 9 }
    ]
  );
  check('聚合取 MAX（重复同步不翻倍）', rm.rows[0].value === 9, rm.rows);
}

// ---------------- 加密 ----------------
console.log('▶ 加密');
{
  const salt = newSalt();
  const key = deriveKey('口令-123', salt);
  const plain = Buffer.from('{"hello":"世界"}', 'utf8');
  const sealed = seal(key, 'peers/ab12cd34.json', plain);
  check('信封可识别', isSealed(sealed), null);
  const back = unseal(key, 'peers/ab12cd34.json', sealed);
  check('解密还原', back.toString('utf8') === plain.toString('utf8'));
  let aadFail = false;
  try { unseal(key, 'peers/other.json', sealed); } catch { aadFail = true; }
  check('AAD 不符即失败（防设备串号）', aadFail);
  let keyFail = false;
  try { unseal(deriveKey('别的口令', salt), 'peers/ab12cd34.json', sealed); } catch { keyFail = true; }
  check('口令不符即失败', keyFail);
  check('同明文两次密文不同（随机 IV）', !seal(key, 'p', plain).equals(seal(key, 'p', plain)));
}

// ---------------- 事件层 ----------------
console.log('▶ 事件层');
{
  const store = openStore(path.join(tmp(), 'e.db'));
  const tracker = new Tracker({ store, device: 'ab12cd34' });
  const t0 = Date.now();
  tracker.feed({ session: 's1', at: t0, tabs: [{ id: 1, url: 'https://www.a.com/x', active: true, status: 'complete' }] });
  check('首帧是屏障，不产事件', store.events.total() === 0, store.events.total());

  tracker.feed({
    session: 's1',
    at: t0 + 200,
    tabs: [
      { id: 1, url: 'https://www.a.com/x', active: false, status: 'complete' },
      { id: 2, url: 'https://b.com/y', active: true, status: 'complete' }
    ]
  });
  const opened = store.rollup.rows({ metric: 'tabs_opened' })[0];
  check('新标签记 open', opened && opened.value === 1, store.rollup.rows({}));
  check('host 去掉 www', hostOf('https://www.a.com/x') === 'a.com');

  tracker.feed({ session: 's1', at: t0 + 400, tabs: [{ id: 1, url: 'https://a.com/z', active: true, status: 'complete' }] });
  const nav = store.rollup.rows({ metric: 'navigate' })[0];
  check('同标签换 URL 记 navigate', nav && nav.value === 1, nav);

  tracker.feed({ session: 's1', at: t0 + 600, tabs: [] });
  const closed = store.rollup.rows({ metric: 'tabs_closed' })[0];
  check('消失记 close', closed && closed.value >= 2, closed);

  const before = store.events.total();
  tracker.feed({ session: 's2', at: t0 + 800, tabs: [{ id: 1, url: 'https://c.com/', active: true, status: 'complete' }] });
  check('session 变化触发屏障', store.events.total() === before, store.events.total());

  const sp = openStore(path.join(tmp(), 'e2.db'));
  const tk2 = new Tracker({ store: sp, device: 'ab12cd34' });
  tk2.feed({ session: 's1', at: t0, tabs: [] });
  tk2.feed({ session: 's1', at: t0 + 40000, tabs: [{ id: 9, url: 'https://d.com/', active: true, status: 'complete' }] });
  check('间隔超 30s 也不产事件', sp.events.total() === 0, sp.events.total());

  check('休眠标签不算活跃', isCounted({ status: 'unloaded' }) === false && isCounted({ status: 'complete', discarded: true }) === false && isCounted({ status: 'complete' }) === true);
  check('无痕不落库', (() => {
    const s3 = openStore(path.join(tmp(), 'e3.db'));
    const t3 = new Tracker({ store: s3, device: 'ab12cd34' });
    t3.feed({ session: 's', at: 1, tabs: [] });
    t3.feed({ session: 's', at: 2, tabs: [{ id: 5, url: 'https://secret.com/a', incognito: true, status: 'complete' }] });
    return s3.events.total() === 0;
  })());
}

// ---------------- 统计 ----------------
console.log('▶ 统计');
{
  const store = openStore(path.join(tmp(), 's.db'));
  const tracker = new Tracker({ store, device: 'dev00001' });
  const now = Date.now();
  tracker.feed({ session: 's1', at: now, tabs: [] });
  tracker.feed({ session: 's1', at: now + 100, tabs: [{ id: 1, url: 'https://a.com/', active: true, status: 'complete' }] });
  const o = overview(store, 7);
  check('overview 有开标签计数', o.tabsOpened >= 1, o);
  check('overview 带收藏统计', typeof o.docks.count === 'number', o.docks);
  const ts = timeseries(store, 7);
  check('时序至少一个点', ts.points.length >= 1, ts.points.length);
  const th = topHosts(store, 30, 5);
  check('Top 站点结构', Array.isArray(th.hosts), th);
}

// ---------------- 收藏榜 / 热力图 ----------------
console.log('▶ 收藏榜与热力图');
{
  const store = openStore(path.join(tmp(), 'c.db'));
  const now = Date.now();
  const put = (id, repos, at) => store.docks.put({ id, name: id, repos, created_at: at, hlc: id, deleted: false, origin: 'ab12cd34' });
  put('c1', ['https://github.com/vercel-labs/json-render', 'https://github.com/vercel-labs/json-render/pull/2', 'https://github.com/foo/bar'], now - 86400000);
  put('c2', ['https://github.com/vercel-labs/json-render/issues/9', 'https://github.com/orgs/x'], now);
  put('c3', ['https://github.com/foo/bar'], now);
  store.docks.put({ id: 'c4', name: 'gone', repos: ['https://github.com/zzz/yyy'], created_at: now, hlc: 'z', deleted: true, origin: 'ab12cd34' });

  check('repoOf 只认仓库身份', repoOf('https://github.com/vercel-labs/json-render/pull/2') === 'vercel-labs/json-render');
  check('repoOf 过滤 orgs 页', repoOf('https://github.com/orgs/x') === '');
  check('repoOf 非 github 返回空', repoOf('https://gitlab.com/a/b') === '');

  const col = collections(store, 30);
  check('热力图按天分桶', col.heatmap.length === 2, col.heatmap.map((h) => h.day));
  check('原子数正确', col.allTime.batches === 3 && col.allTime.pages === 6, col.allTime);
  check('不同仓库数正确', col.allTime.repos === 2, col.allTime);
  check('墓碑不计入收藏', !JSON.stringify(col).includes('zzz/yyy'));

  const rank = repoRanking(store, 30, 10);
  const top = rank.repos[0];
  check('收藏次数按批次计（同批多子页只算一次）', top.repo === 'vercel-labs/json-render' && top.times === 2, rank.repos);
  check('页面数单独统计', top.pages === 3, top);
  const foo = rank.repos.find((r) => r.repo === 'foo/bar');
  check('并列时按页面数再排', !!foo && foo.times === 2 && foo.pages === 2, foo);

  const hit = repoRanking(store, 30, 10, 'JSON-RENDER');     // 大小写不敏感
  check('搜索按仓库名过滤', hit.repos.length === 1 && hit.repos[0].repo === 'vercel-labs/json-render' && hit.matched === 1 && hit.count === 2, hit);
  check('搜索带 owner 也能命中', repoRanking(store, 30, 10, 'vercel-labs').repos.length === 1);
  const miss = repoRanking(store, 30, 10, 'nothing-here');
  check('搜索无匹配返回空且保留总数', miss.repos.length === 0 && miss.matched === 0 && miss.count === 2, miss);
  const trunc = repoRanking(store, 30, 1, 'a');              // 两个仓库名都含 a，matched 是过滤后的总数
  check('搜索后 limit 生效而 matched 为过滤总数', trunc.matched === 2 && trunc.repos.length === 1, trunc);
}

// ---------------- 同步（内存 transport 顶替 Gitee） ----------------
console.log('▶ 同步编排');
{
  const shared = new Map();
  // rev 跟着内容走（Gitee 的 sha 就是内容哈希），这样「远端被改过」才会真的表现为 sha 过期
  const revOf = (p) => 'rev-' + crypto.createHash('sha1')
    .update(p + ':').update(shared.has(p) ? shared.get(p) : Buffer.alloc(0)).digest('hex').slice(0, 8);
  const mem = {
    name: 'mem',
    async list(prefix) {
      return [...shared.keys()].filter((p) => p.startsWith(prefix + '/')).map((p) => ({ path: p, rev: revOf(p) }));
    },
    async read(p) {
      const v = shared.get(p);
      return v ? { buf: Buffer.from(v), rev: revOf(p) } : null;
    },
    async write(p, buf, rev) {
      const cur = shared.get(p);
      if (cur && rev !== revOf(p)) {
        const e = new Error('conflict');
        e.status = 409;
        throw e;
      }
      if (!cur && rev) {
        const e = new Error('gone');
        e.status = 404;
        throw e;
      }
      shared.set(p, Buffer.from(buf));
      return { rev: revOf(p) };
    }
  };

  const cfg = {
    dataDir: tmp(),
    dbFile: '',
    sync: { enabled: true, transport: 'mem', intervalMin: 15, passphrase: 'pw-1' },
    gitee: { baseUrl: 'x', owner: 'o', repo: 'r', branch: 'master', token: 't' }
  };

  const mk = (tag) => {
    const dir = tmp();
    const store = openStore(path.join(dir, tag + '.db'));
    const syncer = createSyncer({ cfg, store, transport: mem, log: () => {} });
    return { store, syncer };
  };
  const A = mk('a');
  const B = mk('b');

  const hlcA = A.syncer.clock.next();
  A.store.docks.put({ id: 'dock-1', name: '待读', repos: ['https://github.com/a/b/issues/1'], created_at: Date.now(), hlc: hlcA, deleted: false, origin: A.syncer.deviceId });
  const r1 = await A.syncer.runOnce({ reason: 't' });
  check('A 首轮建立 version.json', shared.has('version.json'), [...shared.keys()]);
  check('A 推送了自己的 peer 文件', shared.has('peers/' + A.syncer.deviceId + '.json'), [...shared.keys()]);

  const r2 = await B.syncer.runOnce({ reason: 't' });
  check('B 拉到 A 的批次', B.store.docks.count() === 1, B.store.docks.live());
  check('B 记录了合并日志', B.store.mergeLog.recent().length >= 1);
  check('B 也推了自己的文件', shared.has('peers/' + B.syncer.deviceId + '.json'), null);
  void r1; void r2;

  // B 删除 → A 应看到墓碑
  const hlcB = B.syncer.clock.next();
  B.store.docks.put({ id: 'dock-1', name: '待读', repos: [], created_at: 1, hlc: hlcB, deleted: true, origin: B.syncer.deviceId });
  await B.syncer.runOnce({ reason: 't' });
  await A.syncer.runOnce({ reason: 't' });
  check('墓碑传播到 A', A.store.docks.get('dock-1').deleted === true, A.store.docks.get('dock-1'));
  check('A 的可见批次归零', A.store.docks.count() === 0);

  // 同一批次两台改 → hlc 更大者胜
  const d1 = A.syncer.clock.next();
  A.store.docks.put({ id: 'dock-2', name: 'A 的名字', repos: ['u1'], created_at: 2, hlc: d1, deleted: false, origin: A.syncer.deviceId });
  await A.syncer.runOnce({ reason: 't' });
  await B.syncer.runOnce({ reason: 't' });
  const d2 = B.syncer.clock.next();
  B.store.docks.put({ id: 'dock-2', name: 'B 改名', repos: ['u1'], created_at: 2, hlc: d2, deleted: false, origin: B.syncer.deviceId });
  await B.syncer.runOnce({ reason: 't' });
  await A.syncer.runOnce({ reason: 't' });
  check('后写的名字胜出', A.store.docks.get('dock-2').name === 'B 改名', A.store.docks.get('dock-2'));

  // 重复同步幂等
  const before = A.store.docks.all().length;
  await A.syncer.runOnce({ reason: 't' });
  await A.syncer.runOnce({ reason: 't' });
  check('重复同步不新增记录', A.store.docks.all().length === before, A.store.docks.all().length);

  // dry-run 不写
  const dry = await A.syncer.runOnce({ dryRun: true, reason: 'dry' });
  check('dry-run 只出计划', dry.dryRun === true && typeof dry.pushed === 'boolean', dry);

  // rollup 的 sha 过期也要能自愈（之前只有 peer 有重试，rollup 会卡死在 Blob SHA does not match）
  const today = new Date();
  const day = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
  const month = day.slice(0, 7);
  const rPath = 'rollup/' + A.syncer.deviceId + '-' + month + '.json';
  A.store.rollup.bump(day, A.syncer.deviceId, 'tabs_opened', 'github.com', 1);
  await A.syncer.runOnce({ reason: 't' });
  check('rollup 文件已推送', shared.has(rPath), [...shared.keys()]);
  shared.set(rPath, Buffer.from('{"forged":true}'));            // 远端 sha 变了，本地缓存还是旧的
  A.store.rollup.bump(day, A.syncer.deviceId, 'tabs_opened', 'github.com', 1);
  const r3 = await A.syncer.runOnce({ reason: 't' });
  check('rollup sha 过期重读后重试成功', r3.retried === true && A.syncer.status().lastError === '', A.syncer.status());
  check('重试后缓存了最新 sha', A.store.meta.get('sync.rev.' + rPath) === revOf(rPath));
}

console.log('');
console.log(failed ? `✗ ${failed} 项失败 / ${passed} 项通过` : `✓ 全部通过（${passed} 项）`);
process.exit(failed ? 1 : 0);
