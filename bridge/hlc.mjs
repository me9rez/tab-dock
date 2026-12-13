/**
 * 混合逻辑时钟（HLC）
 * =================
 * 跨设备合并排序用的时间戳。为什么不用 Date.now()：两台机器的钟差几分钟就会让
 * 「后来的写入」看起来更旧，LWW 会静默丢数据。HLC 用 max(本地毫秒, 已见过的最大
 * 毫秒) + 计数器，收到远端的更早时钟时本地被拉齐，因果顺序不会倒置。
 *
 * 格式（定宽，全靠这个才能用字符串字典序比较）：
 *
 *   <16 位 hex 毫秒>:<4 位 hex 计数>:<8 位定长设备号>
 *
 *   例 0000018f3a2b1c00:0007:ab12cd34
 *
 * 改宽度等于让历史数据失去可比性，别动。
 */

const MS_W = 16;
const CNT_W = 4;
const DEV_W = 8;
const CNT_MAX = 0xffff;

/** 设备号规整成 8 位小写字母数字（定长，取末尾 8 位） */
export function shortDevice(id) {
  const s = String(id || '').toLowerCase().replace(/[^0-9a-z]/g, '');
  return s.padStart(DEV_W, '0').slice(-DEV_W);
}

export function compose(ms, counter, device) {
  const m = Math.max(0, Math.floor(ms)).toString(16).padStart(MS_W, '0');
  const c = (counter & CNT_MAX).toString(16).padStart(CNT_W, '0');
  return m + ':' + c + ':' + shortDevice(device);
}

export function parse(hlc) {
  if (typeof hlc !== 'string') return null;
  const parts = hlc.split(':');
  if (parts.length !== 3) return null;
  const ms = Number.parseInt(parts[0], 16);
  const counter = Number.parseInt(parts[1], 16);
  if (!Number.isFinite(ms) || !Number.isFinite(counter)) return null;
  return { ms, counter, device: parts[2] };
}

/** 字典序即时间序；定宽保证了这一点 */
export function compare(a, b) {
  if (a === b) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function maxOf(a, b) {
  return compare(a, b) >= 0 ? a : b;
}

/** 单写者的时钟：next() 永远产出比本时钟见过的任何值都大的 hlc */
export class Clock {
  constructor({ device = '', last = '' } = {}) {
    this.device = shortDevice(device);
    this.ms = 0;
    this.counter = 0;
    if (last) this.observe(last);
  }

  observe(hlc) {
    const p = parse(hlc);
    if (!p) return this;
    if (p.ms > this.ms) {
      this.ms = p.ms;
      this.counter = p.counter;
    } else if (p.ms === this.ms && p.counter > this.counter) {
      this.counter = p.counter;
    }
    return this;
  }

  next(now = Date.now()) {
    if (now > this.ms) {
      this.ms = now;
      this.counter = 0;
    } else {
      this.counter += 1;
      if (this.counter > CNT_MAX) {
        this.ms += 1;
        this.counter = 0;
      }
    }
    return compose(this.ms, this.counter, this.device);
  }

  peek() {
    return compose(this.ms, this.counter, this.device);
  }
}
