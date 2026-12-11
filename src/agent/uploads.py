"""聊天附件的保存位置、命名与安全校验。

附件统一放在用户 WebDAV 主目录下的 agent-uploads/，既能在文件管理器里看到，
也能被普通用户的 mcp__files__* 文件代理读取。
"""

import mimetypes
import os
import re
import uuid

MAX_FILE_BYTES = 50 * 1024 * 1024
MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_ATTACHMENTS = 10
MAX_IMAGES = 5

IMAGE_MEDIA = {"image/png", "image/jpeg", "image/gif", "image/webp"}
STORED_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$")
PUBLIC_KEYS = ("stored_name", "name", "size", "mime", "kind", "logical_path")


def _within(root, path):
    root = os.path.normcase(os.path.abspath(root))
    path = os.path.normcase(os.path.abspath(path))
    prefix = root if root.endswith(os.sep) else root + os.sep
    return path == root or path.startswith(prefix)


def uploads_dir(config, username):
    return config.agent_uploads_dir(username)


def sanitize_display_name(name):
    name = os.path.basename(str(name or "file"))
    name = re.sub(r"[\x00-\x1f\x7f]", "", name).strip().strip(".")
    return name[:160] or "file"


def make_stored_name(display_name):
    stem, ext = os.path.splitext(display_name or "file")
    ext = ext.lower() if re.fullmatch(r"\.[A-Za-z0-9]{1,10}", ext) else ""
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("._-")[:60] or "file"
    return f"{stem}-{uuid.uuid4().hex[:8]}{ext}"


def sniff_media_head(head):
    head = head or b""
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head.startswith(b"GIF87a") or head.startswith(b"GIF89a"):
        return "image/gif"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    return None


def media_for_file(path):
    try:
        with open(path, "rb") as handle:
            head = handle.read(16)
    except OSError:
        head = b""
    sniffed = sniff_media_head(head)
    if sniffed:
        return sniffed
    guessed, _ = mimetypes.guess_type(path)
    return guessed or "application/octet-stream"


def is_image_media(media):
    return media in IMAGE_MEDIA


def logical_path(stored_name):
    return f"/agent-uploads/{stored_name}"


def resolve_stored(config, username, stored_name):
    """把 stored_name 解析成本用户 agent-uploads/ 下的真实路径。"""
    name = str(stored_name or "")
    if not STORED_RE.match(name):
        raise ValueError("非法文件名")
    root = os.path.realpath(uploads_dir(config, username))
    candidate = os.path.join(root, name)
    if os.path.islink(candidate):
        raise ValueError("非法文件")
    real = os.path.realpath(candidate)
    if not _within(root, real):
        raise ValueError("非法路径")
    if not os.path.isfile(real):
        raise ValueError("文件不存在")
    return real


def public_attachment(record):
    return {key: record.get(key) for key in PUBLIC_KEYS if key in record}


def normalize_attachments(config, username, raw, is_admin=False):
    """校验客户端附件引用，返回仅服务端使用的记录列表。

    客户端只能提供 stored_name/name；路径、大小、MIME 一律以磁盘为准。
    """
    if not raw:
        return []
    if not isinstance(raw, list):
        raise ValueError("附件格式错误")
    if len(raw) > MAX_ATTACHMENTS:
        raise ValueError(f"最多附加 {MAX_ATTACHMENTS} 个文件")

    records = []
    seen = set()
    for item in raw:
        if isinstance(item, str):
            stored_name = item
            display = ""
        elif isinstance(item, dict):
            stored_name = item.get("stored_name") or item.get("path") or ""
            display = item.get("name") or ""
        else:
            raise ValueError("附件格式错误")

        stored_name = os.path.basename(str(stored_name or ""))
        if not stored_name or stored_name in seen:
            continue
        seen.add(stored_name)

        real = resolve_stored(config, username, stored_name)
        size = os.path.getsize(real)
        if size > MAX_FILE_BYTES:
            raise ValueError(f"{display or stored_name} 超过 50MB")

        media = media_for_file(real)
        kind = "image" if is_image_media(media) else "file"
        if kind == "image" and size > MAX_IMAGE_BYTES:
            raise ValueError(f"图片 {display or stored_name} 超过 5MB")

        name = sanitize_display_name(display or stored_name)
        records.append({
            "stored_name": stored_name,
            "name": name,
            "size": size,
            "mime": media,
            "kind": kind,
            "logical_path": logical_path(stored_name),
            "real_path": real,
            "prompt_path": real if is_admin else logical_path(stored_name),
        })

    return records
