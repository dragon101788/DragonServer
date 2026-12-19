"""Agent REST + WebSocket 接口。"""

import asyncio
import importlib.metadata
import json
import os
import uuid

from fastapi import APIRouter, File, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse

from src.account import can_use_ai_chat, is_superadmin, verfiy_by_request

from . import events
from .prompts import load_prompt_template
from .uploads import (
    MAX_FILE_BYTES, is_image_media, make_stored_name, media_for_file,
    resolve_stored, sanitize_display_name, uploads_dir,
)

MAX_UPLOAD = 200 * 1024 * 1024

# @ 文件引用：只搜索项目/工作区，跳过依赖、构建产物与敏感目录。
FILE_SEARCH_SKIP_DIRS = {
    ".git", ".venv", "venv", "env", "node_modules", "__pycache__",
    ".pytest_cache", ".mypy_cache", ".ruff_cache", ".next", ".nuxt",
    ".cache", ".idea", ".vscode", "dist", "build", "target", "release",
    "log", "logs", "cache", "tmp", "temp", "history", "users",
    ".claude", "account", "config", "data",
}
FILE_SEARCH_SKIP_FILES = {".env", "settings.json"}
FILE_SEARCH_MAX_ENTRIES = 20000
FILE_SEARCH_MAX_DEPTH = 8


def _search_project_files(risk, cwd, query, limit=20):
    """在项目目录内按路径子串搜索文件，跳过依赖/构建/敏感目录。"""
    base_depth = cwd.rstrip(os.sep).count(os.sep)
    matches = []
    scanned = 0
    stopped = False
    for root, dirs, names in os.walk(cwd):
        depth = root.rstrip(os.sep).count(os.sep) - base_depth
        dirs[:] = sorted(
            name for name in dirs
            if name not in FILE_SEARCH_SKIP_DIRS and not name.startswith(".")
        )
        if depth >= FILE_SEARCH_MAX_DEPTH:
            dirs[:] = []
        for name in names:
            scanned += 1
            if scanned > FILE_SEARCH_MAX_ENTRIES:
                stopped = True
                break
            if name in FILE_SEARCH_SKIP_FILES:
                continue
            full = os.path.join(root, name)
            if risk.sensitive_reason(full):
                continue
            rel = os.path.relpath(full, cwd).replace(os.sep, "/")
            lowered = rel.lower()
            if query not in lowered:
                continue
            if name.lower().startswith(query):
                score = 0
            elif lowered.startswith(query):
                score = 1
            else:
                score = 2
            matches.append((score, len(rel), rel))
        if stopped:
            break
    matches.sort()
    return [rel for _, _, rel in matches[:limit]]


async def _auth(request):
    # 允许局域网访问，但必须通过账号鉴权（guest 不算），由 verfiy_by_request 校验。
    await verfiy_by_request(request)
    username = getattr(request, "username", None)
    if not username or username == "guest":
        raise HTTPException(status_code=401, detail="需要登录用户")
    if not can_use_ai_chat(username):
        raise HTTPException(status_code=403, detail="管理员未开启该用户的 AI 对话")
    return username


async def _require_superadmin(request):
    username = await _auth(request)
    if not is_superadmin(username):
        raise HTTPException(status_code=403, detail="仅 SuperAdmin 可管理主机与托管服务")
    return username


async def _inbox_auth(request):
    """消息中心鉴权：任意已登录非 guest 用户均可使用。"""
    await verfiy_by_request(request)
    username = getattr(request, "username", None)
    if not username or username == "guest":
        raise HTTPException(status_code=401, detail="需要登录用户")
    return username


async def _json_body(request):
    body = await request.body()
    if not body:
        return {}
    try:
        return json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise HTTPException(status_code=400, detail="请求体必须是有效的 UTF-8 JSON")


def _push(conn, tag, body):
    conn.push({"tag": tag, "body": events.redact_obj(body)})


async def _writer(conn):
    try:
        while conn.alive:
            message = await conn.queue.get()
            await conn.websocket.send_json(message)
    except Exception:
        conn.alive = False


def _virtual_path_for_host(username, host_path):
    """把服务器主机路径反查为用户的 WebDAV 虚拟路径（供前端跳转到工作空间等目录）。"""
    if not host_path:
        return ""
    try:
        from src.webdav.WebdavService import get_user_config

        cfg = get_user_config(username) or {}
    except Exception:
        return ""
    try:
        target = os.path.normcase(os.path.abspath(host_path))
        entries = []
        primary = cfg.get("path")
        if primary:
            entries.append(("", os.path.abspath(str(primary))))
        for vpath, item in (cfg.get("virtual_paths") or {}).items():
            base = item.get("path") if isinstance(item, dict) else None
            if base:
                entries.append((str(vpath or ""), os.path.abspath(str(base))))
        best = None
        for prefix, base in entries:
            norm_base = os.path.normcase(base)
            if target == norm_base or target.startswith(norm_base.rstrip(os.sep) + os.sep):
                if best is None or len(norm_base) > len(best[0]):
                    best = (norm_base, prefix, base)
        if not best:
            return ""
        base = best[2]
        rel = os.path.relpath(os.path.abspath(host_path), base).replace("\\", "/")
        prefix = str(best[1]).strip("/")
        full = "/" + prefix if prefix else "/"
        if rel and rel != ".":
            full = full.rstrip("/") + "/" + rel
        return full
    except Exception:
        return ""


def create_agent_router(service):
    router = APIRouter()

    # ---------- REST ----------
    @router.get("/api/agent/health")
    async def agent_health(request: Request):
        username = await _auth(request)
        info = service.config.public_info()
        info["is_superadmin"] = is_superadmin(username)
        info["default_effort"] = service.config.effort or ""
        info["workspace_virtual_path"] = _virtual_path_for_host(
            username, info.get("workspace_root")
        )
        try:
            info["sdk_version"] = importlib.metadata.version("claude-agent-sdk")
        except Exception:
            info["sdk_version"] = ""
        info["started"] = service.started
        return info

    @router.get("/api/agent/prompt")
    async def get_agent_prompt(request: Request):
        username = await _auth(request)
        admin = is_superadmin(username)
        saved = service.config.user_agent_prompt(username)
        return {
            "prompt": saved,
            "template": load_prompt_template(admin),
            "is_custom": bool(saved.strip()),
            "is_superadmin": admin,
            "file": f"account/{username}/agent_prompt.md",
        }

    @router.post("/api/agent/prompt")
    async def save_agent_prompt(request: Request):
        username = await _auth(request)
        body = await _json_body(request)
        prompt = body.get("prompt", "")
        if not isinstance(prompt, str):
            raise HTTPException(status_code=400, detail="提示词必须是字符串")
        if len(prompt) > 20000:
            raise HTTPException(status_code=400, detail="提示词过长（最多 20000 字符）")
        path = service.config.user_agent_prompt_path(username)
        if not path:
            raise HTTPException(status_code=400, detail="用户名不合法")
        try:
            if prompt.strip():
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, "w", encoding="utf-8", newline="\n") as f:
                    f.write(prompt)
            elif os.path.exists(path):
                # 空内容表示删除自定义文件，回到内置模板。
                os.remove(path)
        except OSError as e:
            raise HTTPException(status_code=500, detail=f"保存提示词失败：{e}")
        await service.apply_user_prompt(username)
        return {"message": "已保存", "is_custom": bool(prompt.strip())}

    @router.get("/api/agent/preferences")
    async def get_agent_preferences(request: Request):
        username = await _auth(request)
        return service.config.user_agent_settings(username)

    @router.post("/api/agent/preferences")
    async def save_agent_preferences(request: Request):
        username = await _auth(request)
        body = await _json_body(request)
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")
        before = service.config.user_agent_settings(username)
        try:
            result = service.config.save_user_agent_settings(username, body)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        # 模型/推理/回复语言/写权限都会影响 SDK client（系统提示词与工具列表），
        # 变化时让已有会话下回合重建。
        changed = any(
            before.get(key) != result.get(key)
            for key in (
                "model", "effort", "language", "file_write",
                "server_ai", "local_ai", "p2p_ai", "client_ai_caps",
            )
        )
        if changed:
            service.apply_user_settings(username)
        return result

    @router.get("/api/agent/conversations")
    async def list_conversations(request: Request):
        username = await _auth(request)
        return {"conversations": service.list_conversations(username)}

    @router.post("/api/agent/conversations")
    async def create_conversation(request: Request):
        username = await _auth(request)
        body = await request.json() if await request.body() else {}
        try:
            conv = service.create_conversation(
                username, body.get("title"), body.get("context_path"),
                body.get("client_target"), body.get("client_dir"),
            )
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        service.broker.publish_user(username, events.EV_CONVERSATION_CREATED, conv)
        return conv

    @router.get("/api/agent/conversations/{conversation_id}/history")
    async def conversation_history(request: Request, conversation_id: str):
        username = await _auth(request)
        try:
            return service.get_history(username, conversation_id)
        except ValueError as e:
            raise HTTPException(status_code=404, detail=str(e))

    @router.get("/api/agent/files")
    async def search_files(request: Request):
        """为 @ 文件引用搜索会话工作目录下的文件。"""
        username = await _auth(request)
        if not is_superadmin(username):
            # 普通用户只有 WebDAV 虚拟路径，不暴露本机文件列表。
            return {"files": []}
        conversation_id = request.query_params.get("conversation_id") or ""
        query = (request.query_params.get("q") or "").strip().lower()
        if not query or len(query) > 200:
            return {"files": []}
        storage = service.storage_for(username)
        conv = (
            storage.get_conversation(conversation_id, username)
            if conversation_id else None
        )
        cwd = os.path.abspath(str((conv or {}).get("cwd") or service.config.project_root))
        if not os.path.isdir(cwd) or not service.risk.inside_roots(cwd):
            return {"files": []}

        matches = _search_project_files(service.risk, cwd, query)
        return {
            "files": [
                {"path": rel, "name": rel.rsplit("/", 1)[-1]}
                for rel in matches
            ]
        }

    @router.post("/api/agent/conversations/{conversation_id}/rename")
    async def rename_conversation(request: Request, conversation_id: str):
        username = await _auth(request)
        body = await request.json()
        try:
            conv = service.rename_conversation(username, conversation_id, body.get("title"))
        except ValueError as e:
            raise HTTPException(status_code=404, detail=str(e))
        service.broker.publish_user(username, events.EV_CONVERSATION_UPDATED, conv)
        return conv

    @router.post("/api/agent/conversations/{conversation_id}/delete")
    async def delete_conversation(request: Request, conversation_id: str):
        username = await _auth(request)
        try:
            service.delete_conversation(username, conversation_id)
        except ValueError as e:
            raise HTTPException(status_code=404, detail=str(e))
        except RuntimeError as e:
            raise HTTPException(status_code=409, detail=str(e))
        service.broker.publish_user(username, events.EV_CONVERSATION_DELETED,
                                   {"conversation_id": conversation_id})
        return {"ok": True}

    @router.post("/api/agent/conversations/{conversation_id}/settings")
    async def conversation_settings(request: Request, conversation_id: str):
        username = await _auth(request)
        body = await _json_body(request)
        try:
            conv = await service.update_conversation_settings(
                username, conversation_id, body or {}
            )
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        except RuntimeError as e:
            raise HTTPException(status_code=409, detail=str(e))
        return conv

    @router.post("/api/agent/conversations/{conversation_id}/compact")
    async def conversation_compact(request: Request, conversation_id: str):
        username = await _auth(request)
        try:
            return await service.compact_conversation(username, conversation_id)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        except RuntimeError as e:
            raise HTTPException(status_code=409, detail=str(e))

    @router.post("/api/agent/conversations/{conversation_id}/rewind")
    async def conversation_rewind(request: Request, conversation_id: str):
        username = await _auth(request)
        body = await _json_body(request)
        body = body or {}
        try:
            return await service.rewind_conversation(
                username,
                conversation_id,
                message_id=body.get("message_id"),
                turn_id=body.get("turn_id"),
            )
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        except RuntimeError as e:
            raise HTTPException(status_code=409, detail=str(e))
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"回退失败：{e}")

    @router.post("/api/agent/uploads")
    async def agent_upload(request: Request, file: UploadFile = File(...)):
        username = await _auth(request)
        try:
            webdav_config = service.config._webdav_config(username)
        except Exception:
            webdav_config = {}
        if webdav_config.get("readonly"):
            raise HTTPException(status_code=403, detail="当前用户目录为只读，不能上传附件")
        display_name = sanitize_display_name(file.filename)
        stored_name = make_stored_name(display_name)
        folder = uploads_dir(service.config, username)
        os.makedirs(folder, exist_ok=True)
        target = os.path.join(folder, stored_name)
        total = 0
        try:
            with open(target, "xb") as handle:
                while True:
                    chunk = await file.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_FILE_BYTES:
                        raise HTTPException(status_code=413, detail="文件超过 50MB")
                    handle.write(chunk)
        except Exception:
            try:
                os.remove(target)
            except Exception:
                pass
            raise

        media = media_for_file(target)
        kind = "image" if is_image_media(media) else "file"
        try:
            service.storage_for(username).audit(
                "agent_upload", username, target=stored_name,
                detail={"size": total, "mime": media},
            )
        except Exception:
            pass
        return {
            "stored_name": stored_name,
            "name": display_name,
            "size": total,
            "mime": media,
            "kind": kind,
            "logical_path": f"/agent-uploads/{stored_name}",
        }

    @router.get("/api/agent/uploads/{stored_name}")
    async def agent_upload_file(request: Request, stored_name: str):
        username = await _auth(request)
        try:
            path = resolve_stored(service.config, username, stored_name)
        except ValueError as e:
            raise HTTPException(status_code=404, detail=str(e))
        media = media_for_file(path)
        download = request.query_params.get("download") == "1"
        inline = is_image_media(media) and not download
        headers = {
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, no-store",
            # 客户端界面打包在 https://localhost，聊天附件是跨站加载；鉴权仍由 token 保证。
            "Cross-Origin-Resource-Policy": "cross-origin",
        }
        return FileResponse(
            path,
            media_type=media,
            filename=None if inline else stored_name,
            content_disposition_type="attachment",
            headers=headers,
        )

    # ---------- incidents / notifications ----------
    def _task_manager():
        manager = getattr(service, "task_manager", None)
        if manager is None:
            raise HTTPException(status_code=503, detail="AI 任务管理器未启动")
        return manager

    @router.get("/api/agent/incidents")
    async def list_incidents(request: Request, status: str = None, limit: int = 50):
        await _require_superadmin(request)
        return {"incidents": service.storage.list_incidents(limit, status)}

    @router.get("/api/agent/incidents/{incident_id}")
    async def incident_detail(request: Request, incident_id: str):
        await _require_superadmin(request)
        incident = service.storage.get_incident(incident_id)
        if incident is None:
            raise HTTPException(status_code=404, detail="事件不存在")
        return incident

    @router.post("/api/agent/incidents/{incident_id}/decision")
    async def incident_decision(request: Request, incident_id: str):
        username = await _require_superadmin(request)
        body = await _json_body(request)
        action = str(body.get("action") or "").strip()
        note = str(body.get("note") or "").strip()
        try:
            incident = await _task_manager().decide(
                incident_id, action, username, note
            )
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        except RuntimeError as e:
            raise HTTPException(status_code=409, detail=str(e))
        return incident

    @router.post("/api/agent/incidents/{incident_id}/reanalyze")
    async def incident_reanalyze(request: Request, incident_id: str):
        username = await _require_superadmin(request)
        try:
            await _task_manager().reanalyze(incident_id)
        except ValueError as e:
            raise HTTPException(status_code=404, detail=str(e))
        except RuntimeError as e:
            raise HTTPException(status_code=409, detail=str(e))
        service.storage.audit("incident_reanalyze", username,
                               detail={"incident_id": incident_id})
        return {"ok": True}

    @router.get("/api/agent/notifications/status")
    async def notifications_status(request: Request):
        await _require_superadmin(request)
        return _task_manager().status()

    @router.post("/api/agent/notifications/test")
    async def notifications_test(request: Request):
        username = await _require_superadmin(request)
        result = await _task_manager().send_test_email()
        service.storage.audit("notification_test", username,
                              result="ok" if result.get("sent") else "failed",
                              detail={"dry_run": result.get("dry_run")})
        return result

    # ---------- 通用消息中心（Inbox） ----------
    @router.get("/api/inbox/users")
    async def inbox_users(request: Request):
        """消息中心可选用户列表（用户名 + 昵称，不含自己和 guest）。"""
        username = await _inbox_auth(request)
        from src import account as account_mod

        users = []
        try:
            names = os.listdir(account_mod.ACCOUNT_DIR)
        except OSError:
            names = []
        for name in names:
            if name in ("guest", username):
                continue
            user_dir = os.path.join(account_mod.ACCOUNT_DIR, name)
            if not os.path.isdir(user_dir):
                continue
            try:
                safe_name = account_mod.validate_username(name)
            except ValueError:
                continue
            nickname = safe_name
            profile_path = os.path.join(user_dir, "profile.json")
            if os.path.isfile(profile_path):
                try:
                    with open(profile_path, "r", encoding="utf-8") as handle:
                        profile = json.load(handle)
                    nickname = str(profile.get("nickname") or safe_name)
                except Exception:
                    nickname = safe_name
            users.append({"username": safe_name, "nickname": nickname})
        users.sort(key=lambda item: item["username"].lower())
        return {"users": users}

    @router.post("/api/inbox/direct")
    async def inbox_direct(request: Request):
        """发起（或复用）与指定用户的私信会话。"""
        username = await _inbox_auth(request)
        body = await _json_body(request)
        try:
            thread = service.inbox.create_direct(username, body)
        except PermissionError as e:
            raise HTTPException(status_code=403, detail=str(e))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"thread": thread}

    @router.get("/api/inbox/threads")
    async def inbox_threads(request: Request):
        username = await _inbox_auth(request)
        threads = service.inbox.storage.list_threads(username)
        unread = sum(int(item.get("unread_count") or 0) for item in threads)
        pending = sum(int(item.get("pending_count") or 0) for item in threads)
        return {"threads": threads, "unread_count": unread, "pending_count": pending}

    @router.post("/api/inbox/threads")
    async def inbox_create_thread(request: Request):
        username = await _inbox_auth(request)
        body = await _json_body(request)
        try:
            thread = service.inbox.create_thread(
                username, body, allow_other_participants=is_superadmin(username)
            )
        except PermissionError as e:
            raise HTTPException(status_code=403, detail=str(e))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"thread": service.inbox.storage.thread_for_user(thread["id"], username)}

    @router.get("/api/inbox/threads/{thread_id}")
    async def inbox_thread_detail(request: Request, thread_id: str):
        username = await _inbox_auth(request)
        thread = service.inbox.storage.thread_for_user(thread_id, username)
        if thread is None:
            raise HTTPException(status_code=404, detail="会话不存在")
        return {"thread": thread}

    @router.get("/api/inbox/threads/{thread_id}/messages")
    async def inbox_messages(request: Request, thread_id: str):
        username = await _inbox_auth(request)
        if not service.inbox.storage.get_participant(thread_id, username):
            raise HTTPException(status_code=404, detail="会话不存在")
        before_seq = request.query_params.get("before_seq") or None
        limit = request.query_params.get("limit") or 50
        messages, has_more = service.inbox.storage.get_messages(
            thread_id, before_seq=before_seq, limit=limit
        )
        return {
            "thread_id": thread_id,
            "messages": messages,
            "has_more": has_more,
            "thread": service.inbox.storage.thread_for_user(thread_id, username),
        }

    @router.post("/api/inbox/threads/{thread_id}/messages")
    async def inbox_send(request: Request, thread_id: str):
        username = await _inbox_auth(request)
        body = await _json_body(request)
        try:
            return service.inbox.send_message(username, thread_id, body)
        except PermissionError as e:
            raise HTTPException(status_code=403, detail=str(e))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))

    @router.post("/api/inbox/threads/{thread_id}/read")
    async def inbox_read(request: Request, thread_id: str):
        username = await _inbox_auth(request)
        body = await _json_body(request)
        try:
            thread = service.inbox.mark_read(username, thread_id, body.get("seq"))
        except PermissionError as e:
            raise HTTPException(status_code=403, detail=str(e))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"thread": thread}

    @router.post("/api/inbox/threads/{thread_id}/answer")
    async def inbox_answer(request: Request, thread_id: str):
        username = await _inbox_auth(request)
        body = await _json_body(request)
        try:
            return service.inbox.answer(username, thread_id, body)
        except PermissionError as e:
            raise HTTPException(status_code=403, detail=str(e))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))

    @router.post("/api/inbox/publish")
    async def inbox_publish(request: Request):
        """脚本 / 服务 / AI 主动发布通知或提问。"""
        username = await _inbox_auth(request)
        body = await _json_body(request)
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")
        try:
            return service.inbox.publish(
                username, body, allow_other_participants=is_superadmin(username)
            )
        except PermissionError as e:
            raise HTTPException(status_code=403, detail=str(e))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))

    # ---------- 客户端发布通知 ----------
    @router.post("/api/client_update/notify")
    async def client_update_notify(request: Request):
        """发布脚本调用：向所有用户推送界面热更新 / 客户端大更新通知。"""
        username = await _inbox_auth(request)
        if not is_superadmin(username):
            raise HTTPException(status_code=403, detail="仅 SuperAdmin 可发布客户端更新通知")
        body = await _json_body(request)
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")
        from .release_notify import publish_client_update

        try:
            result = publish_client_update(
                service.inbox,
                service.config.project_root,
                kind=body.get("update_kind") or body.get("kind"),
                version=body.get("version"),
                notes=body.get("notes"),
                built_at=body.get("built_at"),
            )
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return result

    # ---------- 日历 · 待办 · 行程 ----------
    @router.get("/api/calendar/items")
    async def calendar_list(request: Request):
        username = await _inbox_auth(request)
        return {"items": service.agenda.list_items(username)}

    @router.post("/api/calendar/items")
    async def calendar_create(request: Request):
        username = await _inbox_auth(request)
        body = await _json_body(request)
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")
        try:
            item = service.agenda.create_item(username, body)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"item": item}

    @router.patch("/api/calendar/items/{item_id}")
    async def calendar_update(request: Request, item_id: int):
        username = await _inbox_auth(request)
        body = await _json_body(request)
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")
        try:
            item = service.agenda.update_item(username, item_id, body)
        except LookupError as e:
            raise HTTPException(status_code=404, detail=str(e))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"item": item}

    @router.delete("/api/calendar/items/{item_id}")
    async def calendar_delete(request: Request, item_id: int):
        username = await _inbox_auth(request)
        try:
            service.agenda.delete_item(username, item_id)
        except LookupError as e:
            raise HTTPException(status_code=404, detail=str(e))
        return {"ok": True}

    @router.post("/api/calendar/items/{item_id}/snooze")
    async def calendar_snooze(request: Request, item_id: int):
        """稍后提醒：把下一次提醒推迟到指定分钟之后。"""
        username = await _inbox_auth(request)
        body = await _json_body(request)
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")
        try:
            item = service.agenda.snooze_item(username, item_id, body.get("minutes"))
        except LookupError as e:
            raise HTTPException(status_code=404, detail=str(e))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"item": item}

    # ---------- 日历日志（日记） ----------
    @router.get("/api/calendar/journals")
    async def calendar_journals(request: Request):
        username = await _inbox_auth(request)
        try:
            journals = service.agenda.list_journals(
                username,
                query=request.query_params.get("query"),
                from_date=request.query_params.get("from"),
                to_date=request.query_params.get("to"),
            )
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"journals": journals}

    @router.get("/api/calendar/journals/{entry_date}")
    async def calendar_journal_get(request: Request, entry_date: str):
        username = await _inbox_auth(request)
        try:
            journal = service.agenda.get_journal(username, entry_date)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        if journal is None:
            raise HTTPException(status_code=404, detail="日志不存在")
        return {"journal": journal}

    @router.put("/api/calendar/journals/{entry_date}")
    async def calendar_journal_save(request: Request, entry_date: str):
        username = await _inbox_auth(request)
        body = await _json_body(request)
        if not isinstance(body, dict):
            raise HTTPException(status_code=400, detail="请求体必须是 JSON 对象")
        try:
            journal = service.agenda.save_journal(username, entry_date, body)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"journal": journal}

    @router.delete("/api/calendar/journals/{entry_date}")
    async def calendar_journal_delete(request: Request, entry_date: str):
        username = await _inbox_auth(request)
        try:
            service.agenda.delete_journal(username, entry_date)
        except LookupError as e:
            raise HTTPException(status_code=404, detail=str(e))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"ok": True}

    # ---------- services ----------
    @router.get("/api/services")
    async def services(request: Request):
        await _require_superadmin(request)
        return {"services": service.service_list()}

    @router.get("/api/services/{name}")
    async def service_detail(request: Request, name: str):
        await _require_superadmin(request)
        snapshot = service.process_manager.get_service_snapshot(name)
        if snapshot is None:
            raise HTTPException(status_code=404, detail="服务不存在")
        return snapshot

    @router.get("/api/services/{name}/logs")
    async def service_logs(request: Request, name: str, lines: int = 100):
        await _require_superadmin(request)
        return service.process_manager.get_service_logs(name, lines)

    @router.post("/api/services/{name}/action")
    async def service_action(request: Request, name: str):
        username = await _require_superadmin(request)
        body = await request.json()
        try:
            result = await service.service_action(username, name, body.get("action"))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        service.broker.publish_admins(events.EV_SERVICE_UPDATED, {"name": name, "action": body.get("action")})
        return result

    @router.post("/api/services/{name}/restart")
    async def service_restart(request: Request, name: str):
        username = await _require_superadmin(request)
        try:
            result = await service.service_action(username, name, "restart")
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        service.broker.publish_admins(events.EV_SERVICE_UPDATED, {"name": name, "action": "restart"})
        return result

    # ---------- workspace ----------
    @router.get("/api/workspace/list")
    async def workspace_list(request: Request):
        await _require_superadmin(request)
        return {"workspace": service.workspace.list_workspace()}

    @router.post("/api/workspace/upload")
    async def workspace_upload(request: Request, file: UploadFile = File(...)):
        await _require_superadmin(request)
        folder = os.path.join(service.config.data_dir, "uploads")
        os.makedirs(folder, exist_ok=True)
        suffix = os.path.splitext(os.path.basename(file.filename or "upload.zip"))[1] or ".zip"
        target = os.path.join(folder, uuid.uuid4().hex + suffix)
        total = 0
        try:
            with open(target, "wb") as fh:
                while True:
                    chunk = await file.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_UPLOAD:
                        raise HTTPException(status_code=413, detail="文件超过 200MB")
                    fh.write(chunk)
        except Exception:
            try:
                os.remove(target)
            except Exception:
                pass
            raise
        return {"path": target, "size": total}

    @router.post("/api/workspace/host")
    async def workspace_host(request: Request):
        username = await _require_superadmin(request)
        body = await request.json()
        kind = body.get("type")
        try:
            if kind == "zip":
                result = await asyncio.to_thread(
                    service.host_zip, body.get("path"), body.get("name")
                )
            elif kind == "git":
                result = await asyncio.to_thread(
                    service.host_git, body.get("url"), body.get("name"), body.get("branch")
                )
            else:
                raise HTTPException(status_code=400, detail="type 必须是 zip 或 git")
        except Exception as e:
            raise HTTPException(status_code=400, detail=str(e))
        service.storage.audit(f"workspace_host_{kind}", username,
                              target=result.get("slug"),
                              detail={"source": body.get("path") or body.get("url")})
        service.broker.publish_admins(events.EV_WORKSPACE_HOSTED, result)
        return result

    @router.post("/api/workspace/{slug}/install")
    async def workspace_install(request: Request, slug: str):
        username = await _require_superadmin(request)
        try:
            result = await asyncio.to_thread(service.install_workspace, slug)
        except Exception as e:
            raise HTTPException(status_code=400, detail=str(e))
        service.storage.audit("workspace_install", username, target=slug, result="ok")
        return result

    @router.post("/api/workspace/{slug}/create-service")
    async def workspace_create_service(request: Request, slug: str):
        username = await _require_superadmin(request)
        try:
            entry = service.create_workspace_service(slug)
        except Exception as e:
            raise HTTPException(status_code=400, detail=str(e))
        service.storage.audit("service_create", username, target=entry["name"])
        service.broker.publish_admins(events.EV_SERVICE_UPDATED, {"name": entry["name"], "action": "created"})
        return entry

    @router.post("/api/workspace/{slug}/remove")
    async def workspace_remove(request: Request, slug: str):
        username = await _require_superadmin(request)
        name = f"WS-{slug}"
        if name in service.process_manager.programs:
            await asyncio.to_thread(service.process_manager.stop_process_by_name, name, 3)
            service.process_manager.remove_program(name)
        ok = await asyncio.to_thread(service.remove_workspace, slug)
        service.storage.audit("workspace_remove", username, target=slug, result=str(ok))
        return {"ok": ok}

    # ---------- WebSocket ----------
    @router.websocket("/api/agent_ws")
    async def agent_websocket(websocket: WebSocket):
        # 局域网同样允许，但必须通过账号鉴权（guest 不算）
        try:
            await verfiy_by_request(websocket)
            username = getattr(websocket, "username", None)
        except HTTPException:
            await websocket.close(code=1008)
            return
        if not username or username == "guest" or not can_use_ai_chat(username):
            await websocket.close(code=1008)
            return

        await websocket.accept()
        conn = service.broker.register(websocket, username, uuid.uuid4().hex[:8])
        writer = asyncio.create_task(_writer(conn))
        _push(conn, events.EV_HELLO, {
            "username": username,
            "session_id": conn.session_id,
            "info": {**service.config.public_info(),
                     "is_superadmin": is_superadmin(username)},
            "active_conversation": None,
        })
        try:
            while True:
                raw = await websocket.receive_text()
                try:
                    payload = json.loads(raw)
                except Exception:
                    continue
                tag = payload.get("tag")
                body = payload.get("body") or {}
                if tag == events.CMD_PING:
                    _push(conn, "pong", {"ts": events.now_ms()})
                    continue
                await _dispatch(service, conn, tag, body)
        except WebSocketDisconnect:
            pass
        except Exception:
            pass
        finally:
            conn.alive = False
            service.broker.unregister(conn)
            writer.cancel()

    return router


async def _dispatch(service, conn, tag, body):
    username = conn.username

    if tag in (events.CMD_SERVICE_LIST, events.CMD_SERVICE_ACTION) and \
            not is_superadmin(username):
        _push(conn, events.EV_ERROR, {
            "code": "FORBIDDEN",
            "message": "仅 SuperAdmin 可管理托管服务",
        })
        return

    if tag == events.CMD_SUBSCRIBE:
        conversation_id = body.get("conversation_id")
        if conversation_id:
            service.broker.subscribe(conn, conversation_id)
            # 前端会同时订阅所有会话用于显示运行状态；批量订阅不需要回放历史。
            if body.get("history", True):
                try:
                    _push(conn, events.EV_HISTORY,
                          service.get_history(username, conversation_id))
                except ValueError:
                    service.broker.unsubscribe(conn, conversation_id)
        return

    if tag == events.CMD_UNSUBSCRIBE:
        service.broker.unsubscribe(conn, body.get("conversation_id"))
        return

    if tag == events.CMD_LOAD_HISTORY:
        conversation_id = body.get("conversation_id")
        try:
            data = service.get_history(username, conversation_id)
        except ValueError as e:
            _push(conn, events.EV_ERROR, {"code": "NOT_FOUND", "message": str(e)})
            return
        service.broker.subscribe(conn, conversation_id)
        _push(conn, events.EV_HISTORY, data)
        return

    if tag == events.CMD_NEW_CONVERSATION:
        try:
            conv = service.create_conversation(
                username, body.get("title"), body.get("context_path"),
                body.get("client_target"), body.get("client_dir"),
            )
        except ValueError as e:
            _push(conn, events.EV_ERROR, {"code": "CREATE_FAILED", "message": str(e)})
            return
        service.broker.subscribe(conn, conv["id"])
        service.broker.publish_user(username, events.EV_CONVERSATION_CREATED, conv)
        return

    if tag == events.CMD_SEND:
        conversation_id = body.get("conversation_id")
        try:
            await service.send_message(
                username, conversation_id, body.get("text"),
                body.get("attachments"),
            )
        except Exception as e:
            _push(conn, events.EV_ERROR, {
                "code": "SEND_FAILED", "message": str(e), "conversation_id": conversation_id,
            })
        return

    if tag == events.CMD_CANCEL:
        try:
            await service.cancel_turn(username, body.get("conversation_id"))
        except Exception as e:
            _push(conn, events.EV_ERROR, {"code": "CANCEL_FAILED", "message": str(e)})
        return

    if tag == events.CMD_RENAME:
        try:
            conv = service.rename_conversation(username, body.get("conversation_id"), body.get("title"))
        except ValueError as e:
            _push(conn, events.EV_ERROR, {"code": "RENAME_FAILED", "message": str(e)})
            return
        service.broker.publish_user(username, events.EV_CONVERSATION_UPDATED, conv)
        return

    if tag == events.CMD_DELETE:
        try:
            service.delete_conversation(username, body.get("conversation_id"))
        except (ValueError, RuntimeError) as e:
            _push(conn, events.EV_ERROR, {"code": "DELETE_FAILED", "message": str(e)})
            return
        service.broker.publish_user(username, events.EV_CONVERSATION_DELETED,
                                   {"conversation_id": body.get("conversation_id")})
        return

    if tag == events.CMD_APPROVAL_RESPONSE:
        ok = service.approvals.resolve(
            body.get("approval_id"), body.get("decision"), username, body.get("note"),
            answers=body.get("answers"), annotations=body.get("annotations"),
        )
        if not ok:
            _push(conn, events.EV_ERROR, {"code": "APPROVAL_FAILED",
                                          "message": "审批已过期或不存在"})
        return

    if tag == events.CMD_PRESENCE:
        presence = body if isinstance(body, dict) else {}
        conn.presence = {
            "conversation_id": str(presence.get("conversation_id") or "") or None,
            "has_desktop": bool(presence.get("has_desktop")),
            "platform": str(presence.get("platform") or "")[:40],
            "device_id": str(presence.get("device_id") or "")[:64],
            "device_name": str(presence.get("device_name") or "")[:120],
            "ts": events.now_ms(),
        }
        return

    if tag == events.CMD_CLIENT_TOOL_RESULT:
        if service.client_tools is not None:
            service.client_tools.resolve(
                conn, username, str(body.get("call_id") or ""),
                body.get("ok"), body.get("result"), body.get("error"),
            )
        return

    if tag == events.CMD_STOP_TASK:
        conversation_id = body.get("conversation_id")
        task_id = body.get("task_id")
        try:
            await service.stop_background_task(
                username, conversation_id, task_id
            )
        except Exception as e:
            _push(conn, events.EV_ERROR, {
                "code": "TASK_STOP_FAILED", "message": str(e),
                "conversation_id": conversation_id,
            })
        return

    if tag == events.CMD_SERVICE_LIST:
        _push(conn, events.EV_SERVICE_LIST, {"services": service.service_list()})
        return

    if tag == events.CMD_SERVICE_ACTION:
        try:
            await service.service_action(username, body.get("name"), body.get("action"))
        except Exception as e:
            _push(conn, events.EV_ERROR, {"code": "SERVICE_ACTION_FAILED", "message": str(e)})
        return
