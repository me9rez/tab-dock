/**
 * 同步内容的加密封装：scrypt 派生密钥 + AES-256-GCM。
 *
 *   key = scrypt(passphrase, kdfSalt, N=2^15, r=8, p=1)
 *   AAD = 文件相对路径
 *
 * AAD 绑定路径是为了防止「把 dev02.json 的内容原样塞进 dev01.json」这种设备串号。
 * kdfSalt 明文放在仓库的 version.json 里（各设备要靠它派生同一把钥匙），
 * passphrase 永远不落盘、不入库、不进日志。
 */

import crypto from 'node:crypto';

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 160 * 1024 * 1024 };
const KEY_CACHE = new Map();
const KEY_CACHE_MAX = 4;

export function newSalt() {
  return crypto.randomBytes(16).toString('base64');
}

export function deriveKey(passphrase, saltB64) {
  if (!passphrase) throw new Error('sync-passphrase-missing');
  if (!saltB64) throw new Error('sync-salt-missing');
  const id = crypto.createHash('sha256').update(String(passphrase) + '\u0000' + String(saltB64)).digest('hex');
  const hit = KEY_CACHE.get(id);
  if (hit) return hit;

  // scryptSync 的默认 maxmem 装不下 N=2^15，显式放宽
  const key = crypto.scryptSync(String(passphrase), Buffer.from(String(saltB64), 'base64'), 32, SCRYPT);
  if (KEY_CACHE.size >= KEY_CACHE_MAX) KEY_CACHE.delete(KEY_CACHE.keys().next().value);
  KEY_CACHE.set(id, key);
  return key;
}

export function dropKeyCache() {
  KEY_CACHE.clear();
}

/** 明文 → 密文信封（JSON 的 Buffer） */
export function seal(key, aad, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  const ct = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
  const tag = cipher.getAuthTag();
  const env = {
    v: 1,
    iv: iv.toString('base64'),
    ct: ct.toString('base64'),
    tag: tag.toString('base64')
  };
  return Buffer.from(JSON.stringify(env), 'utf8');
}

export function unseal(key, aad, sealed) {
  let env;
  try {
    env = JSON.parse(Buffer.from(sealed).toString('utf8'));
  } catch {
    throw Object.assign(new Error('sealed-not-json'), { code: 'sealed-not-json' });
  }
  if (!env || env.v !== 1) throw Object.assign(new Error('sealed-version-unsupported'), { code: 'sealed-version-unsupported' });
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
  decipher.setAAD(Buffer.from(String(aad), 'utf8'));
  decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(env.ct, 'base64')), decipher.final()]);
}

/** 判断一个 buffer 看起来是不是我们自己的信封（用于排障与兼容旧明文） */
export function isSealed(buf) {
  try {
    const env = JSON.parse(Buffer.from(buf).toString('utf8'));
    return !!(env && env.v === 1 && env.iv && env.ct && env.tag);
  } catch {
    return false;
  }
}
