# DragonClient

DragonServer 8900 文件管理器的 Windows 桌面客户端（Electron）。

## 运行

```bat
npm install
npm start
```

默认打开 `https://dragon101788.top:8900/`。服务器地址可以在客户端里设置：

- 文件管理器「更多」→「设置」→「服务器连接设置」（统一设置抽屉）
- 支持 `http://` 和 `https://`；当前服务 8900 是 HTTPS，8800 是 HTTP
- 客户端跳过 HTTPS 证书校验（自签名、IP、域名不匹配均可用）；请只连接你信任的服务器
- 本机 HTTP 调试可填 `http://127.0.0.1:8800/`
- 保存后立即重载；设置写入 `%APPDATA%\DragonClient\settings.json`
- 连接失败时会显示错误页，可直接打开设置或重试
- 登录页没有 header 时，按 `Alt` 显示隐藏菜单 →「文件 → 设置…」

## 开机启动与全局快捷键

- 入口：桌面端「设置 → 桌面客户端」，或托盘/菜单「设置…」原生弹窗。
- **开机启动**：默认开启；打包后的客户端在登录 Windows 后自动启动（写入当前用户
  登录启动项，无需管理员权限）。关闭开关会移除启动项。开发运行或通过
  `DRAGON_CLIENT_USER_DATA` 指定临时数据目录时不会改动系统启动项。
- **全局快捷键**：默认 `Ctrl+Alt+E`，可点击输入框后直接按下新的组合键修改，
  支持 Ctrl / Alt / Shift + 字母、数字、F1-F24、方向键等；也可关闭或恢复默认。
  在任意窗口按下快捷键会快速显示并聚焦 DragonClient 主窗口（窗口隐藏到托盘时
  同样有效）；窗口已在最前面时再按一次会关闭到系统托盘。若组合键被其他程序占用
  会提示更换，不会保存失败项。
- 两项偏好与服务器地址一起保存在 `%APPDATA%\DragonClient\settings.json`。

开发时也可以用环境变量临时覆盖：

```bat
set DRAGON_CLIENT_URL=http://127.0.0.1:8800/
npm start
```

## 打包

```bat
打包客户端.bat
```

产物输出到 `D:\DragonServer\DragonClient\DragonClient.exe`，发布包
`DragonClient-<版本号>-win-x64.zip` 复制到 `D:\DragonServer\release\`，
并写入 `release/client-release.json` 的桌面端版本/SHA256 元数据；
旧的发布包会自动归档到 `release/history/`，`release/` 根目录只保留最新版本。
构建目录 `dist/`、依赖 `node_modules/` 和运行时目录 `DragonClient/` 都不入库。

## 热更新与主程序边界

前端界面（`dragon-client/ui`，经 `/client_ui` 下发）可以在不重装客户端的情况下热更新；
涉及主进程窗口/系统能力/新桥接 API 的改动才需要发布新的客户端 zip。

为减少发版次数，`preload.js` 已预置一批通用能力（`dragonDesktop.apiVersion = 2`），
前端新功能直接调用即可，前端需用可选链 `bridge?.method` 兼容旧客户端：

- **通用辅助窗口（浮窗/小窗）**：`openAuxWindow / updateAuxWindow / closeAuxWindow /
  focusAuxWindow / listAuxWindows`，子窗口调用 `getAuxWindowInfo()` 读取载荷并监听
  `onAuxWindowData`，主窗口监听 `onAuxWindowClosed`；高频状态同步直接使用同源
  `BroadcastChannel`。新增小窗功能（音乐小窗、图片/文档浮窗、聊天小窗等）只需前端热更新
  新增 `?xxx=1` 页面路由，无需改 `main.js`。窗口只加载 `dragon://ui/`，始终置顶窗口会在
  主窗口聚焦/最大化/全屏时自动重新置顶。
- **窗口与系统集成**：`setMainWindowAlwaysOnTop`、`openExternal`、`showItemInFolder`、
  `openPath`、`notify`（系统通知，点击唤起主窗口）、`showOpenDialog / showSaveDialog`。
- 现有的 `videoPip` 系列接口保持兼容；后续同类功能优先使用通用辅助窗口。

## 检查更新

文件管理器右上角「更多 → 检查更新」会同时检查：

- **客户端本体**：对比服务器 `release/` 中最新 `DragonClient-<版本>-win-x64.zip`；
  较旧时下载到 `%APPDATA%\DragonClient\updates\` 并校验 SHA256/zip 内容。
- **前端界面**：对比 `/client_ui/version.json`，有新版立即安装并刷新页面。

桌面端不在运行中覆盖自身；已下载的更新会在**退出客户端时**由
`%APPDATA%\DragonClient\updater\apply-update.ps1` 助手脚本等待进程退出后解压、
备份并替换当前安装目录（失败自动回滚），下次启动即为新版本。通知中的
「立即重启更新」会退出、替换并自动重启。日志：`%APPDATA%\DragonClient\updater\update.log`。

详见 `../docs/client-update.md`。更新模块测试：`npm run client-updater-smoke`。

## 托盘与标题栏

- 主窗口使用无边框窗口：系统标题栏已去掉，右上角改为页面内的最小化 / 最大化↔还原 / 关闭按钮，与 36px 路径栏同一行。登录页和连接错误页也带这套按钮和拖拽区。
- 拖动路径栏空白处（或登录页背景）可以移动窗口；设置弹窗仍保留系统原生标题栏。
- 点关闭按钮不会退出，而是隐藏到系统托盘；下载、播放、文件推送等后台任务继续运行。
- 托盘图标左键单击或双击恢复窗口；右键菜单提供「打开 DragonClient」「设置…」「退出 DragonClient」。
- 首次隐藏时会弹一次气泡提示；之后想彻底退出请用托盘菜单或「文件 → 退出 DragonClient」。
- 窗口位置、大小、最大化状态保存在 `%APPDATA%\DragonClient\window-state.json`，重启后恢复；坐标越界（显示器被移除等）会自动夹回可见工作区。
- 再次双击 `DragonClient.exe` 不会启动第二个实例，只把已有窗口唤到前台。
- 自绘标题栏不提供 Windows 11 悬浮最大化按钮的 Snap Layouts；可使用最大化按钮或系统快捷键。

## 系统剪贴板

- `Ctrl+C`：主进程把选中的 WebDAV 文件/文件夹下载到
  `%TEMP%\DragonClientClipboard\<时间戳>\`，再通过 Electron 45 的
  `text/uri-list` / CF_HDROP 写入系统剪贴板，可直接粘贴到资源管理器。
- `Ctrl+V`：主进程读取系统剪贴板中的本机文件/文件夹，通过 WebDAV
  上传到当前目录；同名自动改名。
- 站内复制/剪切/粘贴仍由前端执行（服务端 COPY/MOVE），速度更快。

详见 `../docs/file-clipboard.md`。

## 打开方式

- 桌面端右键文件 →「打开方式」：客户端预览、系统默认应用、注册表里已注册的
  Win32 应用（如 PotPlayer），或弹 Windows 原生「其他应用…」对话框。
- 选择某个应用后按扩展名记住，双击同类型文件直接交给该应用；
  右键 →「忘记此类型的打开方式」恢复客户端预览。
- 视频/音频交给外部播放器时，主进程在 `127.0.0.1` 起一个带随机 secret 的流式
  代理，播放器拿到本地 URL，支持 Range/拖动进度，不会把服务器 token 暴露给播放器。
- 其它文件先下载到 `%APPDATA%\DragonClient\open-cache\`（启动时清理 7 天前的文件）
  再交给系统应用；「正在准备文件」阶段可以点「取消」，会中止下载并清理临时文件。
- 客户端预览不了的扩展名，双击默认交给系统默认应用打开（不再停在“暂不支持预览”）。

## 拖拽

- 网格视图里把文件/文件夹拖到另一个文件夹，或拖到左侧目录树的任意目录：
  默认移动；按住 `Ctrl` 拖拽复制。目标会放大/高亮并显示「移动到这里 /
  复制到这里」，同名文件自动加序号。
- 网格多选统一使用框选、`Ctrl/⌘` 点选、`Shift` 范围点击和右键，不再显示旧的「多选」按钮与复选框。右键选中项弹出批量菜单（复制、剪切、移动到…、复制到…、压缩、删除），作用于整个选区；右键未选中项改为只选它。
- 个人设置 →「界面」→「文件打开方式」可切换单击/双击打开；默认自动（桌面客户端双击、网页单击），网格和列表都生效。
- 从系统拖入文件时，拖到文件夹卡片会直接上传到该文件夹；拖到空白处上传到当前目录。
- 桌面客户端里把云盘文件拖出到资源管理器/桌面：主进程先把文件下载到
  `%APPDATA%\DragonClient\drag-cache\`，再发起 Windows 原生拖拽。
  - 首次拖出需要等待下载，进度框可取消；下载完成后直接拖走。
  - 如果文件还没准备好就松手，会提示「文件已准备好，可重新拖出」，再次拖动即可秒拖。
  - 把拖出的文件再拖回应用内的文件夹，会按原云盘条目执行站内移动/复制，不会重复上传。
- 文件夹暂不支持拖出到系统（会走应用内拖拽）。

## 测试

```bat
node scripts/clipboard-bridge-smoke.mjs
node scripts/settings-smoke.mjs
npm run open-with-cancel-smoke
npm run drag-out-smoke
npm run window-state-smoke
```

需要本机 8800 已启动，并使用测试账号 `guest/guest`。设置界面和系统剪贴板的
Electron 端到端测试在 `../frontend/scripts/`：

```bat
cd ..\frontend
node scripts/client-settings-smoke.mjs
node scripts/client-e2e-smoke.mjs
node scripts/client-drag-bridge-smoke.mjs
node scripts/client-window-chrome-smoke.mjs
```

`client-drag-bridge-smoke` 通过 CDP 启动打包后的客户端，检查 preload 是否暴露
`dragOut / startDragOut / resolveDragOut / pathsForFiles`。真实拖出需要鼠标拖到
资源管理器，无法在无头环境模拟。

`client-window-chrome-smoke` 启动打包后的客户端，验证自绘窗口按钮、最大化/还原、
关闭到托盘，以及最大化状态跨重启恢复；拖动窗口/四边缩放需要手动验收。

## 多窗口（文件夹 / AI 对话子窗口）

- 文件夹右键 →「在新窗口打开」；空白处右键 / 「更多」→「在新窗口打开当前目录」。
- 对话列表项悬停 → 窗口图标「在新窗口打开」；「新对话」旁窗口图标「在新窗口新建对话」。
- 每个子窗口独立导航；站内剪贴板、主题/语言、登录态通过同源 `BroadcastChannel` 跨窗口同步，
  写操作后其它窗口自动刷新当前目录。
- 子窗口按槽位（`folder-1..9` / `chat-1..9`）记忆位置/尺寸/最大化，多屏拖到副屏后下次回到原屏幕。
- 需要客户端 `apiVersion >= 3` 才能使用无边框子窗口、子窗口再开窗、本机目录访问；旧客户端自动降级为系统原生边框。
- 详见 `../docs/multi-window.md`。
