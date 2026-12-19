# 通用消息中心（Inbox / Messaging）设计草案

> 分支：`feat/inbox-messaging`
> 基线提交：`1118a84`（分支创建前的未提交改动已作为基线单独提交，方便整体回退到 `main` 的 `41f7061`）

## 背景

目前只有 AI 对话（8805 Agent WebSocket），AI / 脚本无法主动给用户发消息：
- BOSS 直聘脚本遇到拿不准的问题只能冒险回复，或等每天 22:00 的汇总邮件；
- 服务异常等提醒也只有邮件；
- 用户和用户之间没有任何消息通道。

目标：做一套**通用消息机制**，统一支撑「AI/脚本主动通知与提问」「系统告警」「以后的用户↔用户私信」，并且手机端能收到通知、直接回复。

## 核心决策

1. **列表，不是聊天室**：采用 Thread（会话）列表 + 每个 Thread 内历史消息。
   - 每个 Thread 有独立参与者、未读游标、标题和类型；
   - 支持未读计数、静音、权限隔离（私信只对参与者可见）；
   - 以后如需群聊/聊天室，只增加 `group` 类型 Thread，底层不变。
2. **独立数据表，不复用 `conversations/messages`**：现有表与 Claude CLI 会话、turn、checkpoint、tool_call 强耦合，且 BOSS 脚本会建临时会话再删。消息中心在同一 SQLite 中新增自己的表。
3. **复用现有 8805 WebSocket 推送**：`/api/agent_ws` 已按登录用户鉴权，`broker.publish_user(username, tag, body)` 可推送到该用户的全部在线连接（手机 + 桌面浏览器），新增 `msg_event` tag。
4. **三类发送方共用一套**：`user` / `agent`（AI） / `system`（脚本、服务、告警）。

## 数据模型（草案）

```sql
CREATE TABLE msg_threads(
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,              -- assistant | task | system | direct | group
  title TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  agent_conversation_id TEXT,      -- 可选：关联 8805 AI 对话
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  meta_json TEXT
);

CREATE TABLE msg_participants(
  thread_id TEXT NOT NULL,
  username TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at INTEGER NOT NULL,
  muted INTEGER NOT NULL DEFAULT 0,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(thread_id, username)
);

CREATE TABLE msg_messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL,
  seq INTEGER NOT NULL,            -- Thread 内递增
  sender_type TEXT NOT NULL,       -- user | agent | system
  sender_id TEXT NOT NULL,
  kind TEXT NOT NULL,              -- text | question | answer | notice | alert | result
  body TEXT NOT NULL,
  payload_json TEXT,               -- question 的选项、草稿、状态（pending/answered/expired）等
  reply_to INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(thread_id, seq)
);
```

- 历史消息：按 `seq` keyset 分页（`before_seq` + `limit`）。
- 未读：`last_read_seq < 当前最大 seq`，多端同步天然成立。
- 保留策略：`notice/alert` 类 Thread 可配置自动清理（如 90 天），`direct` 永久保留。

## 服务端接口（草案）

- `GET  /api/inbox/threads` — 会话列表（最后一条消息、未读数）
- `GET  /api/inbox/threads/{id}/messages?before_seq=&limit=` — 历史消息
- `POST /api/inbox/threads/{id}/messages` — 发送消息
- `POST /api/inbox/threads/{id}/read` — 更新已读游标
- `POST /api/inbox/threads/{id}/answer` — 回答 `question` 消息
- `POST /api/inbox/publish` — 脚本 / 服务专用：发通知或提问（`require_reply`、优先级、来源）

WebSocket 事件：`msg_event`，body 含 `{action: new|read|thread_update, thread, message?}`。

权限：仅 Thread 参与者可读写/标已读；用户发私信按用户名发起，后续可加拉黑/免打扰。

## 客户端

- **前端**：新增「消息」入口；左侧 Thread 列表（未读红点、置顶待回复），右侧消息流 + 回复框；`question` 用卡片展示选项/输入框。
- **Android**：新增原生系统通知桥（高优先级通道 + `RemoteInput` 通知栏直接回复）；收到 `msg_event` 弹系统通知，点击打开对应 Thread；应用在前台时弹应用内提示。
- **送达前提**：页面/连接存活 + 保活服务；离线消息在打开应用时通过 REST 补拉未读。22:00 邮件保留为日报兜底。

## BOSS 直聘接入流程

1. 脚本使用固定 Thread「BOSS 直聘助手」。
2. AI 生成回复时改为结构化输出：`{"action":"reply",...}` 或 `{"action":"ask_user","question":"...","draft":"..."}`。
3. 遇到 `ask_user`：不发送消息，调用 publish 发 `question`（`require_reply=true`），记入状态并去重；可设置超时策略。
4. 用户从手机通知或消息页回答 → 服务端记录 `answer`。
5. 脚本下一次 `--reply`（或立即触发）读取答案发送给对应招聘者，再发一条 `result` 消息确认。

## 分期

1. **MVP**：表结构 + publish/answer/列表/历史 REST + `msg_event` 推送 + 前端「消息」页 + Android 系统通知（含通知栏回复）+ BOSS 脚本 `ask_user`。
2. **第二步**：系统告警 / 投递汇总接入；静音、优先级、通知跳转；桌面端提示。
3. **以后**：用户↔用户 `direct`（复用同一套表、权限、推送、通知）；多人群聊再加 `group`。

## 实施进度

### 2026-12-19：MVP 已落地

- 服务端：`src/agent/inbox.py`（独立 SQLite `log/agent/inbox.db`，表 `msg_threads / msg_participants / msg_messages`）+ `src/agent/api.py` 中的 `/api/inbox/*` 接口（threads / messages / send / read / answer / publish）；新消息通过既有 Agent WebSocket 推送 `msg_event`。8800/8900 已把 `/api/inbox` 加入反代前缀并挂载 `/inbox/` 静态入口。
- 前端：`frontend/src/inbox/`（`InboxApp` 消息页、`InboxNotifier` 全局 WS 订阅与提示、`store`），文件视图新增「消息」入口（桌面顶栏 + 移动底部导航 + 未读红点），支持会话列表、历史分页、问题卡片（选项/建议/输入框）、普通回复。
- Android：`InboxNotifier.java` 高优先级通知通道 + 通知栏直接回复（`InboxReplyReceiver` + `RemoteInput`），`MainActivity` 新增 `showInboxNotification / cancelInboxNotification` 桥方法及通知点击跳转消息页。
- BOSS 脚本：`analyze_and_reply` 支持 `action=ask_user`；拿不准时向消息中心发 `question`（带建议与快捷选项），等待用户回答后作为回复发送，并推送 `result` 回执；登录失效/异常告警同步发 `alert` 到消息中心。

### 2026-12-19：消息守护（安卓常驻保活）

- 新增 `InboxGuardService`（前景服务 `connectedDevice`，低优先级常驻通知「消息守护中」+ PARTIAL_WAKE_LOCK / WifiLock，每 15 秒调用 `__dragonAgentTick` 驱动 Agent WebSocket 心跳与重连）。
- 登录后由前端 `setAndroidInboxGuardActive(true)` 自动启动；退出登录、Activity 销毁、从最近任务划掉时停止。
- 安卓版本升至 2.22（versionCode 33）。

### 2026-12-19：用户↔用户私信

- `POST /api/inbox/direct`（body `{username}`）：任意已登录非 guest 用户发起私信，自动复用已有 `direct` 会话或新建。
- `GET /api/inbox/users`：返回可选用户列表（用户名 + 昵称，排除自己与 guest）。
- 会话摘要新增 `participants` 字段，前端私信会话按对方昵称展示；新消息通过同一 `msg_event` 推送给对方，支持未读、已读、系统通知与通知栏回复。
- 前端消息页左上角「+」打开用户选择弹窗发起私信。

### 2026-12-19：消息入口位置调整

- 入口从文件管理器顶栏视图切换 / 移动端底部导航，挪到 AI 对话侧栏底部操作区（设置、主题、退出登录旁边），带未读角标；桌面端与移动端一致。
- 移除顶栏铃铛按钮与移动端底部「消息」标签；`/inbox/` 路由、通知跳转与消息页本身保留。

### 2026-12-19：每日 22:00 汇报改走内部消息通道

- `boss_zhipin.py --report`：先调用 `POST /api/inbox/publish` 把每日汇报以 `notice` 消息发到固定会话「BOSS 直聘助手」（配置项 `report_inbox`，默认开启）。
- 内部消息发布失败时才回退原有邮件通道（`report_email`）；`--dry-run` 下不推送、不发邮件。
