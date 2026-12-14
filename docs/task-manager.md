# 8804 通用计划任务管理器

## 定位

8804 现在管理两类东西，边界很清楚：

| 类型 | 负责模块 | 适合什么 |
|---|---|---|
| **服务** | `ProcessManager` | 长期运行的进程：8800/8900、SillyTavern、课件服务等；带端口、健康检查、失败重启、开机启动 |
| **计划任务** | `TaskScheduler`（`src/supervisor/tasks.py`） | 一次性/定时/启动项任务：备份、证书续期、清理、同步、脚本等；带日志、超时、执行历史 |

两者共用：

- 8804 的 token 保护 API（`/api/supervisor/*`）
- 状态页的 SSE 实时流
- 邮件配置、监管 token、gitignored 的本机配置

计划任务**不注册任何系统计划任务**（Windows 任务计划程序、cron、systemd timer 都不用）。它随 8804 启动一个后台线程，8804 退出时一起退出。

## 任务类型

### Python 脚本

```json
{
  "id": "ssl-renew",
  "name": "SSL 证书续期",
  "enabled": true,
  "kind": "python",
  "path": "scripts/ssl_renew.py",
  "args": "",
  "schedule": {
    "type": "daily",
    "hour": 3,
    "minute": 30,
    "run_on_start": true
  },
  "timeout_sec": 1200
}
```

- 使用项目内 `.venv` 解释器（Windows `.venv\Scripts\python.exe`，其他系统 `.venv/bin/python`）。
- `args` 会按命令行参数拆分。

### 命令行

```json
{
  "id": "backup-daily",
  "name": "每日备份",
  "kind": "command",
  "command": "powershell -File scripts/backup.ps1",
  "cwd": "",
  "schedule": { "type": "daily", "hour": 2, "minute": 0 }
}
```

- Windows 通过 `cmd /d /s /c` 执行；其他系统通过 `/bin/sh -c` 执行。
- 也可以用 `argv` 数组（API 支持，UI 暂未暴露）。

## 调度方式

| `schedule.type` | 说明 | 关键字段 |
|---|---|---|
| `manual` | 只在 UI/API 手动运行 | — |
| `startup` | 每次 8804 启动后运行一次 | `startup_delay_sec` |
| `interval` | 固定间隔 | `interval_sec`（≥30 秒） |
| `daily` | 每天固定时间 | `hour` / `minute` |
| `weekly` | 每周固定时间 | `weekday`（0=周一）/ `hour` / `minute` |
| `cron` | 5 段 cron：分 时 日 月 周 | `cron` |
| `once` | 一次性任务：到指定时间执行一次，完成后自动删除配置 | `at`（本地时间 ISO，如 `2026-12-15T08:00:00`） |

通用字段：

- `run_on_start`：8804 启动时补跑一次（错过计划时间后）。`startup` 类型默认就会跑。
- `timeout_sec`：超时后杀掉整个进程树，任务记为 `timeout`。
- `enabled`：禁用后不再自动触发，但仍可手动运行。
- `concurrency`：默认 `skip`，同一任务上次没结束时不会并发启动。

调度器每 2 秒检查一次；8804 启动后有 10 秒宽限期，避免在 HTTP API 尚未就绪时运行任务。自动触发最多同时运行 5 个任务，其余等下一轮。

## UI

状态页左侧新增“计划任务”页签：

- 任务列表显示：状态点、名称、调度描述、上次结果、下次时间。
- 选中任务后，右侧显示实时日志，操作：
  - **运行**：立即执行一次
  - **停止**：终止正在运行的任务（杀进程树）
  - **禁用/启用**
  - **编辑** / **删除**
- “添加”打开任务表单，支持 Python / 命令行，调度方式按类型显示对应字段。
- 表单里的“一次性任务”复选框对应 `schedule.type=once`，选择一次性执行时间即可；到点执行一次后任务自动从列表删除（日志与历史保留）。若到点时 8804 未运行，重启后会立即补跑一次。
- 任务日志实时推送（SSE），也可以从 `log/tasks/<id>.log` 查看历史。

## API

全部需要 `x-supervisor-token`（或 `Authorization: Bearer`）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/supervisor/tasks` | 任务列表（含状态、下次运行） |
| GET | `/api/supervisor/tasks/{id}` | 单个任务 |
| POST | `/api/supervisor/tasks` | 新建 |
| PATCH | `/api/supervisor/tasks/{id}` | 更新（可只传 `enabled`） |
| DELETE | `/api/supervisor/tasks/{id}` | 删除（运行中的会先停止） |
| POST | `/api/supervisor/tasks/{id}/run` | 立即运行 |
| POST | `/api/supervisor/tasks/{id}/stop` | 停止 |
| GET | `/api/supervisor/tasks/{id}/logs?lines=300` | 日志尾部 |

## 持久化

| 路径 | 内容 | 是否入库 |
|---|---|---|
| `config/tasks.json` | 任务定义（UI/API 写入） | 否（gitignored） |
| `data/tasks/state.json` | 上次运行、结果、退出码、下次运行 | 否 |
| `data/tasks/history.jsonl` | 每次运行的追加记录 | 否 |
| `log/tasks/<id>.log` | 每个任务的日志（5MB 轮转一份 `.1`） | 否 |
| `log/tasks/scheduler.log` | 调度器自身日志 | 否 |

`scheduler_state` 只保留内存中的下次运行时间；重启后根据任务定义和 `last_run_ts` 重新计算，所以关机/重启不会丢调度。

直接改 `config/tasks.json` 不会热加载；通过状态页/API 修改即时生效，手工改文件后需要重启 8804。

## AI / MCP 工具

AI 运行时通过 `mcp__launcher__*` 暴露计划任务工具：`list_tasks`、`get_task`、`add_task`、`update_task`、`remove_task`、`run_task`、`stop_task`、`get_task_logs`。只读工具自动放行，增删改类工具需要用户审批。

一次性任务示例（新增时传）：

```json
{
  "name": "叫我起床",
  "kind": "python",
  "path": "scripts/send_mail.py",
  "env": {"DRAGON_MAIL_SUBJECT": "起床啦", "DRAGON_MAIL_BODY": "早上好，该起床了！"},
  "schedule": {"type": "once", "at": "2026-12-15T08:00:00"}
}
```

`scripts/send_mail.py` 通过已配置的 SMTP 通道发送邮件，适合定时提醒类任务。

## 内置任务：SSL 续期

首次启动时如果 `config/tasks.json` 不存在，会自动创建一个 `ssl-renew` 任务：

- Python 脚本 `scripts/ssl_renew.py`
- 每天 03:30，`run_on_start=true`
- 超时 1200 秒

它的调度、启停、日志都和其他任务一样，可以在“计划任务”页签里编辑，不需要改 `config/aliyun.py` 的调度字段（那里现在只保留证书参数和 AccessKey）。

证书剩余天数仍显示在页面顶部“证书 N 天”徽标，数据来自 `GET /api/supervisor/ssl/status`。

## 安全边界

- 8804 只绑定 `127.0.0.1`，任务 API 需要本机 token；不要把 8804 暴露到不可信网络。
- 任务可以执行任意命令，等同于当前登录用户的权限。只添加你信任的脚本/命令。
- 任务日志会记录命令行（不含 env）。如果命令行里带密码/Token，会进入日志；敏感值建议用环境变量或脚本内部读取。
- 私钥、SMTP 密码、阿里云 AccessKey 仍只在 gitignored 文件里，任务日志不主动读取它们。
- 删除任务只删除配置，不删除日志文件。

## 跨平台

- 调度和进程管理只用标准库；Windows 用 `CREATE_NO_WINDOW` 和 `taskkill /T`，其他系统用进程组。
- Python 解释器优先项目内 `.venv`，找不到时回退 `sys.executable`。
- 需要保证 8804 随系统启动：Windows 目前由 `launcher.exe` 的 Run 键拉起；Linux/macOS 可用 systemd/launchd 启动 `LauncherApp.py --no-tray --port 8804`。
- Windows 手动重启 8804 时用 `.venv\Scripts\pythonw.exe`，不要用 `python.exe`；venv 的 `python.exe` 会再拉起 base Python，容易留下一个可见的黑色控制台窗口。

## 后续可加

- 任务失败邮件通知（目前失败在 UI/日志可见，SSL 脚本自己发邮件）。
- 事件触发任务（例如服务崩溃后运行诊断脚本）。
- 任务历史查询页面、保留天数清理。
- 全局并发上限、任务优先级。
