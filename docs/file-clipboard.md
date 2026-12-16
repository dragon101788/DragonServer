# 文件管理器剪贴板

## 平台行为

| 能力 | Chrome/普通浏览器 | DragonClient（8900 桌面客户端） | 移动端 |
|---|---|---|---|
| 站内复制/剪切/粘贴 | ✅ Ctrl+C / Ctrl+X / Ctrl+V | ✅ 快捷键 | ✅ 菜单按钮 |
| 从系统剪贴板粘贴文件/文件夹 | ❌ | ✅ 通过 WebDAV 上传 | ❌ |
| 复制到系统剪贴板供资源管理器粘贴 | ❌ | ✅ 先下载到本机临时目录 | ❌ |

普通网页无法把真实文件写入 Windows 系统剪贴板，因此 Chrome 里
「网页 Ctrl+C → 资源管理器 Ctrl+V」不可实现；需要系统级剪贴板时使用
`DragonClient.exe`。

## 站内剪贴板

- 选中一个或多个文件/文件夹后：
  - `Ctrl+C` 复制，`Ctrl+X` 剪切，进入目标目录后 `Ctrl+V` 粘贴。
  - 移动端和鼠标操作：右键菜单的「复制」「剪切」，空白处右键/顶部「更多」里的「粘贴」，以及底部选中工具栏。
- 粘贴时同名自动改名：`name (1).ext`，不会覆盖已有文件。
- 剪切后粘贴是服务端 MOVE，速度快；复制是服务端 COPY。
- 文件夹不能被粘贴到它自身或子目录；同目录剪切不会产生操作。
- 切换账号会清空站内剪贴板。
- 站内剪贴板不跨标签页共享，刷新页面后清空。

## DragonClient 系统级复制粘贴

### 构建与运行

```bat
cd dragon-client
npm install
npm run dist
```

或直接运行 `dragon-client\打包客户端.bat`，产物会同步到：

```
D:\DragonServer\DragonClient\DragonClient.exe
```

默认打开 `https://dragon101788.top:8900/`。开发/本机调试可以覆盖地址：

```bat
set DRAGON_CLIENT_URL=http://127.0.0.1:8800/
DragonClient.exe
```

### 复制出去（网页 → 资源管理器）

1. 在文件管理器里选中文件/文件夹，按 `Ctrl+C`（或右键「复制」）。
   `Ctrl+X` 只做站内剪切（服务端 MOVE），不会触发系统剪贴板下载。
2. 主进程通过 WebDAV 并发扫描并把选中项下载到：
   `%TEMP%\DragonClientClipboard\<时间戳>-<随机数>\`
3. 主进程用 Electron 45 的 `ClipboardItem` + `text/uri-list` 写入 Windows
   `CF_HDROP`，资源管理器里 `Ctrl+V` 得到真实文件/文件夹。
4. 下一次复制会删除上一批临时文件；24 小时前的临时目录在客户端启动时清理。

扫描/下载按 4 路并发；完整下载过的文件会复用
`%TEMP%\DragonClientClipboard\cache\` 中的缓存（按 WebDAV 路径 + 大小 + 修改时间
校验，硬链接到本次临时目录），再次复制相同文件无需重复下载。缓存保留 7 天，
超过 2GB 时按最近使用时间淘汰。

大文件夹首次复制仍需要完整下载到本机，耗时和磁盘占用取决于文件大小。

### 粘贴进来（资源管理器 → 网页）

1. 在资源管理器里复制文件/文件夹。
2. 在 DragonClient 的文件管理器里按 `Ctrl+V`。
3. 主进程读取系统剪贴板中的 `text/uri-list`，通过 WebDAV 上传到当前目录：
   - 文件用 PUT，文件夹递归 MKCOL + PUT；
   - 同名自动改名；
   - 跳过符号链接/junction；
   - 服务端仍会做权限、只读和配额校验。

### 自己写入的剪贴板

客户端会记录上一次复制出去的本机路径集合。如果系统剪贴板内容与它相同，
按 `Ctrl+V` 会走站内复制（服务端 COPY），而不是把临时文件重新上传。

### 安全边界

- 客户端只加载主站（默认 `https://dragon101788.top:8900`，可用
  `DRAGON_CLIENT_URL` 覆盖）；preload 只在允许的 origin 上提供剪贴板桥。
- 主进程只接受「WebDAV 路径 + token + 允许的服务器 origin」，
  不暴露任意本机文件读写接口。
- 上传/下载都使用当前登录用户的 token，服务端继续按用户目录映射、
  只读标记、limits 和配额执行。
- 系统剪贴板里的纯文本不会被当作文件处理。

## 客户端服务器设置

Chrome 直接使用当前网页地址，不需要设置。桌面端和移动端可以单独配置服务器地址/端口：

### DragonClient（桌面）

- 入口：文件管理器右上角「更多」→「客户端设置」，复用网页 header 菜单。
- 支持 `http://` 和 `https://`，默认 `https://dragon101788.top:8900/`。
- 当前 8900 是 HTTPS、8800 是 HTTP；本机 HTTP 调试用 `http://127.0.0.1:8800/`。
- 客户端跳过 HTTPS 证书校验，支持自签名、IP 和域名不匹配（请只连接你信任的服务器）。
- 保存后立即重载主窗口；设置写入 `%APPDATA%\DragonClient\settings.json`。
- 连接失败时主窗口显示错误页，可直接「打开服务器设置」或「重试」；登录页没有 header 时按 `Alt` 显示隐藏菜单 →「文件 → 设置…」。

### DragonClient 开机启动与全局快捷键

- 入口：桌面端统一设置抽屉的「桌面客户端」分栏（服务器连接设置旁边），或托盘/菜单「设置…」原生弹窗。
- 开机启动默认开启（打包后的客户端）；登录 Windows 后自动启动 DragonClient，可随时关闭。
- 全局快捷键默认 `Ctrl+Alt+E`，可点击输入框后按下新组合键修改，也可关闭或恢复默认；
  在任意窗口按下快捷键会快速显示并聚焦主窗口；主窗口已在最前面时再按一次会关闭到系统托盘。
  快捷键被占用时会提示更换。

### 拷贝 / 粘贴 / 复制 / 移动的进度与取消

- 拷贝到系统剪贴板（`正在准备系统剪贴板…`）与系统剪贴板粘贴（`正在处理系统剪贴板…`）显示进度弹窗、当前文件名、百分比和取消按钮；取消拷贝会保留原系统剪贴板并清理临时目录，取消粘贴会中止上传并删除当前半截目标。
- 站内复制/移动（`正在复制/移动 N 项…`）、拖拽/目录树复制移动、压缩/解压同样使用进度弹窗与取消按钮；取消会停止等待并停止后续项目，已完成的项目保留。
- 详细测试用例与自动化执行记录见 `docs/desktop-transfer-progress-test-cases.md`。

### 移动端（Android）

- 打开方式一：应用内「更多」菜单 →「客户端设置」。
- 打开方式二：长按桌面上的「Dragon 云盘」图标 →「服务器设置」。
- 默认 `https://dragon101788.top:8900/files/`；支持 `http://` 和 `https://`，端口可改。
- 当前 8900 是 HTTPS、8800 是 HTTP；客户端同样跳过 HTTPS 证书校验，支持自签名、IP 和域名不匹配。
- 保存后自动重开客户端；地址保存在应用本地 SharedPreferences。
- 修改 Android 原生代码后重新构建 APK：

```bat
cd frontend
node scripts/build-android.mjs
```

产物在项目根目录 `DragonFiles-debug.apk`，同时复制到
`release\DragonFiles-<版本号>-debug.apk`，重新安装到手机即可。

## 测试

```bat
cd frontend
node scripts/clipboard-smoke.mjs          :: 站内复制/剪切/粘贴
node scripts/client-e2e-smoke.mjs         :: DragonClient 系统剪贴板端到端
cd dragon-client
node scripts/clipboard-bridge-smoke.mjs   :: WebDAV 上传/下载/改名
```

`client-e2e-smoke.mjs` 默认使用 `launcher-ui` 里的 Electron 运行时启动
`dragon-client`，可通过 `DRAGON_ELECTRON` 指向
`DragonClient\DragonClient.exe` 测试打包产物。

## 已知边界

- Chrome 不能写系统文件剪贴板；移动端不接系统剪贴板。
- `Ctrl+X` 写到资源管理器时表现为复制：Electron 45 未暴露
  `Preferred DropEffect` 的剪切标记。
- 不弹覆盖确认，统一自动改名。
- 不实现跨标签页剪贴板共享。
