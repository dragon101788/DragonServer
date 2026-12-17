"""文本编辑接口：按指定编码读取/保存 WebDAV 内的文本文件。

WebDAV 的 PUT 只能按字节流写入，而浏览器端 TextEncoder 只支持 UTF-8；
中文环境常见的 GBK/GB18030 文件需要按原编码保存，否则会变成乱码。
因此单独提供这一组接口。路径解析和权限检查全部复用 WebdavService，
行为与 PROPFIND/PUT 保持一致（主目录 readonly、虚拟目录 limits 等）。
"""

import os
import tempfile

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

import src.account as account
from src.disk_audit import record_disk_event
from src.webdav import WebdavService

router = APIRouter(prefix="/api/text", tags=["text"])

MAX_TEXT_BYTES = 2 * 1024 * 1024
ALLOWED_ENCODINGS = {
    "utf-8", "utf-8-sig", "gb18030", "gbk", "big5", "utf-16le", "utf-16be",
    # 带 BOM 的 UTF-16：保存时按原样写回 BOM，避免 Windows 工具识别错误。
    "utf-16le-bom", "utf-16be-bom",
}
ENCODING_ALIASES = {
    "utf8": "utf-8",
    "utf8sig": "utf-8-sig",
    "utf-8-bom": "utf-8-sig",
    "gb2312": "gbk",
    "gb-2312": "gbk",
    "cp936": "gbk",
    "utf16le": "utf-16le",
    "utf-16": "utf-16le",
    "utf16be": "utf-16be",
    "utf16": "utf-16le",
}


class TextWriteRequest(BaseModel):
    path: str
    text: str
    encoding: str = "utf-8"
    # 打开文件时拿到的 mtime；用于发现「另一个程序已经改过」的冲突。
    expected_mtime: float | None = None
    # 用户确认后强制覆盖。
    force: bool = False


def _webpath(value):
    path = WebdavService._safe_webpath(value)
    return f"/{path}" if path else "/"


def _resolve(request, value):
    webpath = _webpath(value)
    return webpath, WebdavService.get_full_path(request, webpath)


def _normalize_encoding(value):
    encoding = str(value or "utf-8").strip().lower().replace("_", "-")
    encoding = ENCODING_ALIASES.get(encoding, encoding)
    if encoding not in ALLOWED_ENCODINGS:
        raise HTTPException(status_code=400, detail=f"不支持的编码：{value}")
    return encoding


def _looks_binary(data):
    """纯文本里不应出现 NUL；带 BOM 的 UTF-16 除外。"""
    if data.startswith((b"\xff\xfe", b"\xfe\xff", b"\xef\xbb\xbf")):
        return False
    return b"\x00" in data[:8192]


def _decode(data):
    """返回 (文本, 编码)；顺序与前端预览的自动检测保持一致。"""
    if data.startswith(b"\xef\xbb\xbf"):
        return data.decode("utf-8-sig"), "utf-8-sig"
    if data.startswith(b"\xff\xfe"):
        return data[2:].decode("utf-16le"), "utf-16le-bom"
    if data.startswith(b"\xfe\xff"):
        return data[2:].decode("utf-16be"), "utf-16be-bom"
    try:
        return data.decode("utf-8"), "utf-8"
    except UnicodeDecodeError:
        return data.decode("gb18030"), "gb18030"


@router.get("/read")
async def read_text(request: Request, path: str = ""):
    """读取文本文件内容；自动识别编码，供编辑器打开。"""
    await account.verfiy_by_request(request)
    webpath, full = _resolve(request, path)
    if not os.path.isfile(full):
        raise HTTPException(status_code=404, detail="文件不存在")
    size = os.path.getsize(full)
    if size > MAX_TEXT_BYTES:
        raise HTTPException(status_code=413, detail="文件超过 2MB，无法在线编辑")
    with open(full, "rb") as f:
        data = f.read(MAX_TEXT_BYTES + 1)
    if len(data) > MAX_TEXT_BYTES:
        raise HTTPException(status_code=413, detail="文件超过 2MB，无法在线编辑")
    if _looks_binary(data):
        raise HTTPException(status_code=415, detail="二进制文件不支持编辑")
    try:
        text, encoding = _decode(data)
    except UnicodeDecodeError as e:
        raise HTTPException(status_code=415, detail=f"无法识别文件编码：{e}")
    return {
        "path": webpath,
        "text": text,
        "encoding": encoding,
        "size": size,
        "mtime": os.path.getmtime(full),
    }


@router.post("/write")
async def write_text(request: Request, body: TextWriteRequest):
    """按指定编码保存文本；带 mtime 冲突检测和原子写入。"""
    await account.verfiy_by_request(request)
    webpath, full = _resolve(request, body.path)
    if WebdavService.path_is_readonly(request, webpath):
        raise HTTPException(status_code=405, detail="该目录为只读，不能保存")
    if not WebdavService.path_has_limit(request, webpath, "upload"):
        raise HTTPException(status_code=405, detail="该目录不允许写入")

    parent = os.path.dirname(full)
    if not os.path.isdir(parent):
        raise HTTPException(status_code=404, detail="目录不存在")
    if os.path.isdir(full):
        raise HTTPException(status_code=400, detail="目标是一个目录")

    if (body.expected_mtime is not None and not body.force
            and os.path.exists(full)):
        current = os.path.getmtime(full)
        # HTTP 时间精度是秒，允许 1 秒以内的误差。
        if abs(current - float(body.expected_mtime)) > 1.0:
            raise HTTPException(status_code=409, detail="文件已被其他程序修改")

    encoding = _normalize_encoding(body.encoding)
    try:
        if encoding in ("utf-16le-bom", "utf-16be-bom"):
            base = "utf-16le" if encoding == "utf-16le-bom" else "utf-16be"
            bom = b"\xff\xfe" if base == "utf-16le" else b"\xfe\xff"
            data = bom + body.text.encode(base)
        else:
            data = body.text.encode(encoding)
    except (UnicodeEncodeError, LookupError):
        raise HTTPException(status_code=400, detail=f"当前编码（{encoding}）无法保存这些字符")
    if len(data) > MAX_TEXT_BYTES:
        raise HTTPException(status_code=413, detail="内容超过 2MB，无法保存")

    existed = os.path.exists(full)
    fd, tmp = tempfile.mkstemp(prefix=".dragon-text-", suffix=".tmp", dir=parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, full)
    except OSError as e:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise HTTPException(status_code=500, detail=f"保存失败：{e}")

    record_disk_event(
        action="edit",
        path=webpath,
        username=request.username,
        source="text",
        request=request,
        real_path=full,
        size=len(data),
        overwritten=existed,
        detail={"encoding": encoding},
    )
    return {
        "path": webpath,
        "size": len(data),
        "encoding": encoding,
        "mtime": os.path.getmtime(full),
    }
