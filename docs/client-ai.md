# 客户端本地 AI（服务端推理 + 客户端/P2P 执行）

> 状态：阶段 1（只读诊断）、阶段 2（文件操作）、阶段 3（命令/脚本、注册表、管理员提权）已实现（2026-12-19）；能力开关全部开放。

## 目标

让 8805 的 AI 能像豆包/WorkBuddy 桌面版一样操作客户端电脑（分析磁盘与文件、清理、修机器等）：

- AI 推理、会话、审批、历史仍统一在 8805（唯一 AI 运行时）。
- 真正读写客户端本机的工具调用，由目标客户端执行（本机 Electron 主进程，或通过 P2P 指令其它在线设备）。
- 手机/浏览器发指令，也能通过 P2P 让指定的桌面客户端干活。
- 三种 AI 模式在右上角「更多 → 设置 → AI 能力」（用户设置）里分别开关；SuperAdmin 在「用户管理 → 编辑用户」里用 3 个开关控制每个用户的 AI 能力上限（服务器 AI / 本地 AI / 客户端 AI（P2P））：
  - **服务器 AI**（`server_ai`）：现有能力，在服务器上执行（云盘 / 服务器主机工具）。
  - **本地 AI**（`local_ai`）：只控制当前这台电脑客户端，不能控制同账号的其他设备（在电脑客户端里对话；主进程 IPC 执行）。
  - **客户端 AI（P2P）**（`p2p_ai`）：8805 推理，经 P2P 把工具调用发给同账号其他在线设备（或通过 P2P 通道）执行。
  - 能力分级 `client_ai_caps`：`diagnose`（只读诊断，第一阶段已开放）/ `files` / `command` / `registry` / `admin`（后续阶段）。

## 第一阶段实现清单（已落地）

- 服务端：
  - `src/agent/config.py`：用户级 `server_ai / local_ai / p2p_ai / client_ai_caps` 偏好读写；`/api/agent/preferences`。
  - `src/agent/client_tools.py`：`mcp__client__*` 只读诊断工具 + `ClientToolBridge`（推送 `agent_client_tool_call`、等待 `agent_client_tool_result`、超时/取消/审计）。
  - `src/agent/session.py`：按用户开关动态挂载 `client` MCP server 与系统提示词；`server_ai` 关闭时移除服务器/云盘工具。
  - `src/agent/storage.py`：`conversations.client_target`（`local` 或 P2P 设备 id）。
  - `src/agent/api.py`：新增 `agent_client_tool_result`、`agent_presence` 指令；WS 页面会主动上报当前查看会话/是否桌面客户端，本地 AI 只交给桌面窗口执行。
  - `src/p2p/hub.py` / `src/p2p/api.py`：同账号且开启 `p2p_ai` 时允许 P2P 通道用于 `ai.tool`；新增 `/api/p2p/ai-permission` 供目标设备二次校验。
- 客户端（`dragon-client/`，apiVersion 4）：
  - `ai-tools.js`：只读诊断工具执行器（系统信息、磁盘、列目录、搜索、大文件、可清理项扫描、读取文本），带路径/敏感目录校验、超时与本地审计日志 `ai-audit.log`。
  - `main.js` 注册 IPC `dragon-client:ai-tool`；`preload.js` 暴露 `aiTool(tool, args)`。
- 前端：
  - `ChatApp.tsx`：AI 能力开关已移到主界面「更多 → 设置 → AI 能力」；收到 `agent_client_tool_call` 时本机执行或经 P2P 转发并回传结果。
  - `p2p/provider.ts`：被访问端新增 `ai.tool` RPC（校验同账号 + `p2p_ai` 后转发到主进程 `aiTool`）。
  - `utils/p2pRelay.ts`：对话子窗口未持有 P2P 连接时，通过 BroadcastChannel 让主窗口代发 P2P 请求，避免同设备多窗口互踢连接。

## 现有可复用的基础

| 能力 | 位置 |
|---|---|
| Agent 运行时 / MCP 工具 / 审批 / 会话 | `src/agent/`（`tools.py`、`file_proxy.py`、`approvals.py`、`risk.py`、`session.py`） |
| 按用户路由的 WebSocket | `src/agent/api.py` `/api/agent_ws` + `src/agent/broker.py` |
| 客户端本机文件与系统能力 | `dragon-client/local-fs.js`（主进程）、`preload.js`（`localFs`、系统对话框/通知等） |
| P2P 设备通道 | `src/p2p/`（hub 信令/中继）、`frontend/src/p2p/client.ts`、`provider.ts`、`frontend/src/api/p2p.ts` |
| 用户级 AI 偏好 | `account/<用户名>/agent_settings.json`，`/api/agent/preferences` |
| 客户端本地设置 | `dragon-client/settings.js`、`getClientSettings / saveClientSettings` |

当前 P2P 只按“共享目录/授权”放行文件类 RPC；AI 控制需要独立的设备级 ACL 与能力分级，不绑定共享目录。

## 架构与调用链

```
用户（桌面客户端 / 手机 / 浏览器）
  │  WebSocket /api/agent_ws（已认证，同一用户名）
  ▼
8805 Agent（Claude Agent SDK）
  │  调用 MCP 工具 mcp__client__*
  │  → broker 推送 client_tool_call(call_id, tool, args, target_device)
  ▼
聊天页面（渲染进程，作为 P2P 发起方）
  ├─ 目标 = 当前桌面客户端 → window.dragonDesktop.aiTool(tool, args)（preload IPC）
  └─ 目标 = 其它设备 → p2pClient.request(deviceId, 'ai.tool', { call_id, tool, args })
                         （WebRTC DataChannel 直连，失败自动走服务器中继）
  ▼
目标设备 provider（渲染进程）→ preload IPC → Electron 主进程 ai-tools.js
  ▼
结果沿原路返回 client_tool_result → 8805 工具回调 → 模型
```

- 执行逻辑放在 Electron 主进程新模块（如 `dragon-client/ai-tools.js`），复用 `local-fs.js` 的路径校验；页面只做中转。
- 后续可让客户端主进程直连 8805 / P2P（利用已同步的 auth token），实现页面关闭/后台待命时也能接收手机指令。
- 机器绑定：会话创建时像记录目录 `context_path` 一样记录所在机器 `client_target`（`local` 或 P2P 设备 id）。
  - 在“远程设备 → 某台电脑”的目录（`/_remote/<deviceId>/...`）里进入/新建对话，会话自动绑定该电脑；
  - 在“此电脑 / 本机存储”里进入/新建对话，会话绑定当前电脑（`local`）；
  - 云盘目录不绑定机器，沿用默认。
  - 同一个「目录 + 机器」来源复用同一个会话；自有设备即使没有共享目录也会出现在远程设备列表里，用于绑定 AI 会话。

## 客户端工具目录与阶段

### 阶段 1：只读诊断（零破坏性，先落地）

- `client_system_info`：系统版本、CPU、内存、显卡（Windows 经 `Win32_VideoController` 查询名称/驱动/显存概览）、主机名、运行时长等。
- `client_disk_usage`：各分区容量/剩余、顶层目录占用。
- `client_list_dir`：列目录（分页、隐藏/系统文件标记）。
- `client_search_files`：按名称/扩展名/大小/时间筛选，返回 Top N。
- `client_large_files`：大文件 Top N。
- `client_cleanup_scan`：客户端本地扫描可清理项（临时目录、浏览器缓存、Windows 更新缓存、回收站、安装包残留、下载目录大文件、node/pip/npm 缓存等），按类别汇总 + Top N，只返回摘要，不上传全盘清单。
- `client_read_file`：限制字节数的文本读取。

### 阶段 2：受控文件操作

- 写入 / 编辑 / 移动 / 复制；删除默认进回收站（`shell.trashItem`）；打开文件/在资源管理器显示。
- 全部走 8805 现有审批（`approvals.py` / `risk.py`）+ 敏感目录黑名单。

### 阶段 3：命令、脚本、注册表与系统维护

- `client_run_command`：cmd / PowerShell，支持 cwd、超时、输出截断/流式、后台任务。
- `client_run_script`：临时 `.ps1 / .bat / .cmd / .py` 执行。
- 注册表：读/写/删除/导出备份（修改前自动导出 `.reg` 备份，系统关键键值拒绝）。
- 系统维护：软件安装/卸载（winget/msi）、服务与计划任务、网络/环境变量、系统还原点、DISM/SFC/CHKDSK 等诊断修复命令。
- 修机器 / 重装系统：以“高风险工作流”处理（备份/还原点 → 明确二次确认 → 执行），重装类操作必须目标设备本地再次确认，绝不自动执行。

### 阶段 4：本地 AI 模式

- 在 DragonClient 内运行本地 Agent 运行时（模型调用可走 8805 代理或本地模型），实现离线/低延迟本地执行；复用阶段 1-3 的客户端工具执行器。

## 权限与安全模型（三层）

1. **用户级设置（服务端 `agent_settings.json` + 用户管理里的管理员授权）**：三种 AI 模式分别开关（管理员授权是上限，用户偏好生效值 = 授权 且 开启）；客户端 AI（P2P）再分能力级别：
   - 只读诊断（阶段 1）
   - 文件操作（阶段 2）
   - 执行命令/脚本（阶段 3）
   - 注册表与系统设置（阶段 3）
   - 管理员/高权限操作（阶段 3）
2. **目标设备本地设置（DragonClient 本机设置）**：必须在本机开启“允许 AI 控制此电脑”并选择允许的能力，作为机器级同意；可单独关闭“允许远程设备（P2P）发起”。
3. **单次操作审批**：复用 8805 审批卡片/权限模式；高风险操作（命令、注册表、删除、提权、重装）追加目标设备本地确认弹窗，超时默认拒绝。

其它约束：

- 只能控制同一用户名下的已绑定设备；P2P 侧新增设备级 AI 控制 ACL（不依赖共享目录），跨用户默认拒绝。
- 所有调用写双侧审计：8805 `storage.audit` + 客户端本地审计日志（时间、调用方设备、工具、参数脱敏、结果、审批 id）。
- 敏感路径黑名单：浏览器配置/凭据、`%APPDATA%` 凭据目录、SSH 私钥、SAM/SECURITY 注册表配置单元等。
- 提权：默认按需触发 UAC（`Start-Process -Verb RunAs`，结果通过临时文件回传）；后续可选安装“DragonClient 高权限助手”服务（显式开启、命名管道校验调用方）。
- 提示词注入防护：客户端读到的文件/命令输出一律视为不可信数据；模型提示词中明确边界。

## 设置界面

- **用户设置 → AI 能力**（主界面右上角「更多 → 设置 → AI 能力」）：
  - 服务器 AI：开关（是否允许使用服务器端工具）。
  - 本地 AI（仅当前电脑）：开关；只控制当前这台电脑客户端，不控制同账号其他设备。
  - 客户端 AI（P2P）：开关；允许经 P2P 控制同账号其他在线设备。
  - 客户端 AI 能力分级：只读诊断（已开放）、文件操作、命令与脚本、注册表与系统设置、管理员权限（后续开放）。
  - SuperAdmin 在「用户管理 → 编辑用户 → 资料」中用 3 个开关设置该用户的 AI 能力上限（`ai_server_enabled / ai_local_enabled / ai_p2p_enabled`）；生效值 = 管理员授权 且 用户自己开启。例如关闭 benshu 的服务器 AI、开启客户端 AI（P2P），该用户就不能管理服务端，但可以用手机经 P2P 管理自己的电脑。
  - 机器绑定随文件来源自动完成（远程设备目录 → 该设备；“此电脑” → 本机；云盘不绑定），创建对话时写入会话，无需再进设置选择。
- **目标设备校验**：P2P 调用在目标设备侧通过 `/api/p2p/ai-permission` 再次校验同账号 + `p2p_ai`。
- **聊天界面**：头部显示当前执行目标（服务端 / 本机 DESKTOP-XXX / 远程设备名）；客户端工具调用以工具卡片展示。

## 里程碑

| 阶段 | 内容 | 状态 |
|---|---|---|
| M0 | 偏好字段与接口、设置 UI、客户端 `ai-tools` IPC 骨架、8805 `mcp__client__*` 路由 + `client_system_info` / `client_disk_usage` | 已完成 |
| M1 | 只读诊断工具补全（search / list / read / large files / cleanup_scan）、P2P `ai.tool` RPC、目标设备绑定与切换、审计 | 已完成 |
| M2 | 文件写操作（回收站删除）、审批与敏感目录防护 | 已完成 |
| M3 | 命令/脚本/注册表/系统维护/提权/高风险工作流 | 已完成（客户端工具：write/edit/move/copy/delete/reveal、run_command/run_script、registry read/write/delete、run_elevated） |
| M4 | 客户端本地 Agent 运行时、常驻后台连接、高权限助手服务、重装系统工作流 | 待做 |
