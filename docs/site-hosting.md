# 个人静态站点托管

每个用户可以把自己的一个 WebDAV 目录发布成独立站点：

```
https://<slug>.dragon101788.top:8900/
```

当前服务器是家用宽带，固定使用 8900，不使用 443，也不做 ICP 备案；因此 URL 始终带 `:8900`。站点与主站（文件管理器、AI、用户管理）**不同源**，用户页面里的 JavaScript 读不到主站登录态，也不能直接调用主站 API。

## 能部署什么

只支持静态内容（L1/L2）：

- HTML / CSS / JavaScript / WASM
- 图片、字体、音视频、JSON
- 前端 SPA 构建产物

不支持：Node/Python 等后端进程、端口监听、包安装、`.exe/.bat`、任何服务端代码。需要后端服务请使用 8804 的受管服务，并且只对管理员开放。

## 一次性准备

1. **DNS 通配记录**（阿里云）

   ```
   主机记录：*
   类型：A
   值：服务器公网 IP
   ```

   这样 `phoebe.dragon101788.top`、`benshu.dragon101788.top` 以及以后新增用户都会自动解析，不需要每加一个用户再加记录。

2. **证书**

   现有证书已经包含 `*.dragon101788.top`，`config/ssl_renew.py` 的续期域名也是 `["dragon101788.top", "*.dragon101788.top"]`，不需要为每个用户单独签证书。

3. **本机配置** `config/site_hosting.py`（已 gitignore）：

   ```python
   config = {
       "enabled": True,
       "domain": "dragon101788.top",
       "test_domains": ["localhost"],
       "public_scheme": "https",
       "public_port": 8900,   # 家用宽带固定 8900；不要改成 443
       "default_source": "/网站",
       "allow_root": True,
   }
   ```

   修改后需要重启 8800/8900。域名留空则关闭整个功能。

## 用户怎么用

1. 在文件管理器里进入要发布的目录（建议单独建一个 `网站/` 或 `dist/`）。
2. 右键目录 → **部署为网站**，或在“个人设置 → 网站”里设置。
3. 填写：
   - 站点目录：WebDAV 路径，例如 `/网站`
   - 入口文件：默认 `index.html`
   - 启用站点
   - 访问方式：公开 / 密码访问
   - 单页应用回退：前端路由可选
4. 保存后访问 `https://<用户名>.dragon101788.top:8900/`。HTTP 访问用户子域会自动 308 跳转到该 HTTPS 地址。

站点是**目录指针**，不复制文件。修改 WebDAV 里的文件后刷新页面即可生效。

## 边界

- 普通用户的站点目录必须位于自己的主 WebDAV 目录内，不能指向其他用户或主机绝对路径。
- 管理员可以在“用户管理 → 网站”里修改任意用户的站点，包括域名前缀。
- 隐藏文件、`.git`、`webdav.py`、`profile.json`、`agent.db`、Windows 设备名等一律不可访问。
- 不允许符号链接 / junction 逃逸出站点目录；站点根不允许目录列表。
- 站点只读，写入仍然走文件管理器 / WebDAV。
- 站点目录默认为 `/网站`；选用户根目录时界面会提示“根目录下所有文件都会暴露”。

## 安全设计

- **站点内目录接口**：用户子域提供 `/api/list_files`、`/api/check_path` 和 `?thumb=` 缩略图，但全部限制在站点根目录内，用于动态遍历和相册/视频预览；越界、隐藏文件、跨用户路径一律 404。
- **强制 HTTPS**：HTTP 访问用户子域时自动 308 到 `https://<host>:8900`（`*.localhost` 测试域除外），避免密码站点的 Basic 凭据走明文。
- **独立 Host**：`<slug>.<domain>` 的请求由 `SiteHostMiddleware` 直接处理，不进入主应用；子域访问 `/api/...`、`/WEBDAV/...` 一律 404。
- **CORS 收紧**：主站 CORS 只放行主域、本机和 Capacitor 来源；用户子域不是合法来源。
- **Origin 校验**：带 `Origin` 的写请求如果来源不是主站同源/白名单，直接 403；WebSocket 握手也做同样的 Origin 校验。
- **访问密码**：PBKDF2-SHA256 存储，成功校验结果短期缓存，避免每个静态资源都做一次哈希。
- 响应头包含 `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`；HTML 使用 `no-cache` 重新验证，其他资源默认缓存 300 秒。

## 常见问题

- **访问子域 404**
  - DNS 通配记录是否已添加；
  - 站点是否启用、入口文件是否存在；
  - 用户名是否包含下划线等非 DNS 字符（会自动生成 `a-b` 形式的前缀）；
  - 子域是否命中了保留名（`api/admin/mail/apps` 等）。
- **HTTPS 证书错误**：确认访问的是 `*.dragon101788.top` 的一级子域；`a.b.dragon101788.top` 不在证书范围内。
- **页面里 `/assets/...` 404**：站点根是 `https://<slug>.<domain>/`，使用相对路径或把前端构建的 `base` 设为 `/` 即可。
- **想换域名前缀**：管理员可在用户管理的“网站”页修改；普通用户不可改。
