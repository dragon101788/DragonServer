# 服务器设置（SuperAdmin）

入口：8800/8900 主站右上角「更多 → 设置」（所有登录用户可见同一抽屉，按角色显示不同列表项）。
抽屉内「个人设置」相关分栏（个人资料、存储与目录、界面、网站、安全、服务器连接设置，桌面客户端另见“桌面客户端”）对所有登录用户可见；SuperAdmin 额外看到「服务器设置」相关分栏（用户管理、服务与任务、邮件与告警、阿里云与证书、站点托管、AI 默认），相关 `/api/admin/*` 接口仍只允许 SuperAdmin。
8804 监管页顶部提供带齿轮图标的「设置」按钮，打开风格一致的服务器设置抽屉，内含「邮件设置」（SMTP 表单与发送测试邮件）和「阿里云设置」（AccessKey/Region/测试连接/DNS 记录）两栏；顶部独立的“测试邮件”按钮已移除，测试入口位于邮件设置内。两边共用同一份配置文件与接口。

旧的「客户端设置」已从统一菜单移除，改为统一设置抽屉中的「服务器连接设置」：所有用户都可以填写协议、服务器地址与端口——浏览器中跳转到目标服务器并重新登录，桌面/Android 客户端中通过桥接保存本机地址并重连，方便连接其他人部署的不同域名/端口服务；SuperAdmin 还可保存服务器推荐客户端连接地址。桌面/Android 托盘、错误页与系统设置里的旧原生设置窗口保留为连不上服务器时的兜底。桌面端额外在设置抽屉提供「桌面客户端」分栏（原生设置窗口也包含），用于配置开机启动与全局快捷键（默认 Ctrl+Alt+E）。

## 配置分栏

| 分栏 | 存储文件 | 内容 |
|---|---|---|
| 用户管理 | `account/<用户名>/` | 用户列表、WebDAV 目录权限、访问令牌、安全设置 |
| 服务与任务 | 8804（`/api/supervisor/*` 同源代理） | 原生 React 面板：托管服务启停/编辑/日志、计划任务（含一次性任务）运行/编辑/日志；移动端上下布局自适应；不再使用 iframe |
| 服务器连接设置 | `config/server_connection.py` + 8804/站点配置 | 当前/局域网/公网访问地址、端口、监管地址、连接测试；客户端本机地址（桌面/Android 通过桥接修改并重连）；SuperAdmin 可保存推荐客户端连接地址 |
| 邮件与告警 | `config/task_manager.py` | SMTP 通道（主机/端口/SSL/STARTTLS/账号/密码/收发件人/主题前缀）、测试邮件、监管告警策略（开关、忽略服务、冷却、每小时上限、日志、保留天数）、AI 故障分析参数 |
| 阿里云与证书 | `config/aliyun.py` | AccessKey/Region、DNS 记录、证书状态与续期检查、证书续期策略（ACME 邮箱、提前续期天数、密钥类型、通知开关）、DDNS（开关、解析记录、IP 查询源、通知与超时） |
| 站点托管 | `config/site_hosting.py` | 站点托管总开关、主域名、协议/端口、强制 HTTPS、默认站点目录、根目录允许开关、保留子域、测试域名、缓存与子域长度；「主站入口」主站根路径跳转目标（默认 `/files/`，可设为站内路径或完整 http/https 地址） |
| AI 默认 | `config/agent.py` | 默认模型/推理深度、最大并发对话数、审批超时、会话空闲超时、图片输入、只读 Bash 自动放行 |
| 磁盘操作日志 | `data/audit/disk_ops.db` + `config/disk_audit.py` | 所有用户通过 WebDAV 与文件接口对服务器磁盘的操作记录：按级别（重点/高危/普通/提示）筛选、按用户/动作/结果/路径查询、游标加载、展开查看真实路径与客户端信息、CSV 导出；设置各级别保留天数与是否记录下载/读取 |

## 约定

- **配置只存一份**：SMTP 仅写入 `config/task_manager.py` 的 `email` 段，由 8804 监管告警、DDNS/SSL 脚本、计划任务 `scripts/send_mail.py` 共同读取；8804 的 `SupervisorConfig` 按 mtime 热加载，无需重启。
- **8804 同源 API 代理**：`src/supervisor_embed.py` 在 8800/8900 上提供 `/api/supervisor/*` 代理，仅主站 SuperAdmin 可访问；代理自动注入本机最新监管 token，前端不需要也不接触 token。服务与任务页面是原生 React 面板（`SupervisorPanel.tsx`），通过 `apiFetch` 访问，因此浏览器、桌面客户端、Android APK 均可使用；不再使用 iframe 或 `/supervisor-app/` 页面代理。
- **8800/8900 同一套代码与数据目录**：`src/server_settings.py` 注册在 `src/WebServer.py` 上，两个端口同时生效；前端构建一次即可。
- **密码/密钥不回显**：SMTP 密码与 AccessKey Secret 只允许写入；响应、日志、审计只记录字段名，不记录值。SMTP 密码留空表示保持原值；设置 `DRAGON_SMTP_PASSWORD` 环境变量时优先使用环境变量。
- **原子写配置**：`src/config_io.py` 只替换 `config = {...}` 中变化的字段值，保留文件其余内容与注释，写入前编译校验、原子替换并清理 `.pyc`。
- **AI 默认值**：大部分字段由 8805 运行时热读取；`max_concurrent_turns` 在服务启动时创建信号量，修改后需重启 `DragonAgent8805` 生效。
- **磁盘操作日志**：记录增删改移、上传、压缩/解压、在线保存、AI 写入等磁盘变更以及合并后的下载/读取；目录浏览（PROPFIND/列目录）、缩略图、属性查询不记录。请求线程只入内存队列，后台线程批量写独立 SQLite（WAL），不阻塞文件操作；删除和覆盖已有文件为「重点」级别，移动为「高危」，新增/上传/复制/压缩解压为「普通」，下载/读取为「提示」。递归删除目录只记一条，不额外遍历子文件。日志只存虚拟路径、真实路径和操作摘要，不保存密码、令牌、Cookie 或文件内容。

## API（均需 SuperAdmin 登录）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/server/email` | 读取 SMTP 与告警策略状态 |
| PUT | `/api/admin/server/email` | 保存 SMTP 字段（密码留空不覆盖） |
| PUT | `/api/admin/server/alerts` | 保存告警策略与 AI 分析参数 |
| POST | `/api/admin/server/email/test` | 用表单覆盖值 + 已保存配置发送测试邮件（支持 dry-run） |
| GET/PUT | `/api/admin/server/aliyun` | 阿里云 AccessKey、证书续期、DDNS 设置 |
| GET/PUT | `/api/admin/server/site-hosting` | 站点托管全局设置 |
| GET/PUT | `/api/admin/server/ai` | AI 全局默认设置 |
| GET | `/api/admin/server/disk-log` | 磁盘操作日志条件查询（时间范围、用户、级别、动作、结果、路径关键词、游标） |
| GET | `/api/admin/server/disk-log/meta` | 可筛选用户、动作与当前日志设置 |
| GET/PUT | `/api/admin/server/disk-log/config` | 各级别保留天数、是否记录下载/读取 |
| GET | `/api/admin/server/disk-log/export` | 按当前筛选导出 CSV |

8804 监管页（`x-supervisor-token` 或本机免 token 页面）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/supervisor/notifications/status` | 兼容旧状态结构 |
| GET | `/api/supervisor/notifications/config` | 完整邮件配置状态（不含密码） |
| PUT | `/api/supervisor/notifications/config` | 保存 SMTP 字段 |
| POST | `/api/supervisor/notifications/test` | 发送测试邮件；请求体可选覆盖表单字段 |
