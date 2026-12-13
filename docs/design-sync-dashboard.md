# TabDock 数据同步与数据看板 技术方案

> 状态：设计稿（未实现）  
> 日期：2026-12-13  
> 版本：v1  
> 范围：收藏批次跨设备同步 + 本地标签行为历史 + 看板

---

## 1. 背景与目标

TabDock 目前是「扩展 + 本地桥」的组合：扩展推送标签页全量快照，桥出 HTTP 接口给本地 agent。
现有数据只有两处——弹窗里 `chrome.storage.local` 的收藏批次，以及桥内存里的标签快照。
前者跨设备不可见，后者进程重启即归零，两者都不构成可统计的历史。

本方案要解决两件事：

1. **数据同步**：收藏批次在多台机器之间保持一致；
2. **数据看板**：在本机积累标签页行为历史，并提供一个人可看、agent 可查的界面。

两件事共用同一个前提：先在桥里建一个权威存储与历史层，否则看板无数据源、同步无同步对象。

### 非目标

- 不做中心服务器 / 不做公网入口；
- 不做实时同步，分钟级延迟可接受；
- 不跨设备合并原始标签事件（只合并日聚合）；
- 不依赖 Google / Edge 账号体系。

---

## 2. 现状基线

| 项 | 事实 | 影响 |
|---|---|---|
| 批次结构 | `extension/popup.js:131`，`{ id, name, repos: [url] }`，只有 URL，无标题 | 看板无法显示页面标题；「是否已启航」不可知 |
| 容量上限 | `extension/popup.js:144` 的 `saveBatches` 调用 `slice(0, MAX_BATCHES)`，`MAX_BATCHES = 50` | 接入同步后，静默截断会丢弃其它设备推来的批次，必须改 |
| 桥存储 | `bridge/server.mjs` 的 `state.tabs/windows` 纯内存 | 无历史，重启归零 |
| 快照推送 | `extension/background.js` 节流 120ms 推全量快照；`pushNow()` 在 `!connected` 时直接 return | 断线期间的变化永久丢失，重连靠全量快照状态自愈 |
| 握手消息 | `hello` 带 `browser / extVersion / pid` | 无设备身份，需新增 `deviceId`、`browserSessionId` |
| 运行时 | Node v26，`node:sqlite` 可用，全项目零依赖 | 存储层可继续零依赖 |
| 忽略规则 | `.gitignore` 无本地数据项 | 需补 `.tabdock/`、`bridge/*.db*` |

---

## 3. 总体架构

```
┌───────────────┐   WS 快照/命令   ┌─────────────────────────────┐
│ 扩展 MV3      │ ──────────────▶ │ 桥 (Node, 127.0.0.1:17890)  │
│ popup: 批次UI │ ◀────────────── │  ├ db.mjs     SQLite 权威源  │
│      outbox   │                 │  ├ events.mjs 快照 diff→事件 │
└───────────────┘                 │  ├ stats.mjs  聚合查询       │
                                  │  ├ sync.mjs   HLC/合并/调度  │
        agent / curl ──HTTP──────▶ │  ├ gitee.mjs  传输           │
                                  │  └ public/dashboard.html     │
                                  └──────────┬──────────────────┘
                                             │ HTTPS (Gitee contents API)
                                    ┌────────▼─────────┐
                                    │ Gitee 私有仓库    │
                                    │ peers/<dev>.json │
                                    │ rollup/…         │
                                    └──────────────────┘
```

三条不变量：

1. **桥是唯一写者**（SQLite 单写者 + WAL）；
2. **扩展永不直接访问远端**，只做本地缓存 + outbox；
3. **传输层可替换**：核心合并逻辑只依赖 `read(path)` / `write(path, buf, sha)` 两个原语。

---

## 4. 存储层设计

文件：`bridge/db.mjs`，使用内置 `node:sqlite`；`journal_mode=WAL`，`synchronous=NORMAL`。

```sql
CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
-- deviceId / schemaVersion / kdfSalt / lastSyncAt / 远端文件 sha 缓存

CREATE TABLE docks(
  id         TEXT PRIMARY KEY,   -- uuid，客户端生成，跨设备稳定
  name       TEXT NOT NULL,
  repos      TEXT NOT NULL,      -- JSON 数组，整批原子
  created_at INTEGER NOT NULL,
  hlc        TEXT NOT NULL,      -- 最后写入的混合逻辑时钟
  deleted    INTEGER DEFAULT 0,  -- 墓碑
  origin     TEXT NOT NULL       -- 最后写入的 deviceId
);

CREATE TABLE tab_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,            -- open|close|activate|navigate|pin|mute
  session TEXT,                  -- 浏览器实例 id
  tab_id INTEGER, window_id INTEGER,
  host TEXT, group_id INTEGER, incognito INTEGER DEFAULT 0
);
CREATE INDEX ix_ev_ts   ON tab_events(ts);
CREATE INDEX ix_ev_host ON tab_events(host, ts);

CREATE TABLE daily_rollup(
  day TEXT, device_id TEXT, metric TEXT, dim TEXT, value REAL,
  PRIMARY KEY(day, device_id, metric, dim)
);
```

容量策略：`MAX_BATCHES` 由 50 提升到 200（`chrome.storage.local` 默认 10MB 配额足够），
并且**超限时给出提示，不再静默截断**。

版本迁移：`meta.schemaVersion` + 顺序执行的 migration 数组，开库即校验。

---

## 5. 事件层：快照 diff

不修改扩展协议，在桥内对相邻快照做 diff 生成事件。

### 5.1 主键

`(browserSessionId, tabId)`。原因：`tab.id` 在浏览器重启后会被重置并复用，
只用 `tabId` 会把两个不同标签算成同一个。扩展在 `hello` 中带上 `browserSessionId`（SW 启动时生成的 uuid）。

### 5.2 事件产出规则

| 变化 | 事件 |
|---|---|
| 当前存在、上一帧不存在 | `open` |
| 上一帧存在、当前不存在 | `close` |
| 同一 key 且 url 变化 | `navigate` |
| `active` 由 false 变 true | `activate` |
| `pinned` / `muted` 变化 | `pin` / `mute` |

### 5.3 屏障（必须实现）

以下情况只记录 baseline，**不产生事件**：

- 桥启动后的第一帧；
- `snapshot.at` 与上一帧间隔超过 30 秒；
- `browserSessionId` 变化。

否则桥重启会凭空产生几十条 `open`，看板数据直接失真。

### 5.4 过滤与隐私

- `incognito` 标签直接丢弃，不落库；
- `chrome://`、`devtools://`、`about:`、`file:` 跳过；
- `host` 只取主机名，**丢弃 path 与 query**。

### 5.5 聚合

事件发生时增量写入 `daily_rollup`，不跑定时任务扫全表：

| 指标 | 计算方式 |
|---|---|
| `tabs_opened` / `tabs_closed` / `activate_count` | 按 `(day, device, metric)` 累加 |
| `host_active_seconds` | `activate` 序列的间隔累加；桥重启丢最后一段，可接受 |
| `tabs_peak` | 内存维护当日最大值，`MAX()` 更新 |
| `dwell_seconds` | `close` 时算 `ts - open_ts`；孤儿按最后可见时间截断 |

---

## 6. 同步协议

### 6.1 记录模型

**一个批次 = 一条记录，页面清单内嵌为数组**，不拆子表。
子集合对账（A 设备加一条、B 设备删一条）是这套设计里最容易出 bug 的地方；
内嵌后整批原子 LWW，代码量少一半。

```js
{
  id: "uuid",
  name: "12-13 21:40",
  repos: ["https://github.com/.../issues/1"],
  createdAt: 1765630000000,
  hlc: "0000018f3a2b1c00:0007:dev01abc",
  deleted: false,
  origin: "dev01abc"
}
```

### 6.2 HLC（混合逻辑时钟）

```
hlc = "<16位hex毫秒>:<4位hex计数>:<8位定长设备短id>"
```

定宽是字典序比较正确的前提。生成规则：`max(本地毫秒, 已见过的最大 ms)` 加递增计数。
收到远端 hlc 后本地时钟被拉齐，时钟漂移不会让新写入反而「更旧」。

**不得直接用 `Date.now()` 排序**——两台机器时钟差三分钟就会静默丢数据。

### 6.3 合并规则

```
同 id 比较 hlc：
  a.hlc > b.hlc  → 取 a
  相等           → 取 origin 字典序较大者（决定性，保证各设备收敛一致）
墓碑 deleted=1 只能被更大 hlc 的非删除版本覆盖
```

墓碑**永久保留**（200 条量级、体积可忽略），避免离线旧副本复活已删除批次。

### 6.4 幂等性

- `id` 为客户端生成的 uuid，重建与重放安全；
- outbox 操作带 `opId`，桥按 `opId` 去重；
- 同步的是全量状态而非操作日志，因此重复同步、断点续传、乱序到达均无害。

### 6.5 LWW 的可观测性

两台设备同时修改同一批时，LWW 会丢掉一边。
在看板中保留「最近合并」日志（覆盖的 id + 对应 commit sha），使丢数据可被发现而不是静默发生；
Gitee 的提交历史本身也保留了回滚能力。

---

## 7. 传输层（可插拔）

### 抽象接口与两套实现

```js
transport = {
  name,
  list(prefix)              → [path]        // 列出某前缀下的文件
  read(path)                → { buf, rev }  // rev 用于乐观锁
  write(path, buf, rev)     → { rev }       // rev 缺省表示新建
}
```

两套实现，配置项 `sync.transport` 二选一（一次只启用一个远端）：

| 实现 | 依赖 | 请求形态 | 适用 |
|---|---|---|---|
| `gitee.mjs` | 无（纯 `node:https`） | REST contents，每文件一次读写 | **默认** |
| `gitrepo.mjs` | 本机 `git` 二进制 | 本地工作副本 + pull/commit/push | ModelScope、自建 GitLab、其他 Git 托管 |

选择依据：优先零依赖用 Gitee；需要一个 `git pull` 就拿到全部 peer 文件、或必须落在某个 Git 平台时用 `gitrepo`。

---

### 7A. Gitee（默认实现）

#### 7A.1 仓库布局

**单独一个私有仓库**，不放进 `tab-dock`：

```
tabdock-sync/
  version.json            {schema, minReader, kdfSalt}
  peers/<deviceId>.json   每设备一个，且只写自己的
  rollup/<deviceId>-YYYY-MM.json
```

理由：同步会频繁 commit，会污染代码仓的 `git log`；仓库被 fork 或开 PR 会泄露内容；随时可删库重来。
`kdfSalt` 必须固定且明文存放于 `version.json`，各设备靠它派生同一把密钥。

#### 7A.2 使用 contents API 而非 git clone

Gitee OpenAPI v5，用 `node:https` 手写，保持零依赖。

| 用途 | 请求 |
|---|---|
| 读文件 | `GET /api/v5/repos/{owner}/{repo}/contents/{path}?access_token=…&ref=master` → `{content: base64, sha}` |
| 新建 | `POST` 同路径，body `{access_token, content, message, branch}` |
| 更新 | `PUT` 同路径，body 追加 `sha` |
| 列目录 | `GET contents/peers` → 一次拿到全部 peer 文件名与 sha |

要点：

- **显式传 `branch: "master"`**，不依赖默认分支；
- 返回的 `content` 可能含换行，先去空白再解码；
- `sha` 为乐观锁。因每设备只写自己的文件，冲突来源只有两种（网页上手工改过、本地 sha 缓存过期），
  统一处理为：`GET` 取最新 sha → 覆盖 → `PUT`，**重试一次即可**，不循环；
- contents 接口单文件上限约 1MB 量级。估算：200 批 × 每批数十 URL，AES-GCM + base64 膨胀 1.37 倍后约 200–800KB。
  超过 **800KB** 改为分片 `peers/<dev>/docks/<id>.json`（只推变化的那片）。留阈值，不提前实现。

#### 7A.3 初始化与版本守卫

- 仓库为空时先 `POST` 创建 `version.json`；读回 404 视为「首次初始化」，不是错误；
- 每轮开始先读 `version.json`，若 `schema` 高于本地支持能力，**直接 abort**，宁可不同步也不写坏他人数据。

---

### 7B. ModelScope（`gitrepo.mjs` 实现）

#### 7B.1 已核实的事实

| 项 | 结论 |
|---|---|
| 仓库类型 | 只有 `model` / `dataset` 两类，无通用仓库 → 用 **dataset** |
| Git 地址 | `https://www.modelscope.cn/datasets/<ns>/<name>.git` |
| 私有仓访问 | 官方示例为 `http://oauth2:<token>@www.modelscope.cn/datasets/<ns>/<name>.git` |
| 令牌 | 个人中心 → 访问令牌（`modelscope.cn/my/myaccesstoken`） |
| 写入方式 | 官方仅提供 CLI（`pip install modelscope`）、Python SDK（`HubApi`）、git push |
| REST 内容接口 | **无**公开的 contents / read-write 接口 |

结论：Node 侧唯一可行路径是**调用本机 `git` 二进制**。Python SDK 与 CLI 会给零依赖的桥引入 Python 运行时，排除；
手写 git smart HTTP 协议（packfile 协商）为一个小 JSON 不值得，排除。

不需要 `git lfs`：文件在 200–800KB，走普通对象即可。

#### 7B.2 工作副本与同步循环

```
<dataDir>/git/<repo>/
  .git/
  version.json
  peers/<deviceId>.json
  rollup/…
```

一轮循环：

1. `git pull --rebase --autostash`（失败重试一次，仍失败则下一轮）；
2. 读全部 `peers/*.json`，解密 → 合并进本地库；
3. 导出本地状态 → 写 `peers/<self>.json`（仅内容变化时）；
4. 有变化则 `git add -A && git commit -m "sync: <dev>" && git push`；
5. 若 push 被拒（non-fast-forward）→ `pull --rebase` 后**重试一次**，仍失败则等下一轮。

因为每设备只写自己的文件，正常情况永不冲突；第 5 步只是兜底，语义与 7A.2 的「sha 过期重试一次」等价。

#### 7B.3 凭据处理（硬要求）

- 远端 URL **不含凭据**，禁止 `git push https://oauth2:<token>@…` 这种写法（令牌会出现在进程参数里，`ps` 可见）；
- 用 `GIT_ASKPASS` 指向一个只回显环境变量（如 `TABDOCK_GIT_TOKEN`）的小脚本，令牌只存在于子进程环境；
- 显式关闭凭据缓存：`git -c credential.helper= …`，否则系统凭据管理器会把令牌落盘；
- 令牌只在推送需要时注入，不作为桥的常驻环境变量传给其他子进程。

#### 7B.4 首次建仓红线

**官方文档明确：仓库不存在时上传会默认创建一个公开仓库。** 一次误操作就把几百条 URL 推到公网。因此：

1. 仓库**在网页上手工建好并设为私有**；
2. 程序只写已存在的仓库，**绝不自动创建**；
3. 首轮先验证可读性（无令牌应当 401），读到 401 才继续；
4. 加密在此场景下不只是「防第三方」，更是「防自己手滑」。

#### 7B.5 与 Gitee 实现的差异

| 维度 | `gitee.mjs` | `gitrepo.mjs` |
|---|---|---|
| 读全部 peer | N 次 GET | 1 次 pull 拿全量 |
| 乐观锁 | 文件级 `sha` | commit rev（单写者，基本用不到） |
| 外部依赖 | 无 | 需 `git` 二进制，启动时 `git --version` 探测，缺失则 `/health` 标不可用 |
| 私有默认 | 建仓即私有 | 自动创建默认**公开**，必须手工纠正 |

---

### 7C. 两套实现的公共部分

#### 7C.1 调用预算与退避

```
1 × 读 version.json
+ 列出 peer 文件
+ 读取各 peer 状态      （REST 为 N 次 GET；git 为 1 次 pull）
+ 读本月 rollup
+ 0~1 × 写自己的 peer 文件（仅内容变化时）
```

- 3 台设备、REST 路线约 6 次/轮；**默认 15 分钟一轮**（约 25 次/小时）；
- 额外触发点：桥启动后一次、`cli.mjs sync` 手动、批次变更后 60 秒去抖；
- 不做 1 分钟轮询（800+ 次/小时，容易触发限流）；
- 失败退避 `1 → 2 → 4 … 封顶 30 分钟`；
- **同步失败绝不阻塞收藏**：写库与出队完全解耦，失败只在 `/health` 亮黄灯。

#### 7C.2 切换传输的影响

记录 `id` 是全局 uuid，切换远端不会产生 ID 空间分裂，全量重新合并是幂等的。
但另一侧会缺少历史数据，因此首次切换需做一次完整双向同步，并在看板的合并日志里标注。

---

## 8. 安全

### 8.1 端到端加密（默认开启）

私有仓库不等于只有自己可见。每个 blob 的封装：

```
{ v: 1, iv, ct, tag }                       // AES-256-GCM
key = scrypt(passphrase, kdfSalt, N=2^15, r=8, p=1)   // 32B
AAD = 文件相对路径                            // 防止设备文件互换/重放
```

`AAD` 绑定路径值得做：否则可以把 `dev02.json` 的内容原样塞进 `dev01.json`，制造设备串号。
密钥派生约 100ms，在桥内存中缓存 5 分钟。

### 8.2 凭据与泄露面

- Gitee 私人令牌只授予该仓库读写；**专用仓库 + 专用令牌**；
- 令牌与口令走环境变量（`TABDOCK_GITEE_TOKEN` / `TABDOCK_GIT_TOKEN` / `TABDOCK_SYNC_PASSPHRASE`），
  `config.json` 只存 `transport / owner / repo / branch / interval`；
- git 路线另见 7B.3：令牌只经 `GIT_ASKPASS` 注入子进程，不进 argv、不进 `.git/config`；
- **commit message 固定为 `sync: <deviceId>`**，不拼 URL 或标题；
- 文件名只使用设备短 id；
- `/health`、日志与错误信息不得回显令牌；
- 提供 `cli.mjs decrypt <path>` 用于排障——加密后无法直接查看仓库内容，缺少它会导致排查困难。

### 8.3 隐私分层

| 数据 | 是否离开本机 |
|---|---|
| 无痕窗口标签 | 从不落库 |
| 原始标签事件（含主机名） | 仅本机 |
| 收藏批次 URL | 加密后同步（功能所需） |
| 日聚合 | 加密后同步（仅主机名计数） |

README 的安全模型章节需新增一条：**桥现在会落盘浏览统计**，属模型变化，必须告知用户。

---

## 9. 数据看板

### 9.1 数据来源与指标口径

| 卡片 | 来源 |
|---|---|
| 今日 / 近 7 天标签峰谷 | `daily_rollup.tabs_peak` 与事件表 |
| 标签数时序 | `tab_events` 按小时分桶 |
| Top 站点（活跃时长） | `host_active_seconds` |
| 开 / 关流失 | `tabs_opened` / `tabs_closed` |
| 收藏积压 | `docks.created_at`（需扩展补「已启航」字段，见第 12 节） |
| 桥 / 扩展健康 | 复用 `/health` 与 `/events` (SSE) |

口径写死，避免实现时各写各的：

- 活跃标签数：`status != 'unloaded' && !discarded`；休眠标签不算活跃，否则流失率虚高；
- 平均驻留：所有 `close` 事件的 `(close_ts - open_ts)` 均值，孤儿按最后可见时间截断；
- Top 站点按**活跃秒数**排序，不按打开次数；
- 跨设备聚合为各设备数值相加，同一 URL 在两地打开算两次——这是明确接受的近似。

### 9.2 接口

```
GET /stats/overview?range=7d                KPI 汇总
GET /stats/timeseries?metric=tabs&bucket=1h 时序
GET /stats/hosts?range=30d&limit=20         Top 站点
GET /stats/collections?range=12w            收藏热力图 + 总量
GET /stats/repos?range=1y&limit=24          仓库收藏榜（times = 出现在多少批里）
GET /stats/devices                          各设备贡献与上次同步时间
GET /docks                                 批次列表（含 syncState）
GET /docks/summary                         积压统计
GET /dashboard                             静态页
```

接口先行：`/stats/*` 全部可用 curl 验收，UI 只是消费者。

### 9.3 页面

桥直接托管 `http://127.0.0.1:17890/dashboard`：单文件 HTML，**无构建、无 CDN**（内网与离线可用），
图表手写内联 SVG（柱状 + 折线约百来行），不为两张图引入图表库。

布局三段：

1. 顶部 KPI 条（今日标签峰值 / 平均驻留 / 收藏积压 / 扩展在线时长）；
2. 中部标签数折线，7 天与 30 天切换；
3. 底部 Top 站点横向条形 + 批次列表（可点「启航」直接调 `/tabs` 打开）。

订阅已有 `/events` SSE 更新实时数字。扩展内不重复实现看板，popup 只加「打开看板」链接。

---

## 10. 配置与新增文件

```
bridge/
  db.mjs        SQLite 打开 / 迁移 / 文件锁
  hlc.mjs       混合逻辑时钟（纯函数）
  merge.mjs     记录合并（纯函数）
  events.mjs    快照 diff → 事件 + 增量聚合
  stats.mjs     查询与聚合
  gitee.mjs     contents API 客户端 + sha 缓存 + 退避
  crypto.mjs    scrypt + AES-256-GCM（纯函数）
  sync.mjs      调度 / 拉取 / 写回 / 抽象传输接口
  config.mjs    读取仓库外配置
  public/dashboard.html
extension/
  popup.js      增加 outbox 与 localId→serverId 映射
  background.js 上报 deviceId / browserSessionId
```

`%LOCALAPPDATA%\TabDock\config.json`：

```json
{
  "sync": { "transport": "gitee" },
  "gitee": { "owner": "", "repo": "tabdock-sync", "branch": "master" },
  "gitrepo": { "repoUrl": "https://www.modelscope.cn/datasets/<name>/<repo>.git", "branch": "master" },
  "syncIntervalMin": 15
}
```

`.gitignore` 追加：

```
.tabdock/
bridge/*.db
bridge/*.db-wal
bridge/*.db-shm
```

---

## 11. 实施阶段与验收

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| 1 | `crypto.mjs` + `gitee.mjs` 最小链路（默认路线） | 脚本把 `dev01.json` 加密上传、读回解密一致；令牌错 / 分支错能明确报错 |
| 2 | `gitrepo.mjs` 最小链路（选 ModelScope 时做） | 800KB 密文 JSON 完成 pull/commit/push；non-fast-forward 下 rebase 重试成功；观察是否触发限流 |
| 3 | `db.mjs` + outbox | 桥落库，popup 写入后 1 秒内可见；重复提交不产生重复行 |
| 4 | `hlc.mjs` + `merge.mjs` + `events.mjs` | 纯函数单测；两个临时目录互推收敛到同一状态；墓碑不被复活；重启后首帧不产事件 |
| 5 | `sync.mjs` + `cli.mjs sync --dry-run` | 两台机器真实仓库双向同步；`--dry-run` 打印将推送与拉取的 id 而不写盘 |
| 6 | `stats.mjs` + `dashboard.html` | 各接口 curl 有数据；看板能开、能切 7/30 天；跨设备聚合正确 |
| 7 | 看板设备维度 + 合并日志 | 可看到每台设备贡献与覆盖记录（id + commit rev） |

阶段 1 与阶段 2 互相独立，可按需只做一条；两者都不依赖其他改动，失败成本最低（令牌、分支、base64、sha 会在十分钟内暴露）。
阶段 4 全为纯逻辑、零网络，最容易测试，应打磨到高覆盖率后再接传输；阶段 3 是所有后续的前提。

---

## 12. 需要扩展配合的增量字段

现有数据模型缺少以下字段，属跨模块改动，需与桥端同步上线：

| 字段 | 用途 | 归属 |
|---|---|---|
| `browserSessionId` | 事件主键正确性 | `background.js` 的 hello |
| `deviceId` | 同步身份 | 扩展与桥共享 |
| `lastSailedAt` | 「收藏积压」指标 | `popup.js` 批次对象 |
| `repos` 带标题 | 看板显示页面名 | `popup.js` 批次对象（由 `string[]` 改为 `{url, title}[]`，注意向后兼容） |

---

## 13. 风险与已知坑

1. **`popup.js:144` 的 `slice(0,50)` 会静默丢弃同步来的批次**——接入同步前必须改。
2. **断线期间无事件队列**：`pushNow()` 在未连接时直接返回。可选加固为扩展用 `chrome.storage.session`
   环形缓冲最近 N 条变化、重连补传；不做则接受断线即空窗。
3. **桥双实例**：计划任务每 5 分钟兜底拉起，可能与常驻实例并存，需对 db 目录加文件锁，
   否则同一 `deviceId` 双写互相打架。
4. **`deviceId` 被镜像复制**（换机整盘拷贝）会导致两台抢写同一文件名；启动时校验 `deviceId` + 主机指纹。
5. **Gitee 细节**：分支名必须显式传递；`sha` 缓存要与 PUT 成功响应同步更新；首次初始化时 404 属正常路径。
6. **加密后无法人工核查仓库内容**，必须有 `cli decrypt`。
7. **口令丢失即数据不可读**，文档需明写；令牌与口令均不入库、不入仓。
8. **`kdfSalt` 一旦变更等于更换密钥**，历史数据全部不可读；只允许手动变更并明确提示，不自动轮换。
9. **休眠标签**（`status=unloaded`）与真实关闭必须区分，否则流失率虚高。
10. **ModelScope 自动建仓默认公开**：官方文档写明仓库不存在时会默认创建公共仓库。必须先在网页建好私有
    dataset 并验证可读，程序只写已存在的仓库、绝不自动创建；加密在此场景兼作「防自己手滑」。
11. **令牌不能进 argv 与 `.git/config`**：禁止 `https://oauth2:<token>@…` 形式的 remote，改用 `GIT_ASKPASS`
    + 环境变量，并用 `-c credential.helper=` 关闭凭据缓存，否则令牌会被系统凭据管理器落盘。
12. **`git` 二进制依赖**：`gitrepo.mjs` 需要本机有 git，启动时探测并在 `/health` 标注不可用；
    `gitee.mjs` 无此依赖，这也是默认选 REST 的原因之一。
13. **ModelScope 的限流与文件类型限制官方未明确**，属需实测项：第一步应拿一个接近上限的 JSON 跑通并观察，
    而不是先写同步逻辑。

