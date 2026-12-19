# 日历 · 待办 · 行程

> 2026-12-19 实现；跨 DragonServer 各端（网页 / 桌面 / 安卓）同步，到点通过消息中心提醒。

## 目标

在消息页左侧栏顶部增加固定入口「日历 · 待办 · 行程」，支持：

- **日程（event）**：有开始/结束时间，可选全天、地点、备注；
- **待办（todo）**：可选截止时间，可勾选完成 / 重新打开；
- **重复提醒待办**：可设置开始时间、结束时间（可选）、重复间隔（每 xx 分钟 / 小时 / 天），从开始时间起循环提醒；到结束时间后不再提醒，或随时手动勾选完成立即停止；重新打开已完成的任务会按原开始时间锚点重新排到下一个未来时间点；
- **提醒**：可选不提醒、准时、提前 5 分钟 / 15 分钟 / 1 小时 / 1 天；全天日程可选当天 09:00 / 前一天 09:00 / 前三天 09:00；也可选「自定义时间…」任意指定提醒的日期和时间；
- **多端同步**：服务端统一存储，所有登录同一账号的网页、桌面客户端、安卓客户端实时同步（WebSocket `cal_event`），断线重连 / 重新打开面板自动补拉。

## 数据与接口

- 存储：独立 SQLite `log/agent/agenda.db`（表 `cal_items`），由 8805 进程独占写入；可通过 `config/agent.py` 的 `agenda_db_path` 覆盖路径。
- 鉴权：`_inbox_auth`，任意已登录非 guest 用户均可使用，数据按 `username` 隔离。
- REST（8805 提供，8800/8900 通过 `rest_prefixes` 反代 `/api/calendar`）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/calendar/items` | 当前用户全部日程与待办（按开始时间排序） |
| POST | `/api/calendar/items` | 新建日程 / 待办 |
| PATCH | `/api/calendar/items/{id}` | 修改字段（标题、时间、提醒、状态等） |
| DELETE | `/api/calendar/items/{id}` | 删除 |

时间字段统一使用毫秒时间戳（也接受秒级时间戳或 ISO 字符串）。字段：`kind`、`title`、`notes`、`location`、`start_at`、`end_at`、`all_day`、`remind_at`、`reminded_at`、`status`、`color`、`repeat_interval_min`（仅待办；0 表示不重复，重复时 `start_at` 为开始时间、`end_at` 为可选的结束时间）。

- WebSocket：`AgentBroker.publish_user(username, "cal_event", {action, item|item_id})`，`action` 为 `created / updated / deleted`。

## 到点提醒

- `AgentService` 启动后台循环 `_agenda_reminder_loop`，每 15 秒检查一次到期提醒（`remind_at <= now` 且 `reminded_at IS NULL`，已完成待办不提醒）。
- 触发后标记 `reminded_at` 防止重复，并调用 `InboxService.publish` 向该用户专属会话「日历提醒」（`thread_id = calendar-reminders-<sha1 前 16 位>`，`thread_type=system`）发送 `notice` 消息。
- 重复提醒（`repeat_interval_min > 0`）：`remind_at` 保存下一次提醒时间；首次从 `start_at` 起算，每次触发后推进到下一个严格晚于当前时间的间隔整点（服务停机错过多个周期只补发一次并顺延），超过 `end_at` 或待办被标记完成即停止；推进后会推送 `cal_event(updated)` 同步各端。
- 提醒复用现有消息通道即可获得：消息页未读与历史、Web / 桌面端应用内提示与提示音、安卓系统通知（含息屏 / 后台消息守护送达）。
- 新建 / 修改时若 `remind_at` 已早于当前时间，会直接记为已提醒而不补发；服务停机期间错过的提醒会在恢复后补发一次。

## 前端

- `frontend/src/calendar/`：
  - `api.ts`：REST 封装与类型；
  - `store.ts`：zustand 全局缓存，按 `cal_event` 增量合并；
  - `CalendarPanel.tsx`：月历网格（周一开头）+ 选中日期日程面板 + 待办列表（含已完成折叠）+ 新建 / 编辑弹窗；
  - `calendar.css`：样式与移动端适配。
- `InboxApp.tsx`：左侧栏顶部固定入口「日历 · 待办 · 行程」，展示今日项目数与下一项摘要；点击后在右侧主区域打开日历面板，移动端复用返回按钮切换。
- `InboxNotifier.tsx`：全局 WebSocket 接收 `cal_event` 更新日历 store；重连后自动补拉。

## 验证

- 单元测试：`tests/test_agenda_calendar.py`（CRUD、校验、用户隔离、提醒只发一次、已完成待办不提醒、过去提醒不补发）。
- 接口联调：8805 与 8800 反代 `GET/POST/PATCH/DELETE /api/calendar/items` 均正常；到期提醒实测经 8805 后台循环写入消息中心「日历提醒」会话。
