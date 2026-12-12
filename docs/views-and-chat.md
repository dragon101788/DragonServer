# 统一视图与 AI 对话

## 入口

主应用（文件管理器）现在有四个视图，全部共享同一套文件浏览器 header：

| URL | 视图 |
|---|---|
| `/list/` | 列表 |
| `/file/` | 网格 |
| `/albums/` | 照片墙 |
| `/chat/` | AI 对话 |

- 旧的 `/files/#/path?view=...` 仍然可用，作为兼容入口。
- 四个 URL 都由 `src/WebServer.py` 挂载同一个 `src/webapp/index.html`；资源仍从 `/files/assets/` 加载。
- `/chat/` 不再是一个独立页面，而是主应用里的聊天视图；旧的独立聊天页保留在 `/files/chat.html`，方便 iframe 嵌入。

## 切换

- 切换通过 header 右侧的 `dragon-view-switch`（列表 / 网格 / 照片墙 / AI 对话）完成。
- 切换是 **history.pushState，不刷新页面**：
  - `/file/#/dir` → `/chat/#/dir`
  - `/list/#/dir` → `/file/#/dir`
  - 当前目录 hash 保持不变。
- 浏览器前进/后退会通过 `popstate` 恢复对应视图。
- 在旧 `/files/` 入口切换列表/网格/照片墙时仍沿用 `?view=`，避免破坏旧链接。

## 聊天工作目录

- 切到 `/chat/` 时，当前文件浏览器目录就是对话工作目录。
- 例：`/chat/#/游戏%26电影` → 工作目录 `/游戏&电影`。
- 后端在创建对话时接收 `context_path`：
  - SuperAdmin：解析为 WebDAV 映射对应的主机路径，作为 Claude SDK 的 `cwd`。
  - 普通用户：会话仍使用沙箱 `cwd`，`context_path` 写入系统提示；文件工具继续走 WebDAV 虚拟路径。
- `context_path` 存在 `conversations.context_path` 字段；打开某目录的 `/chat/` 会优先复用同目录的对话，没有则创建一个。
- 聊天视图内的目录上下文条和子工具栏显示当前目录；切回文件视图会保留目录。

## 布局

- header：文件浏览器 PathBar（首页图标、路径、搜索、视图切换、更多）。根目录只用首页图标表示，不再固定显示“我的文件”文字。
- 聊天视图：
  - 左侧是对话列表（`Dragon AI` 侧栏，深色，与文件目录树同一套颜色变量）。
  - 右侧是消息区、上下文条、输入框。
  - 对话设置、主题、退出登录在聊天侧栏底部；不再放“文件视图/我的文件”入口，切回文件用 header 的视图切换。
  - 子工具栏显示当前对话、连接状态、上下文路径和新建对话按钮。
  - 输入框上方集成模型、推理深度、权限模式三个常用设置；权限模式立即生效，模型/推理深度在下一回合生效。
  - 输入框支持 `Ctrl+V` 粘贴图片，上传中/成功/失败都有提示；附件可预览和移除。
- 文件视图的目录树只在网格视图显示；聊天视图使用自己的对话侧栏，不显示文件目录树。

## 测试

```bash
cd frontend
npm run smoke               # 文件操作
npm run layout-smoke        # 视图切换、目录树、移动端、嵌入
npm run chat-smoke          # 统一聊天视图、真实 AI 回复、嵌入
npm run user-manager-smoke  # 用户管理 + 个人设置
```

`chat-smoke` 会通过 API 获取新建对话的 ID 并在结束时清理。
