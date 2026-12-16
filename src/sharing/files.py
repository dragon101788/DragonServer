"""分享内容的分类、目录列举和响应。"""

from __future__ import annotations

import os
import stat
import time
from urllib.parse import quote

from fastapi import HTTPException
from fastapi.responses import FileResponse, Response

import src.vfs_service as vfs_service
from src.sharing import config, access
from src.sharing.access import ShareContext

SUBTITLE_EXTENSIONS = {".vtt", ".srt", ".ass"}
CSV_EXTENSIONS = {".csv", ".tsv"}
JSON_EXTENSIONS = {".json", ".jsonc", ".jsonl", ".ndjson", ".geojson", ".ipynb"}
DOCX_EXTENSIONS = {".docx", ".docm"}
XLSX_EXTENSIONS = {".xlsx", ".xlsm"}

IMAGE_MIME = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
}

AUDIO_MIME = {
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/ogg",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
    ".weba": "audio/webm",
}

VIDEO_MIME = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".ogv": "video/ogg",
}

TEXT_EXTENSIONS = {
    ".txt", ".md", ".markdown", ".json", ".csv", ".tsv", ".log",
    ".xml", ".yaml", ".yml", ".ini", ".toml", ".conf", ".cfg",
    ".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".css", ".scss",
    ".html", ".htm", ".svg", ".sql", ".sh", ".bat", ".ps1",
    ".java", ".c", ".cc", ".cpp", ".h", ".hpp", ".go", ".rs", ".php", ".vue",
}

MARKDOWN_EXTENSIONS = {".md", ".markdown"}

ZIP_STORED_EXTENSIONS = (
    set(IMAGE_MIME) | set(AUDIO_MIME) | set(VIDEO_MIME)
    | {".zip", ".7z", ".rar", ".gz", ".xz", ".bz2"}
)


def classify(name: str) -> dict:
    ext = os.path.splitext(str(name or ""))[1].lower()
    if ext in IMAGE_MIME:
        return {"preview_kind": "image", "preview_mime": IMAGE_MIME[ext]}
    if ext in AUDIO_MIME:
        return {"preview_kind": "audio", "preview_mime": AUDIO_MIME[ext]}
    if ext in VIDEO_MIME:
        return {"preview_kind": "video", "preview_mime": VIDEO_MIME[ext]}
    if ext == ".pdf":
        return {"preview_kind": "pdf", "preview_mime": "application/pdf"}
    if ext in MARKDOWN_EXTENSIONS:
        return {"preview_kind": "markdown", "preview_mime": "text/plain; charset=utf-8"}
    if ext in CSV_EXTENSIONS:
        return {"preview_kind": "csv", "preview_mime": "text/plain; charset=utf-8"}
    if ext in JSON_EXTENSIONS:
        return {"preview_kind": "json", "preview_mime": "text/plain; charset=utf-8"}
    if ext in DOCX_EXTENSIONS:
        return {
            "preview_kind": "docx",
            "preview_mime": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        }
    if ext in XLSX_EXTENSIONS:
        return {
            "preview_kind": "xlsx",
            "preview_mime": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        }
    if ext in SUBTITLE_EXTENSIONS:
        return {"preview_kind": "text", "preview_mime": "text/plain; charset=utf-8"}
    if ext in TEXT_EXTENSIONS:
        return {"preview_kind": "text", "preview_mime": "text/plain; charset=utf-8"}
    return {"preview_kind": None, "preview_mime": None}


def is_media_name(name: str) -> bool:
    return classify(name)["preview_kind"] in ("video", "audio")


def is_subtitle_name(name: str) -> bool:
    return os.path.splitext(str(name or ""))[1].lower() in SUBTITLE_EXTENSIONS


def _entry(name: str, rel: str, full: str, info: os.stat_result, is_dir: bool) -> dict:
    payload = {
        "name": name,
        "path": rel,
        "is_dir": bool(is_dir),
        "size": 0 if is_dir else int(info.st_size),
        "mtime": int(info.st_mtime),
    }
    if not is_dir:
        payload["preview_kind"] = classify(name)["preview_kind"]
    return payload


def _subtitle_payload(video_name: str, files: list[dict]) -> list[dict]:
    """找出与视频同名的字幕文件（movie.srt / movie.zh.srt 等）。"""
    stem = os.path.splitext(video_name)[0]
    found: list[dict] = []
    for item in files:
        name = str(item.get("name") or "")
        ext = os.path.splitext(name)[1].lower()
        if ext not in SUBTITLE_EXTENSIONS:
            continue
        if name != f"{stem}{ext}" and not name.startswith(f"{stem}."):
            continue
        suffix = name[len(stem) + 1:]
        if suffix.lower().endswith(ext):
            suffix = suffix[: -len(ext)].rstrip(".")
        label = suffix or "字幕"
        found.append({
            "name": name,
            "path": item["path"],
            "type": ext.lstrip("."),
            "label": label,
        })
    found.sort(key=lambda item: (item["label"] != "字幕", item["label"].lower(), item["name"].lower()))
    return found


def _scan_children(directory: str, parent_rel: str, limit: int) -> tuple[list[dict], bool]:
    try:
        raw_entries = list(os.scandir(directory))
    except OSError:
        raise access.not_found()
    entries: list[dict] = []
    truncated = False
    for entry in raw_entries:
        if len(entries) >= limit:
            truncated = True
            break
        name = entry.name
        if not vfs_service._visible_name(name, False):
            continue
        try:
            if vfs_service._is_reparse_point(entry.path):
                continue
            if entry.is_dir(follow_symlinks=False):
                is_dir = True
            elif entry.is_file(follow_symlinks=False):
                is_dir = False
            else:
                continue
            info = entry.stat(follow_symlinks=False)
        except OSError:
            continue
        rel = f"{parent_rel}/{name}" if parent_rel else name
        entries.append(_entry(name, rel, entry.path, info, is_dir))
    files = [item for item in entries if not item["is_dir"]]
    for item in entries:
        if item["is_dir"] or item.get("preview_kind") != "video":
            continue
        subtitles = _subtitle_payload(item["name"], files)
        if subtitles:
            item["subtitles"] = subtitles
    entries.sort(key=lambda item: (not item["is_dir"], str(item["name"]).lower()))
    return entries, truncated


def list_directory(ctx: ShareContext, rel_value: object) -> dict:
    if ctx.kind != "dir":
        raise access.not_found()
    resolved = access.resolve_path(ctx, rel_value, must_exist=True)
    if not resolved.is_dir:
        raise HTTPException(status_code=400, detail="不是目录")
    entries, truncated = _scan_children(resolved.full, resolved.rel, config.max_list_entries())
    if ctx.view_mode == "theater":
        # 影音视图只分享当前目录里的视频和音乐，其他文件不展示，也不递归子目录。
        entries = [
            item for item in entries
            if not item["is_dir"] and item.get("preview_kind") in ("video", "audio")
        ]
    return {
        "path": resolved.rel,
        "name": resolved.name,
        "entries": entries,
        "truncated": truncated,
    }


def _content_disposition(disposition: str, filename: str) -> str:
    fallback = "".join(ch if 32 <= ord(ch) < 127 and ch not in '"\\' else "_" for ch in filename)
    fallback = fallback.strip() or "download"
    return f"{disposition}; filename=\"{fallback}\"; filename*=UTF-8''{quote(filename, safe='')}"


def file_response(ctx: ShareContext, rel_value: object, mode: str, method: str = "GET") -> Response:
    mode = "download" if str(mode or "").lower() == "download" else "preview"
    if mode == "preview":
        if not ctx.allow_preview:
            raise access.forbidden("该分享不允许预览")
    elif not ctx.allow_download:
        raise access.forbidden("该分享不允许下载")

    resolved = access.resolve_path(ctx, rel_value, must_exist=True)
    if not resolved.is_file:
        raise access.not_found()
    try:
        info = os.stat(resolved.full, follow_symlinks=False)
    except OSError:
        raise access.not_found()
    details = classify(resolved.name)
    preview_kind = details["preview_kind"]

    if ctx.view_mode == "theater":
        media = preview_kind in ("video", "audio")
        subtitle = is_subtitle_name(resolved.name)
        if mode == "preview" and not (media or subtitle):
            raise access.not_found()
        if mode == "download" and not media:
            raise access.not_found()

    if mode == "preview":
        if not preview_kind:
            raise access.ShareError("not_previewable", "该文件不支持在线预览，请下载后打开", 415)
        if preview_kind in ("text", "markdown") and int(info.st_size) > config.max_text_preview_bytes():
            raise access.ShareError("too_large", "文件过大，请下载后查看", 413)
        media_type = details["preview_mime"] or "application/octet-stream"
        disposition = "inline"
    else:
        # 下载一律以附件和普通二进制返回，HTML/SVG 等不会在浏览器里被当成网页执行。
        media_type = "application/octet-stream"
        disposition = "attachment"

    headers = {
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Content-Disposition": _content_disposition(disposition, resolved.name),
    }
    if str(method).upper() == "HEAD":
        headers.update({
            "Content-Type": media_type,
            "Content-Length": str(int(info.st_size)),
            "Last-Modified": time.strftime("%a, %d %b %Y %H:%M:%S GMT", time.gmtime(info.st_mtime)),
        })
        return Response(status_code=200, headers=headers)
    return FileResponse(
        resolved.full,
        media_type=media_type,
        headers=headers,
        filename=resolved.name,
        content_disposition_type=disposition,
        stat_result=info,
    )


async def thumb_response(
    ctx: ShareContext,
    rel_value: object,
    method: str,
    size: object,
    if_none_match: str | None,
) -> Response:
    if not ctx.allow_preview:
        raise access.forbidden("该分享不允许预览")
    resolved = access.resolve_path(ctx, rel_value, must_exist=True)
    if not resolved.is_file:
        raise access.not_found()
    details = classify(resolved.name)
    if details["preview_kind"] not in ("image", "video"):
        raise access.not_found()
    if ctx.view_mode == "theater" and details["preview_kind"] != "video":
        raise access.not_found()
    principal = vfs_service.Principal(username=ctx.owner)
    try:
        response = await vfs_service.thumb_response(
            principal,
            resolved.webpath,
            method,
            size,
            if_none_match,
        )
    except HTTPException as exc:
        if exc.status_code == 404:
            raise
        raise HTTPException(status_code=404, detail="缩略图不可用")
    response.headers["Cache-Control"] = "private, max-age=300"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Robots-Tag"] = "noindex, nofollow"
    return response
