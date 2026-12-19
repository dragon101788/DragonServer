"""多客户端互联接口：/api/p2p/* 与 WebSocket 信令/中继入口。"""

from __future__ import annotations

import json
import os
import time

from fastapi import APIRouter, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse

import src.account as account
from src.http_security import request_origin_ok

from . import store
from .hub import hub, user_ai_p2p_enabled

router = APIRouter(prefix="/api/p2p", tags=["p2p"])

DEFAULT_STUN_PORT = 3478
CHUNK_BYTES = 512 * 1024


def _http_error(error: store.P2PError) -> HTTPException:
    return HTTPException(status_code=error.status_code, detail=str(error))


def _unauthorized(detail: str = "未认证") -> HTTPException:
    return HTTPException(status_code=401, detail=detail)


async def _json_body(request: Request) -> dict:
    try:
        data = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="请求体必须是 JSON")
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="请求体必须是对象")
    return data


async def _account(request: Request) -> str:
    """账号 JWT（Authorization: Bearer，或同站 cookie token）。"""
    authorization = str(request.headers.get("authorization") or "").strip()
    token = ""
    if authorization.lower().startswith("bearer "):
        token = authorization[7:].strip()
    if not token:
        token = str(request.cookies.get("token") or "").strip()
    if not token:
        raise _unauthorized()
    try:
        payload = await account.verfiy_by_token(f"Bearer {token}")
    except HTTPException:
        raise _unauthorized("令牌无效或已过期")
    username = str(payload.get("username") or "")
    if not username:
        raise _unauthorized("无效账号")
    try:
        username = account.validate_username(username)
    except ValueError:
        raise _unauthorized("无效账号")
    account_root = getattr(account, "ACCOUNT_DIR", "account")
    if not os.path.isdir(os.path.join(account_root, username)):
        raise _unauthorized("账号不存在")
    return username


def _device(request: Request) -> dict:
    device_id = str(request.headers.get("x-p2p-device") or "").strip()
    token = str(request.headers.get("x-p2p-token") or "").strip()
    device = store.authenticate_device(device_id, token)
    if device is None:
        raise _unauthorized("设备认证失败")
    return device


def _device_headers(device_id: str, token: str) -> dict:
    return {"X-P2P-Device": device_id, "X-P2P-Token": token}


def _public_device(device: dict) -> dict:
    return {**device, "online": hub.is_online(device["id"])}


# ---------------- 配置 ----------------


@router.get("/config")
async def get_config(request: Request):
    raw_port = str(os.environ.get("DRAGON_P2P_STUN_PORT", str(DEFAULT_STUN_PORT))).strip()
    try:
        stun_port = int(raw_port)
    except ValueError:
        stun_port = DEFAULT_STUN_PORT
    host = str(os.environ.get("DRAGON_P2P_STUN_HOST") or "").strip()
    if not host:
        host = request.url.hostname or "127.0.0.1"
    servers = []
    if stun_port > 0:
        servers.append({"urls": [f"stun:{host}:{stun_port}"]})
    return JSONResponse(
        {
            "stun_port": stun_port,
            "stun_servers": servers,
            "relay": True,
            "chunk_bytes": CHUNK_BYTES,
            "max_frame_bytes": 8 * 1024 * 1024,
            "max_upload_bytes": 512 * 1024 * 1024,
        },
        headers={"Cache-Control": "no-store"},
    )


# ---------------- 当前设备（设备令牌认证） ----------------


@router.post("/devices/register")
async def register_device(request: Request):
    username = await _account(request)
    body = await _json_body(request)
    platform = store.validate_platform(body.get("platform"))
    default_name = {
        "desktop": "我的电脑",
        "android": "我的手机",
        "web": "浏览器",
    }.get(platform, "设备")
    name = body.get("name") or default_name
    device_id = body.get("device_id")
    if device_id is not None:
        device_id = str(device_id).strip()
        if not device_id.startswith("dev_") or len(device_id) > 64:
            raise HTTPException(status_code=400, detail="设备标识无效")
    if not device_id:
        # 新环境首次注册（无痕窗口、清过站点数据、测试临时目录等）：
        # 复用同账号同平台同名的离线设备，避免每次启动都多出一条重复设备。
        try:
            candidates = [
                item for item in store.list_own_devices(username)
                if item.get("platform") == platform
                and item.get("name") == name
                and not hub.is_online(item["id"])
            ]
            if candidates:
                device_id = max(
                    candidates, key=lambda item: float(item.get("last_seen") or 0)
                )["id"]
        except Exception:
            device_id = None
    try:
        result = store.register_device(username, name, platform, device_id or None)
    except store.P2PError as error:
        raise _http_error(error)
    return JSONResponse({"device": _public_device(result["device"]), "token": result["token"]})


@router.get("/me")
async def get_me(request: Request):
    device = _device(request)
    payload = _public_device(device)
    payload["shares"] = store.get_shares(device["id"])
    return JSONResponse(payload, headers={"Cache-Control": "no-store"})


@router.patch("/me")
async def patch_me(request: Request):
    device = _device(request)
    body = await _json_body(request)
    patch = {}
    if "name" in body:
        patch["name"] = body.get("name")
    if "allow_remote" in body:
        patch["allow_remote"] = bool(body.get("allow_remote"))
    try:
        updated = store.update_device(device["id"], device["username"], patch)
    except store.P2PError as error:
        raise _http_error(error)
    hub.invalidate_access()
    payload = _public_device(updated)
    payload["shares"] = store.get_shares(device["id"])
    return JSONResponse(payload)


@router.put("/me/shares")
async def put_my_shares(request: Request):
    device = _device(request)
    body = await _json_body(request)
    try:
        shares = store.set_shares(device["id"], device["username"], body.get("shares"))
    except store.P2PError as error:
        raise _http_error(error)
    hub.invalidate_access()
    return JSONResponse({"shares": shares})


@router.get("/peer-access")
async def peer_access(request: Request, peer: str = ""):
    device = _device(request)
    peer = str(peer or "").strip()
    if not peer:
        raise HTTPException(status_code=400, detail="缺少 peer 参数")
    if peer == device["id"]:
        raise HTTPException(status_code=400, detail="不能访问自身设备")
    result = store.peer_access(device["id"], peer)
    if result["peer"] is None:
        raise HTTPException(status_code=404, detail="对方设备不存在")
    return JSONResponse(
        {
            "device": {"id": device["id"], "name": device["name"], "username": device["username"]},
            "peer": {
                "id": result["peer"]["id"],
                "username": result["peer"]["username"],
                "name": result["peer"]["name"],
                "platform": result["peer"]["platform"],
            },
            "access": result["access"],
        },
        headers={"Cache-Control": "no-store"},
    )


@router.get("/ai-permission")
async def ai_permission(request: Request, peer: str = ""):
    """目标设备校验：同账号设备且账号开启客户端 AI（P2P）时允许 ai.tool 调用。"""
    device = _device(request)
    peer = str(peer or "").strip()
    if not peer:
        raise HTTPException(status_code=400, detail="缺少 peer 参数")
    peer_device = store.get_device(peer)
    if peer_device is None:
        raise HTTPException(status_code=404, detail="对方设备不存在")
    same_account = peer_device["username"] == device["username"]
    allowed = bool(same_account and user_ai_p2p_enabled(device["username"]))
    return JSONResponse(
        {"allowed": allowed, "same_account": same_account},
        headers={"Cache-Control": "no-store"},
    )


# ---------------- 账号视角：设备与授权 ----------------


@router.post("/devices/cleanup")
async def cleanup_placeholder_devices(request: Request):
    """清理当前账号离线、默认名且无共享/授权的重复设备。"""
    username = await _account(request)
    removed = store.prune_placeholder_devices(username, set(hub.online_ids()))
    if removed:
        hub.invalidate_access()
    return JSONResponse({"ok": True, "removed": len(removed)})


@router.get("/devices")
async def list_devices(request: Request):
    username = await _account(request)
    devices = store.list_own_devices(username)
    for device in devices:
        device["online"] = hub.is_online(device["id"])
    return JSONResponse({"devices": devices}, headers={"Cache-Control": "no-store"})


@router.patch("/devices/{device_id}")
async def patch_device(device_id: str, request: Request):
    username = await _account(request)
    body = await _json_body(request)
    patch = {}
    if "name" in body:
        patch["name"] = body.get("name")
    if "allow_remote" in body:
        patch["allow_remote"] = bool(body.get("allow_remote"))
    try:
        updated = store.update_device(device_id, username, patch)
    except store.P2PError as error:
        raise _http_error(error)
    hub.invalidate_access()
    payload = _public_device(updated)
    payload["shares"] = store.get_shares(device_id)
    return JSONResponse(payload)


@router.delete("/devices/{device_id}")
async def remove_device(device_id: str, request: Request):
    username = await _account(request)
    try:
        store.delete_device(device_id, username)
    except store.P2PError as error:
        raise _http_error(error)
    conn = hub._connections.get(device_id)
    if conn is not None:
        try:
            await conn.close(4002)
        except Exception:
            pass
    return JSONResponse({"ok": True})


@router.get("/peers")
async def list_peers(request: Request):
    username = await _account(request)
    devices = store.peers_for_user(username)
    for device in devices:
        device["online"] = hub.is_online(device["id"])
    return JSONResponse({"devices": devices}, headers={"Cache-Control": "no-store"})


@router.get("/devices/{device_id}/grants")
async def get_grants(device_id: str, request: Request):
    username = await _account(request)
    try:
        grants = store.list_grants(device_id, username)
    except store.P2PError as error:
        raise _http_error(error)
    shares = {item["id"]: item for item in store.get_shares(device_id)}
    for grant in grants:
        share = shares.get(grant["share_id"])
        grant["share_label"] = share["label"] if share else ""
    return JSONResponse({"grants": grants}, headers={"Cache-Control": "no-store"})


@router.post("/devices/{device_id}/grants")
async def add_grant(device_id: str, request: Request):
    username = await _account(request)
    body = await _json_body(request)
    grantee = str(body.get("grantee") or "").strip()
    try:
        grantee = account.validate_username(grantee)
    except ValueError:
        raise HTTPException(status_code=400, detail="授权用户名无效")
    if grantee != username:
        account_root = getattr(account, "ACCOUNT_DIR", "account")
        if not os.path.isdir(os.path.join(account_root, grantee)):
            raise HTTPException(status_code=404, detail="被授权用户不存在")
    try:
        grant = store.create_grant(
            device_id,
            username,
            grantee,
            str(body.get("share_id") or ""),
            body.get("prefix") or "",
            body.get("access") or "readonly",
        )
    except store.P2PError as error:
        raise _http_error(error)
    hub.invalidate_access()
    return JSONResponse({"grant": grant}, status_code=201)


@router.delete("/grants/{grant_id}")
async def remove_grant(grant_id: str, request: Request):
    username = await _account(request)
    try:
        store.delete_grant(grant_id, username)
    except store.P2PError as error:
        raise _http_error(error)
    hub.invalidate_access()
    return JSONResponse({"ok": True})


# ---------------- 审计 ----------------


@router.post("/audit")
async def post_audit(request: Request):
    device = _device(request)
    body = await _json_body(request)
    peer_device_id = str(body.get("peer_device") or "").strip()
    peer = store.get_device(peer_device_id) if peer_device_id else None
    if peer is None:
        raise HTTPException(status_code=400, detail="对方设备不存在")
    store.record_audit(
        device_id=device["id"],
        actor_username=peer["username"],
        actor_device=peer["id"],
        action=str(body.get("action") or "unknown"),
        share_id=str(body.get("share_id") or ""),
        path=str(body.get("path") or ""),
        result=str(body.get("result") or "ok"),
    )
    return JSONResponse({"ok": True})


@router.get("/audit")
async def get_audit(request: Request, device_id: str | None = None, limit: int = 100):
    username = await _account(request)
    events = store.list_audit(username, device_id=device_id, limit=limit)
    return JSONResponse({"events": events}, headers={"Cache-Control": "no-store"})


# ---------------- WebSocket 信令 / 中继 ----------------


@router.websocket("/ws")
async def p2p_websocket(websocket: WebSocket):
    origin = websocket.headers.get("origin")
    if origin:
        host_header = websocket.headers.get("host", "")
        if not request_origin_ok(origin, host_header):
            await websocket.close(code=4403)
            return
    device_id = str(websocket.query_params.get("device_id") or "").strip()
    token = str(websocket.query_params.get("token") or "").strip()
    device = store.authenticate_device(device_id, token)
    if device is None:
        await websocket.close(code=4401)
        return
    await websocket.accept()
    conn = await hub.register(device_id, websocket)
    try:
        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                break
            text = message.get("text")
            binary = message.get("bytes")
            if text is not None:
                await hub.handle_text(conn, text)
            elif binary is not None:
                await hub.handle_binary(conn, binary)
    except WebSocketDisconnect:
        pass
    except Exception as exc:  # noqa: BLE001 - 单个连接异常不影响其他设备
        print(f"[p2p-ws] 连接处理异常: {exc}")
    finally:
        hub.unregister(device_id, conn)
