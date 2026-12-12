"""文件管理器的压缩包接口：解压 zip/7z，压缩为 zip/7z。

只处理云盘（服务器端）路径；手机本机存储由 Android 原生层负责，不在
这个模块的范围里。所有路径都经过 WebdavService 的虚拟目录解析和权限检查。
"""

import asyncio
import os
import re
import shutil
import zipfile
from typing import Literal

import py7zr
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

import src.account as account
from src.webdav import WebdavService

router = APIRouter(prefix="/api/archive", tags=["archive"])

ARCHIVE_FORMATS = {
    ".zip": "zip",
    ".7z": "7z",
}

# 防御压缩炸弹时使用的宽松上限：单个压缩包解压后不超过 20 GiB。
# 真正的写盘限制仍由配额和磁盘剩余空间检查负责。
MAX_EXTRACT_BYTES = 20 * 1024 * 1024 * 1024


class ExtractRequest(BaseModel):
    path: str = Field(..., description="压缩包的 WebDAV 路径")
    target: str | None = Field(None, description="解压目标目录；默认同级同名文件夹")
    password: str | None = None
    overwrite: bool = False


class CompressRequest(BaseModel):
    sources: list[str] = Field(..., min_length=1, description="要压缩的文件/文件夹 WebDAV 路径")
    destination: str = Field(..., description="压缩包 WebDAV 路径，扩展名决定格式")
    format: Literal["zip", "7z"] | None = None
    password: str | None = None
    level: int | None = Field(None, ge=0, le=9)


def _web_abs(value: str) -> str:
    path = WebdavService._safe_webpath(value)
    return f"/{path}" if path else "/"


def _join_web(base: str, name: str) -> str:
    base = "/" + str(base or "").replace("\\", "/").strip("/")
    name = str(name or "").replace("\\", "/").strip("/")
    return f"{base.rstrip('/')}/{name}" if base != "/" else f"/{name}"


def _parent_web(path: str) -> str:
    normalized = "/" + str(path or "").replace("\\", "/").strip("/")
    parent = normalized.rsplit("/", 1)[0]
    return parent or "/"


def _basename(path: str) -> str:
    return str(path or "").replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]


def _archive_format(path: str) -> str | None:
    return ARCHIVE_FORMATS.get(os.path.splitext(path)[1].lower())


def _require_write(request: Request, webpath: str) -> None:
    if WebdavService.path_is_readonly(request, webpath):
        raise HTTPException(status_code=405, detail="目标目录为只读")
    if not WebdavService.path_has_limit(request, webpath, "upload"):
        raise HTTPException(status_code=405, detail="目标目录不允许写入")


def _unique_webpath(request: Request, webpath: str) -> str:
    """目标已存在时追加 (1)、(2)…，避免静默覆盖。"""
    host = WebdavService.get_full_path(request, webpath)
    if not os.path.exists(host):
        return webpath
    stem, ext = os.path.splitext(webpath)
    for index in range(1, 10_000):
        candidate = f"{stem} ({index}){ext}"
        if not os.path.exists(WebdavService.get_full_path(request, candidate)):
            return candidate
    raise HTTPException(status_code=409, detail="同名文件过多")


def _safe_member(name: str) -> str | None:
    """把压缩包条目名规范成安全的相对路径，拒绝绝对路径和 ../。"""
    raw = str(name or "").replace("\\", "/")
    if "\x00" in raw:
        raise HTTPException(status_code=400, detail="压缩包内包含非法文件名")
    if raw.startswith("/") or re.match(r"^[A-Za-z]:", raw):
        raise HTTPException(status_code=400, detail="压缩包内包含非法绝对路径")
    parts = [part for part in raw.split("/") if part not in ("", ".")]
    if any(part == ".." for part in parts):
        raise HTTPException(status_code=400, detail="压缩包内包含路径穿越条目")
    return "/".join(parts) if parts else None


def _inside(base: str, candidate: str) -> bool:
    return WebdavService._within(base, candidate)


def _estimate_extract_size(archive_path: str, archive_format: str) -> int:
    """读取压缩包清单估算解压后大小，用于写盘前检查配额。"""
    try:
        if archive_format == "zip":
            with zipfile.ZipFile(archive_path) as zf:
                return sum(info.file_size for info in zf.infolist() if not info.is_dir())
        with py7zr.SevenZipFile(archive_path, mode="r") as zf:
            return sum(
                int(getattr(info, "uncompressed", 0) or 0)
                for info in zf.list()
                if not getattr(info, "is_directory", False)
            )
    except Exception:
        # 清单读取失败时退回压缩包自身大小，真正的大小限制在解压线程里再校验。
        return os.path.getsize(archive_path)


def _dir_size(path: str) -> int:
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(root, name))
            except OSError:
                pass
    return total


def _remove_quietly(path: str) -> None:
    try:
        if os.path.isdir(path):
            shutil.rmtree(path)
        elif os.path.exists(path):
            os.remove(path)
    except OSError:
        pass


def _extract_zip(
    archive_path: str,
    target: str,
    password: str | None,
    overwrite: bool,
) -> tuple[int, int]:
    total_files = 0
    total_bytes = 0
    with zipfile.ZipFile(archive_path) as zf:
        infos = zf.infolist()
        for info in infos:
            _safe_member(info.filename)
        estimated = sum(info.file_size for info in infos if not info.is_dir())
        if estimated > MAX_EXTRACT_BYTES:
            raise HTTPException(status_code=413, detail="压缩包解压后体积过大")

        # 先整体检查命名与覆盖冲突，避免解压到一半才失败。
        for info in infos:
            rel = _safe_member(info.filename)
            if rel is None:
                continue
            out_path = os.path.abspath(os.path.join(target, *rel.split("/")))
            if not _inside(target, out_path):
                raise HTTPException(status_code=400, detail="压缩包内包含越界路径")
            if not info.is_dir() and os.path.exists(out_path) and not overwrite:
                raise HTTPException(status_code=409, detail=f"文件已存在：{rel}")

        if password:
            zf.setpassword(password.encode("utf-8"))
        for info in infos:
            rel = _safe_member(info.filename)
            if rel is None:
                continue
            out_path = os.path.abspath(os.path.join(target, *rel.split("/")))
            if info.is_dir():
                os.makedirs(out_path, exist_ok=True)
                continue
            os.makedirs(os.path.dirname(out_path), exist_ok=True)
            try:
                with zf.open(info) as source, open(out_path, "wb") as dest:
                    shutil.copyfileobj(source, dest, 1024 * 1024)
            except RuntimeError as error:
                message = str(error)
                if "password" in message.lower() or "encrypted" in message.lower():
                    raise HTTPException(status_code=400, detail="压缩包已加密，密码错误或未提供密码")
                raise HTTPException(status_code=400, detail=f"解压失败：{message}")
            total_files += 1
            total_bytes += info.file_size
    return total_files, total_bytes


def _extract_7z(
    archive_path: str,
    target: str,
    password: str | None,
    overwrite: bool,
) -> tuple[int, int]:
    try:
        with py7zr.SevenZipFile(
            archive_path,
            mode="r",
            password=password or None,
            max_extract_size=MAX_EXTRACT_BYTES,
        ) as zf:
            infos = zf.list()
            estimated = sum(
                int(getattr(info, "uncompressed", 0) or 0)
                for info in infos
                if not getattr(info, "is_directory", False)
            )
            if estimated > MAX_EXTRACT_BYTES:
                raise HTTPException(status_code=413, detail="压缩包解压后体积过大")
            names = [getattr(info, "filename", "") for info in infos]
            for name in names:
                _safe_member(name)
            if not overwrite:
                for info in infos:
                    if getattr(info, "is_directory", False):
                        continue
                    rel = _safe_member(getattr(info, "filename", ""))
                    if rel and os.path.exists(os.path.join(target, *rel.split("/"))):
                        raise HTTPException(status_code=409, detail=f"文件已存在：{rel}")
            zf.extractall(path=target)
            files = sum(1 for info in infos if not getattr(info, "is_directory", False))
            return files, estimated
    except HTTPException:
        raise
    except py7zr.exceptions.PasswordRequired:
        raise HTTPException(status_code=400, detail="压缩包已加密，请输入密码")
    except py7zr.exceptions.Bad7zFile:
        raise HTTPException(status_code=400, detail="不是有效的 7z 压缩包")
    except py7zr.exceptions.CrcError:
        raise HTTPException(status_code=400, detail="压缩包校验失败，文件可能已损坏")
    except py7zr.exceptions.UnsupportedCompressionMethodError:
        raise HTTPException(status_code=400, detail="压缩包使用了不支持的压缩算法")
    except Exception as error:
        message = str(error)
        if "password" in message.lower() or "encrypted" in message.lower():
            raise HTTPException(status_code=400, detail="压缩包已加密，密码错误或未提供密码")
        if password and "corrupt input data" in message.lower():
            raise HTTPException(status_code=400, detail="密码错误或压缩包已损坏")
        if "max_extract_size" in message.lower():
            raise HTTPException(status_code=413, detail="压缩包解压后体积过大")
        raise HTTPException(status_code=400, detail=f"解压失败：{message}")


def _zip_sources(host_paths: list[tuple[str, str]], destination: str, level: int | None) -> None:
    compression = zipfile.ZIP_DEFLATED
    kwargs = {"compresslevel": level} if level is not None else {}
    with zipfile.ZipFile(destination, "w", compression, **kwargs) as zf:
        for host, arcname in host_paths:
            if os.path.isfile(host):
                zf.write(host, arcname)
                continue
            for root, dirs, files in os.walk(host):
                rel = os.path.relpath(root, host)
                rel = "" if rel == "." else rel.replace(os.sep, "/")
                arc_dir = f"{arcname}/{rel}".strip("/")
                if not dirs and not files:
                    zf.writestr(f"{arc_dir}/", "")
                for name in files:
                    source = os.path.join(root, name)
                    member = f"{arc_dir}/{name}".strip("/")
                    try:
                        zf.write(source, member)
                    except OSError:
                        # 文件被占用/无权限时跳过并继续，避免整个压缩失败。
                        continue


def _7z_sources(
    host_paths: list[tuple[str, str]],
    destination: str,
    password: str | None,
    level: int | None,
) -> None:
    filters = None
    if level is not None:
        filters = [{"id": py7zr.FILTER_LZMA2, "preset": level}]
    with py7zr.SevenZipFile(
        destination,
        mode="w",
        password=password or None,
        filters=filters,
    ) as zf:
        for host, arcname in host_paths:
            if os.path.isdir(host):
                zf.writeall(host, arcname)
            else:
                zf.write(host, arcname)


@router.post("/extract")
async def extract_archive(request: Request, payload: ExtractRequest):
    await account.verfiy_by_request(request)

    source_web = _web_abs(payload.path)
    source_host = WebdavService.get_full_path(request, source_web)
    if not os.path.isfile(source_host):
        raise HTTPException(status_code=404, detail="压缩包不存在")

    archive_format = _archive_format(source_host)
    if archive_format is None:
        raise HTTPException(status_code=400, detail="只支持 zip 和 7z 压缩包")

    if payload.target:
        target_web = _web_abs(payload.target)
    else:
        stem = os.path.splitext(_basename(source_web))[0]
        target_web = _join_web(_parent_web(source_web), stem)
    target_web = _unique_webpath(request, target_web)
    _require_write(request, target_web)
    target_host = WebdavService.get_full_path(request, target_web)

    estimated_bytes = await asyncio.to_thread(
        _estimate_extract_size, source_host, archive_format
    )
    await WebdavService.check_write_capacity(
        request, target_web, target_host, estimated_bytes
    )

    target_existed = os.path.exists(target_host)
    os.makedirs(target_host, exist_ok=True)
    try:
        if archive_format == "zip":
            files, size = await asyncio.to_thread(
                _extract_zip, source_host, target_host, payload.password, payload.overwrite
            )
        else:
            files, size = await asyncio.to_thread(
                _extract_7z, source_host, target_host, payload.password, payload.overwrite
            )
    except Exception:
        # 只清理本次新建的目录；用户指定的已有目录不能整体删除。
        if not target_existed:
            _remove_quietly(target_host)
        raise

    WebdavService.invalidate_size_cache()
    return {
        "path": target_web,
        "files": files,
        "bytes": size,
        "format": archive_format,
    }


@router.post("/compress")
async def compress_entries(request: Request, payload: CompressRequest):
    await account.verfiy_by_request(request)

    if not payload.sources:
        raise HTTPException(status_code=400, detail="请选择要压缩的文件或文件夹")

    destination_web = _web_abs(payload.destination)
    destination_format = _archive_format(destination_web)
    if destination_format is None:
        destination_format = payload.format or "zip"
        destination_web = f"{destination_web}.{destination_format}"
    if payload.format and payload.format != destination_format:
        raise HTTPException(status_code=400, detail="目标扩展名与所选格式不一致")
    if destination_format == "zip" and payload.password:
        raise HTTPException(status_code=400, detail="zip 格式不支持密码保护，请改用 7z")

    _require_write(request, destination_web)
    destination_host = WebdavService.get_full_path(request, destination_web)

    host_paths: list[tuple[str, str]] = []
    total_bytes = 0
    for source in payload.sources:
        source_web = _web_abs(source)
        source_host = WebdavService.get_full_path(request, source_web)
        if not os.path.exists(source_host):
            raise HTTPException(status_code=404, detail=f"源文件不存在：{_basename(source_web)}")
        if os.path.abspath(source_host) == os.path.abspath(destination_host):
            raise HTTPException(status_code=409, detail="不能压缩到源文件自身")
        if os.path.isdir(source_host) and _inside(source_host, destination_host):
            raise HTTPException(status_code=409, detail="不能把压缩包放进被压缩的文件夹内")
        arcname = _basename(source_web)
        host_paths.append((source_host, arcname))
        total_bytes += _dir_size(source_host) if os.path.isdir(source_host) else os.path.getsize(
            source_host
        )

    names = [arcname for _host, arcname in host_paths]
    if len(set(names)) != len(names):
        raise HTTPException(status_code=409, detail="存在同名源文件，请分别压缩")

    destination_web = _unique_webpath(request, destination_web)
    destination_host = WebdavService.get_full_path(request, destination_web)
    os.makedirs(os.path.dirname(destination_host), exist_ok=True)
    await WebdavService.check_write_capacity(
        request, destination_web, destination_host, total_bytes
    )

    try:
        if destination_format == "zip":
            await asyncio.to_thread(
                _zip_sources, host_paths, destination_host, payload.level
            )
        else:
            await asyncio.to_thread(
                _7z_sources,
                host_paths,
                destination_host,
                payload.password,
                payload.level,
            )
    except HTTPException:
        _remove_quietly(destination_host)
        raise
    except zipfile.BadZipFile:
        _remove_quietly(destination_host)
        raise HTTPException(status_code=400, detail="创建 zip 压缩包失败")
    except Exception as error:
        _remove_quietly(destination_host)
        raise HTTPException(status_code=400, detail=f"压缩失败：{error}")

    WebdavService.invalidate_size_cache()
    return {
        "path": destination_web,
        "bytes": os.path.getsize(destination_host),
        "format": destination_format,
    }
