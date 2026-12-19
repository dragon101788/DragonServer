# 客户端更新（桌面 / Android）

菜单入口：8800/8900 文件管理器右上角「更多 → 检查更新」（仅桌面/Android 客户端显示）。

一次检查处理两类更新：

1. **客户端本体**：读取服务器 `/client_release/latest.json`（扫描项目根目录 `release/`）。
   - 桌面客户端：比较 `package.json` 版本；较旧则下载 `DragonClient-<版本>-win-x64.zip` 到本地缓存，校验大小/SHA256/zip 内容后等待安装。
   - Android 客户端：比较 `versionName` 与 `versionCode`；较旧则下载 `DragonFiles-<版本>-debug.apk` 到应用私有目录，校验后直接唤起系统 APK 安装界面（未授权「安装未知应用」会先跳授权页）。
2. **前端界面热更新**：比较 `/client_ui/version.json` 的 `builtAt`；有新版立即下载并激活，随后自动刷新页面生效。

客户端本体只在手动点击「检查更新」时下载；启动时仍只静默检查前端界面热更新。
桌面端下载完成通知提供「打开下载目录」「打开现有目录」（当前 DragonClient 安装目录）和红色「退出程序」按钮，方便手动解压覆盖当前客户端。

## 服务器接口

由 `src/client_release.py` 提供（注册在 `src/WebServer.py`，与 `/client_ui` 一样无需登录）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/client_release/latest.json` | 返回 `android` / `desktop` 最新版本信息（`version`、`versionCode`、`file`、`url`、`size`、`sha256`、`builtAt`），无缓存 |
| GET | `/client_release/{filename}` | 仅允许下载符合 `DragonFiles-<semver>-debug.apk` 或 `DragonClient-<semver>-win-x64.zip` 且存在于 `release/` 根目录的文件 |

版本从 `release/` 文件名解析并取数字分段最高者；构建脚本生成的 `release/client-release.json` 会补充 `versionCode`、`sha256` 与 `builtAt`（文件大小不一致时忽略元数据中的摘要）。手动把新命名的发布包放进 `release/` 也能被识别，但 Android 的 `versionCode` 只有构建脚本产出元数据时才准确。

部署后新增了后端路由，需要重启 8800/8900 服务生效。

## 桌面客户端（DragonClient）

实现位于 `dragon-client/client-updater.js`：

- **下载阶段**：安装目录必须可写且磁盘空间足够；流式下载到 `%APPDATA%/DragonClient/updates/`，校验大小、SHA256 与 zip 内 `DragonClient.exe` / `resources/app.asar` 后写入 `pending.json`。不会在运行中覆盖当前目录（Windows 会锁定 exe/DLL/app.asar）。
- **安装阶段**：应用退出时（包括托盘「退出」）若存在待安装包，启动 `%APPDATA%/DragonClient/updater/apply-update.ps1` 独立助手脚本（工作目录在安装目录之外）：
  1. 等待旧进程退出；
  2. 解压到安装目录同级的临时目录并校验文件完整；
  3. 把当前目录改名为 `<目录>.old-<时间戳>` 备份，再把临时目录改名为原安装目录；失败自动回滚；
  4. 普通退出只完成替换，不自动启动；通知中的「立即重启更新」会额外在替换后重新启动；
  5. 日志写入 `%APPDATA%/DragonClient/updater/update.log`。
- 下次启动时客户端 `prepare()` 会清理残留的 `.old-*` / `.update-*` 目录，并根据版本号清理已安装的待更新记录。
- 说明：更新包需覆盖整个安装目录（即 release zip 的内容）；若把额外文件放在安装目录内，更新后会被替换掉。

开发模式（`npm start`）未打包时不执行客户端自更新，只检查界面热更新。

## Android 客户端

实现位于 `frontend/android/app/src/main/java/top/dragon101788/files/ClientUpdater.java` 与 `MainActivity.SettingsBridge.checkUpdates`：

- 下载到 `filesDir/updates/`，校验大小、SHA256 与 APK 的 `PK` 头；同版本文件可复用。
- 已授权「安装未知应用」时直接通过 `FileProvider` 拉起系统安装器；未授权则保留 APK 并跳转授权设置页，授权后再次点击「检查更新」即可安装。
- 新 APK 必须使用与已安装版本相同的签名密钥，且 `versionCode` 需递增（当前 `build.gradle` 中版本由手工维护；构建脚本会在 `versionCode` 未递增时给出警告）。

## 更新说明（Release Notes）

- 根目录 `CHANGELOG.md` 按「平台 + 版本」记录每次发布更新要点，供 `release/client-release.json` 与 `/client_release/latest.json` 的 `notes` 字段引用。
- 打包脚本发布时自动维护（`scripts/release-notes.mjs`）：
  1. 若 `CHANGELOG.md` 已有该平台 + 版本条目，优先使用；
  2. 否则读取环境变量 `DRAGON_RELEASE_NOTES`（多行文本，每行一条）；
  3. 否则自动提取上次发布之后的 git 提交标题（按平台相关目录过滤）；
  4. 自动把结果写入 `CHANGELOG.md`，并同步进 `release/client-release.json` 的 `notes`。
- 客户端「检查更新」会展示新版本更新内容：桌面端与 Android 由原生层透传 `notes`，旧版客户端由前端从 `/client_release/latest.json` 补拉；Android 热更新 `version.json` 也带 `notes`。
- 桌面端构建脚本 `scripts/write-release-meta.mjs`、Android 构建脚本 `frontend/scripts/build-android.mjs`、前端热更新脚本 `frontend/scripts/build-client-ui.mjs` 都会执行上述记录逻辑。

## 发布通知（热更新 / 大更新自动推送）

- 发布脚本在产物写入后调用 `scripts/release-notify.mjs`，请求 8805 的 `POST /api/client_update/notify`（SuperAdmin 鉴权），向每个账号专属的「客户端更新」系统会话写入通知并实时推送 `msg_event`：
  - 前端热更新（`update_kind=ui`）：客户端收到后自动执行界面热更新并刷新，无需用户操作；
  - 客户端大更新（`update_kind=desktop/android`）：客户端弹出更新确认框，展示版本与更新内容，由用户选择「立即更新」或「稍后」。
- 客户端在后台时大更新通过系统通知提醒（点击回到应用）；离线期间收到的更新通知会在下次启动或 WebSocket 重连时补处理。
- 更新通知处理后会标记已读，不在消息列表残留未读；通知发送失败只警告，不影响发布产物。
- 涉及脚本：`frontend/scripts/build-client-ui.mjs`（ui）、`frontend/scripts/build-android.mjs`（android）、`dragon-client/scripts/write-release-meta.mjs`（desktop）。

## 构建与发布

1. Android：修改 `frontend/android/app/build.gradle` 的 `versionName` / `versionCode` 后执行：

   ```bash
   cd frontend
   npm run android:apk
   ```

   自动复制 `release/DragonFiles-<versionName>-debug.apk` 并合并写入 `release/client-release.json` 的 `android` 字段；旧的 APK 自动归档到 `release/history/`。

2. 桌面：修改 `dragon-client/package.json` 的 `version` 后运行 `dragon-client/打包客户端.bat`，自动复制 zip 到 `release/` 并调用 `scripts/write-release-meta.mjs` 写入 `desktop` 元数据；旧的桌面端 zip 自动归档到 `release/history/`。

`release/` 根目录始终只保留每个平台最新版本的安装包和 `client-release.json`，由 `scripts/release-layout.mjs` 在执行发布时自动整理。

3. 前端界面热更新：`cd frontend && npm run publish:ui`（`npm run deploy` 也会执行），生成 `src/client_ui/version.json` 与 zip，并同步桌面/Android 内置基线。注意 `publish:ui` 使用 `base=/` 构建，不能把它的 `dist` 复制到 `src/webapp`（Web 版需要 `base=/files/`）；同时更新 Web 版请用 `npm run publish:all`（或先 `npm run build && node scripts/copy-dist.mjs` 再 `npm run publish:ui`）。

## 测试

```bash
cd dragon-client && npm run client-updater-smoke   # 版本比较、下载校验、坏包拒绝、助手脚本替换/失败保护
cd frontend && npm run update-check-smoke          # 菜单“检查更新”与桌面/Android 桥接流程
cd frontend && npm run client-settings-smoke       # 打包客户端设置回归
```

## 已知限制与建议

- 桌面端依赖安装目录可写；如果放在 `Program Files` 等受保护目录，助手脚本会失败并在日志中记录，旧目录保持不变。后续可改用 electron-updater + NSIS 或“引导器 + 版本目录”方案彻底避免整目录替换。
- Android 以后如改用 release 签名密钥，已安装的 debug 版无法直接覆盖升级，需要手动卸载重装一次。
- 发布接口不校验登录，只暴露白名单发布文件；下载通过服务器提供的 SHA256 校验完整性，但传输层仍按客户端现有策略允许自签名证书。
