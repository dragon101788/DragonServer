# DragonServer 服务职责与边界

> 更新：2026-12-13
> 原则：控制面（监管）、AI 运行时、数据面分开；AI 只有一套运行时；8804 只做兜底。

## 端口与职责

| 端口 | 角色 | 绑定 | 职责 |
|---|---|---|---|
| 8800 | 主服务（HTTP） | 公网 | 首页、账户 API、`/WEBDAV`、`/files/` 文件管理器、`/chat/` 前端；`/api/agent/*` 等反向代理到 8805 |
| 8900 | 主服务（HTTPS） | 公网 | 与 8800 相同的页面与数据面；`/api/agent/*`、`/api/services/*`、`/api/workspace/*` 反向代理到 8805 |
| 8805 | AI 运行时 | `127.0.0.1` | 会话、工具、审批、附件、SQLite 状态；**唯一 AI 运行时**，入口 `AgentApp.py` |
| 8804 | 监管服务 | `127.0.0.1` | 进程启停、健康检查、失败重启、日志、端口分配、服务配置、基础邮件告警、极简状态页 |
| 8803 | SillyTavern | 按需 | 托管服务，由 8804 管理 |
| 8813 | 电子课件 | 按需 | 托管服务，由 8804 管理 |

已退役：

- **8801**：原 8800 的 HTTP 副本，无自动切换，已从 `config/launcher.py` 移除。
- **8901**：原 8900 的 SSL 副本，已移除。
- **8443**：旧的 HTTPS 全站副本，已停止；`config/server_config.py` 的 `server_list` 死配置已清理。

## 请求链路

```
浏览器 / RaiDrive
  │
  ├─ http://host:8800/...            → 8800 主服务
  │                                       ├─ /             本地页面
  │                                       ├─ /WEBDAV       本地 WebDAV
  │                                       ├─ /api/agent/*  代理 → 127.0.0.1:8805
  │                                       └─ /api/agent_ws 代理 → 127.0.0.1:8805
  └─ https://host:8900/...           → 8900 主服务（同上，代理 → 8805）

AI 运行时（8805 进程内）
  └─ SupervisorClient / SupervisorProcessFacade
       └─ http://127.0.0.1:8804/api/supervisor/*（token 保护）
```

## AI 运行时

- 只有 8805 创建 `AgentService`（`AgentApp.py` → `src/agent/server.py`）；8800/8900 只做同源反向代理，不创建第二套会话/审批/数据库状态。
- AI 运行时独立成进程，重启 8800/8900 不会中断 AI 会话；8804 按普通托管服务对它做健康检查和失败重启。
- AI 的进程类工具不直接持有 `ProcessManager`，统一走 `SupervisorProcessFacade` → 8804 的监管 API。
- 会话、审批、附件、SQLite 状态都在 `log/agent/` 与 `account/<用户名>/agent.db`，只由 8805 写入。
- 普通用户当前是只读文件工具；后续开放写操作时必须复用 WebDAV 的 `readonly`/`limits`/配额判定，不能直接 `os.remove`。

## 8804 监管服务

保留：

- `src/launcher/Process.py`：进程生命周期、健康检查、日志、端口。
- `src/supervisor/api.py`：`/api/supervisor/*`，token 保护。
- `src/supervisor/monitor.py`：意外退出、健康异常、重启放弃的基础邮件告警；不依赖 AI。
- `src/supervisor/config.py`：只读 `config/task_manager.py`，不会重写用户配置。
- `launcher.exe`（Electron）：托盘外壳；检测 8804 是否在运行，服务退出后保留托盘并自动重启（3 次退避），不再弹错退出。
- `src/launcher/status.html`：单文件极简状态页，服务/计划任务两个页签，启停/重启、日志、配置增删改、邮件状态、证书剩余天数。
- `src/supervisor/tasks.py`：通用计划任务调度器（启动项/间隔/每日/每周/cron），不依赖系统计划任务。
- `src/supervisor/ssl_status.py`：证书剩余天数与 `ssl-renew` 任务状态。
- `src/user_manager.py`：用户管理 API（SuperAdmin）与个人设置 API；`src/webdav/config_validation.py` 负责 WebDAV 配置校验/脱敏。
- `src/server_settings.py`：服务器设置 API（阿里云 AccessKey、证书/续期状态、DNS 记录、立即检查）。
- `/files/` → 右上角“更多 → 服务器设置”：仅 SuperAdmin，抽屉内包含用户管理、阿里云与证书；个人设置在“更多 → 个人设置”抽屉。详见 `docs/user-manager.md`。
- `/list/`、`/file/`、`/albums/`、`/chat/`：统一主应用的四个视图，共享文件浏览器 header；视图切换用 `dragon-view-switch`，不刷新页面。`/chat/#/path` 以当前目录为对话工作目录。详见 `docs/views-and-chat.md`。
- 8804 不再挂载账户/WebDAV/AI 接口，也不再提供旧启动器聊天 UI；用户与文件管理统一走 8800。

基础告警：

- 触发：`stopped/reason=exited`、`restart_given_up`、`health_restart`、`unhealthy`。
- 每服务冷却默认 900 秒；全局每小时上限默认 10 封。
- 邮件正文包含服务、类型、退出码、运行时长、脱敏日志尾部、启动器链接。
- 事件追加到 `log/supervisor/events.jsonl`。
- 测试入口：`GET /api/supervisor/notifications/status`、`POST /api/supervisor/notifications/test`（需要 `x-supervisor-token`）。

计划任务：

- 长驻服务走 `ProcessManager`；一次性/定时/启动项走 `TaskScheduler`。
- 任务定义在 `config/tasks.json`（gitignored），状态在 `data/tasks/`，日志在 `log/tasks/`。
- 支持 `manual` / `startup` / `interval` / `daily` / `weekly` / `cron`；超时杀进程树，默认不并发。
- API：`/api/supervisor/tasks*`；页面“计划任务”页签可增删改、运行、停止、看实时日志。
- 内置 `ssl-renew` 任务每天 03:30 运行 `scripts/ssl_renew.py`。详见 `docs/task-manager.md`。

## 安全边界

- 8804 只绑定 `127.0.0.1`；如需局域网访问，显式设置 `LAUNCHER_HOST`，并自行承担风险。
- 状态页在渲染时注入本机监管 token；因此不要把 8804 暴露到不可信网络。
- 监管 API 使用 `config/supervisor_token`（gitignored）；8805 读取同一个 token。
- AI 运行时只有一个，绑定 `127.0.0.1:8805`；8800/8900 只做代理，浏览器不直连 8804/8805。
- 8800 是公网进程，AI 的主机工具受 SuperAdmin 限制；普通用户只能使用文件类工具。
- SMTP 凭据只在 gitignored 的 `config/task_manager.py`，不进入仓库和接口响应。
- 用户管理/WebDAV 映射只有 SuperAdmin 能改；普通用户只能看自己的虚拟目录名称、权限和配额，接口不返回主机绝对路径。
- `/api/register` 已限制为 SuperAdmin；普通用户不能自行注册。

## 后续待办

1. 用 NSSM/WinSW 把 8804 注册成 Windows 服务（注意映射盘 `G:` 需用用户账号运行），或增加外部看门狗。
2. 8900 的自动证书续期：已落地，见 `docs/ssl-renewal.md`（lego + 阿里云 DNS-01；作为通用计划任务 `ssl-renew` 每天检查，续期后调 8804 重启 8900，不注册系统计划任务）。
3. 普通用户 AI 写文件能力：先补权限/配额/审批/审计，再开放。
4. 用户部署轻量服务：模板、端口白名单、资源限制、SuperAdmin 审批。
