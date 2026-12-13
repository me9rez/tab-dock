/**
 * 记录合并：一个批次 = 一条记录，整批原子 LWW。
 *
 * 规则（见技术方案 §6.3）：
 *   1. hlc 大者胜；
 *   2. hlc 相等时墓碑优先（防「删了又被旧副本复活」）；
 *   3. 再相等按 origin 字典序，保证各设备收敛到同一结果（决定性）。
 */

import { compare } from './hlc.mjs';

export function pickWinner(a, b) {
  if (!a) return b;
  if (!b) return a;
  const c = compare(a.hlc, b.hlc);
  if (c !== 0) return c > 0 ? a : b;
  const da = a.deleted ? 1 : 0;
  const db = b.deleted ? 1 : 0;
  if (da !== db) return da > db ? a : b;
  const oa = String(a.origin || '');
  const ob = String(b.origin || '');
  if (oa === ob) return a;
  return oa > ob ? a : b;
}

/**
 * 合并两组记录（数组，元素需有 id / hlc / deleted / origin）。
 * 返回合并后的全量列表与统计，调用方据此决定写库与记日志。
 */
export function mergeRecords(local, remote) {
  const map = new Map();
  for (const r of local || []) if (r && r.id) map.set(r.id, r);

  const stats = { added: 0, updated: 0, kept: 0, remote: 0 };
  const changed = [];

  for (const r of remote || []) {
    if (!r || !r.id) continue;
    stats.remote += 1;
    const cur = map.get(r.id);
    if (!cur) {
      map.set(r.id, r);
      stats.added += 1;
      changed.push(r);
      continue;
    }
    const win = pickWinner(cur, r);
    if (win === cur) {
      stats.kept += 1;
    } else {
      map.set(r.id, win);
      stats.updated += 1;
      changed.push(win);
    }
  }

  return { records: [...map.values()], stats, changed };
}

/**
 * 聚合行合并：同一 (day, device, metric, dim) 取最大值。
 * 全是单调累加的计数器，取 max 既幂等又不会把重复同步算成两倍。
 */
export function mergeRollupMax(local, remote) {
  // 行可能来自内存（device）或直接来自 SQL（device_id），两种都认，否则会写出 NULL
  const dev = (r) => r.device_id != null ? r.device_id : r.device;
  const key = (r) => r.day + '\u0000' + dev(r) + '\u0000' + r.metric + '\u0000' + r.dim;
  const map = new Map();
  for (const r of local || []) map.set(key(r), r);
  let added = 0;
  let updated = 0;
  for (const r of remote || []) {
    const k = key(r);
    const cur = map.get(k);
    if (!cur) {
      map.set(k, r);
      added += 1;
    } else if (Number(r.value) > Number(cur.value)) {
      map.set(k, r);
      updated += 1;
    }
  }
  return { rows: [...map.values()], added, updated };
}
