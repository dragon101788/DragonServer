"""客户端发布通知：热更新 / 大更新发布后通过消息中心推送给所有客户端。

发布脚本（前端热更新、Android APK、桌面端 zip）在产物写入后调用 8805 的
``/api/client_update/notify``，这里把通知写入每个账号专属的「客户端更新」系统会话，
并通过 ``msg_event`` 实时推送给在线客户端：

- ``update_kind=ui``：界面热更新，客户端收到后自动热更新；
- ``update_kind=desktop/android``：客户端本体大更新，客户端弹窗让用户选择是否立即更新。
"""

import hashlib
import os
import re

UPDATE_THREAD_TITLE = "客户端更新"
UPDATE_KINDS = ("ui", "desktop", "android")
KIND_LABELS = {"ui": "界面热更新", "desktop": "桌面客户端", "android": "Android 客户端"}
USERNAME_RE = re.compile(r"^[A-Za-z0-9_.\-]{1,64}$")


def update_thread_id(username):
    """每个用户独立的「客户端更新」系统会话。"""
    digest = hashlib.sha1(str(username).encode("utf-8")).hexdigest()[:16]
    return f"client-updates-{digest}"


def list_account_users(project_root):
    """列出本机已创建 profile 的非 guest 用户。"""
    account_dir = os.path.join(project_root, "account")
    try:
        names = os.listdir(account_dir)
    except OSError:
        return []
    users = []
    for name in sorted(names):
        if name in ("guest", ".jwt_secret") or name.startswith("."):
            continue
        if not USERNAME_RE.match(name):
            continue
        user_dir = os.path.join(account_dir, name)
        if not os.path.isdir(user_dir):
            continue
        if not os.path.isfile(os.path.join(user_dir, "profile.json")):
            continue
        users.append(name)
    return users


def _clean_notes(notes):
    if isinstance(notes, str):
        items = notes.splitlines()
    elif isinstance(notes, (list, tuple)):
        items = notes
    else:
        return []
    clean = []
    for item in items:
        text = re.sub(r"^\s*(?:[-*+]|\d+[.)])\s*", "", str(item or "")).strip()
        if text:
            clean.append(text)
        if len(clean) >= 20:
            break
    return clean


def publish_client_update(
    inbox,
    project_root,
    *,
    kind,
    version,
    notes=None,
    built_at=None,
    users=None,
):
    """向所有用户的消息中心发布客户端更新通知，返回通知人数。"""
    kind = str(kind or "").strip().lower()
    if kind not in UPDATE_KINDS:
        raise ValueError("update_kind 只能是 ui / desktop / android")
    version = str(version or "").strip()
    if not version:
        raise ValueError("缺少版本号")
    clean_notes = _clean_notes(notes)
    try:
        built_at_value = int(built_at) if built_at is not None else None
    except (TypeError, ValueError):
        built_at_value = None

    if kind == "ui":
        lines = [f"✨ 发现新的界面热更新（{version}），客户端将自动完成更新。"]
    else:
        label = KIND_LABELS[kind]
        lines = [f"📦 发现{label}新版本 {version}，请选择是否立即更新。"]
    if clean_notes:
        lines.append("")
        lines.extend(f"- {note}" for note in clean_notes)
    body = "\n".join(lines)
    payload = {
        "action": "client_update",
        "update_kind": kind,
        "version": version,
        "built_at": built_at_value,
        "notes": clean_notes,
    }

    if users is None:
        users = list_account_users(project_root)
    notified = []
    failed = []
    for username in users:
        thread_id = update_thread_id(username)
        try:
            # 同会话未读只保留最新一条更新通知，避免连续发布堆积未读。
            try:
                inbox.storage.mark_read(thread_id, username)
            except Exception:
                pass
            inbox.publish(
                username,
                {
                    "thread_id": thread_id,
                    "thread_title": UPDATE_THREAD_TITLE,
                    "thread_type": "system",
                    "sender_type": "system",
                    "sender_id": "系统更新",
                    "kind": "notice",
                    "body": body,
                    "payload": payload,
                },
            )
            notified.append(username)
        except Exception as exc:
            failed.append(username)
            print(f"[release_notify] 通知 {username} 失败: {exc}")
    return {
        "ok": True,
        "kind": kind,
        "version": version,
        "notified": len(notified),
        "users": notified,
        "failed": failed,
    }
