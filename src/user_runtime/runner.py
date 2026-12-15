"""用户轻服务沙箱子进程。

由运行时父进程（8806）按用户懒启动，通过 stdin/stdout 的行分隔 JSON 通信。
用户 JS 运行在 QuickJS 中，只能访问宿主显式注入的绑定：
- env.db      该用户独占的 SQLite 数据库（service_data/service.db）
- env.store   基于同一数据库的简单 KV
- env.crypto  sha256 / hmacSha256 / randomHex
- console     写入子进程 stderr，由父进程转发到服务日志

JS 代码没有任何文件系统、进程、socket 能力。父进程负责超时与进程回收。
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import sys
import time

MAX_SQL_CHARS = 20000
MAX_PARAM_CHARS = 200000
MAX_KEY_CHARS = 256
READ_KEYWORDS = {"SELECT", "WITH", "VALUES"}
WRITE_KEYWORDS = {"INSERT", "UPDATE", "DELETE", "REPLACE", "CREATE", "ALTER", "DROP"}


class FatalSandboxError(RuntimeError):
    """子进程无法继续安全运行（引擎级异常/内存耗尽等），由父进程重启。"""


def _strip_leading_comments(sql: str) -> str:
    text = sql.lstrip()
    while True:
        if text.startswith("--"):
            newline = text.find("\n")
            text = "" if newline < 0 else text[newline + 1:].lstrip()
            continue
        if text.startswith("/*"):
            end = text.find("*/")
            text = "" if end < 0 else text[end + 2:].lstrip()
            continue
        return text


def _first_keyword(sql: str) -> str:
    text = _strip_leading_comments(sql)
    match = re.match(r"[A-Za-z]+", text)
    return match.group(0).upper() if match else ""


def _json_value(value):
    if isinstance(value, bytes):
        return {"__base64__": base64.b64encode(value).decode("ascii")}
    return value


def _json_safe_row(row) -> dict:
    return {key: _json_value(row[key]) for key in row.keys()}


JS_RUNTIME = r"""
var __serviceModule = null;
var __result = null;
var __envCache = null;
var __roomOut = [];
var __roomRejects = [];

function __fmtArg(v) {
  if (typeof v === "string") return v;
  try {
    var s = JSON.stringify(v);
    return s === undefined ? String(v) : s;
  } catch (e) {
    return String(v);
  }
}

globalThis.console = {
  log: function () {
    var parts = [];
    for (var i = 0; i < arguments.length; i++) parts.push(__fmtArg(arguments[i]));
    __host_log("info", parts.join(" "));
  },
  info: function () { console.log.apply(null, arguments); },
  warn: function () {
    var parts = [];
    for (var i = 0; i < arguments.length; i++) parts.push(__fmtArg(arguments[i]));
    __host_log("warn", parts.join(" "));
  },
  error: function () {
    var parts = [];
    for (var i = 0; i < arguments.length; i++) parts.push(__fmtArg(arguments[i]));
    __host_log("error", parts.join(" "));
  }
};

(function () {
  "use strict";
  var module = { exports: {} };
  var exports = module.exports;
  /* __USER_CODE_BEGIN__ */
  __USER_CODE__
  /* __USER_CODE_END__ */
  __serviceModule = module.exports;
})();

function __parseHost(raw) {
  var out = JSON.parse(raw);
  if (!out || out.ok !== true) {
    throw new Error((out && out.error) || "宿主调用失败");
  }
  return out.data;
}

function __makeEnv() {
  var env = {
    user: __USER_NAME__,
    db: {
      query: function (sql, params) {
        return __parseHost(__host_sql("query", String(sql), JSON.stringify(params || [])));
      },
      get: function (sql, params) {
        var rows = this.query(sql, params);
        return rows.length ? rows[0] : null;
      },
      run: function (sql, params) {
        return __parseHost(__host_sql("run", String(sql), JSON.stringify(params || [])));
      }
    },
    store: {
      get: function (key, defaultValue) {
        var value = __parseHost(__host_sql("kv_get", String(key), "[]"));
        return value === null || value === undefined
          ? (defaultValue === undefined ? null : defaultValue)
          : value;
      },
      set: function (key, value) {
        __parseHost(__host_sql("kv_set", String(key), JSON.stringify(value === undefined ? null : value)));
      },
      remove: function (key) {
        __parseHost(__host_sql("kv_del", String(key), "[]"));
      },
      list: function (prefix) {
        return __parseHost(__host_sql("kv_list", String(prefix || ""), "[]"));
      }
    },
    crypto: {
      sha256: function (text) {
        return __host_crypto("sha256", String(text), "");
      },
      hmacSha256: function (secret, text) {
        return __host_crypto("hmac", String(secret), String(text));
      },
      randomHex: function (bytes) {
        return __host_crypto("random", String(bytes === undefined ? 16 : bytes), "");
      }
    },
    json: function (data, status, headers) {
      var h = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
      if (headers) {
        for (var k of Object.keys(headers)) h[String(k).toLowerCase()] = String(headers[k]);
      }
      return { status: status === undefined ? 200 : status, headers: h, json: data };
    },
    text: function (body, status, headers) {
      var h = { "content-type": "text/plain; charset=utf-8" };
      if (headers) {
        for (var k of Object.keys(headers)) h[String(k).toLowerCase()] = String(headers[k]);
      }
      return { status: status === undefined ? 200 : status, headers: h, body: String(body) };
    }
  };
  return env;
}

function __normalizeResponse(r) {
  if (r === undefined || r === null) {
    return { status: 204, headers: {}, body: "" };
  }
  if (typeof r === "string") {
    return { status: 200, headers: { "content-type": "text/plain; charset=utf-8" }, body: r };
  }
  if (typeof r === "object") {
    var status = 200;
    if (Number.isInteger(r.status)) status = r.status;
    var headers = {};
    if (r.headers && typeof r.headers === "object") {
      for (var k of Object.keys(r.headers)) {
        headers[String(k).toLowerCase()] = String(r.headers[k]);
      }
    }
    var body = "";
    if (Object.prototype.hasOwnProperty.call(r, "json")) {
      body = JSON.stringify(r.json === undefined ? null : r.json);
      if (!headers["content-type"]) headers["content-type"] = "application/json; charset=utf-8";
    } else if (Object.prototype.hasOwnProperty.call(r, "body")) {
      if (typeof r.body === "string") {
        body = r.body;
      } else if (r.body === undefined || r.body === null) {
        body = "";
      } else {
        body = JSON.stringify(r.body);
        if (!headers["content-type"]) headers["content-type"] = "application/json; charset=utf-8";
      }
    } else {
      body = JSON.stringify(r);
      if (!headers["content-type"]) headers["content-type"] = "application/json; charset=utf-8";
    }
    return { status: status, headers: headers, body: body };
  }
  return {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(r)
  };
}

async function __invoke(payloadJson) {
  __result = null;
  try {
    var payload = JSON.parse(payloadJson);
    var mod = __serviceModule;
    if (!mod || typeof mod.fetch !== "function") {
      throw new Error("service/main.js 需要导出 fetch(request, env)");
    }
    var req = {
      method: String(payload.method || "GET").toUpperCase(),
      path: String(payload.path || "/"),
      url: String(payload.url || ""),
      query: payload.query || {},
      headers: payload.headers || {},
      body: typeof payload.body === "string" ? payload.body : "",
      ip: String(payload.client_ip || ""),
      json: function () {
        return JSON.parse(this.body || "null");
      },
      text: function () {
        return this.body || "";
      }
    };
    if (!__envCache) __envCache = __makeEnv();
    var result = await mod.fetch(req, __envCache);
    __result = JSON.stringify({ ok: true, response: __normalizeResponse(result) });
  } catch (e) {
    var message = String(e && e.stack ? e.stack : e);
    if (message.length > 2000) message = message.slice(0, 2000);
    __result = JSON.stringify({ ok: false, error: message });
  }
}

function __roomConfig() {
  var mod = __serviceModule;
  var room = mod && mod.room;
  if (!room || typeof room !== "object") {
    return { hasRoom: false, tickMs: 0, maxClients: 2 };
  }
  var tick = Number(room.tickMs);
  var maxClients = Number(room.maxClients);
  return {
    hasRoom: true,
    tickMs: isFinite(tick) && tick > 0 ? tick : 0,
    maxClients: isFinite(maxClients) && maxClients > 0 ? Math.floor(maxClients) : 4
  };
}

function __room_describe() {
  try {
    var cfg = __roomConfig();
    return JSON.stringify({
      ok: true,
      has_room: cfg.hasRoom,
      tick_ms: cfg.tickMs,
      max_clients: cfg.maxClients
    });
  } catch (e) {
    return JSON.stringify({ ok: false, error: String(e && e.stack ? e.stack : e).slice(0, 1000) });
  }
}

async function __room_event(eventJson) {
  __result = null;
  __roomOut = [];
  __roomRejects = [];
  try {
    var ev = JSON.parse(eventJson);
    var mod = __serviceModule;
    var handlers = mod && mod.room;
    if (!handlers || typeof handlers !== "object") {
      throw new Error("service/main.js 未导出 room 钩子");
    }
    var closed = false;
    var room = {
      id: String(ev.room_id || ""),
      state: ev.state === undefined ? null : ev.state,
      clients: ev.clients || [],
      send: function (clientId, msg) {
        __roomOut.push({ to: String(clientId), msg: msg === undefined ? null : msg });
      },
      broadcast: function (msg, opts) {
        var except = opts && opts.except !== undefined && opts.except !== null ? String(opts.except) : null;
        __roomOut.push({ to: "*", except: except, msg: msg === undefined ? null : msg });
      },
      reject: function (clientId, detail) {
        __roomRejects.push({ id: String(clientId), detail: String(detail || "连接被拒绝") });
      },
      end: function () {
        closed = true;
      }
    };
    var env = __envCache || (__envCache = __makeEnv());
    var client = ev.client || null;
    var name = String(ev.event || "");
    var handler = null;
    if (name === "init") handler = handlers.init;
    else if (name === "join") handler = handlers.onJoin;
    else if (name === "message") handler = handlers.onMessage;
    else if (name === "leave") handler = handlers.onLeave;
    else if (name === "tick") handler = handlers.tick;
    if (typeof handler === "function") {
      if (name === "init") await handler(room, env);
      else if (name === "join") await handler(room, client, env);
      else if (name === "message") await handler(room, client, ev.message, env);
      else if (name === "leave") await handler(room, client, env);
      else if (name === "tick") await handler(room, env, Number(ev.dt) || 0);
    }
    __result = JSON.stringify({
      ok: true,
      state: room.state === undefined ? null : room.state,
      out: __roomOut,
      rejects: __roomRejects,
      closed: closed
    });
  } catch (e) {
    var message = String(e && e.stack ? e.stack : e);
    if (message.length > 2000) message = message.slice(0, 2000);
    __result = JSON.stringify({ ok: false, error: message });
  }
}
"""


def _prepare_user_code(source: str) -> str:
    code = source.lstrip("﻿")
    # 支持 ES module 风格 `export default ...`：在经典脚本包装内改写成 module.exports。
    match = re.search(r"(?m)^(\s*)export\s+default\s+", code)
    if match:
        code = code[:match.start()] + match.group(1) + "module.exports = " + code[match.end():]
    if re.search(r"(?m)^\s*(export|import)\b", code):
        raise ValueError("service/main.js 不支持 import/其他 export 语句，只支持默认导出或 module.exports")
    return code


class Sandbox:
    def __init__(self, args):
        import quickjs

        self.user = args.user
        self.service_dir = os.path.realpath(os.path.abspath(args.service_dir))
        self.entry = os.path.realpath(os.path.abspath(args.entry))
        self.db_path = os.path.abspath(args.db)
        self.max_rows = max(1, int(args.max_rows))
        self.max_db_bytes = max(1024, int(args.max_db_bytes))
        self.max_memory = max(8 * 1024 * 1024, int(args.max_memory))

        if not self._within(self.service_dir, self.entry):
            raise ValueError("服务入口不在服务目录内")
        if not os.path.isfile(self.entry):
            raise ValueError("service/main.js 不存在")
        with open(self.entry, "r", encoding="utf-8") as handle:
            source = handle.read()
        if len(source) > 512 * 1024:
            raise ValueError("service/main.js 太大（上限 512KB）")

        os.makedirs(os.path.dirname(self.db_path), exist_ok=True)
        self.conn = sqlite3.connect(self.db_path, timeout=5.0, isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA busy_timeout = 3000")
        self._ensure_kv_table()

        self.ctx = quickjs.Context()
        self.ctx.set_memory_limit(self.max_memory)
        self.ctx.set_max_stack_size(512 * 1024)
        self.ctx.add_callable("__host_sql", self._host_sql)
        self.ctx.add_callable("__host_crypto", self._host_crypto)
        self.ctx.add_callable("__host_log", self._host_log)

        code = _prepare_user_code(source)
        bootstrap = JS_RUNTIME.replace("__USER_CODE__", code).replace(
            "__USER_NAME__", json.dumps(self.user)
        )
        self.ctx.eval(bootstrap)

    @staticmethod
    def _within(base: str, target: str) -> bool:
        base = os.path.normcase(os.path.abspath(base))
        target = os.path.normcase(os.path.abspath(target))
        return target == base or target.startswith(base + os.sep)

    def _ensure_kv_table(self):
        self.conn.execute(
            "CREATE TABLE IF NOT EXISTS __kv (key TEXT PRIMARY KEY, "
            "value TEXT NOT NULL, updated_at INTEGER NOT NULL)"
        )

    # ---------- host bindings ----------

    def _host_log(self, level, text):
        message = str(text)
        if len(message) > 4000:
            message = message[:4000] + "...(truncated)"
        safe_level = str(level) if str(level) in ("info", "warn", "error") else "info"
        try:
            sys.stderr.write(f"[{safe_level}] {message}\n")
            sys.stderr.flush()
        except Exception:
            pass
        return None

    def _host_crypto(self, op, a, b):
        op = str(op)
        if op == "sha256":
            return hashlib.sha256(str(a).encode("utf-8")).hexdigest()
        if op == "hmac":
            return hmac.new(
                str(a).encode("utf-8"), str(b).encode("utf-8"), hashlib.sha256
            ).hexdigest()
        if op == "random":
            try:
                size = int(str(a))
            except ValueError:
                size = 16
            size = max(1, min(size, 64))
            return secrets.token_hex(size)
        raise ValueError("未知的 crypto 操作")

    @staticmethod
    def _ok(data) -> str:
        return json.dumps({"ok": True, "data": data}, ensure_ascii=False)

    @staticmethod
    def _err(message: str) -> str:
        return json.dumps({"ok": False, "error": str(message)[:500]}, ensure_ascii=False)

    def _db_size(self) -> int:
        try:
            total = os.path.getsize(self.db_path)
        except OSError:
            return 0
        return total

    def _host_sql(self, mode, sql, payload):
        try:
            mode = str(mode)
            if mode in ("kv_get", "kv_set", "kv_del", "kv_list"):
                return self._host_kv(mode, str(sql), str(payload))
            statement = str(sql)
            if not statement.strip():
                return self._err("SQL 不能为空")
            if len(statement) > MAX_SQL_CHARS:
                return self._err("SQL 过长")
            if len(str(payload)) > MAX_PARAM_CHARS:
                return self._err("SQL 参数过大")
            try:
                params = json.loads(str(payload) or "[]")
            except ValueError:
                return self._err("SQL 参数必须是数组")
            if not isinstance(params, list):
                return self._err("SQL 参数必须是数组")
            keyword = _first_keyword(statement)
            if mode == "query":
                if keyword not in READ_KEYWORDS:
                    return self._err("query 只允许 SELECT / WITH / VALUES 语句")
                cursor = self.conn.execute(statement, params)
                rows = cursor.fetchmany(self.max_rows + 1)
                cursor.close()
                if len(rows) > self.max_rows:
                    return self._err(f"查询结果超过 {self.max_rows} 行，请使用 LIMIT")
                return self._ok([_json_safe_row(row) for row in rows])
            if mode == "run":
                if keyword not in WRITE_KEYWORDS:
                    return self._err("run 只允许 INSERT/UPDATE/DELETE/REPLACE/CREATE/ALTER/DROP 语句")
                if self._db_size() >= self.max_db_bytes:
                    return self._err("数据库已达配额上限")
                cursor = self.conn.execute(statement, params)
                result = {
                    "changes": cursor.rowcount if cursor.rowcount is not None else 0,
                    "lastInsertRowid": cursor.lastrowid,
                }
                cursor.close()
                if self._db_size() > self.max_db_bytes:
                    return self._err("数据库已达配额上限，本次写入可能超出限制")
                return self._ok(result)
            return self._err("未知的数据库操作")
        except sqlite3.Error as exc:
            return self._err(f"SQL 错误: {exc}")
        except Exception as exc:
            return self._err(str(exc))

    def _host_kv(self, mode, key, payload):
        if len(key) > MAX_KEY_CHARS:
            return self._err("key 过长")
        try:
            self._ensure_kv_table()
            if mode == "kv_get":
                row = self.conn.execute(
                    "SELECT value FROM __kv WHERE key = ?", (key,)
                ).fetchone()
                if row is None:
                    return self._ok(None)
                return self._ok(json.loads(row["value"]))
            if mode == "kv_set":
                if self._db_size() >= self.max_db_bytes:
                    return self._err("数据库已达配额上限")
                try:
                    value = json.loads(payload or "null")
                except ValueError:
                    return self._err("存储值无法序列化为 JSON")
                text = json.dumps(value, ensure_ascii=False)
                if len(text) > 512 * 1024:
                    return self._err("单个存储值过大（上限 512KB）")
                self.conn.execute(
                    "INSERT INTO __kv (key, value, updated_at) VALUES (?, ?, ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                    (key, text, int(time.time())),
                )
                if self._db_size() > self.max_db_bytes:
                    return self._err("数据库已达配额上限")
                return self._ok(True)
            if mode == "kv_del":
                cursor = self.conn.execute("DELETE FROM __kv WHERE key = ?", (key,))
                return self._ok({"changes": cursor.rowcount})
            if mode == "kv_list":
                escaped = key.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
                rows = self.conn.execute(
                    "SELECT key, value FROM __kv WHERE key LIKE ? ESCAPE '\\' ORDER BY key LIMIT ?",
                    (escaped + "%", self.max_rows),
                ).fetchall()
                return self._ok([{"key": r["key"], "value": json.loads(r["value"])} for r in rows])
            return self._err("未知的存储操作")
        except sqlite3.Error as exc:
            return self._err(f"存储错误: {exc}")
        except Exception as exc:
            return self._err(str(exc))

    # ---------- invocation ----------

    def invoke(self, request: dict) -> dict:
        payload = {
            "method": str(request.get("method") or "GET").upper(),
            "path": str(request.get("path") or "/"),
            "url": str(request.get("url") or ""),
            "query": request.get("query") if isinstance(request.get("query"), dict) else {},
            "headers": request.get("headers") if isinstance(request.get("headers"), dict) else {},
            "body": request.get("body") if isinstance(request.get("body"), str) else "",
            "client_ip": str(request.get("client_ip") or ""),
        }
        try:
            self.ctx.eval("__invoke(" + json.dumps(json.dumps(payload, ensure_ascii=False)) + ")")
            jobs = 0
            while self.ctx.execute_pending_job():
                jobs += 1
                if jobs > 200000:
                    raise FatalSandboxError("服务代码产生了过多的异步任务")
            raw = self.ctx.eval("__result")
        except FatalSandboxError:
            raise
        except Exception as exc:
            raise FatalSandboxError(f"JS 引擎异常: {exc}") from exc

        if not raw:
            raise FatalSandboxError("服务代码未返回结果")
        try:
            data = json.loads(str(raw))
        except ValueError as exc:
            raise FatalSandboxError("服务代码返回值无法序列化") from exc
        if not data.get("ok"):
            error = str(data.get("error") or "服务代码异常")[:2000]
            body = json.dumps({"detail": "服务代码异常", "error": error}, ensure_ascii=False).encode("utf-8")
            return {
                "status": 500,
                "headers": {"content-type": "application/json; charset=utf-8", "cache-control": "no-store"},
                "body_b64": base64.b64encode(body).decode("ascii"),
            }
        response = data.get("response") or {}
        try:
            status = int(response.get("status", 200))
        except (TypeError, ValueError):
            status = 200
        if status < 100 or status > 599:
            status = 200
        headers = {}
        raw_headers = response.get("headers")
        if isinstance(raw_headers, dict):
            for key, value in raw_headers.items():
                headers[str(key).lower()] = str(value)
        body_text = response.get("body")
        if not isinstance(body_text, str):
            body_text = ""
        body = body_text.encode("utf-8")
        return {
            "status": status,
            "headers": headers,
            "body_b64": base64.b64encode(body).decode("ascii"),
        }

    # ---------- realtime rooms ----------

    def _eval_room_json(self, code: str) -> dict:
        try:
            self.ctx.eval(code)
            jobs = 0
            while self.ctx.execute_pending_job():
                jobs += 1
                if jobs > 200000:
                    raise FatalSandboxError("服务代码产生了过多的异步任务")
            raw = self.ctx.eval("__result")
        except FatalSandboxError:
            raise
        except Exception as exc:
            raise FatalSandboxError(f"JS 引擎异常: {exc}") from exc
        if not raw:
            raise FatalSandboxError("服务代码未返回结果")
        try:
            data = json.loads(str(raw))
        except ValueError as exc:
            raise FatalSandboxError("服务代码返回值无法序列化") from exc
        if not isinstance(data, dict):
            raise FatalSandboxError("服务代码返回值格式错误")
        return data

    def room_describe(self) -> dict:
        try:
            raw = self.ctx.eval("__room_describe()")
        except Exception as exc:
            raise FatalSandboxError(f"JS 引擎异常: {exc}") from exc
        try:
            data = json.loads(str(raw))
        except (TypeError, ValueError) as exc:
            raise FatalSandboxError("房间配置无法解析") from exc
        if not data.get("ok"):
            return {"ok": False, "error": str(data.get("error") or "房间配置错误")[:1000]}
        return {
            "ok": True,
            "has_room": bool(data.get("has_room")),
            "tick_ms": int(data.get("tick_ms") or 0),
            "max_clients": int(data.get("max_clients") or 2),
        }

    def room_event(self, event: dict) -> dict:
        payload = json.dumps(event, ensure_ascii=False)
        data = self._eval_room_json("__room_event(" + json.dumps(payload) + ");")
        if not data.get("ok"):
            return {"ok": False, "error": str(data.get("error") or "房间钩子异常")[:2000]}
        out = []
        raw_out = data.get("out")
        if isinstance(raw_out, list):
            for item in raw_out[:200]:
                if isinstance(item, dict) and "msg" in item:
                    out.append({
                        "to": str(item.get("to") or "*"),
                        "except": str(item["except"]) if item.get("except") is not None else None,
                        "msg": item.get("msg"),
                    })
        rejects = []
        raw_rejects = data.get("rejects")
        if isinstance(raw_rejects, list):
            for item in raw_rejects[:50]:
                if isinstance(item, dict) and item.get("id"):
                    rejects.append({
                        "id": str(item.get("id")),
                        "detail": str(item.get("detail") or "连接被拒绝")[:300],
                    })
        return {
            "ok": True,
            "state": data.get("state"),
            "out": out,
            "rejects": rejects,
            "closed": bool(data.get("closed")),
        }


def _emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def parse_args():
    parser = argparse.ArgumentParser(description="用户轻服务沙箱子进程")
    parser.add_argument("--user", required=True)
    parser.add_argument("--service-dir", required=True)
    parser.add_argument("--entry", required=True)
    parser.add_argument("--db", required=True)
    parser.add_argument("--max-memory", type=int, default=64 * 1024 * 1024)
    parser.add_argument("--max-rows", type=int, default=1000)
    parser.add_argument("--max-db-bytes", type=int, default=20 * 1024 * 1024)
    return parser.parse_args()


def main():
    try:
        sys.stdin.reconfigure(encoding="utf-8")
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    args = parse_args()
    try:
        sandbox = Sandbox(args)
    except Exception as exc:
        _emit({"ready": False, "error": str(exc)[:1000]})
        return

    _emit({"ready": True})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except ValueError:
            continue
        op = message.get("op")
        if op == "shutdown":
            break
        if op == "invoke":
            message_id = message.get("id")
            try:
                response = sandbox.invoke(message.get("request") or {})
            except FatalSandboxError as exc:
                _emit({"id": message_id, "ok": False, "error": str(exc)[:1000], "fatal": True})
                return
            except Exception as exc:
                _emit({"id": message_id, "ok": False, "error": f"内部错误: {exc}"[:1000], "fatal": True})
                return
            _emit({"id": message_id, "ok": True, "response": response})
            continue
        if op == "room_describe":
            message_id = message.get("id")
            try:
                result = sandbox.room_describe()
            except FatalSandboxError as exc:
                _emit({"id": message_id, "ok": False, "error": str(exc)[:1000], "fatal": True})
                return
            except Exception as exc:
                _emit({"id": message_id, "ok": False, "error": f"内部错误: {exc}"[:1000], "fatal": True})
                return
            _emit({"id": message_id, "ok": True, "result": result})
            continue
        if op == "room_event":
            message_id = message.get("id")
            try:
                result = sandbox.room_event(message.get("event") or {})
            except FatalSandboxError as exc:
                _emit({"id": message_id, "ok": False, "error": str(exc)[:1000], "fatal": True})
                return
            except Exception as exc:
                _emit({"id": message_id, "ok": False, "error": f"内部错误: {exc}"[:1000], "fatal": True})
                return
            _emit({"id": message_id, "ok": True, "result": result})
            continue
        continue


if __name__ == "__main__":
    main()
