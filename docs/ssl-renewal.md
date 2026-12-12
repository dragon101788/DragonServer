# SSL 证书自动续期（Let's Encrypt + 阿里云 DNS）

## 结论

- 证书：Let's Encrypt 通配符 `dragon101788.top` + `*.dragon101788.top`。
- 验证方式：DNS-01，通过阿里云云解析 API 自动写入 TXT 记录，不依赖 80/443 入站端口。
- 客户端：`tools/lego.exe` v5.10.2（Windows amd64，MIT；其他系统换对应平台的 lego）。
- 调度：作为 8804 **通用计划任务**里的 `ssl-renew` 任务执行，不注册 Windows 计划任务；默认每天 03:30 检查，8804 启动后若错过会补跑。
- 续期：证书 90 天有效，剩余 ≤30 天时自动续，约每 60 天一次。
- 生效：续期成功后由 8804 监管 API 重启 8900，凌晨停机约 3～5 秒；失败自动回滚并邮件告警。
- 8900 已改为显式加载 `config/certs/dragon101788.top.crt/.key`，不再依赖“自动找第一个 .crt”。

## 文件

| 路径 | 说明 |
|---|---|
| `config/ssl_renew.py` | 本机配置（gitignored），AccessKey、域名、路径 |
| `scripts/ssl_renew.py` | 续期/部署/重启/校验/告警主脚本 |
| `src/supervisor/tasks.py` | 8804 通用任务调度器 |
| `src/supervisor/ssl_status.py` | 证书状态（给页面/API 读） |
| `config/tasks.json` | `ssl-renew` 任务定义（gitignored，UI/API 管理） |
| `tools/lego.exe` | ACME 客户端（gitignored） |
| `data/ssl/lego/` | lego 账户与证书存储（gitignored） |
| `data/tasks/state.json` | 任务上次运行/结果（gitignored） |
| `config/certs/` | 实际部署的证书与备份（gitignored） |
| `log/ssl/renew.log` | 续期脚本日志（gitignored） |
| `log/tasks/ssl-renew.log` | 任务运行日志（gitignored） |

## 一次性准备（用户操作）

1. 阿里云控制台 → RAM 访问控制 → 用户 → 创建用户：
   - 名称：`acme-dns`
   - 访问方式：勾选 **OpenAPI 调用访问**
   - 权限：`AliyunDNSFullAccess`（只给这个专用子用户；如要更严格，可改为只允许本域名 DNS 记录的自定义策略）
2. 创建 AccessKey，把 **AccessKey ID / Secret** 填进 `config/ssl_renew.py` 的 `access_key` / `secret_key`。
   - 不要发到聊天/仓库；该文件已在 `.gitignore`。
3. 不需要注册系统计划任务。8804 启动时会自动创建/加载 `ssl-renew` 任务；调度时间在状态页“计划任务”里编辑，或改 `config/tasks.json`。

## 首次签发

先演练（Let's Encrypt staging，不部署、不重启）：

```powershell
D:\DragonServer\.venv\Scripts\python.exe D:\DragonServer\scripts\ssl_renew.py --staging
```

看到 `DNS-01 与 AccessKey 已验证通过` 后，正式签发并部署：

```powershell
D:\DragonServer\.venv\Scripts\python.exe D:\DragonServer\scripts\ssl_renew.py
```

脚本会：

1. 签发/续期；
2. 校验 SAN、有效期、证书与私钥匹配；
3. 备份旧证书到 `config/certs/backup/<时间>/`；
4. 原子替换 `config/certs/dragon101788.top.crt/.key`；
5. 调 8804 重启 `DragonServer8900`；
6. 回连 8900，确认实际提供的新证书指纹；
7. 成功/失败发邮件（复用 `config/task_manager.py` 的 QQ SMTP）。

失败会回滚旧证书并再次重启 8900，然后发失败邮件。

## 调度方式（通用任务管理器）

- 8804 的 `TaskScheduler` 在首次启动时创建 `ssl-renew` 任务：Python 脚本 `scripts/ssl_renew.py`，每天本地时间 03:30，`run_on_start=true`。
- 和其他计划任务一样，可以在状态页“计划任务”页签里编辑时间、禁用、手动运行、查看日志。
- 未到续期时间时 lego 直接退出，不重启 8900；只有真正签发新证书才部署并重启。
- `run_on_start=true` 时，8804 启动后会把错过的任务补跑一次。
- 机器睡眠/关机错过 03:30：8804 恢复后会补跑；前提是 8804 本身在运行。
- 跨平台：调度器只用标准库和项目内 `.venv` 解释器；在非 Windows 系统上把 `tools/lego.exe` 换成对应平台的 lego 即可。
- 状态接口（需要 `x-supervisor-token`）：
  - `GET /api/supervisor/ssl/status`
  - `POST /api/supervisor/ssl/check`（请求立即检查；实际是运行 `ssl-renew` 任务）
  - `GET /api/supervisor/tasks/ssl-renew` / `POST /api/supervisor/tasks/ssl-renew/run`
- 监管页顶部有“证书 N 天”徽标，悬停可看到期日、下次检查和上次结果。

## 日常

- `ssl-renew` 任务每天 03:30 跑一次；未到续期时间时 lego 直接退出，不重启服务。
- 手动查看状态（不联网）：
  ```powershell
  .venv\Scripts\python.exe scripts\ssl_renew.py --check
  ```
- 强制重新签发：
  ```powershell
  .venv\Scripts\python.exe scripts\ssl_renew.py --force
  ```
- 只部署 lego 已有证书、不重新签发（例如上次重启失败）：把 `--no-restart` 去掉即可；脚本会比较指纹，未变化则跳过。

## 故障排查

- **未填写 AccessKey**：脚本退出码 3，日志写 `尚未填写阿里云 AccessKey`，不发邮件。
- **lego 下载**：GitHub release 在国内可能被重置，可用镜像下载后放到 `tools/lego.exe`：
  `https://ghfast.top/https://github.com/go-acme/lego/releases/download/v5.10.2/lego_v5.10.2_windows_amd64.zip`
  当前二进制 SHA-256：`a55fdf4f24c364d8ab23bf83ad7ae87af7838ee7aa09f0b6a1528dbe097d7e13`
- **DNS 验证失败**：确认 RAM 用户有 `AliyunDNSFullAccess`、AccessKey 属于该子用户、系统时间准确。
- **重启后仍是旧证书**：看 `log/ssl/renew.log` 与 `log/services/DragonServer8900.log`；确认 8900 的启动参数指向 `config/certs/`。
- **证书未按时续期**：看“计划任务”里 `ssl-renew` 的上次结果、`log/tasks/ssl-renew.log`、`log/ssl/renew.log`；也可以调 `GET /api/supervisor/ssl/status` 看 `next_run` / `last_result`。
- **任务没跑**：确认 8804 在运行、`config/tasks.json` 里 `ssl-renew.enabled` 为 true；任务日志在 `log/tasks/ssl-renew.log`。
- **机器在 03:30 关机/睡眠**：8804 恢复后会补跑；如果 8804 也没运行，则不会补跑，需保证 launcher/8804 随系统启动。
- **任务被强杀后下次提示“已有续期任务在运行”**：脚本会检查锁里的 PID，进程已退出会自动清理残留锁；如果 PID 被复用，等 2 小时或手动删除 `data/ssl/.renew.lock`。

## 安全

- AccessKey 只存在 gitignored 的 `config/ssl_renew.py`，也可用 `ALICLOUD_ACCESS_KEY` / `ALICLOUD_SECRET_KEY` 环境变量覆盖。
- SMTP 密码只在 gitignored 的 `config/task_manager.py`；脚本不打印凭据，日志会对 AccessKey/Secret 做替换。
- 私钥在 `config/certs/`，已 gitignored；部署时原子写入并尽量设为 0600。
- 监管 token 只从 `config/supervisor_token` 或环境变量读取，不写入证书/邮件。
- 证书续期只需要出站 HTTPS 与阿里云 DNS API，不需要开放任何入站端口。
