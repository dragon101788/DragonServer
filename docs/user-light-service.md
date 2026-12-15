# 用户轻服务（Light Service）

用户在不修改 `src/`、不启动进程、不监听端口的前提下，为自己的站点（`<slug>.<domain>:8900`）提供简单的后端接口。

## 目录约定

在用户 WebDAV 主目录下新建 `service/main.js`，上传即生效，无需额外配置：

```
用户主目录/
  网站/            ← site.json 的站点目录（前端静态文件）
  service/
    main.js        ← 轻服务入口（不会通过静态站点对外暴露）
```

站点子域的 `/api/*` 会交给该用户的轻服务处理；以下平台保留路径除外：
`/api/vfs/*`（只读虚拟文件系统）、`/api/list_files`、`/api/check_path`。

## main.js 接口

```js
export default {
  async fetch(req, env) {
    if (req.method === "POST" && req.path === "/api/hello") {
      const body = req.json();
      env.db.run("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, text TEXT)");
      const result = env.db.run("INSERT INTO notes (text) VALUES (?)", [body.text]);
      return env.json({ id: result.lastInsertRowid }, 201);
    }
    return env.json({ detail: "Not Found" }, 404);
  },
};
```

也支持 CommonJS 风格 `module.exports = { fetch }`；不支持 `import` 与其他 `export` 语句。

### req

| 字段 | 说明 |
|---|---|
| `method` | 大写 HTTP 方法 |
| `path` | 完整路径，如 `/api/register` |
| `url` | 完整地址 |
| `query` | 查询参数对象（同名取第一个） |
| `headers` | 小写请求头 |
| `body` | UTF-8 请求体文本 |
| `ip` | 客户端 IP |
| `json()` / `text()` | 解析请求体的便捷方法 |

### env

| 绑定 | 说明 |
|---|---|
| `env.user` | 站点所有者用户名 |
| `env.db.query(sql, params?)` | 只允许 `SELECT` / `WITH` / `VALUES`，返回行对象数组（最多 `max_rows` 行） |
| `env.db.get(sql, params?)` | 返回第一行或 `null` |
| `env.db.run(sql, params?)` | 允许 `INSERT/UPDATE/DELETE/REPLACE/CREATE/ALTER/DROP`，返回 `{changes, lastInsertRowid}` |
| `env.store.get/set/remove/list` | 基于同一 SQLite 数据库的 JSON KV |
| `env.crypto.sha256(text)` | SHA-256 十六进制 |
| `env.crypto.hmacSha256(secret, text)` | HMAC-SHA256 十六进制 |
| `env.crypto.randomHex(bytes?)` | 随机十六进制串（1-64 字节） |
| `env.json(data, status?, headers?)` | 构造 JSON 响应 |
| `env.text(body, status?, headers?)` | 构造文本响应 |
| `console.log/warn/error` | 写入运行时日志 |

数据库位置：`account/<用户名>/service_data/service.db`（每用户独立，默认上限 20MB，参数绑定防注入，`ATTACH/PRAGMA` 等语句不可用）。

### 返回值

- `env.json(...)` / `env.text(...)` 的返回值；
- 或 `{ status?, headers?, body? }`、`{ status?, json? }`；
- 字符串按 `text/plain` 返回，其他对象按 JSON 返回。

## 实时房间（WebSocket）

`service/main.js` 还可以额外导出 `room` 对象，提供服务器权威的实时房间：

```js
export default {
  async fetch(req, env) { /* ... */ },
  room: {
    tickMs: 110,        // 固定节拍，0 表示不驱动 tick；平台限制 30-1000ms
    maxClients: 2,      // 每房间最多连接数，上限 16

    async init(room, env) {},                          // 房间创建时调用一次
    async onJoin(room, client, env) {},                // 客户端连接
    async onMessage(room, client, message, env) {},    // 收到客户端 JSON 消息
    async onLeave(room, client, env) {},               // 客户端断开
    async tick(room, env, dt) {},                      // 每 tickMs 调用（dt 为毫秒）
  },
};
```

浏览器连接：

```
wss://<slug>.<domain>:8900/ws/room?room=<房间号>&token=<业务令牌>
```

- 平台负责 WebSocket 连接、房间表、固定 tick、广播和断线清理；用户代码只写房间逻辑。
- 每次钩子调用都传入最新的 `room.state`（普通 JSON 对象），钩子内修改后平台自动保存；同一房间的钩子按顺序执行，不会并发。
- `room` 对象：`id`、`state`、`clients`（当前连接列表 `[{id, query, headers, ip}]`），方法：
  - `room.send(clientId, msg)`：发给指定连接；
  - `room.broadcast(msg, { except })`：发给房间内所有连接（可排除某个 clientId）；
  - `room.reject(clientId, detail)`：拒绝某个连接（平台发送 `{type:"error", detail}` 后以 1008 关闭）；
  - `room.end()`：关闭整个房间。
- `client` 对象：`id`、`query`、`headers`、`ip`；鉴权可在 `onJoin` 里读取 `client.query.token` 校验后调用 `room.reject`。
- 客户端发给平台的消息必须是 JSON 文本，平台解析后作为 `message` 传入 `onMessage`；平台发给客户端的文本就是 `msg`（字符串原样发送，其他类型 `JSON.stringify`）。
- 房间状态保存在 8806 运行时进程内存中，运行时重启或空房间清理后会丢失；需要长期数据请在钩子里通过 `env.db` 持久化。
- 限制：`max_rooms`（默认 100）、`max_rooms_per_user`（默认 20）、`max_ws_message_bytes`（默认 4096）。钩子超时与普通调用相同（默认 3 秒），超时/崩溃会重启该用户的沙箱子进程，房间状态由网关保留。

## 运行时与限制

- 独立受管服务 `UserRuntime8806`（`RuntimeApp.py`，仅监听 `127.0.0.1:8806`），由 8800/8900 通过内部 token 转发。
- 每个用户一个懒启动的沙箱子进程（`src/user_runtime/runner.py`），QuickJS 执行用户 JS，无文件系统/进程/socket API，只能访问注入的绑定。
- 单次调用默认 3 秒超时，超时/崩溃会杀掉该用户的子进程，下一次请求自动重启；内存默认 64MB，请求体 64KB，响应 2MB。
- 修改 `service/main.js` 后下一次请求自动重载。
- 配置文件 `config/user_runtime.py`（自动生成，可热更新）。

## 安全边界

- 运行时身份固定为站点所有者，路径解析复用 WebDAV 主目录校验，不能读取其他用户数据。
- JS 不能接触宿主机文件与网络，所有数据库/加密操作都在宿主绑定内完成。
- 服务代码目录 `service/` 通过静态站点访问一律 404。
- 用户脚本运行在子进程里，崩溃、死循环不会影响 8800/8900 主服务与其他用户。

## AI 辅助开发与调试

普通用户在设置页「默认权限」中开启「允许 AI 修改我的 WebDAV 文件」（写入 `account/<用户名>/agent_settings.json` 的 `file_write: true`）后，AI 会话会额外注册：

- `mcp__files__write_file` / `edit_file` / `make_dir` / `move_file` / `delete_file`：只能在 WebDAV 主目录内修改静态页面和 `/service/main.js`（虚拟目录只读，单次写入上限 2MB，写操作记审计）。
- `mcp__files__service_request`：通过 8806 运行时直接调用自己站点的 `/api/*` 接口，返回状态码、响应头和响应体，修改 `main.js` 后下个请求自动重载即可立刻验证。
- `mcp__files__service_logs`：读取该用户最近的轻服务日志（`console.*` 输出、加载错误、房间 connect/disconnect/钩子错误），日志保存在 8806 进程内存环中（每用户最近 500 条，运行时重启后清空）；只读模式下也可用。
- `mcp__files__service_room_test`：连接 `/ws/room/<房间号>` 模拟多个 WebSocket 客户端，按 `join/send/wait/leave` 脚本收集每个客户端收到的消息，用于验证房间钩子。
