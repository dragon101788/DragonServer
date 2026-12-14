# Dragon 云盘前端

新版文件管理器前端，React + TypeScript + Vite + Ant Design。

## 开发

```bash
npm install
npm run dev
```

打开 `http://127.0.0.1:5173/files/`；生产环境四个视图入口是 `/list/`、`/file/`、`/albums/`、`/chat/`。旧独立聊天页 `chat.html` 仍可用于 iframe 嵌入；用户管理在 SuperAdmin 的「更多 → 服务器设置」抽屉里。

开发服务器默认把 `/api`、`/WEBDAV` 代理到 `http://127.0.0.1:8800`，可用环境变量覆盖：

```bash
VITE_PROXY_TARGET=http://127.0.0.1:8804 npm run dev
```

## 构建与部署

```bash
npm run deploy
```

`npm run build` 生成两个入口：`dist/index.html`（统一主应用）和 `dist/chat.html`（独立聊天/嵌入页）。`npm run deploy` 会把 `dist/` 复制到 `../src/webapp/`，并把 `chat.html` 放到 `../src/webapp/chat/index.html`。

- `/files/`、`/list/`、`/file/`、`/albums/`、`/chat/`：`src/WebServer.py` 都挂载 `src/webapp/index.html`；视图由 URL 和 `dragon-view-switch` 决定，切换不刷新
- `/files/chat.html`：独立聊天页，保留给 iframe 嵌入；`/chat/?embed=1` 现在是统一主应用的嵌入模式
- 服务器设置：SuperAdmin 在右上角「更多」菜单打开，内含用户管理与阿里云/证书配置；独立 `/userManager/` 路由已下线
- 个人设置入口在文件管理器右上角“更多”菜单和网格侧栏底部齿轮
- 8804 不再挂载 `/WEBDAV` 或 `/files`；它只做监管，旧启动器界面通过代理访问 8800 的 AI 接口

构建已做代码分包：

- `vendor-react`、`vendor-antd`、`vendor-tanstack` 等独立缓存
- `FilesView` 路由懒加载
- 预览、分享、移动弹窗按需加载

AI 对话现在是主应用的一个视图，与文件浏览器共享 header、主题、鉴权、Ant Design 和 HTTP 封装；当前目录会作为对话工作目录，例如 `/chat/#/游戏%26电影`。独立聊天页仍保留在 `/files/chat.html`，`postMessage` 支持 `dragon-chat:context` 与 `dragon-chat:send`。

## UI 冒烟测试

```bash
npm run smoke
npm run virtual-smoke
npm run layout-smoke
npm run drag-drop-smoke
npm run desktop-ux-smoke
npm run client-drag-bridge-smoke
npm run client-window-chrome-smoke
npm run chat-smoke
npm run chat-rewind-smoke
npm run chat-cancel-smoke
npm run chat-resolved-cards-smoke
npm run archive-smoke
npm run client-openwith-smoke
npm run server-settings-smoke
npm run update-check-smoke
```

`chat-smoke` 会用本机 Chrome 登录 `dragon`，新建对话、发送一条真实消息、验证流式回复和嵌入模式，最后自动删除测试对话。需要本机 8800 的 AI 运行时可用。

`chat-rewind-smoke` 用真实模型写文件并验证多轮回退、首轮回退、停止后回退、fork 续聊和各类非法目标。`chat-cancel-smoke` 覆盖发送后立刻停止、流式途中停止、刷新后停止、等待审批时停止、停止后继续对话，以及运行中/停止后/空会话的删除边界。

`chat-resolved-cards-smoke` 用 mock WebSocket/历史数据验证已经处理的提问和计划卡片不会消失：历史里只读回显用户答案和计划正文，实时回答后 pending 卡片原地转成只读卡片。

`archive-smoke` 创建临时 zip/7z，验证单击压缩包后的内容列表、过滤、包内文本/图片预览、单文件下载、从预览解压、列表失败时的下载降级提示，以及加密 7z 的密码流程。

`client-openwith-smoke` 用 stub 模拟桌面客户端桥，验证无法预览的扩展名默认走系统默认应用，以及「正在准备文件」进度框可以取消。

`server-settings-smoke` 用本机 Chrome 验证 SuperAdmin 的「服务器设置」抽屉：用户列表/WebDAV/安全、阿里云与证书、移动端列表→详情→返回，以及普通用户 403。

`virtual-smoke` 会创建 300 个测试文件，验证列表/网格只渲染可视区域，然后自动清理。

`layout-smoke` 自建临时目录，覆盖三视图切换与 URL 同步、目录树、移动端独立列表/网格、长按菜单、多选、照片墙调节面板和 iframe 嵌入模式，结束后自动清理。

`drag-drop-smoke` 在网格视图里验证空白处框选 / Ctrl 追加 / 单击清除、把文件拖到文件夹（移动）、Ctrl 拖拽（复制）、拖到左侧目录树，以及把系统文件拖到文件夹卡片或目录树（上传），会校验高亮文案与最终文件位置。

`desktop-ux-smoke` 验证桌面端交互：框选后右键批量删除作用于整个选区、右键未选中项、批量「移动到…」、Shift+点击范围选择、方向键/Enter/F5/Alt+↑，以及个人设置「双击打开」在网格/列表的行为和持久化。

`client-window-chrome-smoke` 通过 CDP 启动打包后的客户端，验证登录页自绘窗口按钮、最大化/还原、关闭到托盘，以及最大化状态跨重启恢复。

`client-drag-bridge-smoke` 验证客户端 preload 暴露拖出/拖入桥；真实拖出需要手动拖到资源管理器。

默认使用本机 Chrome（`C:\Program Files\Google\Chrome\Application\chrome.exe`），针对 `http://127.0.0.1:8800` 的 guest 账号执行：

- 新建文件夹、删除
- 上传小文件、9MB 分块上传
- 重命名、移动、复制

可用环境变量覆盖：

```bash
APP_BASE=http://127.0.0.1:8804 TEST_USER=guest TEST_PASS=guest CHROME_PATH="C:\path\to\chrome.exe" npm run smoke
```

## 主题

首次访问跟随系统深浅色；桌面端在路径条“更多”菜单或网格侧栏底部切换，选择保存在 localStorage（按 8800/8804 各自来源保存）。

## Android APK

首版 Capacitor 直接加载远端文件管理器，同源访问，不需要额外 CORS。

前置环境（本机已安装）：

- JDK 21：`C:\Program Files\Eclipse Adoptium\jdk-21.0.13.10002-hotspot`
- Android SDK：`D:\Android\Sdk`（platform-tools、platforms;android-36、build-tools;36.0.0）

构建：

```bash
npm run android:apk
```

产物：项目根目录 `DragonFiles-debug.apk`，同时复制一份到
`D:\DragonServer\release\DragonFiles-<版本号>-debug.apk`（版本号取自
`android/app/build.gradle` 的 `versionName`），并写入/合并
`release/client-release.json` 的 Android 版本元数据，供服务器
`/client_release/latest.json` 与客户端「检查更新」读取。

客户端更新（桌面 zip / Android APK / 前端界面热更新）说明见
`../docs/client-update.md`。

服务器地址在 `capacitor.config.json` 的 `server.url`，默认：

```json
"url": "http://dragon101788.top:8800/files/"
```

如果要在局域网使用，改成电脑的局域网 IP，然后重新执行 `npm run android:apk`。当前使用 HTTP 明文（`usesCleartextTraffic` 已开启）；正式长期使用建议续期证书并改用 HTTPS。

把 APK 拷到手机安装，或连接设备后：

```bash
adb install -r DragonFiles-debug.apk
```

## 预览

- 图片使用 `yet-another-react-lightbox` 全屏查看器：左右切换、键盘方向键、Esc、双指/滚轮缩放、全屏、幻灯片、缩略图条
- 视频使用 `artplayer`：播放速度、字幕、快捷键、手势、画中画、全屏；默认不显示下载按钮
- 设置中新增“播放结束”：停止 / 自动下一个 / 单个循环；默认自动下一个，选择保存在 localStorage；开启随机播放时“自动下一个”会随机选一个，列表末尾且未开启随机时停止
- 视频顶部显示 `当前 / 总数`；上一个/下一个按钮在底部控制条，首尾自动变暗；快捷键 `PageUp/PageDown` 或 `Shift+←/→`
- 底部右侧有随机播放按钮；开启后上一个/下一个变为随机循环
- 鼠标滚轮在画面上调节音量，显示音量提示；设置面板内滚轮仍用于滚动设置
- 底部右侧有删除按钮，二次确认后先切换到下一个/上一个视频（或关闭播放器）释放文件占用，再删除；失败自动重试两次
- 所有端都去掉了“网页全屏”；桌面保留画中画和系统全屏；移动端去掉画中画和系统全屏，只保留删除、随机、设置、旋转
- 移动端旋转按钮用 CSS 自行旋转播放器实现横屏/竖屏播放，不依赖系统方向锁定，也不会进入全屏
- 桌面画中画时切换菜单/视频，画中画小窗跟随切换；关闭画中画窗口后直接退出播放器，不回到全屏界面
- 视频同目录下的 `.vtt` / `.srt` / `.ass` 会作为字幕自动加载，多个字幕可在设置中切换
- 文本、PDF、音频、HTML 使用全屏文档查看器
- HTML 仍然是沙箱 iframe

## 目录缩略图

- 目录也会请求后端文件夹缩略图（最多 4 张子媒体拼图）
- 使用 `folder=shallow` 只扫描当前目录，避免大目录/虚拟盘整盘遍历
- 没有可用子图的目录不再生成灰色占位图，直接返回 404，由前端渲染透明图标
- 空目录会写入负缓存标记（不生成图片），目录内容变化后自动失效，避免重复扫描

## 布局与视图

顶层只有一条 34px 路径条（移动端 48px），不再有固定 header、内容 padding 和面板边框，文件区贴边显示。

- **列表**：全宽虚拟列表，无侧栏；行高 44px，复选框 32px 且仅在悬停/选中时显示；文件夹使用文件夹轮廓遮罩缩略图，文件使用 30px 圆角缩略图；无缩略图的文件夹回退为透明背景的主题色图标。
- **网格**：桌面端保留 220px 懒加载目录树侧栏；卡片始终显示文件名，大小/类型悬停显示；文件夹缩略图占 90% 并带轮廓描边；缩略图加载失败时图标和卡片底色均透明，深色主题使用亮蓝图标。
- **照片墙**：无侧栏、无外边距，默认 `gap: 0`；右下角可调列宽（100–400px）和间距（0–8px）。文件夹和图片/视频一样请求缩略图（`folder=shallow`）；没有可用子图的文件夹由后端返回 404，前端直接渲染透明主题色图标，不显示占位图（列表/网格/照片墙一致）。
  - 照片较少时会自动减少列数、按原比例放大，尽量铺满首屏；内容不足一屏时垂直居中，并用首张照片的模糊放大版填充空白。
  - 单张照片按屏幕高度等比缩放并居中，两侧/上下由同一张照片的模糊背景填充。

视图状态写入 hash 查询参数：`#/照片/2026?view=grid`，取值为 `list | grid | photos`。URL 优先，其次 localStorage，默认列表。切换目录时会保留 `view` 参数。

`?embed=1` 为 iframe 嵌入模式：隐藏路径条、侧栏；鼠标移到顶部 8px 区域时浮出路径条，网格视图的目录树以覆盖层方式打开。

响应式断点 992px。移动端不复用桌面列表/网格，使用独立组件：52–58px 列表行、3 列方形网格（窄屏 2 列）、无侧栏、长按弹出操作菜单；照片墙复用并默认 2 列。照片墙会缓存图片宽高比到 localStorage，首次加载后再次进入布局更稳定。普通目录不再限制 500 条；只有搜索结果最多展示 500 条。

## 多选 / 拖拽

- 网格多选统一走框选、`Ctrl/⌘` 点选、`Shift` 范围点击和右键，不再提供旧的「多选」按钮和卡片复选框。
- 网格空白处按住鼠标左键拖拽可框选卡片（碰到即选中），按住 `Ctrl/⌘` 框选为追加；空白处单击清除选择。拖到窗口上下边缘会自动滚动。
- 右键选中项中的任意一项会保留整个选区并弹出批量菜单（复制、剪切、移动到…、复制到…、压缩、删除）；右键未选中项会改为只选它；`Ctrl/⌘ + 右键` 追加选区。浮动选择条和卡片右上角「更多」在多项选中时也走批量菜单。
- 桌面网格支持把文件/文件夹拖到文件夹卡片，或直接拖到左侧目录树里的任意文件夹：默认移动，按住 `Ctrl/⌘` 复制；目标会放大/高亮并显示「移动到这里 / 复制到这里」，同名自动加序号。
- 从系统拖入文件时，悬停文件夹卡片会显示「上传到这里」并上传到该文件夹；拖到空白处上传到当前目录。
- 桌面客户端还会把文件拖出到资源管理器/桌面（见 `dragon-client/README.md`）；拖回应用内文件夹时按原云盘条目移动，不会重复上传。
- 个人设置 →「界面」→「文件打开方式」可选：自动（桌面客户端双击、网页单击）、单击打开、双击打开；网格和列表都生效，设置保存在当前设备，手机端始终轻点打开。

## 键盘快捷键 / 右键菜单

- 方向键在网格/列表中移动选中项（网格按列移动），`Shift + 方向键` 从锚点扩展范围；`Home / End` 跳到当前行首/行尾
- `F2` 重命名
- `Delete` 删除选中项（多选时作用于全部选中项）
- `Ctrl + A` 全选
- `Ctrl + F` 聚焦搜索
- `F5` 刷新当前目录（不重载页面）
- `Alt + ↑` 返回上级目录
- `Alt + 1/2/3` 切换列表 / 网格 / 照片墙
- `Enter` 打开
- `Backspace` 返回上级
- `Esc` 取消选择 / 退出搜索 / 关闭右键菜单
- 列表行和网格卡片均支持右键菜单；`Shift + 点击` 选中连续区间

## 缩略图缓存

- 列表和网格统一请求 `?thumb=256`，复用服务端 `cache/thumb256` 的旧缓存
- URL 带 `v=<文件修改时间>`，文件变化自动换 URL
- 后端返回 `Cache-Control: private`、`ETag`、`Last-Modified`，并支持 `304 Not Modified`
- 浏览器本地缓存命中后重复加载不再产生网络传输

## 目录

```
src/
  api/           HTTP 封装、WebDAV 客户端、token
  chat/          AI 对话：会话、流式消息、工具/审批、嵌入模式
  components/    布局（路径条/目录树）、文件视图、上传队列、缩略图
  hooks/         移动端断点等
  shared/        文件管理器与 AI 对话共用的主题/Provider
  stores/        Zustand：登录态、视图与照片墙偏好、上传队列
  utils/         格式化、权限判断
  views/         登录页、文件页
  router.tsx     React Router（hash 模式）
```

## 约定

- 不依赖外部 CDN；依赖全部通过 npm 打包。
- WebDAV 仍使用同源 `/WEBDAV`，鉴权同时支持 Bearer 与 cookie。
- AI 接口使用同源 `/api/agent/*` 与 `/api/agent_ws`；8800 直接处理，8900 反向代理到 8800，8804 仅代理旧界面。
- 缩略图通过 `<img src="/WEBDAV/...?thumb=256">` 加载，依赖登录 cookie。
- 所有路径按段编码，避免整段编码把 `/` 变成 `%2F`。
