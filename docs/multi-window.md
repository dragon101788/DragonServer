# 桌面客户端多窗口（文件夹 / AI 对话子窗口）

桌面客户端（DragonClient）支持在主窗口之外打开独立的文件夹窗口和 AI 对话窗口，用于：

- **多个文件夹对拷**：每个文件夹窗口独立导航、独立历史，共享站内剪贴板（复选/剪切/粘贴即时跨窗口同步），写操作后其它窗口自动刷新当前目录。
- **多屏协同**：子窗口按槽位（`folder-1..9` / `chat-1..9`）分别记忆位置、尺寸、最大化状态；拖到副屏关闭后，下次打开同一槽位回到原屏幕。
- **多个对话窗口**：每个对话窗口独立运行一份 ChatApp，可打开不同对话或空白新对话，可同时订阅/查看多个对话。

## 入口

桌面客户端（`dragon.client` 桥接可用）下：

| 场景 | 入口 |
|---|---|
| 新文件夹窗口 | 文件夹右键 → 「在新窗口打开」；空白处右键 / 右上角「更多」→ 「在新窗口打开当前目录」 |
| 新对话窗口（指定对话） | 对话列表项悬停 → 窗口图标「在新窗口打开」 |
| 新对话窗口（空白新对话） | 对话列表顶部「新对话」旁的窗口图标「在新窗口新建对话」 |

浏览器 / Android 端不显示这些入口。

## URL 约定

所有子窗口都加载 `dragon://ui/?...`，通过查询参数区分类型：

- 文件夹窗口：`?child=1&winKind=folder&openPath=<路径>&view=list|grid|photos`
  - 页面启动前（`src/bootstrapChildWindow.ts`）把 `openPath` 转为 hash 路由 `#/a/b` 并移除 `openPath`，之后与主窗口路由完全一致。
- 对话窗口：`?chatWindow=1&conv=<会话 id>` 或 `?chatWindow=1&new=1`
  - `src/ChatWindowApp.tsx` 直接渲染独立 `ChatApp`；`ChatApp` 启动时优先使用 `conv` 会话，`new=1` 时保持空白，首条消息发送时才创建会话。

## 主进程变化（apiVersion 3）

- `aux-window.js`
  - 允许主窗口和已打开的应用子窗口创建 / 列表 / 聚焦 / 更新 / 关闭子窗口（旧版只允许主窗口）。
  - 新增 `rememberBounds: true`：按窗口 id 在 `%APPDATA%\DragonClient\aux-window-state\<id>.json` 保存位置/尺寸/最大化，多显示器下用 `window-state.normalizeBounds` 夹回可见区域；无历史位置时在发起窗口所在显示器居中并以级联偏移错开。
  - 子窗口内发生的外部链接走系统浏览器；云盘文件链接转 `downloadURL`，不会顶掉页面。
  - 子窗口最大化/还原时通过 `dragon-client:window-state` 同步自绘标题栏图标。
- `main.js`
  - `dragon-client:window:*` 窗口按钮 IPC 和本机拖拽改为支持主窗口 + 辅助子窗口。
  - `will-download` 不再把子窗口当成弹窗下载后关闭，下载进度按发起窗口分别推送/查询。
  - 通知点击优先唤起发出通知的窗口。
  - `local-fs.js` 授权任意应用窗口调用本机目录能力；远程流式预览请求广播到所有应用窗口，谁先响应就用谁的结果。
- `preload.js`：`apiVersion` 提升到 3。旧版客户端（apiVersion 2）上 UI 自动降级：子窗口使用系统原生边框和标题栏按钮，无法从子窗口再开窗口时会提示更新客户端。

## 跨窗口同步

通过同源 `BroadcastChannel('dragon-window-sync')`（`src/utils/windowBus.ts`）：

- `clipboard`：站内剪贴板（模式/条目/来源目录）同步 + `localStorage` 持久化，跨窗口复制粘贴对拷。
- `fs-changed`：任一窗口刷新/写操作后，通知其它窗口失效当前目录缓存并重新拉取。
- `ui`：主题、语言、打开方式、隐藏文件显示同步。
- `auth`：登录/退出登录后，其它窗口从共享 localStorage 重新同步会话；退出时回到登录页。

## 构建与发布

- 前端热更新：`cd frontend && npm run publish:ui`（或 `npm run deploy`）。旧版客户端可用除「子窗口无边框 / 子窗口再开窗 / 本机目录 / 位置记忆」外的全部多窗口能力。
- 客户端本体：修改 `dragon-client/package.json` 版本后打包 `DragonClient-<版本>-win-x64.zip` 并写入 `release/client-release.json`。
