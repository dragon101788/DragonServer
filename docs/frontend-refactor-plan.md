# 文件管理器前端重构计划（React 版）

> 状态：React 版核心功能已完成
> 日期：2026-12-11
> 进度：Phase 0-4 已完成；照片墙、全屏图片 Lightbox、ArtPlayer 视频查看器（倍速/字幕/快捷键/手势/无下载/底部上一个下一个控制/随机播放/滚轮音量/确认删除/移动端无画中画与全屏/自控横竖屏/桌面画中画跟随切换与关闭退出/无网页全屏）、文档查看器和目录缩略图已上线；Phase 5 debug APK 已真机安装并加载。2026-12-12 完成高屏占比布局重构：移除全局 header/padding，三视图成为主框架，路径条 + URL `view` 参数 + `embed` 模式，网格懒加载目录树，文件夹轮廓缩略图，移动端独立列表/网格，照片墙可调列宽/间距、小图集自动放大铺满 + 模糊背景，无缩略图目录使用透明主题色图标；新增 `layout-smoke` 回归测试。下一步 Android 返回键/原生下载分享、正式签名或内置离线包
> 范围：`src/webdav/` 文件管理器前端 + 查看器入口，不含 8804 启动器 UI、不含 8800 首页/设置页

## 1. 已确认的技术决策

| 决策 | 选择 |
|---|---|
| 前端框架 | React 19 + TypeScript + Vite |
| 路由 | React Router（hash 模式） |
| 服务端状态 | TanStack Query |
| 客户端状态 | Zustand |
| UI 组件 | Ant Design 6 + `@ant-design/icons`，文件类型图标用 `lucide-react` |
| 虚拟列表 | `@tanstack/react-virtual` |
| 测试 | Vitest + React Testing Library + Playwright |
| 后端改动边界 | 只增加静态托管与 CORS，不改 WebDAV 行为、权限模型、缩略图逻辑 |
| 安卓端 | Capacitor 打包 APK，首版加载远端 `/files/` |
| 重构范围 | 只做文件管理器；启动器和 8800 其他页面保持现状 |

目标：桌面端达到现代网盘/文件管理器的观感与操作效率；手机竖屏可用；同一套 SPA 支持浏览器、Windows Electron、安卓 APK。

> UI 库备选：如果更想要 Tailwind + shadcn/ui 的视觉风格，可以替换 Ant Design，但表格、树、上传、预览等要自己组装更多，预计多 3-5 天。本计划按 Ant Design 落地。

---

## 2. 现状审计摘要

### 2.1 保留

- WebDAV 权限模型：`account/<user>/webdav.py`、`readonly`、`limits`、虚拟目录、路径包含检查。
- 缩略图：`src/webdav/Thumb.py`，支持图片/视频/文件夹，带缓存。
- Range 下载、HEAD、分块 PUT。
- 查看器生态：图片、视频、脑图、drawio、HTML、文本、转码。

### 2.2 后端已有但旧前端未使用

| 能力 | 位置 |
|---|---|
| `Content-Range` 分块/续传上传 | `src/webdav/WebdavService.py:882` |
| `COPY` 复制 | `src/webdav/WebdavService.py:414` |
| `quota-available-bytes` / `quota-used-bytes` | `src/webdav/WebdavService.py:612` |
| 缩略图 `?thumb=size` | `src/webdav/WebdavService.py:258` |
| 搜索 `Search` 头 | `src/webdav/WebdavService.py:752` |
| 权限 `limits` | `src/webdav/WebdavService.py:144` |

### 2.3 必须修复的问题

1. **存储型 XSS**：文件名被拼进 `innerHTML`（`SidebarBrowers.js:897`、`:121`、`CommonFileProperty.js:17`），恶意文件名可执行脚本。
2. **HTML 预览同源执行**：`TinyMCE/WebHtmlViewer.js:250` 直接把用户 HTML 放进同源 iframe，可读取登录态。
3. **大文件下载全量进内存**：`WebdavApi.js:276`，大文件会崩标签页。
4. **上传能力弱**：单文件、无拖拽/文件夹/队列/重试/冲突处理。
5. **移动端缺失**：固定 `3vh/93vh`、350px 侧栏、鼠标拖拽、UA 判断。
6. **组件耦合**：全局 `document.getElementById`、全局 CustomEvent、Shadow DOM 混用。
7. **死代码**：`src/chatroom`（依赖缺失）、`WebExplorer.js`、`DirectoryToolbar.js`、`HtmlViewer.js`、`groupItem.js`、`src/static` 约 47MB。
8. **静态托管重复**：8800 与 8804 各一套 catch-all，行为不一致；CORS 为 `*` + credentials。

---

## 3. 目标架构

```
frontend/                     Node 仅用于开发/构建
  package.json
  vite.config.ts              base: '/files/'
  src/
    main.tsx
    App.tsx
    router.tsx                React Router（hash）
    api/http.ts               fetch 封装、超时、Abort、错误码
    api/webdav.ts             PROPFIND / PUT / MOVE / COPY / DELETE
    api/account.ts            登录、分享 token
    api/types.ts              Entry / Limits / Quota
    stores/auth.ts            Zustand
    stores/files.ts           当前路径、条目、选择、排序、视图
    stores/uploads.ts         上传队列
    stores/ui.ts              主题、侧栏、详情面板
    components/layout/        AppShell / Sidebar / TopBar / StatusBar
    components/files/         FileGrid / FileList / Breadcrumb / Toolbar
    components/upload/        DropZone / UploadQueue / ConflictDialog
    components/preview/       Image / Video / Audio / PDF / Text / Html
    components/common/        Icon / EmptyState / Skeleton / Toasts
    views/FilesView.tsx
    views/LoginView.tsx
    styles/tokens.css
  dist/                       构建后复制到 src/webapp/

src/webapp/                   8800、8804 静态托管
```

### 3.1 托管方式

- 8800：`WebServer.py` 在 catch-all 之前 `mount('/files', StaticFiles(directory='src/webapp'))`。
- 8804：`src/launcher/Server.py` 同样 mount。
- 路由使用 **hash 模式**（`/files/#/path`），避免给两个 Python 服务加 SPA fallback；后续需要美化 URL 再切 history。
- 静态资源带 hash，设置长缓存；`index.html` 不缓存。
- 旧地址 `/webdav/index.html` 在切换完成后重定向到 `/files/`，分享链接继续可用。

### 3.2 API 基址

- Web / Electron：同源，`API_BASE = ''`。
- 安卓 Capacitor 首版加载远端 `/files/`，同源，无需处理跨域。
- 后续若改为 APK 内置 `dist`：启动时读取 `window.__DRAGON_API_BASE__` 或本地 `config.json`，所有 API/缩略图 URL 拼接该基址，并在后端加 CORS 白名单。

---

## 4. 数据层与权限

### 4.1 WebDAV 映射

| 界面操作 | 协议 | 备注 |
|---|---|---|
| 列目录 | `PROPFIND Depth:1` | 显式请求 quota/limits；过滤目录自身 |
| 属性 | `PROPFIND Depth:0` | |
| 新建文件夹 | `MKCOL` | 405 = 无 upload 权限 |
| 上传 | `PUT` + XHR 进度 | 大文件 4MB 分块，`Content-Range`；中断后按已上传大小续传 |
| 下载 | `GET` | 用 `<a>` + cookie/token，禁止 Blob 全量 |
| 重命名/移动 | `MOVE` | `Destination` + `Overwrite` |
| 复制 | `COPY` | |
| 删除 | `DELETE` | |
| 缩略图 | `GET ?thumb=256/512` | `<img loading="lazy">` |
| 搜索 | `PROPFIND Depth:infinity` + `Search` | 可取消，提示可能较慢 |
| 分享 | `POST /api/get-user-token` | |

路径编码按段处理：

```ts
const encodePath = (p: string) => p.split('/').map(encodeURIComponent).join('/');
```

### 4.2 权限收敛

所有按钮状态由统一函数决定：

```ts
type Action = 'read' | 'upload' | 'delete' | 'download' | 'share';

function can(action: Action, entry: Entry) {
  if (entry.readonly && action !== 'read' && action !== 'download') return false;
  switch (action) {
    case 'upload':   return entry.limits.includes('upload');
    case 'delete':   return entry.limits.includes('delete');
    case 'download': return entry.limits.includes('download');
    case 'share':    return entry.limits.includes('shared');
    default:         return true;
  }
}
```

主目录、虚拟目录的语义保持后端现状，前端只读 `readonly` / `limits`，不自行推断。

### 4.3 状态划分

- TanStack Query：目录列表、文件属性、配额、搜索结果。按路径做 query key，操作成功后 `invalidateQueries`。
- Zustand：当前路径、选中项、排序、视图模式、上传队列、侧栏/详情面板、主题。
- 上传队列不放进 TanStack Query：它是长任务，需要暂停/取消/重试/进度，用 Zustand + XHR 管理。

---

## 5. UI 规格

### 5.1 桌面端

- 左侧：存储配额卡、快速入口、虚拟目录树（antd `Tree`）。
- 顶部：面包屑、搜索、上传、设置、用户。
- 主区：网格/列表切换、排序、筛选、多选（antd `Table` 或自定义网格）。
- 右侧：可折叠详情抽屉（antd `Drawer`）。
- 底部：项目数、选中数、可用空间、上传队列。

### 5.2 手机竖屏

- 侧栏变抽屉（antd `Drawer`），详情变底部弹层。
- 顶部返回 + 面包屑 + 更多菜单。
- 网格两列，卡片触控目标 ≥44px。
- 长按出上下文菜单（自定义 hook），上传 FAB 支持相册/拍照/文件。
- 使用 `100dvh`、`env(safe-area-inset-*)`；禁用 hover-only 操作。
- 移动端不引入第二套组件库，布局自定义，必要的表单/弹窗复用 antd。

### 5.3 视觉

- 用 antd `ConfigProvider` 的 theme token 做主色、圆角、字号、阴影。
- 浅色：`#f5f6f8` 背景、`#fff` 表面、`#e5e7eb` 边框、`#1f2937` 主文字、`#165DFF` 主色。
- 深色：独立 token，跟随系统 + 手动切换（antd `theme.darkAlgorithm`）。
- 圆角 10px，细边框，轻阴影；14px 基准字号；系统中文栈。
- 图标统一 Lucide 20px；文件类型用图标 + 扩展名标签。
- 骨架屏、空状态、Toast、确认对话框全部应用内实现（antd `message` / `Modal.confirm`）。

### 5.4 功能优先级

**P0（首版必须）**
- 登录/失效重登、会话保持
- 目录浏览（列表 + 网格）、面包屑、侧栏、配额
- 缩略图懒加载、类型图标
- 排序、搜索、刷新
- 多选、新建文件夹、重命名、删除、移动、复制
- 上传：多选/拖拽/粘贴/文件夹、进度、取消、重试、冲突处理
- 下载
- 属性、分享
- 图片/视频/音频/PDF/文本预览
- 权限 gating、响应式

**P1**
- 上传队列持久化、列表虚拟滚动、键盘快捷键
- 暗色主题、详情抽屉、拖拽移动
- HTML 沙箱预览
- 旧查看器懒加载入口（脑图/drawio/TinyMCE/Monaco/转码）

**P2**
- 服务端 ZIP 批量下载
- 最近/收藏（本地或后端）
- 多标签页、PWA、分享二维码

---

## 6. 后端改动清单

### 6.1 必须

1. `src/WebServer.py`、`src/launcher/Server.py`：新增 `/files` 静态挂载。
2. CORS 白名单：
   - origins：`http://127.0.0.1:8804`、`https://dragon101788.top:8800`，以及后续 Capacitor 的 `https://localhost` / `capacitor://localhost`。
   - methods：GET/HEAD/PUT/DELETE/MKCOL/MOVE/COPY/PROPFIND/PROPPATCH/OPTIONS。
   - headers：`Authorization`、`Content-Type`、`Depth`、`Destination`、`Overwrite`、`Content-Range`、`Search`、`only_thumb`。
   - expose：`Content-Length`、`Content-Range`、`ETag`。
3. 缓存头：hash 资源长缓存，`index.html` 不缓存。

### 6.2 可选（先不做）

- 登录下发 HttpOnly cookie（安全增强，影响现有客户端，需单独评估）。
- JSON BFF `/api/fs/*`（避免重复权限逻辑，首版不做）。
- 服务端 ZIP、搜索超时/取消、批量操作接口。

### 6.3 不动

- `webdav.py` 映射与 `limits` 语义
- 路径包含检查、配额检查
- 缩略图核心
- WebDAV 方法语义

---

## 7. 三端

| 端 | 壳 | 加载 | 认证 | 改动 |
|---|---|---|---|---|
| 网页 | 浏览器 | 8800 `/files/` | 同源 cookie / Bearer | 新增静态托管 |
| Windows | 现有 Electron | 8804 `/files/` 子窗口 | 同源 cookie | 修改 `src/launcher/agent/app.js` 的 `openFilesWindow()` URL |
| 安卓 | Capacitor | 首版远端 `/files/` | 同源 cookie | 新建 `frontend/android/`，配置返回键、下载、分享 |

Electron 已有全局子窗口策略，只需替换文件管理器 URL；`app.asar` 不需要为新前端重新打包。

---

## 8. 实施阶段

### Phase 0：骨架（2-3 天）

- 创建 `frontend/`：`npm create vite@latest frontend -- --template react-ts`。
- 安装 `react-router-dom`、`@tanstack/react-query`、`zustand`、`antd`、`@ant-design/icons`、`lucide-react`、`@tanstack/react-virtual`。
- 设计 token、antd `ConfigProvider` 主题、`AppShell` 空壳。
- 实现 `api/http.ts`、`api/webdav.ts`（PROPFIND 解析、quota、limits、错误映射）。
- 两个 Python 服务加 `/files` 挂载。
- 验收：浏览器和 Electron 打开 `/files/`，登录后能列出根目录，控制台无报错。

### Phase 1：浏览（3-5 天）

- 侧栏、面包屑、列表/网格、缩略图、排序、刷新、配额。
- 响应式布局、手机抽屉。
- 验收：桌面 1280、平板 768、手机 390 三种宽度可用；500 项目录滚动流畅。

### Phase 2：操作（3-5 天）

- 多选、新建、重命名、删除、移动、复制。
- 上传队列、拖拽/粘贴/文件夹上传、进度/取消/重试/冲突。
- 下载（流式）。
- 验收：权限矩阵（主目录/虚拟目录/只读/无 upload/无 delete）全部通过；大文件上传中断可续传。

### Phase 3：预览与分享（3-4 天）

- 图片/视频/音频/PDF/文本预览；HTML 沙箱预览。
- 属性、分享、搜索（可取消）。
- 旧查看器懒加载入口。
- 验收：所有旧版能打开的文件类型在新版都有入口；恶意 HTML 不能读取父页面。

### Phase 4：打磨（2-3 天）

- 虚拟滚动、快捷键、暗色、骨架屏、空状态、Toast、无障碍。
- 验收：1000 项目录首屏 <1s（本地）；键盘可完成主要操作。

### Phase 5：三端（2-3 天）

- Electron URL 切换。
- Capacitor APK、返回键、下载、分享。
- 验收：真机安装并完成浏览/上传/下载/预览。

### Phase 6：清理（1-2 天）

- 删除死代码；旧 `/webdav/index.html` 重定向；更新文档。
- 验收：旧书签和分享链接仍可用；仓库体积下降。

---

## 9. 清理清单

| 路径 | 处理 |
|---|---|
| `src/chatroom/` | 直接删（依赖缺失，已不可运行） |
| `src/webdav/WebExplorer.js`、`DirectoryToolbar.js` | 删（未被入口引用） |
| `src/webdav/HtmlViewer.js` | 删（0 字节） |
| `src/webdav/test.html`、`test/` | 移到 `tests/` 或删 |
| `src/webdav/lib/groupItem.js` | 删（无引用） |
| `src/static/` 大部分 | 确认首页只用 `background.jpg`、`CV.*` 后删 |
| `src/templates/` 非 `index.html`/`error.html` | 列清单确认后删 |
| `WebdavApi.js`、`BaseModal.js`、`ContextMenu.js`、`CacheManager.js` | 过渡期保留（旧查看器依赖），查看器迁移后删 |
| `MasonryExplorer`、`media`、`mindmap`、`drawio`、`MonacoEdit`、`TinyMCE`、`ffmpeg` | 保留为懒加载查看器，不并入主包 |

---

## 10. 测试

- 单元（Vitest + RTL）：WebDAV XML 解析、路径分段编码、`can()` 权限矩阵、上传队列状态机。
- E2E（Playwright）：登录、浏览、上传、下载、重命名、删除、移动、复制、搜索、分享、配额显示、401/403/405/507。
- 视口：390×844、768×1024、1280×800、1440×900。
- 真机：Chrome/Edge/Safari、Electron、Android WebView。
- 安全：恶意文件名 `<img onerror>` 不执行；恶意 HTML 预览无法访问父页面；token 不出现在日志。

---

## 11. 风险与对策

| 风险 | 对策 |
|---|---|
| 查看器功能对齐 | 旧查看器先用 iframe 懒加载，不强行重写 |
| 安卓登录态/下载 | 首版同源加载远端页面，避开 CORS |
| 权限判断分散 | 统一 `can()`，权限矩阵测试 |
| 分享链接兼容 | 保留旧入口重定向 |
| 大目录性能 | 虚拟滚动 + 缩略图懒加载 + 分页 |
| 后端回归 | Phase 0-4 只加静态托管/CORS，不改 WebDAV 行为 |

---

## 12. 下一步

Phase 0 的第一批具体任务：

1. 初始化 `frontend/` React + TypeScript 工程与依赖。
2. 写 `api/webdav.ts`（PROPFIND 解析 + quota/limits）。
3. 两个 Python 服务加 `/files` 挂载。
4. 搭 `AppShell` + 登录页 + 根目录列表，作为可运行骨架。
