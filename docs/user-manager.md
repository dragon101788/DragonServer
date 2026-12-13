# 用户管理与个人设置

## 入口

| 页面 | 地址 | 谁能用 |
|---|---|---|
| 个人设置 | `/files/` → 右上角“更多” → 个人设置；网格视图侧栏底部齿轮 | 所有登录用户 |
| 服务器设置（含用户管理、阿里云/证书） | `/files/` → 右上角“更多” → 服务器设置 | 仅 SuperAdmin |

旧版的 `/SystemManager/`（`UserConfig.js` + `WebdavConfigComponent.js`）仍然保留，但新功能以这两个入口为准。

## 个人设置

抽屉内三个页签：

- **个人资料**：头像、昵称、描述
- **存储与目录**：配额使用量、主目录只读状态、虚拟目录名称/权限
  - 不显示主机绝对路径
  - 目录映射和权限由 SuperAdmin 配置
- **安全**：修改密码（必须输入当前密码）、生成访问令牌（天数可选）

## 用户管理（SuperAdmin）

SuperAdmin 在“服务器设置”抽屉左侧选择“用户管理”。桌面端左侧是账号列表，移动端是列表 → 详情两级页面（详情左上角返回）。

- 左侧：全部账号列表（不只 WebDAV 用户）、搜索、新建用户
- 右侧三个页签：
  - **资料**：昵称、描述、角色（User/Admin/SuperAdmin）、头像
  - **WebDAV**：主目录、只读、磁盘配额、虚拟目录（桌面/移动端统一为卡片式编辑器）
    - 虚拟目录：URL 名称、主机路径、只读、下载/上传/删除/分享权限
    - 保存时校验路径、名称、limits、配额；路径不存在会返回提醒但不阻止保存
    - 没有 WebDAV 配置的用户，首次保存会自动创建默认配置
  - **安全**：重置密码、生成令牌、删除用户（不能删除自己）

新建用户会自动创建默认 WebDAV 配置（主目录 `account/<user>/webdav/`，配额 1GB）。

## 权限与安全

- `SuperAdmin` 才能访问 `/api/admin/*`；普通用户调用返回 403。
- 普通用户不能修改自己的 WebDAV 映射，只能查看虚拟目录名称和权限。
- 普通用户的 `/api/my/webdav` 不返回 `path` 主机路径。
- 公开注册 `/api/register` 已改为仅 SuperAdmin 可调用；新用户统一走用户管理页。
- 修改自己的密码必须校验当前密码。
- WebDAV 配置保存前会校验：
  - 主目录/虚拟目录不能为空，不能包含 `..`
  - 虚拟目录名称不能包含 `.` / `..`，保存时统一补 `/`
  - 配额格式 `数字 + KB/MB/GB/TB`
  - limits 只能是 `download` / `upload` / `delete` / `shared`
- 管理员操作写入 `log/account/audit.jsonl`（创建用户、改 WebDAV、重置密码、改自己的密码）。

## API

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/api/admin/users` | SuperAdmin | 全部账号摘要 |
| POST | `/api/admin/users` | SuperAdmin | 创建账号并自动创建 WebDAV 配置 |
| GET | `/api/admin/users/{username}` | SuperAdmin | 资料 + WebDAV 完整配置 |
| PUT | `/api/admin/users/{username}/webdav` | SuperAdmin | 校验并保存 WebDAV 配置 |
| POST | `/api/admin/users/{username}/password` | SuperAdmin | 重置密码 |
| GET | `/api/my/webdav` | 登录用户 | 自己的 WebDAV 配置（隐藏主机路径） |
| POST | `/api/my/password` | 登录用户 | 修改自己的密码（需当前密码） |

复用的旧接口：

- `POST /api/update_profile`（`username` 头；SuperAdmin 可改角色）
- `POST /api/get-user-token`（`username` 头；SuperAdmin 可给别人生成）
- `POST /api/delete_user`（SuperAdmin，不能删自己）
- `POST /api/upload_avatar`（本人或 Admin/SuperAdmin）
- `GET /api/profile/{username}`

## 数据文件

- `account/<user>/profile.json`：昵称、描述、角色、密码
- `account/<user>/webdav.py`：主目录、只读、配额、虚拟目录与 limits
- `account/<user>/avatar.png`：头像
- `log/account/audit.jsonl`：管理员操作审计（gitignored）

## 构建

`frontend/` 现在有两个入口：

- `index.html` → `/files/`（服务器设置抽屉也在主应用里）
- `chat.html` → `/chat/`

```bash
cd frontend
npm run deploy
```

独立的 `/userManager/` 路由已下线，用户管理作为「服务器设置」抽屉的懒加载面板存在。构建产物 `src/webapp/` 已 gitignored，部署后需要执行一次 `npm run deploy`。
