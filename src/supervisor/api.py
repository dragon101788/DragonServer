"""监管 API：供 8800 的 AI 工具和本机管理页调用。

这个路由只依赖 ProcessManager，不 import src.agent，保证 8804 瘦身后
仍然可以独立提供进程控制能力。
"""

import asyncio
import copy
import json
import secrets
import socket

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from src import aliyun_config, notify_config
from src.agent.notify import notification_status, send_notification
from src.aliyun_dns import AliyunDnsError, describe_records

from .config import SupervisorConfig
from .hub import SupervisorEventHub
from .ssl_status import ssl_status as get_ssl_status
from .token import TOKEN_HEADER, load_token


def _require_token(request, token):
    supplied = request.headers.get(TOKEN_HEADER) or ""
    if not supplied:
        authorization = request.headers.get("authorization") or ""
        if authorization.lower().startswith("bearer "):
            supplied = authorization[7:].strip()
    if not supplied or not secrets.compare_digest(supplied, token):
        raise HTTPException(status_code=401, detail="无效的监管 token")
    return supplied


async def _json_body(request):
    raw = await request.body()
    if not raw:
        return {}
    try:
        value = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise HTTPException(status_code=400, detail="请求体必须是有效的 UTF-8 JSON")
    if not isinstance(value, dict):
        raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")
    return value


def _program_names(process_manager):
    try:
        return set(process_manager.programs.keys())
    except Exception:
        return set()


def _allocate_port(process_manager, start, end, reserved):
    used = set()
    for _name, program in list(process_manager.programs.items()):
        try:
            port = process_manager.infer_port(program)
        except Exception:
            port = None
        if port:
            used.add(int(port))

    for port in range(int(start), int(end) + 1):
        if port in reserved or port in used:
            continue
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                sock.settimeout(0.2)
                if sock.connect_ex(("127.0.0.1", port)) == 0:
                    continue
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                sock.bind(("127.0.0.1", port))
            return port
        except OSError:
            continue
    return None


def create_supervisor_router(process_manager, token=None, hub=None, task_scheduler=None):
    token = token or load_token()
    hub = hub or SupervisorEventHub(process_manager, task_scheduler=task_scheduler)
    router = APIRouter(prefix="/api/supervisor")

    @router.get("/events/stream")
    async def events_stream(request: Request, service: str = ""):
        supplied = (
            request.headers.get(TOKEN_HEADER)
            or request.query_params.get("token")
            or ""
        )
        if not supplied or not secrets.compare_digest(supplied, token):
            raise HTTPException(status_code=401, detail="无效的监管 token")

        queue = hub.subscribe(asyncio.get_running_loop())
        wanted = str(service or "").strip()

        async def generate():
            try:
                yield ": connected\n\n"
                while True:
                    try:
                        item = await asyncio.wait_for(queue.get(), timeout=15)
                    except asyncio.TimeoutError:
                        yield ": ping\n\n"
                        continue
                    if wanted and item.get("name") != wanted:
                        continue
                    yield "data: " + json.dumps(item, ensure_ascii=False) + "\n\n"
            finally:
                hub.unsubscribe(queue)

        return StreamingResponse(
            generate(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
            },
        )

    @router.get("/health")
    async def health():
        # 只暴露最小信息，便于本机探活；不返回配置或环境变量。
        return {
            "status": "ok",
            "service": "supervisor",
            "programs": len(_program_names(process_manager)),
        }

    @router.get("/services")
    async def list_services(request: Request):
        _require_token(request, token)
        names = list(process_manager.programs.keys())
        services = []
        for name in names:
            snapshot = process_manager.get_service_snapshot(name)
            if snapshot is not None:
                services.append(snapshot)
        return {"services": services}

    @router.get("/services/{name}")
    async def get_service(request: Request, name: str):
        _require_token(request, token)
        snapshot = process_manager.get_service_snapshot(name)
        if snapshot is None:
            raise HTTPException(status_code=404, detail="服务不存在")
        return snapshot

    @router.get("/services/{name}/logs")
    async def get_service_logs(request: Request, name: str, lines: int = 100):
        _require_token(request, token)
        if name not in _program_names(process_manager):
            raise HTTPException(status_code=404, detail="服务不存在")
        try:
            return await asyncio.to_thread(
                process_manager.get_service_logs, name, max(1, min(int(lines), 2000))
            )
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc))

    @router.post("/services/{name}/action")
    async def service_action(request: Request, name: str):
        _require_token(request, token)
        if name not in _program_names(process_manager):
            raise HTTPException(status_code=404, detail="服务不存在")
        body = await _json_body(request)
        action = str(body.get("action") or "").strip().lower()
        if action not in ("start", "stop", "restart"):
            raise HTTPException(status_code=400, detail="action 只能是 start/stop/restart")

        try:
            if action == "start":
                ok = await asyncio.to_thread(
                    process_manager.start_process_by_name, name
                )
            elif action == "stop":
                ok = await asyncio.to_thread(
                    process_manager.stop_process_by_name, name, 3
                )
            else:
                ok = await asyncio.to_thread(
                    process_manager.restart_process_by_name, name
                )
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc))

        return {"name": name, "action": action, "ok": bool(ok)}

    @router.get("/programs")
    async def list_programs(request: Request):
        _require_token(request, token)
        programs = []
        for name, program in list(process_manager.programs.items()):
            item = copy.deepcopy(dict(program))
            item["name"] = name
            programs.append(item)
        return {"programs": programs}

    @router.post("/programs")
    async def add_program(request: Request):
        _require_token(request, token)
        body = await _json_body(request)
        name = str(body.get("name") or "").strip()
        if not name:
            raise HTTPException(status_code=400, detail="name 不能为空")
        if name in _program_names(process_manager):
            raise HTTPException(status_code=409, detail=f"服务已存在: {name}")
        body["name"] = name
        try:
            process_manager.add_program(body)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        return {"ok": True, "name": name, "program": body}

    @router.patch("/programs/{name}")
    async def update_program(request: Request, name: str):
        _require_token(request, token)
        if name not in _program_names(process_manager):
            raise HTTPException(status_code=404, detail="服务不存在")
        body = await _json_body(request)
        try:
            result = process_manager.update_program(name, body)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc))
        return {"ok": True, **(result or {})}

    @router.delete("/programs/{name}")
    async def remove_program(request: Request, name: str):
        _require_token(request, token)
        if name not in _program_names(process_manager):
            raise HTTPException(status_code=404, detail="服务不存在")
        try:
            process_manager.remove_program(name)
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc))
        return {"ok": True, "name": name}

    email_lock = asyncio.Lock()

    def _email_overrides(body: dict) -> dict:
        allowed = {
            "enabled", "dry_run", "host", "port", "use_ssl", "use_starttls",
            "username", "password", "from", "to", "subject_prefix",
            "send_analysis_followup", "clear_password",
        }
        return {key: value for key, value in (body or {}).items() if key in allowed}

    @router.get("/notifications/status")
    async def notifications_status(request: Request):
        _require_token(request, token)
        payload = notify_config.status_payload()
        email = payload.get("email") or {}
        alerts = payload.get("alerts") or {}
        return {
            "enabled": bool(alerts.get("enabled", True)),
            "email_enabled": bool(email.get("enabled")),
            "dry_run": bool(email.get("dry_run", True)),
            "configured": bool(email.get("configured")),
            "error": email.get("error") or "",
            "recipient_count": int(email.get("recipient_count") or 0),
        }

    @router.get("/notifications/config")
    async def notifications_config(request: Request):
        _require_token(request, token)
        return notify_config.status_payload()

    @router.put("/notifications/config")
    async def update_notifications_config(request: Request):
        _require_token(request, token)
        body = await _json_body(request)
        try:
            async with email_lock:
                return await asyncio.to_thread(notify_config.save_email, body)
        except notify_config.NotifyConfigError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from None

    @router.post("/notifications/test")
    async def notifications_test(request: Request):
        _require_token(request, token)
        body = await _json_body(request)
        overrides = _email_overrides(body)
        return await notify_config.test_email(
            overrides,
            subject="测试邮件",
            body_text=(
                "这是一封 DragonServer 监管告警测试邮件。\n\n"
                "收到它说明 8804 的基础邮件通道可用。"
            ),
        )

    @router.get("/ssl/status")
    async def ssl_status(request: Request):
        _require_token(request, token)
        return get_ssl_status(task_scheduler)

    @router.post("/ssl/check")
    async def ssl_check(request: Request):
        _require_token(request, token)
        if task_scheduler is None:
            raise HTTPException(status_code=503, detail="任务调度器未启动")
        try:
            started = task_scheduler.run_now("ssl-renew")
        except KeyError:
            raise HTTPException(status_code=404, detail="SSL 任务不存在")
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc))
        return {"started": bool(started)}

    # ---------- 阿里云配置（与 8800 服务器设置共用 config/aliyun.py） ----------
    aliyun_lock = asyncio.Lock()

    def _aliyun_error(exc):
        return HTTPException(status_code=exc.status_code, detail=str(exc))

    @router.get("/aliyun")
    async def aliyun_status(request: Request):
        _require_token(request, token)
        return aliyun_config.status_payload()

    @router.put("/aliyun")
    async def update_aliyun(request: Request):
        _require_token(request, token)
        body = await _json_body(request)
        updates = {}
        try:
            if body.get("access_key_id") not in (None, ""):
                updates["access_key"] = aliyun_config.validate_access_key(
                    str(body.get("access_key_id"))
                )
            if body.get("secret_key") not in (None, ""):
                updates["secret_key"] = aliyun_config.validate_secret(
                    str(body.get("secret_key"))
                )
            if body.get("region_id") not in (None, ""):
                updates["region_id"] = aliyun_config.validate_region(
                    str(body.get("region_id"))
                )
        except aliyun_config.AliyunConfigError as exc:
            raise _aliyun_error(exc) from None

        if not updates:
            raise HTTPException(status_code=400, detail="没有需要保存的修改")

        async with aliyun_lock:
            try:
                changed = aliyun_config.rewrite_config(updates)
            except aliyun_config.AliyunConfigError as exc:
                raise _aliyun_error(exc) from None

        payload = aliyun_config.status_payload()
        payload["changed"] = changed
        return payload

    @router.post("/aliyun/test")
    async def test_aliyun(request: Request):
        _require_token(request, token)
        body = await _json_body(request)
        cfg = aliyun_config.load_config()
        saved_access, saved_secret, saved_token = aliyun_config.credentials(cfg)

        access = str(body.get("access_key_id") or "").strip() or saved_access
        secret = str(body.get("secret_key") or "").strip() or saved_secret
        if not access or not secret:
            return {"ok": False, "message": "尚未配置 AccessKey ID 和 Secret"}
        try:
            if body.get("access_key_id"):
                access = aliyun_config.validate_access_key(access)
            if body.get("secret_key"):
                secret = aliyun_config.validate_secret(secret)
        except aliyun_config.AliyunConfigError as exc:
            raise _aliyun_error(exc) from None

        domain = aliyun_config.domain_for_dns(cfg)
        if not domain:
            return {"ok": False, "message": "配置里没有可用于验证的域名"}
        try:
            result = await asyncio.to_thread(
                describe_records, access, secret, domain, saved_token
            )
        except AliyunDnsError as exc:
            return {"ok": False, "message": str(exc), "code": exc.code}
        return {
            "ok": True,
            "message": f"连接成功：{domain} 共 {result['total']} 条解析记录",
            "domain": domain,
            "total": result["total"],
        }

    @router.get("/aliyun/dns-records")
    async def aliyun_dns_records(request: Request):
        _require_token(request, token)
        cfg = aliyun_config.load_config()
        access, secret, security_token = aliyun_config.credentials(cfg)
        if not access or not secret:
            raise HTTPException(status_code=400, detail="尚未配置 AccessKey")
        domain = aliyun_config.domain_for_dns(cfg)
        if not domain:
            raise HTTPException(status_code=400, detail="配置里没有可用于验证的域名")
        try:
            result = await asyncio.to_thread(
                describe_records, access, secret, domain, security_token
            )
        except AliyunDnsError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from None
        return {"domain": domain, **result}

    @router.get("/tasks")
    async def list_tasks(request: Request):
        _require_token(request, token)
        if task_scheduler is None:
            return {"tasks": []}
        return {"tasks": task_scheduler.list_tasks()}

    @router.get("/tasks/{task_id}")
    async def get_task(request: Request, task_id: str):
        _require_token(request, token)
        if task_scheduler is None:
            raise HTTPException(status_code=503, detail="任务调度器未启动")
        task = task_scheduler.describe_task(task_id)
        if task is None:
            raise HTTPException(status_code=404, detail="任务不存在")
        return task

    @router.post("/tasks")
    async def add_task(request: Request):
        _require_token(request, token)
        if task_scheduler is None:
            raise HTTPException(status_code=503, detail="任务调度器未启动")
        body = await _json_body(request)
        try:
            return task_scheduler.add_task(body)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc))

    @router.patch("/tasks/{task_id}")
    async def update_task(request: Request, task_id: str):
        _require_token(request, token)
        if task_scheduler is None:
            raise HTTPException(status_code=503, detail="任务调度器未启动")
        body = await _json_body(request)
        try:
            return task_scheduler.update_task(task_id, body)
        except KeyError:
            raise HTTPException(status_code=404, detail="任务不存在")
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc))

    @router.delete("/tasks/{task_id}")
    async def remove_task(request: Request, task_id: str):
        _require_token(request, token)
        if task_scheduler is None:
            raise HTTPException(status_code=503, detail="任务调度器未启动")
        try:
            ok = task_scheduler.remove_task(task_id)
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc))
        if not ok:
            raise HTTPException(status_code=404, detail="任务不存在")
        return {"ok": True, "id": task_id}

    @router.post("/tasks/{task_id}/run")
    async def run_task(request: Request, task_id: str):
        _require_token(request, token)
        if task_scheduler is None:
            raise HTTPException(status_code=503, detail="任务调度器未启动")
        try:
            started = task_scheduler.run_now(task_id)
        except KeyError:
            raise HTTPException(status_code=404, detail="任务不存在")
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc))
        if not started:
            raise HTTPException(status_code=409, detail="任务正在运行")
        return {"started": True, "id": task_id}

    @router.post("/tasks/{task_id}/stop")
    async def stop_task(request: Request, task_id: str):
        _require_token(request, token)
        if task_scheduler is None:
            raise HTTPException(status_code=503, detail="任务调度器未启动")
        stopped = task_scheduler.stop_task(task_id)
        return {"stopped": bool(stopped), "id": task_id}

    @router.get("/tasks/{task_id}/logs")
    async def task_logs(request: Request, task_id: str, lines: int = 300):
        _require_token(request, token)
        if task_scheduler is None:
            raise HTTPException(status_code=503, detail="任务调度器未启动")
        try:
            return task_scheduler.get_logs(task_id, max(1, min(int(lines), 2000)))
        except KeyError:
            raise HTTPException(status_code=404, detail="任务不存在")
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc))

    @router.get("/ports/allocate")
    async def allocate_port(
        request: Request, start: int = 9000, end: int = 9999, reserved: str = ""
    ):
        _require_token(request, token)
        reserved_ports = set()
        for part in str(reserved or "").split(","):
            part = part.strip()
            if not part:
                continue
            try:
                reserved_ports.add(int(part))
            except ValueError:
                continue
        try:
            port = await asyncio.to_thread(
                _allocate_port, process_manager, start, end, reserved_ports
            )
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc))
        if port is None:
            raise HTTPException(status_code=409, detail="没有可用端口")
        return {"port": port}

    return router
