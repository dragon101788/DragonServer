# 日历 · 待办 · 行程

> 2026-12-19 实现；跨 DragonServer 各端（网页 / 桌面 / 安卓）同步，到点通过消息中心提醒。

## 目标

在消息页左侧栏顶部增加固定入口「日历 · 待办 · 行程」，支持：

- **日程（event）**：有开始/结束时间，可选全天、地点、备注；支持重复日程（每天 / 每周 / 每月，可设重复截止日期）；
- **待办（todo）**：可选截止时间，可勾选完成 / 重新打开；
- **重复提醒待办**：可设置开始时间、结束时间（可选）、重复间隔（每 xx 分钟 / 小时 / 天），从开始时间起循环提醒；到结束时间后不再提醒，或随时手动勾选完成立即停止；重新打开已完成的任务会按原开始时间锚点重新排到下一个未来时间点；
- **快捷操作**：提醒消息卡片与安卓系统通知都支持「完成」（待办）、「稍后 10 分钟」、「稍后 1 小时」，以及打开日历并定位到对应条目；
- **视图与操作**：月视图 / 周视图切换、拖拽条目到某天改期（保留时间，重复系列整体平移）、搜索日程 / 待办、快速添加自然语言解析（如「明天 9:30 开会，提前 15 分钟提醒」「每天 8 点提醒我吃药」）；
- **提醒**：可选不提醒、准时、提前 5 分钟 / 15 分钟 / 1 小时 / 1 天；全天日程可选当天 09:00 / 前一天 09:00 / 前三天 09:00；也可选「自定义时间…」任意指定提醒的日期和时间；
- **多端同步**：服务端统一存储，所有登录同一账号的网页、桌面客户端、安卓客户端实时同步（WebSocket `cal_event`），断线重连 / 重新打开面板自动补拉。
- **日志（日记）**：每个日期一篇，选中日期后右侧「日志」卡片可直接编辑正文，停止输入后自动保存，支持删除；日历月视图会在有日志的日期显示书本标记，多端实时同步。
- **多天框选与批量编辑**：在月视图 / 周视图中按住鼠标拖拽（或 Shift+点击、工具栏「框选」按钮）选择连续多天；选中后可「新建跨天日程」（全天日程覆盖整个日期范围）、「新建每日重复」（按天重复至范围结束），或在「多天编辑」中整体顺延日期、批量完成 / 恢复待办、删除已完成待办或范围内全部条目。
- **右键菜单**：日期格子右键可新建日程 / 全天日程 / 待办、框选多天、写日志、删除该日全部内容；已框选范围内右键可新建跨天日程 / 每日重复、批量操作、取消框选；日程与待办条目右键可编辑、标记完成、稍后提醒、删除。
- **移动端优化**：格子内日程改为圆点显示并放大触控区域；长按日期或条目弹出底部操作菜单；多天框选支持工具栏「框选」后逐日点选或滑动，底部固定选择操作条；日志输入框与表单控件使用 16px 字号避免系统缩放。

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
| POST | `/api/calendar/items/{id}/snooze` | 稍后提醒，body `{minutes}`（1 分钟 ~ 7 天） |
| GET | `/api/calendar/journals` | 当前用户全部日志（按日期倒序），可选 `query` / `from` / `to` |
| GET | `/api/calendar/journals/{date}` | 读取某天日志（`date` 为 `YYYY-MM-DD`） |
| PUT | `/api/calendar/journals/{date}` | 新建或更新某天日志，body `{title, content, mood}` |
| DELETE | `/api/calendar/journals/{date}` | 删除某天日志 |

时间字段统一使用毫秒时间戳（也接受秒级时间戳或 ISO 字符串）。字段：`kind`、`title`、`notes`、`location`、`start_at`、`end_at`、`all_day`、`remind_at`、`reminded_at`、`status`、`color`、`repeat_interval_min`（仅待办；0 表示不重复，重复时 `start_at` 为开始时间、`end_at` 为可选的结束时间）、`repeat_rule`（仅日程：`daily/weekly/monthly`）、`repeat_until`（重复截止时间）、`remind_offset_ms`（重复日程的提醒相对每次开始的偏移）。

AI 工具（MCP server `calendar`，SuperAdmin 与普通用户均可使用，自动免审批）：
- `mcp__calendar__calendar_list` / `calendar_create` / `calendar_update` / `calendar_delete` / `calendar_snooze`；
- 日志工具：`mcp__calendar__calendar_journal_list` / `calendar_journal_save` / `calendar_journal_delete`（`date` 为 `YYYY-MM-DD`）；
- 支持以本地时间文本（如 `2026-12-20 09:00`）读写，`remind_before_min` 表示提前提醒，`repeat_interval_min` / `repeat_rule` 对应重复提醒与重复日程。

- WebSocket：`AgentBroker.publish_user(username, "cal_event", {action, item|item_id})`，`action` 为 `created / updated / deleted`；日志使用 `cal_journal` 事件（`{action, journal|date}`）。

## 到点提醒

- `AgentService` 启动后台循环 `_agenda_reminder_loop`：按最近一条待触发提醒时间精确休眠（最长 30 秒），新增 / 修改 / 删除 / 稍后提醒时通过 `asyncio.Event` 立即唤醒，到点误差在毫秒级检查间隔内。
- 触发后标记 `reminded_at` 防止重复，并调用 `InboxService.publish` 向该用户专属会话「日历提醒」（`thread_id = calendar-reminders-<sha1 前 16 位>`，`thread_type=system`）发送 `notice` 消息；发送前会把该会话中更早的提醒标为已读，未读只保留最新一条（重复提醒去重）。
- 重复提醒（`repeat_interval_min > 0`）：`remind_at` 保存下一次提醒时间；首次从 `start_at` 起算，每次触发后推进到下一个严格晚于当前时间的间隔整点（服务停机错过多个周期只补发一次并顺延），超过 `end_at` 或待办被标记完成即停止；推进后会推送 `cal_event(updated)` 同步各端。
- 重复日程（`repeat_rule` 非空）：`remind_offset_ms` 保存提醒相对每次开始的偏移；每次触发后按 `daily/weekly/monthly` 规则找到下一次满足偏移且晚于当前时间的提醒（每月对 31 号等日期自动收敛到当月最后一天），超过 `repeat_until` 后停止；修改重复系列会重新排期。
- 提醒复用现有消息通道即可获得：消息页未读与历史、Web / 桌面端应用内提示与提示音（点击直接打开日历并定位条目）、安卓系统通知（高优先级 + 「完成 / 稍后 10 分钟 / 稍后 1 小时」快捷按钮，点击通知直达日历）。
- 新建 / 修改时若 `remind_at` 已早于当前时间，会直接记为已提醒而不补发；服务停机期间错过的提醒会在恢复后补发一次。

## 前端

- `frontend/src/calendar/`：
  - `api.ts`：REST 封装与类型（含 `snooze`）；
  - `store.ts`：zustand 全局缓存，按 `cal_event` 增量合并；`openCalendarPanel(itemId)` 供通知 / 外部跳转打开日历并定位条目；
  - `nlp.ts`：快速添加自然语言解析（日期 / 时间 / 提醒 / 重复 / 时长）；
  - `CalendarPanel.tsx`：月历网格与周视图、拖拽改期、搜索、选中日期日程面板、待办列表（含已完成折叠）、快捷操作、新建 / 编辑弹窗；
  - `calendar.css`：样式与移动端适配。
- `InboxApp.tsx`：左侧栏顶部固定入口「日历 · 待办 · 行程」，展示今日项目数与下一项摘要；日历提醒消息卡片附带完成 / 稍后提醒 / 打开日历快捷按钮。
- `InboxNotifier.tsx`：全局 WebSocket 接收 `cal_event` 与 `msg_event`；日历提醒点击直达日历并定位条目；安卓端使用带快捷按钮的系统通知，并暴露 `__dragonCalendarAction` 桥接完成 / 稍后操作；重连后自动补拉日历数据。
- Android：`InboxNotifier.showCalendar` + `CalendarActionReceiver` + `MainActivity` 支持日历提醒通知的「完成 / 稍后 10 分钟 / 稍后 1 小时」按钮（版本 2.23 / versionCode 34）。

## 验证

- 单元测试：`tests/test_agenda_calendar.py`（CRUD、校验、用户隔离、提醒只发一次、已完成待办不提醒、过去提醒不补发、重复提醒推进/结束/完成停止/重开恢复/错过周期顺延、重复日程（含每月 31 日收敛）、稍后提醒、重复提醒未读去重）。
- 接口联调：8805 与 8800 反代 `GET/POST/PATCH/DELETE /api/calendar/items`、`POST /api/calendar/items/{id}/snooze` 均正常；到期提醒实测经 8805 后台循环写入消息中心「日历提醒」会话。
