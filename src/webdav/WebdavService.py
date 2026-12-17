import re
import asyncio
import email.utils
import stat as stat_module
from fastapi import APIRouter, FastAPI, Request, HTTPException
from fastapi.responses import HTMLResponse, JSONResponse, FileResponse, Response ,StreamingResponse
from fastapi import Depends
from urllib.parse import quote ,unquote
import mimetypes
import hashlib
import src.account as account
from src.disk_audit import record_disk_event, record_download
from src.config import PythonConfig
import shutil
import time
import io
import json
import os
from fnmatch import fnmatch
from xml.etree import ElementTree as ET
import aiofiles

from PIL import Image
from starlette.concurrency import run_in_threadpool
from src.server_config import *
from src.webdav.Thumb import ResponseThumb ,remove_cache, thumb_etag
# 定义 WebDAV 命名空间
ns = {'D': 'DAV:'}

# 注册命名空间前缀
ET.register_namespace('D', ns['D'])

userconfig = {}

app = FastAPI()
router = APIRouter()
# CORS 由主应用统一处理（WebServer.app），这里不要再放行 "*"，
# 否则用户子域可以跨源读取主站的 WebDAV 内容。





def log(log_level ,message :str):
    if server_config.log_level > log_level :
        print(message);

def log_requst(log_level,request):
    if server_config.log_level < log_level :
        return;
    def element2str(element, indent=0):
        outstr = '  ' * indent + f" {element.tag}"
        if element.text is not None:
            outstr += f" {element.text.strip()}"
        if element.attrib is not None and len(element.attrib) > 0:
            outstr += f" {element.attrib}"
        outstr += "\n"
        for child in element:
            outstr += element2str(child, indent + 1)
        return outstr
        
    print(element2str(request))

_SKIP_DIRS = [
    "$RECYCLE.BIN",
    "System Volume Information",
    "Recovery",
    "$WINDOWS.~BT",
    "$WINDOWS.~WS",
    "$SysReset",
]

# 仅当请求显式携带该请求头时才启用 PROPFIND 条件校验（304），
# 避免改变第三方 WebDAV 客户端对 PROPFIND 的传统预期。
_CONDITIONAL_VALIDATE_HEADER = "X-Dragon-Cache-Validate"


def resource_etag(resource_path):
    """文件 ETag：与 PROPFIND getetag 共用同一算法，保证客户端看到的值一致。"""
    st = os.stat(resource_path)
    combined_info = f"{os.path.basename(resource_path)}{st.st_mtime}{st.st_size}".encode()
    return f'"{hashlib.md5(combined_info).hexdigest()}"'


def directory_version_etag(full_path, webpath, user_config):
    """目录内容版本号：由直接子项的名称、类型、mtime_ns、大小摘要生成。"""
    parts = []
    try:
        names = sorted(os.listdir(full_path))
    except OSError:
        names = []
    for name in names:
        if name in _SKIP_DIRS:
            continue
        sub_path = os.path.join(full_path, name)
        try:
            st = os.stat(sub_path)
        except OSError:
            continue
        kind = "d" if stat_module.S_ISDIR(st.st_mode) else "f"
        parts.append(f"{name}|{kind}|{st.st_mtime_ns}|{st.st_size}")
    if not str(webpath or "").strip("/") and user_config:
        virtuals = user_config.get("virtual_paths") or {}
        for virtual_path, config in sorted(virtuals.items()):
            target = config.get("path") if isinstance(config, dict) else None
            if not target or not os.path.exists(target):
                continue
            try:
                st = os.stat(target)
            except OSError:
                continue
            parts.append(f"v:{virtual_path}|{st.st_mtime_ns}|{st.st_size}")
    digest = hashlib.md5("\n".join(parts).encode("utf-8", "surrogatepass")).hexdigest()
    return f'"{digest}"'


def etag_matches(header_value, etag):
    """按 If-None-Match / If-Match 语法比较 ETag 列表（支持 * 与弱校验标记）。"""
    if not header_value or not etag:
        return False
    target = str(etag).strip()
    if target.startswith("W/"):
        target = target[2:].strip()
    for raw in str(header_value).split(","):
        token = raw.strip()
        if not token:
            continue
        if token == "*":
            return True
        if token.startswith("W/"):
            token = token[2:].strip()
        if token == target:
            return True
    return False


def if_range_allows(headers, etag, last_modified):
    """If-Range：条件不满足时必须忽略 Range，返回完整内容，避免拼接新旧文件。"""
    value = headers.get("If-Range")
    if not value:
        return True
    value = value.strip()
    if value.startswith("W/"):
        return False
    if value.startswith('"'):
        return value == etag
    # HTTP-date 形式：仅当与 Last-Modified 完全一致时允许断点续传。
    return bool(last_modified) and value == last_modified


def _within(base, candidate):
    base = os.path.normcase(os.path.abspath(base))
    candidate = os.path.normcase(os.path.abspath(candidate))
    if not base:
        base = os.sep
    prefix = base if base.endswith(os.sep) else base + os.sep
    return candidate == base or candidate.startswith(prefix)


def _path_within(src_path, dest_path):
    """目标是否等于源目录或位于其内部（同时检查 junction/symlink 实体路径）。"""
    if _within(src_path, dest_path):
        return True
    try:
        return _within(os.path.realpath(src_path), os.path.realpath(dest_path))
    except OSError:
        return False


def _is_mount_root(request, webpath):
    """webpath 是否正好是 virtual_paths 里的磁盘映射根（如 D:/ 映射的“常规数据”）。

    这类目录代表整块磁盘，整体复制/移动会遍历并复制整个盘，必须拒绝。
    """
    config, rest = _split_webpath(request, webpath)
    return config is not get_user_config(request.username) and not rest.strip("/")


def _safe_webpath(webpath):
    """规范化 web 路径；只返回相对于某个根的剩余部分，拒绝穿越/盘符/控制字符。"""
    raw = str(webpath or "").replace("\\", "/").lstrip("/")
    if "\x00" in raw:
        raise HTTPException(status_code=400, detail="非法路径")
    parts = []
    for part in raw.split("/"):
        if part in ("", "."):
            continue
        if part == ".." or ":" in part:
            raise HTTPException(status_code=403, detail="Forbidden")
        parts.append(part)
    return "/".join(parts)


def _audit_virtual_path(value):
    try:
        safe = _safe_webpath(value)
    except HTTPException:
        safe = str(value or "").replace("\\", "/").strip("/")
    return "/" + safe if safe else "/"


def _audit_error(exc) -> str:
    return str(exc)[:300]


def _split_webpath(request: Request, webpath: str):
    """返回 (生效配置, 相对该配置根的 web 路径)。

    先按虚拟目录名做路径段匹配，再对剩余部分做穿越校验；
    虚拟目录名本身允许包含盘符（如 D:/xxx）。
    """
    raw = str(webpath or "").replace("\\", "/").lstrip("/")
    if "\x00" in raw:
        raise HTTPException(status_code=400, detail="非法路径")
    user_config = get_user_config(request.username)
    virtuals = user_config.get("virtual_paths") or {}
    for virtual_path, config in sorted(
            virtuals.items(), key=lambda item: len(str(item[0] or "")), reverse=True):
        prefix = str(virtual_path or "").replace("\\", "/").strip("/")
        if not prefix:
            continue
        if raw == prefix or raw.startswith(prefix + "/"):
            rest = raw[len(prefix):].lstrip("/")
            return config, _safe_webpath(rest)
    return user_config, _safe_webpath(raw)


def get_full_path(request: Request, webpath: str) -> str:
    """
    获取文件或目录的完整路径，并检查是否在对应根目录下，防止路径遍历攻击。
    """
    config, rest = _split_webpath(request, webpath)
    user_config = get_user_config(request.username)
    base = os.path.abspath(config.get("path") or user_config["path"])
    candidate = os.path.abspath(os.path.join(base, *[p for p in rest.split("/") if p]))
    if not _within(base, candidate):
        raise HTTPException(status_code=403, detail="Forbidden")
    if not _within(os.path.realpath(base), os.path.realpath(candidate)):
        raise HTTPException(status_code=403, detail="Forbidden")
    return candidate

def get_full_path_for_user(username: str, webpath: str) -> str:
    """按用户名解析 WebDAV 虚拟路径到主机路径（供 AI 会话设置工作目录）。"""
    class _Request:
        pass

    request = _Request()
    request.username = account.validate_username(username)
    return get_full_path(request, webpath)


def path_is_readonly(request: Request, webpath: str) -> bool:
    """
    检查路径是否为只读模式
    返回布尔值表示是否只读
    """
    return path_attribute(request, webpath,"readonly")

def path_attribute(request: Request, webpath: str,math :str,default = False) -> bool:

    try:
        config, _ = _split_webpath(request, webpath)
    except HTTPException:
        return default
    user_config = get_user_config(request.username)
    return config.get(math, user_config.get(math, default))


def path_has_limit(request: Request, webpath: str, capability: str) -> bool:
    """按 webdav.py 的目录映射执行写权限。

    - 所有用户（包括 SuperAdmin）都遵守同一套映射配置。
    - 主目录由 readonly 控制，不受 limits 影响。
    - 虚拟目录必须在 limits 中显式包含该操作（upload/delete 等）；
      未配置或空列表表示没有授予该操作权限。
    """
    config, _ = _split_webpath(request, webpath)
    user_config = get_user_config(request.username)
    if config is user_config:
        # 主目录：readonly 已单独校验
        return True
    limits = config.get("limits")
    return bool(limits) and capability in limits

def get_user_config(username):
    if username is not None:
        try:
            username = account.validate_username(username)
        except ValueError:
            raise HTTPException(status_code=403, detail="非法用户名")
    try:
        if username is not None:
            config = userconfig.get(username);
            if config is None:
                userconfig[username] = PythonConfig(f"{account.ACCOUNT_DIR}/{username}/webdav.py")

            return userconfig[username] 
    except Exception as e:
        #用户没有访问权限
        create_user_dav_config(username)
        return userconfig[username];
    
    
def create_user_dav_config(username):
    userconfig[username] = PythonConfig(f"{account.ACCOUNT_DIR}/{username}/webdav.py", default_config={
                    "path": f"{account.ACCOUNT_DIR}/{username}/webdav/",
                    "readonly": False,
                    "disk_quota": "1GB",  
                })
    os.makedirs(os.path.dirname(userconfig[username].get("path")), exist_ok=True)


# 定义支持的 WebDAV 方法
methods = ["OPTIONS", "GET", "HEAD", "POST", "PUT", "DELETE", "MOVE", "PROPFIND", "PROPPATCH", "MKCOL", "COPY", "LOCK", "UNLOCK"]

# 处理 OPTIONS 请求
@router.api_route("/{path:path}", methods=["OPTIONS"], include_in_schema=False)
async def do_OPTIONS(request: Request, path: str):
    """
    处理 OPTIONS 请求，返回服务器支持的方法列表。
    """
    log(5, f"do_OPTIONS {path}")
    await account.verfiy_by_request(request);
    allow = ', '.join(methods)
    headers = {
        "Allow": allow,
        "DAV": "1, 2"
    }
    return Response(headers=headers, status_code=200)

# 处理 HEAD 请求
@router.api_route("/{path:path}", methods=["HEAD"], include_in_schema=False)
async def do_HEAD(request: Request, path: str):
    """
    处理 HEAD 请求，返回文件的响应头信息。
    """
    log(5, f"do_HEAD {path}")
    await account.verfiy_by_request(request)
    full_path = get_full_path(request, path)
    if not os.path.exists(full_path):
        raise HTTPException(status_code=404, detail="Not Found")
    if os.path.isdir(full_path):
        raise HTTPException(status_code=404, detail="Not Found")

    mimetype, _ = mimetypes.guess_type(full_path)
    st = os.stat(full_path)
    file_size = st.st_size
    etag = resource_etag(full_path)
    last_modified = email.utils.formatdate(st.st_mtime, usegmt=True)
    base_headers = {
        'ETag': etag,
        'Last-Modified': last_modified,
        'Accept-Ranges': 'bytes',
    }

    if etag_matches(request.headers.get("If-None-Match"), etag):
        return Response(status_code=304, headers=base_headers)

    range_header = request.headers.get('Range')
    if range_header and not if_range_allows(request.headers, etag, last_modified):
        range_header = None
    if range_header:
        start, end = range_header.replace('bytes=', '').split('-')
        start = int(start)
        end = int(end) if end else file_size - 1
        length = end - start + 1

        headers = {
            **base_headers,
            'Content-Range': f'bytes {start}-{end}/{file_size}',
            'Content-Length': str(length),
            'Content-Type': mimetype or "application/octet-stream"
        }
        return Response(headers=headers, status_code=206)
    else:
        headers = {
            **base_headers,
            'Content-Length': str(file_size),
            'Content-Type': mimetype or "application/octet-stream"
        }
        return Response(headers=headers, status_code=200)


CHUNK_SIZE = 1024*1024*1  # 每次读取的字节数
# 处理 GET 请求
@router.api_route("/{path:path}", methods=["GET"], include_in_schema=False)
async def do_GET(request: Request, path: str):
    """
    处理 GET 请求，返回文件的内容。
    """
    
    await account.verfiy_by_request(request)
    full_path = get_full_path(request, path)
    if not os.path.exists(full_path):
        raise HTTPException(status_code=404, detail="Not Found")

    mimetype, _ = mimetypes.guess_type(full_path)
    file_stat = os.stat(full_path)
    file_size = file_stat.st_size

    thumb = request.query_params.get("thumb",None)
    if thumb is not None:
        size = int(thumb)
        etag = thumb_etag(full_path, size)
        # 带 v（文件修改时间）的 URL 可以长期强缓存；旧 URL 仍保留一天缓存 + ETag。
        versioned = request.query_params.get("v") is not None
        cache_control = (
            "private, max-age=31536000, immutable"
            if versioned
            else "private, max-age=86400"
        )
        if etag_matches(request.headers.get("If-None-Match"), etag):
            return Response(
                status_code=304,
                headers={"ETag": etag, "Cache-Control": cache_control},
            )
        response = await run_in_threadpool(
            ResponseThumb,
            full_path,
            size=size,
            mimetype=mimetype,
            folder_shallow=request.query_params.get("folder") == "shallow",
        )
        response.headers["ETag"] = etag
        response.headers["Cache-Control"] = cache_control
        return response

    etag = resource_etag(full_path)
    last_modified = email.utils.formatdate(file_stat.st_mtime, usegmt=True)
    base_headers = {
        'ETag': etag,
        'Last-Modified': last_modified,
        'Accept-Ranges': 'bytes',
    }
    if etag_matches(request.headers.get("If-None-Match"), etag):
        return Response(status_code=304, headers=base_headers)

    if os.path.isfile(full_path):
        record_download(
            username=request.username,
            path=_audit_virtual_path(path),
            real_path=full_path,
            source="webdav",
            request=request,
            size=file_size,
        )

    # 增加连接超时设置
    CHUNK_SIZE = 1024*1024*2  # 增加块大小以减少IO操作次数，提高大文件传输效率

    range_header = request.headers.get('Range')
    if range_header and not if_range_allows(request.headers, etag, last_modified):
        range_header = None
    if range_header:
        log(4, f"do_GET {request.username} {path} range_header={range_header}")
        try:
            start, end = range_header.replace('bytes=', '').split('-')
            start = int(start)
            end = int(end) if end else file_size - 1
            # 验证范围是否有效: start 超出则 416，end 超出则截断到文件末尾
            if start < 0 or start >= file_size or start > end:
                raise HTTPException(status_code=416, detail="Range Not Satisfiable")
            if end >= file_size:
                end = file_size - 1  # 截断到有效范围，不返回 416
            length = end - start + 1

            async def file_generator():
                try:
                    async with aiofiles.open(full_path, 'rb') as f:
                        await f.seek(start)
                        remaining = length
                        while remaining > 0:
                            chunk_size = min(remaining, CHUNK_SIZE)
                            chunk = await f.read(chunk_size)
                            if not chunk:
                                break
                            # 在yield时捕获可能的异常，如客户端断开连接
                            try:
                                yield chunk
                            except GeneratorExit:
                                # 客户端断开连接，优雅地退出生成器
                                log(3, f"Client disconnected during range file transfer for {path}")
                                break
                            remaining -= chunk_size
                except Exception as e:
                    log(1, f"Error during range file transfer for {path}: {str(e)}")
                    # 不抛出异常，避免在日志中显示不必要的错误

            headers = {
                **base_headers,
                'Content-Range': f'bytes {start}-{end}/{file_size}',
                'Content-Length': str(length),
                'Content-Type': mimetype or "application/octet-stream",
                'Connection': 'keep-alive'  # 保持连接活跃
            }
            return StreamingResponse(file_generator(), status_code=206, headers=headers)
        except HTTPException:
            # HTTPException (如 416 Range Not Satisfiable) 应直接传给客户端
            raise
        except Exception as e:
            # Range 解析失败等非预期错误，回退返回完整文件
            log(2, f"Error processing range header for {path}: {str(e)}")
            pass

    # 无论是否有Range请求或处理Range请求失败，都能返回文件
    log(4, f"do_GET {request.username} {path} all")
    async def file_generator():
        try:
            async with aiofiles.open(full_path, 'rb') as f:
                while True:
                    chunk = await f.read(CHUNK_SIZE)
                    if not chunk:
                        break
                    # 在yield时捕获可能的异常，如客户端断开连接
                    try:
                        yield chunk
                    except GeneratorExit:
                        # 客户端断开连接，优雅地退出生成器
                        log(3, f"Client disconnected during full file transfer for {path}")
                        break
        except Exception as e:
            log(1, f"Error during full file transfer for {path}: {str(e)}")
            # 不抛出异常，避免在日志中显示不必要的错误

    headers = {
        **base_headers,
        'Content-Length': str(file_size),
        'Content-Type': mimetype or "application/octet-stream",
        'Connection': 'keep-alive'  # 保持连接活跃
    }
    return StreamingResponse(file_generator(), headers=headers, media_type=mimetype or "application/octet-stream")

# 处理 MOVE 请求
@router.api_route("/{path:path}", methods=["MOVE"], include_in_schema=False)
async def do_MOVE(request: Request, path: str):
    """
    处理 MOVE 请求，将文件或目录移动到指定位置。
    """
    
    await account.verfiy_by_request(request);
    # 获取源路径及其只读状态
    src_path = get_full_path(request, path)
    src_readonly = path_is_readonly(request, path)
    # 检查源路径是否为只读模式
    if src_readonly:
        raise HTTPException(status_code=405, detail="Method Not Allowed: Source path is read-only")
    if not path_has_limit(request, path, "delete"):
        raise HTTPException(status_code=405, detail="源目录不允许删除/移动")

    # 从请求头中获取 Destination 字段
    destination = request.headers.get("Destination")
    if not destination:
        raise HTTPException(status_code=400, detail="Missing Destination header")
    # 解码 Destination 字段
    decoded_destination = unquote(destination)
    # 从请求头中获取 Overwrite 字段，默认为 T
    overwrite = request.headers.get("Overwrite", "T").upper() == "T"

    web_dest_path = decoded_destination.replace(request.url.scheme + "://" + request.url.netloc + "/", "")
    # 获取目标路径及其只读状态
    dest_path = get_full_path(request, web_dest_path)
    dest_readonly = path_is_readonly(request, web_dest_path)
    # 检查目标路径是否为只读模式
    if dest_readonly:
        raise HTTPException(status_code=405, detail="Method Not Allowed: Destination path is read-only")
    if not path_has_limit(request, web_dest_path, "upload"):
        raise HTTPException(status_code=405, detail="目标目录不允许写入")

    if _is_mount_root(request, path):
        raise HTTPException(status_code=409, detail="不能移动磁盘映射目录本身")
    if os.path.isdir(src_path) and _path_within(src_path, dest_path):
        raise HTTPException(status_code=409, detail="不能移动目录到自身或其子目录")

    if not os.path.exists(src_path):
        raise HTTPException(status_code=404, detail="Not Found")
    if os.path.exists(dest_path) and not overwrite:
        raise HTTPException(status_code=409, detail="Conflict")

    src_drive = os.path.splitdrive(os.path.abspath(src_path))[0].lower()
    dest_drive = os.path.splitdrive(os.path.abspath(dest_path))[0].lower()
    if src_drive != dest_drive:
        await check_write_capacity(
            request, web_dest_path, dest_path,
            await asyncio.to_thread(_path_size, src_path), 0,
        )

    src_is_dir = os.path.isdir(src_path)
    src_size = 0 if src_is_dir else os.path.getsize(src_path)
    dest_existed = os.path.exists(dest_path)
    audit_path = _audit_virtual_path(path)
    audit_target = _audit_virtual_path(web_dest_path)
    try:
        log(5, f"{request.username} move {src_path} to {dest_path}")
        if os.path.exists(dest_path):
            if os.path.isdir(dest_path):
                shutil.rmtree(dest_path)
            else:
                os.remove(dest_path)
        # 移动文件或目录
        if os.path.isdir(src_path):
            shutil.move(src_path, dest_path)
        else:
            shutil.move(src_path, dest_path)
        invalidate_size_cache()
        record_disk_event(
            action="move",
            path=audit_path,
            username=request.username,
            source="webdav",
            request=request,
            real_path=src_path,
            target_path=audit_target,
            target_real_path=dest_path,
            is_dir=src_is_dir,
            size=None if src_is_dir else src_size,
            overwritten=dest_existed,
        )
        return Response(status_code=201 if os.path.isdir(src_path) else 204)
    except Exception as e:
        record_disk_event(
            action="move",
            path=audit_path,
            username=request.username,
            source="webdav",
            request=request,
            real_path=src_path,
            target_path=audit_target,
            target_real_path=dest_path,
            result="failed",
            is_dir=src_is_dir,
            size=None if src_is_dir else src_size,
            overwritten=dest_existed,
            detail={"error": _audit_error(e)},
        )
        raise HTTPException(status_code=500, detail=str(e))

# 处理 COPY 请求
@router.api_route("/{path:path}", methods=["COPY"], include_in_schema=False)
async def do_COPY(request: Request, path: str):
    """
    处理 COPY 请求，复制文件或目录。
    """
    log(5, f"do_COPY {path}")
    await account.verfiy_by_request(request);
    # 获取源路径及其只读状态
    src_path = get_full_path(request, path)
    # 从请求头中获取 Destination 字段
    destination = request.headers.get("Destination")
    if not destination:
        raise HTTPException(status_code=400, detail="Missing Destination header")
    # 解码 Destination 字段
    decoded_destination = unquote(destination)
    # 获取目标路径及其只读状态
    dest_path = get_full_path(request, decoded_destination.replace(request.url.scheme + "://" + request.url.netloc + "/", ""))
    dest_readonly = path_is_readonly(request, decoded_destination.replace(request.url.scheme + "://" + request.url.netloc + "/", ""))
    # 检查目标路径是否为只读模式
    if dest_readonly:
        raise HTTPException(status_code=405, detail="Method Not Allowed: Destination path is read-only")
    dest_web = decoded_destination.replace(request.url.scheme + "://" + request.url.netloc + "/", "")
    if not path_has_limit(request, dest_web, "upload"):
        raise HTTPException(status_code=405, detail="目标目录不允许写入")

    if _is_mount_root(request, path):
        raise HTTPException(status_code=409, detail="不能复制磁盘映射目录本身")
    if os.path.isdir(src_path) and _path_within(src_path, dest_path):
        raise HTTPException(status_code=409, detail="不能复制目录到自身或其子目录")

    # 从请求头中获取 Overwrite 字段，默认为 T
    overwrite = request.headers.get("Overwrite", "T").upper() == "T"
    if not os.path.exists(src_path):
        raise HTTPException(status_code=404, detail="Not Found")
    if os.path.exists(dest_path) and not overwrite:
        raise HTTPException(status_code=409, detail="Conflict")
    replacing = os.path.getsize(dest_path) if os.path.isfile(dest_path) else 0
    await check_write_capacity(
        request, dest_web, dest_path,
        await asyncio.to_thread(_path_size, src_path), replacing,
    )
    src_is_dir = os.path.isdir(src_path)
    src_size = 0 if src_is_dir else os.path.getsize(src_path)
    dest_existed = os.path.exists(dest_path)
    audit_path = _audit_virtual_path(path)
    audit_target = _audit_virtual_path(dest_web)
    try:
        if src_is_dir:
            if os.path.exists(dest_path):
                shutil.rmtree(dest_path)
            shutil.copytree(src_path, dest_path)
            status_code = 201
        else:
            shutil.copy2(src_path, dest_path)
            status_code = 204
        invalidate_size_cache()
        record_disk_event(
            action="copy",
            path=audit_path,
            username=request.username,
            source="webdav",
            request=request,
            real_path=src_path,
            target_path=audit_target,
            target_real_path=dest_path,
            is_dir=src_is_dir,
            size=None if src_is_dir else src_size,
            overwritten=dest_existed,
        )
        return Response(status_code=status_code)
    except Exception as e:
        record_disk_event(
            action="copy",
            path=audit_path,
            username=request.username,
            source="webdav",
            request=request,
            real_path=src_path,
            target_path=audit_target,
            target_real_path=dest_path,
            result="failed",
            is_dir=src_is_dir,
            size=None if src_is_dir else src_size,
            overwritten=dest_existed,
            detail={"error": _audit_error(e)},
        )
        raise HTTPException(status_code=500, detail=str(e))

def get_directory_size(directory):
    """
    计算指定目录的大小（以字节为单位）。

    :param directory: 要计算大小的目录路径
    :return: 目录的总大小（字节）
    """
    total_size = 0
    for root, dirs, files in os.walk(directory):
        for file in files:
            file_path = os.path.join(root, file)
            try:
                total_size += os.path.getsize(file_path)
            except OSError:
                pass
    return total_size
def parse_disk_quota(quota_str):
    """
    解析磁盘配额字符串，返回总字节数。

    :param quota_str: 磁盘配额字符串，如 "1GB", "2g", "3MB", "3m", "1TB"
    :return: 总字节数，若解析失败则返回 None
    """
    # 使用正则表达式匹配字符串
    match = re.match(r'^(\d+(?:\.\d+)?)([a-zA-Z]*)$', str(quota_str or "").strip())
    if not match:
        return None

    disk_quota = float(match.group(1))
    disk_quota_unit = match.group(2).upper()

    # 统一单位并转换为字节数
    if disk_quota_unit == 'K' or disk_quota_unit == 'KB':
        multiplier = 1024
    elif disk_quota_unit == 'M' or disk_quota_unit == 'MB':
        multiplier = 1024 ** 2
    elif disk_quota_unit == 'G' or disk_quota_unit == 'GB':
        multiplier = 1024 ** 3
    elif disk_quota_unit == 'T' or disk_quota_unit == 'TB':
        multiplier = 1024 ** 4
    else:
        return None

    return int(disk_quota * multiplier)


_SIZE_CACHE = {}
_SIZE_CACHE_TTL = 300
_DISK_RESERVE = 256 * 1024 * 1024


def get_cached_directory_size(directory, ttl=_SIZE_CACHE_TTL):
    key = os.path.normcase(os.path.abspath(directory))
    now = time.time()
    cached = _SIZE_CACHE.get(key)
    if cached and now - cached[0] <= ttl:
        return cached[1]
    size = get_directory_size(directory)
    _SIZE_CACHE[key] = (now, size)
    return size


def invalidate_size_cache(path=None):
    if not path:
        _SIZE_CACHE.clear()
        return
    key = os.path.normcase(os.path.abspath(path))
    for cached in list(_SIZE_CACHE.keys()):
        if cached == key or cached.startswith(key + os.sep):
            _SIZE_CACHE.pop(cached, None)


def _existing_anchor(path):
    current = os.path.abspath(path)
    while not os.path.exists(current):
        parent = os.path.dirname(current)
        if parent == current:
            break
        current = parent
    return current


def _path_size(path):
    try:
        if os.path.isdir(path):
            return get_cached_directory_size(path)
        return os.path.getsize(path)
    except OSError:
        return 0


async def check_write_capacity(request: Request, webpath: str, real_path: str,
                               incoming_bytes: int, replacing_bytes: int = 0):
    """配额 + 磁盘剩余检查，超限抛 507。目录大小扫描放到线程里，避免阻塞事件循环。"""
    config, _ = _split_webpath(request, webpath)
    user_config = get_user_config(request.username)
    root = config.get("path") or user_config.get("path")
    quota_str = config.get("disk_quota")
    if not quota_str and config is user_config:
        quota_str = user_config.get("disk_quota")
    extra = max(0, int(incoming_bytes or 0) - int(replacing_bytes or 0))

    quota = parse_disk_quota(quota_str) if quota_str else None
    if quota is not None:
        used = await asyncio.to_thread(get_cached_directory_size, root)
        if used + extra > quota:
            raise HTTPException(status_code=507, detail="超出用户磁盘配额")

    try:
        free = shutil.disk_usage(_existing_anchor(real_path)).free
    except OSError:
        free = None
    if free is not None and extra > max(0, free - _DISK_RESERVE):
        raise HTTPException(status_code=507, detail="磁盘剩余空间不足")

class PropfindResponse:
    def __init__(self):
        # 构建 WebDAV 标准的 XML 响应
        self.multistatus = ET.Element("{DAV:}multistatus")
    def add_resource_info(self,info):
        if info is not None:
            self.multistatus.append(info)
    def to_string(self):
        # 将 ElementTree 转换为 XML 字符串
        return ET.tostring(self.multistatus, encoding="utf-8", xml_declaration=True)
    def __str__(self):
        return self.to_string()

    @staticmethod
    async def RequestProp(request):
        body = await request.body()
        if body != None and body != b'':
            return ET.fromstring(body)
        return None
    #磁盘容量与配额限制,后期可以加入更合理的逻辑,目前仅支持固定值,等待后续优化
    @staticmethod
    async def add_external_prop(request :Request,prop:ET.Element,resource_path):
        # if("user_config" in kwargs):
        #     user_config = kwargs.get("user_config")
        
        ExternalRequest = await PropfindResponse.RequestProp(request)
        if ExternalRequest is not None:
            
            log(10,"add_external_prop")
            #嵌套遍历打印ExternalRequest
            log_requst(10,request)

            user_config = request.user_config;
            if (len(ExternalRequest.findall(".//{DAV:}quota-available-bytes")) > 0):
                total_size = await asyncio.to_thread(
                    get_cached_directory_size, resource_path
                )
                # 调用 parse_disk_quota 获取总字节数
                disk_quota_bytes = parse_disk_quota(user_config.get("disk_quota","1GB"))
                if disk_quota_bytes is not None:
                    available_bytes = max(0, disk_quota_bytes - total_size)
                else:
                    available_bytes = 0
                p1 = ET.Element("{DAV:}quota-available-bytes")
                p1.text= str(available_bytes)
                prop.append(p1)
                p2 = ET.Element("{DAV:}quota-used-bytes");
                p2.text = str(total_size)
                prop.append(p2)
            if (len(ExternalRequest.findall(".//{DAV:}limits")) > 0):
                p1 = ET.Element("{DAV:}limits");
                limits = path_attribute(request, resource_path,"limits",["download", "upload", "delete","shared"])
                p1.text = json.dumps(limits)
                prop.append(p1)
            

    @staticmethod
    async def build_resource_info(webpath, resource_path, request  ):  # 增加只读参数，默认值为 False
        # 创建临时节点
        response = ET.Element("{DAV:}response")
        try:
            # 对路径进行编码
            encoded_webpath = quote(webpath.replace(os.sep, '/'), safe='/')
            href = ET.SubElement(response, "{DAV:}href")
            href.text = f"/{encoded_webpath}"
            propstat = ET.SubElement(response, "{DAV:}propstat")
            prop = ET.SubElement(propstat, "{DAV:}prop")
    
            # 修改时间
            getlastmodified = ET.SubElement(prop, "{DAV:}getlastmodified")
            getlastmodified.text = time.strftime("%a, %d %b %Y %H:%M:%S GMT", time.gmtime(os.path.getmtime(resource_path)))
    
            # 资源类型
            resourcetype = ET.SubElement(prop, "{DAV:}resourcetype")
            if os.path.isdir(resource_path):
                ET.SubElement(resourcetype, "{DAV:}collection")
    
            # 显示名称
            displayname = ET.SubElement(prop, "{DAV:}displayname")
            displayname.text = os.path.basename(webpath)
    
            # 支持的锁定类型
            supportedlock = ET.SubElement(prop, "{DAV:}supportedlock")
            lockentry = ET.SubElement(supportedlock, "{DAV:}lockentry")
            lockscope = ET.SubElement(lockentry, "{DAV:}lockscope")
            ET.SubElement(lockscope, "{DAV:}exclusive")
            locktype = ET.SubElement(lockentry, "{DAV:}locktype")
            ET.SubElement(locktype, "{DAV:}write")
    
            # 创建时间
            creationdate = ET.SubElement(prop, "{DAV:}creationdate")
            creationdate.text = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(os.path.getctime(resource_path)))
    
            # 文件大小
            if os.path.isfile(resource_path):
                getcontentlength = ET.SubElement(prop, "{DAV:}getcontentlength")
                getcontentlength.text = str(os.path.getsize(resource_path))
            else:
                getcontentlength = ET.SubElement(prop, "{DAV:}getcontentlength")
                getcontentlength.text = "0"
    
            # MIME 类型
            getcontenttype = ET.SubElement(prop, "{DAV:}getcontenttype")
            if os.path.isdir(resource_path):
                getcontenttype.text = "httpd/unix-directory"
            else:
                mimetype, encoding = mimetypes.guess_type(resource_path)
                if mimetype is None:
                    getcontenttype.text = "application/octet-stream"
                else:
                    if encoding is not None:
                        getcontenttype.text = mimetype + ";" + encoding
                    else:
                        getcontenttype.text = mimetype
            # ETag 属性
            getetag = ET.SubElement(prop, "{DAV:}getetag")
            if os.path.isfile(resource_path):
                # 与 GET/HEAD 响应头共用同一算法，避免客户端看到不一致的 ETag。
                getetag.text = resource_etag(resource_path)
            elif os.path.isdir(resource_path):
                # 目录的 ETag 可以基于修改时间和子文件数量生成
                dir_mtime = os.path.getmtime(resource_path)
                dir_items = len(os.listdir(resource_path))
                etag = hashlib.md5(f"{dir_mtime}{dir_items}".encode()).hexdigest()
                getetag.text = f'"{etag}"'

            
            readonly = path_is_readonly(request,webpath);
            # 增加只读属性
            isreadonly = ET.SubElement(prop, "{DAV:}readonly")
            isreadonly.text = str(readonly).lower()
    
            # 添加 lockdiscovery 和 activelock 元素
            lockdiscovery = ET.SubElement(prop, "{DAV:}lockdiscovery")
            if readonly:
                activelock = ET.SubElement(lockdiscovery, "{DAV:}activelock")
                lockscope = ET.SubElement(activelock, "{DAV:}lockscope")
                ET.SubElement(lockscope, "{DAV:}exclusive")
                locktype = ET.SubElement(activelock, "{DAV:}locktype")
                ET.SubElement(locktype, "{DAV:}write")
                lockroot = ET.SubElement(activelock, "{DAV:}lockroot")
                ET.SubElement(lockroot, "{DAV:}href").text = f"/{quote(webpath.replace(os.sep, '/'), safe='/')}"
                locktoken = ET.SubElement(activelock, "{DAV:}locktoken")
                ET.SubElement(locktoken, "{DAV:}href").text = "opaquelocktoken:readonly"

            #磁盘容量与配额限制,后期可以加入更合理的逻辑
            await PropfindResponse.add_external_prop(request,prop,resource_path)

            status = ET.SubElement(propstat, "{DAV:}status")
            status.text = "HTTP/1.1 200 OK"
        except OSError:
            # 捕获文件系统错误 (权限错误、文件被并发删除等)，静默跳过该资源
            # 常见场景: PROPFIND 遍历时文件被其他进程删除 (竞态条件)
            # OSError 涵盖: PermissionError, FileNotFoundError, Invalid argument 等
            return None
        
        return response
# 处理 PROPFIND 请求
@router.api_route("/{path:path}", methods=["PROPFIND"], include_in_schema=False)
async def do_PROPFIND(request: Request, path: str):
    await account.verfiy_by_request(request);
    # 从请求头中获取 Depth 参数，默认为 0
    depth = request.headers.get("Depth", "0")
    if depth not in ["0", "1", "infinity"]:
        raise HTTPException(status_code=400, detail="Invalid Depth header")


    Search = request.headers.get("Search", None)
    if Search:
        Search = unquote(Search)
        # 如果搜索关键词不包含通配符，则自动在前后添加 *
        if "*" not in Search and "?" not in Search:
            Search = f"*{Search}*"
    
    
    
    user_config = get_user_config(request.username)
    request.user_config = user_config;

    response = PropfindResponse()
    
    # 定义需要跳过的系统目录列表
    SKIP_DIRS = _SKIP_DIRS

    async def traverse_directory(path, full_path, current_depth):
        if depth == "0" or current_depth > 0 and depth == "1":
            return
        if os.path.isdir(full_path):
            for name in os.listdir(full_path):
                sub_path = os.path.join(full_path, name)
                # 检查目录名是否在需要跳过的列表中
                if name in SKIP_DIRS:
                    continue
                sub_webpath = os.path.join(path, name)
                sub_full_path = get_full_path(request, sub_webpath)
                node = await PropfindResponse.build_resource_info(sub_webpath, sub_full_path, request)
                response.add_resource_info(node)
                if depth == "infinity" and os.path.isdir(sub_path):
                    await traverse_directory(sub_webpath, sub_path, current_depth + 1)
        if path == "" and "virtual_paths" in user_config:
            for virtual_path, config in user_config["virtual_paths"].items():
                if os.path.exists(config["path"]):
                    virtual_response = await PropfindResponse.build_resource_info(
                        virtual_path, config["path"],  request)
                    response.add_resource_info(virtual_response)

    async def search_directory(path, full_path, current_depth):
        if depth == "0" or current_depth > 0 and depth == "1":
            return

        try:
            if os.path.isdir(full_path):
                for name in os.listdir(full_path):
                    sub_path = os.path.join(full_path, name)
                    # 检查目录名是否在需要跳过的列表中
                    if name in SKIP_DIRS:
                        continue
                    sub_webpath = os.path.join(path, name)

                    if fnmatch(name, Search):
                        node = await PropfindResponse.build_resource_info(sub_webpath, sub_path, request)
                        print(f"add {sub_webpath}({sub_path})")
                        response.add_resource_info(node)

                    if depth == "infinity" and os.path.isdir(sub_path):
                        await search_directory(sub_webpath, sub_path, current_depth + 1)
        except Exception as e:
            print(f"search_directory {path}({full_path}) error: {e}")
            return None

        if path == "" and "virtual_paths" in user_config:
            for virtual_path, config in user_config["virtual_paths"].items():
                if os.path.exists(config["path"]):
                    await search_directory(virtual_path, config["path"], 0)


    full_path = get_full_path(request, path)
    if not os.path.exists(full_path):
        raise HTTPException(status_code=404, detail=f"{path} Not Found")

    # 前端显式开启目录 ETag 校验：仅在带标记头且为普通目录列举时计算版本摘要。
    # 其它 WebDAV 客户端不发送该头，行为与原来完全一致。
    conditional_etag = None
    conditional_requested = (
        request.headers.get(_CONDITIONAL_VALIDATE_HEADER) == "1"
        and Search is None
        and depth == "1"
        and os.path.isdir(full_path)
    )
    if conditional_requested:
        conditional_etag = directory_version_etag(full_path, path, user_config)
        if etag_matches(request.headers.get("If-None-Match"), conditional_etag):
            return Response(status_code=304, headers={"ETag": conditional_etag})

    if Search == None:
        log(6,f"{request.username}浏览目录:{full_path}({depth}) ");

        node = await PropfindResponse.build_resource_info(path, full_path, request)

        response.add_resource_info(node)

        # 当 Depth 不为 0 且当前路径是目录时，遍历子目录
        if depth != "0" and os.path.isdir(full_path):
            await traverse_directory(path, full_path, 0)
    else:
        log(6,f"{request.username}搜索目录:{full_path}({depth}) Search:{Search}");
        await search_directory(path, full_path, 0)

    response_headers = {"ETag": conditional_etag} if conditional_etag else None
    return Response(
        content=response.to_string(),
        media_type="application/xml",
        status_code=207,
        headers=response_headers,
    )

# 处理 MKCOL 请求
@router.api_route("/{path:path}", methods=["MKCOL"], include_in_schema=False)
async def do_MKCOL(request: Request, path: str):
    """
    处理 MKCOL 请求，创建目录。
    """

    await account.verfiy_by_request(request);
    full_path = get_full_path(request, path)
    readonly = path_is_readonly(request, path)
    if readonly:
        raise HTTPException(status_code=405, detail="Method Not Allowed")
    if not path_has_limit(request, path, "upload"):
        raise HTTPException(status_code=405, detail="该目录不允许上传")
    if os.path.exists(full_path):
        raise HTTPException(status_code=409, detail="Directory already exists")
    try:

        log(5,f"{request.username} 新建目录 {path} ");
        os.makedirs(full_path)
        record_disk_event(
            action="mkdir",
            path=_audit_virtual_path(path),
            username=request.username,
            source="webdav",
            request=request,
            real_path=full_path,
            is_dir=True,
        )
        return Response(status_code=201)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

# 处理 PUT 请求
@router.api_route("/{path:path}", methods=["PUT"], include_in_schema=False)
async def do_PUT(request: Request, path: str):
    """
    处理 PUT 请求，上传文件，支持断点续传。
    """

    await account.verfiy_by_request(request);
    full_path = get_full_path(request, path)
    readonly = path_is_readonly(request, path)
    # 检查是否为只读模式
    if readonly:
        raise HTTPException(status_code=405, detail="Method Not Allowed")
    if not path_has_limit(request, path, "upload"):
        raise HTTPException(status_code=405, detail="该目录不允许上传")

    existed_before = os.path.isfile(full_path)
    existing_size = os.path.getsize(full_path) if existed_before else 0
    audit_path = _audit_virtual_path(path)
    content_range = request.headers.get('Content-Range')
    if content_range:
        # 解析 Content-Range 头
        try:
            range_info = content_range.split(' ')[1]
            start_end, total = range_info.split('/')
            start, end = map(int, start_end.split('-'))
            total = int(total)
        except Exception:
            raise HTTPException(status_code=400, detail="Invalid Content-Range header")

        await check_write_capacity(request, path, full_path, total, existing_size)

        # 确保文件所在目录存在
        os.makedirs(os.path.dirname(full_path), exist_ok=True)

        # start=0 视为一次新上传（覆盖同名文件）；start>0 是同一文件的分段续传。
        is_resume = start > 0
        overwritten = existed_before and start == 0
        log(5,f"{request.username} 上传文件 {path}");
        # 以追加模式打开文件
        try:
            with open(full_path, "r+b" if os.path.exists(full_path) else "wb") as f:
                f.seek(start)
                async for chunk in request.stream():
                    f.write(chunk)
        except HTTPException as e:
            record_disk_event(
                action="upload",
                path=audit_path,
                username=request.username,
                source="webdav",
                request=request,
                real_path=full_path,
                result="failed",
                size=total,
                overwritten=overwritten,
                detail={"resume": is_resume, "error": _audit_error(e)},
            )
            raise
        except Exception as e:
            record_disk_event(
                action="upload",
                path=audit_path,
                username=request.username,
                source="webdav",
                request=request,
                real_path=full_path,
                result="failed",
                size=total,
                overwritten=overwritten,
                detail={"resume": is_resume, "error": _audit_error(e)},
            )
            raise HTTPException(status_code=500, detail=str(e))
        invalidate_size_cache()

        if end + 1 == total:
            record_disk_event(
                action="upload",
                path=audit_path,
                username=request.username,
                source="webdav",
                request=request,
                real_path=full_path,
                size=total,
                overwritten=overwritten,
                detail={"resume": is_resume},
            )
            return Response(status_code=200)  # 上传完成
        else:
            return Response(status_code=206)  # 部分上传
    else:
        # 确保文件所在目录存在
        os.makedirs(os.path.dirname(full_path), exist_ok=True)
        length = request.headers.get("Content-Length")
        if length:
            try:
                await check_write_capacity(request, path, full_path, int(length), existing_size)
            except ValueError:
                pass
        else:
            await check_write_capacity(request, path, full_path, 0, 0)

        written = 0
        next_check = 32 * 1024 * 1024
        try:
            with open(full_path, "wb") as f:
                async for chunk in request.stream():
                    written += len(chunk)
                    if written >= next_check:
                        await check_write_capacity(request, path, full_path, written, 0)
                        next_check += 32 * 1024 * 1024
                    f.write(chunk)
            invalidate_size_cache()
            record_disk_event(
                action="upload",
                path=audit_path,
                username=request.username,
                source="webdav",
                request=request,
                real_path=full_path,
                size=written,
                overwritten=existed_before,
            )
            return Response(status_code=201)
        except HTTPException as e:
            record_disk_event(
                action="upload",
                path=audit_path,
                username=request.username,
                source="webdav",
                request=request,
                real_path=full_path,
                result="failed",
                size=existing_size if existed_before else None,
                overwritten=existed_before,
                detail={"error": _audit_error(e)},
            )
            try:
                os.remove(full_path)
            except OSError:
                pass
            raise
        except Exception as e:
            record_disk_event(
                action="upload",
                path=audit_path,
                username=request.username,
                source="webdav",
                request=request,
                real_path=full_path,
                result="failed",
                size=existing_size if existed_before else None,
                overwritten=existed_before,
                detail={"error": _audit_error(e)},
            )
            try:
                os.remove(full_path)
            except OSError:
                pass
            raise HTTPException(status_code=500, detail=str(e))

# 处理 DELETE 请求
@router.api_route("/{path:path}", methods=["DELETE"], include_in_schema=False)
async def do_DELETE(request: Request, path: str):
    """
    处理 DELETE 请求，删除文件或目录。
    """
    await account.verfiy_by_request(request);
    def check_is_virtual_path(path,username):
        raw = str(path or "").replace("\\", "/").strip("/")
        for key in (get_user_config(username).get("virtual_paths") or {}):
            if raw == str(key or "").replace("\\", "/").strip("/"):
                return True
        return False
    
    

    full_path = get_full_path(request, path)
    readonly = path_is_readonly(request, path)

    only_thumb = request.headers.get("only_thumb","0")
    if only_thumb == "1":
        remove_cache(full_path)
        return Response(status_code=204)

    if check_is_virtual_path(path,request.username):
        raise HTTPException(status_code=405, detail="Method Not Allowed")
        
    # 检查是否为只读模式
    if readonly:
        raise HTTPException(status_code=405, detail="Method Not Allowed")
    if not path_has_limit(request, path, "delete"):
        raise HTTPException(status_code=405, detail="该目录不允许删除")
    if not os.path.exists(full_path):
        raise HTTPException(status_code=404, detail="Not Found")
    is_dir = os.path.isdir(full_path)
    size = None
    if not is_dir:
        try:
            size = os.path.getsize(full_path)
        except OSError:
            size = None
    audit_path = _audit_virtual_path(path)
    deleted = False
    try:
        if is_dir:
            shutil.rmtree(full_path)
        else:
            os.remove(full_path)
        deleted = True
        invalidate_size_cache()
        record_disk_event(
            action="delete",
            path=audit_path,
            username=request.username,
            source="webdav",
            request=request,
            real_path=full_path,
            is_dir=is_dir,
            size=size,
            detail={"recursive": is_dir},
        )
        remove_cache(full_path)
        return Response(status_code=204)
    except Exception as e:
        if not deleted:
            record_disk_event(
                action="delete",
                path=audit_path,
                username=request.username,
                source="webdav",
                request=request,
                real_path=full_path,
                result="failed",
                is_dir=is_dir,
                size=size,
                detail={"recursive": is_dir, "error": _audit_error(e)},
            )
        raise HTTPException(status_code=500, detail=str(e))

# 处理 PROPPATCH 请求
@router.api_route("/{path:path}", methods=["PROPPATCH"], include_in_schema=False)
async def do_PROPPATCH(request: Request, path: str):
    """
    处理 PROPPATCH 请求，修改资源的属性。
    """
    log(5,f"do_PROPPATCH {path}")
    await account.verfiy_by_request(request);
    full_path = get_full_path(request, path)
    if not os.path.exists(full_path):
        raise HTTPException(status_code=404, detail="Not Found")
    if path_is_readonly(request, path):
        raise HTTPException(status_code=405, detail="Method Not Allowed")
    if not path_has_limit(request, path, "upload"):
        raise HTTPException(status_code=405, detail="该目录不允许修改")

    try:
        # 解析请求的 XML 数据
        xml_data = await request.body()
        root = ET.fromstring(xml_data)

        # 查找 set 和 remove 元素
        set_element = root.find('{DAV:}set')
        remove_element = root.find('{DAV:}remove')

        # 目前仅支持显示名称的修改
        if set_element is not None:
            for prop in set_element.findall('.//{DAV:}prop'):
                displayname = prop.find('{DAV:}displayname')
                if displayname is not None:
                    new_name = str(displayname.text or "").strip()
                    if (not new_name or new_name in (".", "..") or len(new_name) > 255
                            or any(ch in new_name for ch in ("/", "\\", ":", "\x00"))):
                        raise HTTPException(status_code=400, detail="非法文件名")
                    parent_dir = os.path.dirname(full_path)
                    new_path = os.path.abspath(os.path.join(parent_dir, new_name))
                    if os.path.dirname(new_path) != os.path.abspath(parent_dir):
                        raise HTTPException(status_code=403, detail="Forbidden")
                    if os.path.exists(new_path) and os.path.abspath(new_path) != os.path.abspath(full_path):
                        raise HTTPException(status_code=409, detail="目标文件已存在")
                    os.rename(full_path, new_path)
                    full_path = new_path  # 更新当前路径
                    invalidate_size_cache()

        # 构建 WebDAV 标准的 XML 响应
        multistatus = ET.Element('{DAV:}multistatus')
        response = ET.SubElement(multistatus, '{DAV:}response')
        href = ET.SubElement(response, '{DAV:}href')
        rel_path = os.path.relpath(full_path,  get_user_config(request.username)["path"])
        encoded_rel_path = quote(rel_path.replace(os.sep, '/'), safe='/')
        href.text = f"/{encoded_rel_path}"
        propstat = ET.SubElement(response, '{DAV:}propstat')
        prop = ET.SubElement(propstat, '{DAV:}prop')
        status = ET.SubElement(propstat, '{DAV:}status')
        status.text = "HTTP/1.1 200 OK"

        xml_response = ET.tostring(multistatus, encoding="utf-8", xml_declaration=True)
        return Response(content=xml_response, media_type="application/xml", status_code=207)

    except ET.ParseError:
        raise HTTPException(status_code=400, detail="Invalid XML format")
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))





app.include_router(router)

if not os.path.exists(os.path.join(account.ACCOUNT_DIR,"guest")):
    create_user_dav_config("guest")

if not os.path.exists(os.path.join(account.ACCOUNT_DIR,"dragon","webdav")):
    create_user_dav_config("dragon")