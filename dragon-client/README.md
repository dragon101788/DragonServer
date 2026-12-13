# DragonClient

DragonServer 8900 文件管理器的 Windows 桌面客户端（Electron）。

## 运行

```bat
npm install
npm start
```

默认打开 `https://dragon101788.top:8900/`。服务器地址可以在客户端里设置：

- 文件管理器「更多」→「客户端设置」（复用网页 header 菜单）
- 支持 `http://` 和 `https://`；当前服务 8900 是 HTTPS，8800 是 HTTP
- 客户端跳过 HTTPS 证书校验（自签名、IP、域名不匹配均可用）；请只连接你信任的服务器
- 本机 HTTP 调试可填 `http://127.0.0.1:8800/`
- 保存后立即重载；设置写入 `%APPDATA%\DragonClient\settings.json`
- 连接失败时会显示错误页，可直接打开服务器设置或重试
- 登录页没有 header 时，按 `Alt` 显示隐藏菜单 →「文件 → 服务器设置…」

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
`DragonClient-<版本号>-win-x64.zip` 复制到 `D:\DragonServer\release\`。
构建目录 `dist/`、依赖 `node_modules/` 和运行时目录 `DragonClient/` 都不入库。

## 系统剪贴板

- `Ctrl+C`：主进程把选中的 WebDAV 文件/文件夹下载到
  `%TEMP%\DragonClientClipboard\<时间戳>\`，再通过 Electron 45 的
  `text/uri-list` / CF_HDROP 写入系统剪贴板，可直接粘贴到资源管理器。
- `Ctrl+V`：主进程读取系统剪贴板中的本机文件/文件夹，通过 WebDAV
  上传到当前目录；同名自动改名。
- 站内复制/剪切/粘贴仍由前端执行（服务端 COPY/MOVE），速度更快。

详见 `../docs/file-clipboard.md`。

## 测试

```bat
node scripts/clipboard-bridge-smoke.mjs
node scripts/settings-smoke.mjs
```

需要本机 8800 已启动，并使用测试账号 `guest/guest`。设置界面和系统剪贴板的
Electron 端到端测试在 `../frontend/scripts/`：

```bat
cd ..\frontend
node scripts/client-settings-smoke.mjs
node scripts/client-e2e-smoke.mjs
```
