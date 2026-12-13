/**
 * Gitee 传输实现（默认）。
 *
 * 走 OpenAPI v5 的 contents 接口，纯 fetch，不引入依赖：
 *   GET    /repos/{owner}/{repo}/contents/{path}?ref=master   → {content: base64, sha}
 *   POST   /repos/{owner}/{repo}/contents/{path}              → 新建
 *   PUT    /repos/{owner}/{repo}/contents/{path}              → 更新（必须带 sha）
 *
 * 三条经验（踩过的坑写在这里，别重复踩）：
 *   1. branch 必须显式传，别指望默认值；
 *   2. content 的 base64 可能带换行，先去掉空白再解码；
 *   3. sha 是乐观锁 —— 我们每设备只写自己的文件，所以 sha 过期基本都是本地缓存旧了，
 *      GET 拿新 sha 覆盖一次即可，不做循环重试。
 */

const TIMEOUT_MS = 20000;

function b64decode(s) {
  return Buffer.from(String(s || '').replace(/\s+/g, ''), 'base64');
}

function encodePath(p) {
  return String(p).split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

export function createGiteeTransport(cfg, deps = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  const { baseUrl, owner, repo, branch, token } = cfg.gitee;
  let resolvedOwner = owner || '';

  function url(path, extraQuery = '') {
    const q = 'ref=' + encodeURIComponent(branch) + extraQuery;
    return baseUrl.replace(/\/$/, '') + '/repos/' + encodeURIComponent(resolvedOwner) + '/'
      + encodeURIComponent(repo) + '/contents/' + encodePath(path) + '?' + q;
  }

  async function call(method, pathOrUrl, body) {
    if (!token) throw Object.assign(new Error('gitee-token-missing'), { code: 'gitee-token-missing' });
    const target = pathOrUrl.startsWith('http') ? pathOrUrl : url(pathOrUrl);
    const res = await fetchImpl(target, {
      method,
      headers: {
        Authorization: 'token ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'TabDock-Bridge'
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    if (!res.ok) {
      const err = new Error('gitee-http-' + res.status + (json && json.message ? ': ' + json.message : ''));
      err.code = 'gitee-http';
      err.status = res.status;
      // 只留状态与平台消息，绝不把请求体（可能含令牌/密文）带进错误链
      err.platformMessage = json && json.message ? String(json.message) : '';
      throw err;
    }
    return json;
  }

  const api = {
    name: 'gitee',

    async resolveOwner() {
      if (resolvedOwner) return resolvedOwner;
      const me = await call('GET', baseUrl.replace(/\/$/, '') + '/user');
      resolvedOwner = (me && me.login) || '';
      if (!resolvedOwner) throw Object.assign(new Error('gitee-owner-unresolved'), { code: 'gitee-owner-unresolved' });
      return resolvedOwner;
    },

    async list(prefix) {
      await api.resolveOwner();
      let json;
      try {
        json = await call('GET', url(prefix));
      } catch (e) {
        if (e.status === 404) return [];
        throw e;
      }
      if (!json) return [];
      const arr = Array.isArray(json) ? json : [json];
      return arr
        .filter((it) => it && it.type === 'file')
        .map((it) => ({ path: it.path, name: it.name, rev: it.sha, size: it.size }));
    },

    async read(path) {
      await api.resolveOwner();
      let json;
      try {
        json = await call('GET', url(path));
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
      if (!json || Array.isArray(json)) return null;
      return { buf: b64decode(json.content), rev: json.sha, size: json.size };
    },

    async write(path, buf, rev, message) {
      await api.resolveOwner();
      const body = {
        content: Buffer.from(buf).toString('base64'),
        message: message || 'sync',
        branch
      };
      if (rev) body.sha = rev;
      const json = await call(rev ? 'PUT' : 'POST', url(path), body);
      return { rev: (json && (json.content ? json.content.sha : json.sha)) || '' };
    },

    /** 删文件：只用于排障与清理（业务上的删除是墓碑，不走这里） */
    async remove(path, rev, message) {
      await api.resolveOwner();
      if (!rev) {
        const cur = await api.read(path);
        if (!cur) return true;
        rev = cur.rev;
      }
      await call('DELETE', url(path), { message: message || 'cleanup', branch, sha: rev });
      return true;
    }
  };

  return api;
}
