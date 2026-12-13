/**
 * 配置：仓库外的一个 JSON + 环境变量覆盖。
 *
 * 默认位置 %LOCALAPPDATA%\\TabDock\\config.json（win）或 ~/.local/share/TabDock/config.json。
 * 令牌与口令只从环境变量读，配置文件里写了也不生效 —— 少一个落盘泄漏面。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function defaultDataDir() {
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'TabDock');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'TabDock');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'TabDock');
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function loadConfig(overrides = {}) {
  const dataDir = overrides.dataDir || process.env.TABDOCK_DATA_DIR || defaultDataDir();
  const file = path.join(dataDir, 'config.json');
  const raw = readJson(file) || {};
  const gitee = raw.gitee || {};
  const sync = raw.sync || {};
  const gitrepo = raw.gitrepo || {};

  const cfg = {
    dataDir,
    configFile: file,
    dbFile: overrides.dbFile || process.env.TABDOCK_DB_FILE || path.join(dataDir, 'tabdock.db'),
    sync: {
      transport: process.env.TABDOCK_SYNC_TRANSPORT || sync.transport || 'gitee',
      intervalMin: Number(process.env.TABDOCK_SYNC_INTERVAL || sync.intervalMin || 15),
      enabled: process.env.TABDOCK_SYNC_DISABLED ? false : (sync.enabled !== false),
      passphrase: process.env.TABDOCK_SYNC_PASSPHRASE || ''
    },
    gitee: {
      baseUrl: gitee.baseUrl || 'https://gitee.com/api/v5',
      owner: process.env.TABDOCK_GITEE_OWNER || gitee.owner || '',
      repo: process.env.TABDOCK_GITEE_REPO || gitee.repo || 'tabdock_sync',
      branch: process.env.TABDOCK_GITEE_BRANCH || gitee.branch || 'master',
      token: process.env.TABDOCK_GITEE_TOKEN || ''
    },
    gitrepo: {
      repoUrl: gitrepo.repoUrl || '',
      branch: gitrepo.branch || 'master',
      dir: gitrepo.dir || path.join(dataDir, 'git')
    }
  };
  return cfg;
}

/** 给 /health 用：不含任何秘密 */
export function redact(cfg) {
  return {
    dataDir: cfg.dataDir,
    sync: {
      transport: cfg.sync.transport,
      intervalMin: cfg.sync.intervalMin,
      enabled: cfg.sync.enabled,
      configured: !!(cfg.gitee.token && cfg.sync.passphrase && cfg.gitee.repo),
      hasPassphrase: !!cfg.sync.passphrase,
      hasToken: !!cfg.gitee.token
    },
    gitee: { owner: cfg.gitee.owner, repo: cfg.gitee.repo, branch: cfg.gitee.branch }
  };
}
