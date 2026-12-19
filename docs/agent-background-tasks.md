# 8805 AI 后台任务

> 更新：2026-12-14
> 运行时：`AgentApp.py` + `src/agent/*`，依赖 `claude-agent-sdk 0.2.190` 与 Claude Code CLI 2.1.337。

长命令（例如打包 release、构建 APK）可以让 AI 使用 Claude Code 原生的 `Bash(run_in_background=true)` 在后台执行：当前回合立即返回任务 ID，CLI 保持连接继续运行命令；命令结束后 CLI 发出任务通知并自动注入续轮，AI 会继续校验产物、补充说明并汇报结果。

## 行为概览

- 仅 SuperAdmin 可使用 `Bash`，因此后台任务仅对 SuperAdmin 开放；普通用户仍只有 WebDAV 文件工具。
- 审批策略不变：`Bash` 按命令内容判定风险；`run_in_background` 不会绕过审批。`TaskOutput` / `TaskStop` 作为低风险工具自动放行。
- 首轮结束后会话回到可交互状态，可以继续发消息；等待后台任务期间会话不会被 30 分钟空闲回收关闭。
- 后台任务完成后 CLI 自动发起续轮，AI 回复按普通 assistant 消息/工具卡展示并计入会话用量。
- 前端任务卡展示描述、状态、耗时、token/工具次数、摘要，运行中可点「停止」；会话列表显示后台任务标记，任务完成/失败/停止弹 toast。
- 历史记录（`/api/agent/conversations/{id}/history`）返回 `background_tasks`，刷新页面后可恢复任务卡。
- 8805 重启或 CLI 连接断开时，仍处于运行中的任务会被标记为 `interrupted`，不做跨重启重连；但被中断的会话回合会在 8805 启动后自动续跑（见 `docs/agent-auto-resume.md`），AI 可根据续跑提示重新发起后续操作。

## 8805 会话消息泵

`src/agent/session.py` 每个 `AgentSession` 在首次发送消息时启动一个持续读取 `client.receive_messages()` 的后台任务（原实现每轮使用 `receive_response()`，会在首个 `ResultMessage` 后停止读取，无法处理后续注入轮）。

- 用户提示以带 `uuid` 和 `origin: {"kind": "human"}` 的 user message 发送，进入 `_pending_turns`。
- 消息泵按 `ResultMessage.user_message_uuid(s)` 匹配并完成对应的用户轮次；匹配不到且存在后台任务通知续轮时，创建合成轮次（`bg-<随机>`），推送 `agent_turn_started`，消息与工具调用以该 turn_id 落库，结束时推送 `agent_turn_complete` / `agent_status idle`。
- 注入的 task-notification 用户消息不会写成用户气泡，也不写 turn checkpoint，不参与回退定位。
- 用户轮次与注入轮重叠时，以 CLI 返回的结果 UUID/origin 归属；当前实现中若用户轮仍在进行，注入通知合并进该轮处理。
- 后台任务存在期间，修改模型/提示词/计划模式等需要重建 SDK client 的操作只标记 stale，等任务全部结束后的下一轮再重建，避免断开 CLI 杀掉后台任务；删除会话、回退、压缩在有运行中后台任务时会被拒绝。

## 任务生命周期消息

SDK 会把以下消息解析为 `SystemMessage` 子类，由 `session._handle_message` 优先处理：

| SDK 消息 | 事件 | 说明 |
|---|---|---|
| `TaskStartedMessage` | `agent_task_started` | 新任务，状态 `running` |
| `TaskProgressMessage` | `agent_task_progress` | 更新 usage、最近工具名 |
| `TaskNotificationMessage` | `agent_task_updated` | `completed / failed / stopped`，含 `output_file`、`summary`、`usage` |
| `TaskUpdatedMessage` | `agent_task_updated` | 状态补丁；`killed` 映射为 `stopped`，终态不再等待通知 |

存储表 `background_tasks`（`src/agent/storage.py`）以 `(conversation_id, task_id)` 唯一，字段包括 `turn_id`、`tool_use_id`、`description`、`task_type`、`status`、`output_file`、`summary`、`usage_json`、`last_tool_name`、`started_at`、`updated_at`、`finished_at`。`_recover_interrupted()` 在打开数据库时把遗留的 `running` 任务标记为 `interrupted`。

事件 tag 定义见 `src/agent/events.py`：

- 服务端 → 客户端：`agent_task_started`、`agent_task_progress`、`agent_task_updated`
- 客户端 → 服务端：`agent_stop_task`（body：`conversation_id`、`task_id`）

停止任务走 `AgentService.stop_background_task()` 校验会话归属，再调用 `ClaudeSDKClient.stop_task(task_id)`（需要支持的控制请求）；停止结果通过后续 `task_updated`（`stopped`）或 `task_notification` 回到前端。

## 提示词

内置 SuperAdmin 模板（`src/agent/prompt_templates/admin.md`）已提示：预计耗时较长的构建/打包/测试命令使用 `Bash` 的 `run_in_background=true`；启动后告知用户任务已在后台运行，不要反复轮询；收到完成通知后再检查日志/产物并汇报；需要停止用 `TaskStop`，查看输出用 `TaskOutput` 或读取输出文件。

## 测试

- 后端单测：`python -m unittest tests.test_agent_background_tasks tests.test_agent_session_reconnect tests.test_agent_storage_approvals`
- 前端冒烟：`cd frontend && npm run chat-background-task-smoke`（stub WebSocket 模拟任务事件与续轮）
- 真实 CLI 冒烟：重启 8805 后，在 SuperAdmin 会话让 AI 后台运行耗时命令（如 sleep 数秒后写文件），观察任务事件、自动续轮和产物校验。

## 限制

- 8805/CLI 进程重启或异常退出会中断正在运行的后台任务；数据库标记 `interrupted`。被中断的对话回合会在 8805 启动后自动续跑（见 `docs/agent-auto-resume.md`）。
- 后台任务输出文件是 CLI 会话临时目录内的路径，前端只展示路径与任务通知摘要；需要完整输出时由 AI 使用 `TaskOutput`/读取文件。
