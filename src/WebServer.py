
from fastapi import APIRouter, FastAPI, Request, HTTPException
from fastapi.responses import HTMLResponse, JSONResponse, FileResponse, RedirectResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from fastapi.middleware.cors import CORSMiddleware
from urllib3 import response
import Resource
import src.config as config
import os
import time
import io
import asyncio
from contextlib import asynccontextmanager
from src.server_config import *
import timestamp
import mimetypes
import aiofiles
from src.webdav.Thumb import ResponseThumb ,remove_cache
from src.http_security import LOCAL_ORIGIN_RE, OriginGuardMiddleware, allowed_origins

from src.account import account_router

import src.webdav.WebdavService as WebdavService
from src.webdav.archive_api import router as archive_router
from src.webdav.text_api import router as text_router
from src.user_manager import router as user_manager_router
from src.server_settings import router as server_settings_router
from src.disk_audit.api import router as disk_audit_router
from src.disk_audit import start_writer as start_disk_audit_writer, stop_writer as stop_disk_audit_writer
from src.supervisor_embed import router as supervisor_embed_router
from src.client_release import router as client_release_router
from src.site_api import router as site_router
from src.vfs_api import router as vfs_router
from src.sharing.api import public_router as share_public_router
from src.sharing.api import owner_router as share_owner_router
from src.sharing.api import shell_router as share_shell_router
from src.sharing.hosting import ShareHostMiddleware
from src.site_hosting import SiteHostMiddleware, main_root_location
from src.monitoring.requests import RequestCounterMiddleware, start_writer, stop_writer
from src.p2p.api import router as p2p_router
from src.p2p.stun import start_stun_server, stop_stun_server
import src.ffmpeg.Server as FFMPEGServer


# AI 运行时独立运行在 8805（AgentApp.py），本进程只做同源反向代理。
_AGENT_SERVICE_PORT = int(os.environ.get("DRAGON_AGENT_HOST_PORT", "8805"))


@asynccontextmanager
async def _lifespan(_app):
    # Windows Proactor 在客户端 RST 后清理连接时会对已断开的 socket 调用 shutdown，
    # 抛出 ConnectionResetError 并以 "Exception in callback" 刷屏。连接此时已经结束，
    # 这类异常不影响请求，直接忽略，避免日志/告警邮件被噪音淹没。
    loop = asyncio.get_running_loop()
    default_handler = loop.get_exception_handler()

    def _ignore_connection_reset(loop, context):
        if isinstance(context.get("exception"), ConnectionResetError):
            return
        (default_handler or loop.default_exception_handler)(context)

    loop.set_exception_handler(_ignore_connection_reset)
    try:
        start_writer()
    except Exception as exc:  # noqa: BLE001 - 监控计数失败不影响主服务
        print(f"[monitor] 启动请求计数失败: {exc}")
    try:
        start_disk_audit_writer()
    except Exception as exc:  # noqa: BLE001 - 磁盘日志失败不影响主服务
        print(f"[disk-audit] 启动日志写入失败: {exc}")
    stun_transport = None
    try:
        stun_transport = await start_stun_server()
    except Exception as exc:  # noqa: BLE001 - STUN 仅用于 P2P 打洞，失败时降级中继
        print(f"[p2p-stun] 启动失败: {exc}")
    try:
        yield
    finally:
        try:
            stop_stun_server(stun_transport)
        except Exception:
            pass
        try:
            stop_disk_audit_writer()
        except Exception:
            pass
        try:
            stop_writer()
        except Exception:
            pass


app = FastAPI(lifespan=_lifespan)


# CORS 只放行主站/本机；用户站点是独立子域，不能读取主站 API 响应。
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins(),
    allow_origin_regex=LOCAL_ORIGIN_RE.pattern,
    allow_credentials=True,
    # 注意：Starlette 只要看到 "*" 就会丢弃自定义方法。WebDAV 的 PROPFIND/MKCOL/COPY/MOVE
    # 必须显式列出，否则打包客户端（https://localhost）跨域访问时预检会被拒绝。
    allow_methods=[
        "DELETE",
        "GET",
        "HEAD",
        "OPTIONS",
        "PATCH",
        "POST",
        "PUT",
        "QUERY",
        "PROPFIND",
        "PROPPATCH",
        "MKCOL",
        "COPY",
        "MOVE",
        "LOCK",
        "UNLOCK",
        "SEARCH",
        "REPORT",
    ],
    allow_headers=["*"],
    # 打包客户端（https://localhost）跨域读取 WebDAV 响应头时需要显式暴露 ETag。
    expose_headers=["ETag"],
)
# 带 Origin 的写请求必须是主站同源/白名单来源，阻断用户子域的 CSRF。
app.add_middleware(OriginGuardMiddleware)
# 必须最后添加：<slug>.<domain> 的请求直接由静态站点处理，不进入主应用。
app.add_middleware(SiteHostMiddleware)
# 访问请求计数（内存自增，10 秒批量落盘供性能监控使用）。
app.add_middleware(RequestCounterMiddleware)
# 最外层：按 Host 隔离公开分享域名，主站和分享页互不提供对方的路由。
app.add_middleware(ShareHostMiddleware)





templates = Jinja2Templates(Resource.path.templates)

# 设置WebDAV服务器的根目录

app.include_router(account_router)
app.include_router(user_manager_router)
app.include_router(server_settings_router)
app.include_router(disk_audit_router)
app.include_router(supervisor_embed_router)
app.include_router(client_release_router)
app.include_router(site_router)
# 多客户端互联：设备注册、授权、信令/中继（需在 catch-all GET / WebDAV 路由之前）。
app.include_router(p2p_router)
# 通用虚拟文件系统接口，放在 catch-all GET / WebDAV 路由之前。
app.include_router(vfs_router)
# 文件分享：公开接口只在分享域名放行（由 ShareHostMiddleware 限制 Host）。
app.include_router(share_public_router)
app.include_router(share_owner_router)
app.include_router(share_shell_router)
# 压缩/解压接口要在下面的 catch-all GET 和 WebDAV 路由之前注册。
app.include_router(archive_router)
# 文本编辑（按编码读写）同样要在静态资源 / WebDAV 之前注册。
app.include_router(text_router)

from src.webdav.agent_proxy import mount_agent_proxy

mount_agent_proxy(
    app,
    os.environ.get("DRAGON_AGENT_URL", f"http://127.0.0.1:{_AGENT_SERVICE_PORT}"),
    os.environ.get("DRAGON_AGENT_WS_URL", f"ws://127.0.0.1:{_AGENT_SERVICE_PORT}"),
    rest_prefixes=("/api/agent", "/api/services", "/api/workspace", "/api/inbox", "/api/calendar"),
)

app.mount("/WEBDAV", WebdavService.app)

# 新版文件管理器（React SPA）静态资源；构建产物由 frontend/ 复制到 src/webapp/
_webapp_dir = os.path.join(Resource.path.src, "webapp") if Resource.path.src else os.path.join(
    os.path.dirname(__file__), "webapp"
)
os.makedirs(_webapp_dir, exist_ok=True)
app.mount(
    "/files",
    StaticFiles(directory=_webapp_dir, html=True, check_dir=False),
    name="files",
)

# 客户端界面热更新包（由 frontend/scripts/build-client-ui.mjs 发布）：
# /client_ui/version.json + /client_ui/<version>.zip，无需鉴权（仅 UI 代码）。
_client_ui_dir = (
    os.path.join(Resource.path.src, "client_ui")
    if Resource.path.src
    else os.path.join(os.path.dirname(__file__), "client_ui")
)
os.makedirs(_client_ui_dir, exist_ok=True)
app.mount(
    "/client_ui",
    StaticFiles(directory=_client_ui_dir, check_dir=False),
    name="client_ui",
)

# 独立公开分享页的静态资源（只由分享域名访问，见 ShareHostMiddleware）。
_shareweb_dir = (
    os.path.join(Resource.path.src, "shareweb")
    if Resource.path.src
    else os.path.join(os.path.dirname(__file__), "shareweb")
)
os.makedirs(_shareweb_dir, exist_ok=True)
app.mount(
    "/share-assets",
    StaticFiles(directory=_shareweb_dir, check_dir=False),
    name="share-assets",
)

# 路径化的视图入口：/list/、/file/、/albums/、/inbox/
for _view_prefix in ("list", "file", "albums", "inbox"):
    app.mount(
        f"/{_view_prefix}",
        StaticFiles(directory=_webapp_dir, html=True, check_dir=False),
        name=f"view-{_view_prefix}",
    )
_chat_dir = os.path.join(_webapp_dir, "chat")
os.makedirs(_chat_dir, exist_ok=True)
# /chat/ 现在是统一主应用里的聊天视图，共享文件浏览器 header；
# 旧的独立聊天页仍由 /files/chat.html 提供，便于 iframe 嵌入。
app.mount(
    "/chat",
    StaticFiles(directory=_webapp_dir, html=True, check_dir=False),
    name="chat",
)

@app.get("/api/version")
async def get_version():
    return JSONResponse({"version": timestamp.SERVER_START_TIME});


@app.get("/webdav")
@app.get("/webdav/")
@app.get("/webdav/index.html")
async def legacy_webdav_ui():
    """旧 WebDAV 前端已退役，统一进入新版文件管理器。"""
    return RedirectResponse(url="/files/", status_code=302)


def responseFile(request: Request, file_path: str):
    if not os.path.exists(file_path):
        raise HTTPException(status_code=404, detail="File not found")
    # 获取文件大小
    file_size = os.path.getsize(file_path)
    

    # 获取文件的MIME类型
    content_type, _ = mimetypes.guess_type(file_path)
    content_type = content_type or "application/octet-stream"
    
    
    thumb = request.query_params.get("thumb",None)
    if thumb is not None:
        return ResponseThumb(file_path,size = int(thumb),mimetype=content_type)
        
    # 解析Range头
    range_header = request.headers.get('Range')
    CHUNK_SIZE = 1024*1024*2  # 2MB chunks
    
    if range_header:
        try:
            start, end = range_header.replace('bytes=', '').split('-')
            start = int(start)
            end = int(end) if end else file_size - 1
            # 验证范围是否有效
            if start < 0 or end >= file_size or start > end:
                raise HTTPException(status_code=416, detail="Range Not Satisfiable")
            length = end - start + 1

            async def file_generator():
                try:
                    async with aiofiles.open(file_path, 'rb') as f:
                        await f.seek(start)
                        remaining = length
                        while remaining > 0:
                            chunk_size = min(remaining, CHUNK_SIZE)
                            chunk = await f.read(chunk_size)
                            if not chunk:
                                break
                            try:
                                yield chunk
                            except GeneratorExit:
                                break
                            remaining -= chunk_size
                except Exception:
                    pass

            import urllib.parse
            filename = os.path.basename(file_path)
            encoded_filename = urllib.parse.quote(filename)
            headers = {
                'Content-Range': f'bytes {start}-{end}/{file_size}',
                'Accept-Ranges': 'bytes',
                'Content-Length': str(length),
                'Content-Type': content_type,
                'Connection': 'keep-alive',
                "Content-Disposition": f"inline; filename={encoded_filename}; filename*=UTF-8''{encoded_filename}"
            }
            return StreamingResponse(file_generator(), status_code=206, headers=headers)
        except Exception:
            # 处理解析Range头或其他错误，返回完整文件
            pass
    
    # 对于大文件（>10MB）使用流式响应
    if file_size > 10 * 1024 * 1024:
        # 定义流式读取生成器函数
        async def file_generator():
            try:
                async with aiofiles.open(file_path, 'rb') as f:
                    while True:
                        chunk = await f.read(CHUNK_SIZE)
                        if not chunk:
                            break
                        try:
                            yield chunk
                        except GeneratorExit:
                            break
            except Exception:
                pass
        
        import urllib.parse
        filename = os.path.basename(file_path)
        encoded_filename = urllib.parse.quote(filename)
        headers = {
            "Content-Disposition": f"inline; filename={encoded_filename}; filename*=UTF-8''{encoded_filename}",
            "Content-Length": str(file_size),
            "Content-Type": content_type,
            'Connection': 'keep-alive'
        }
        return StreamingResponse(
            file_generator(),
            media_type=content_type,
            headers=headers
        )
    else:
        # 小文件仍然使用普通的FileResponse
        return FileResponse(file_path)


@app.api_route("/{path:path}",methods=["GET"])
async def AccessFiles(request: Request, path: str = ""):
    try:
        if not path:
            # 主站根路径跳转目标可在「站点托管」中配置，默认进入文件管理器。
            location = main_root_location(
                request.headers.get("host", ""),
                request.url.scheme,
                request.url.query or "",
            )
            return RedirectResponse(url=location, status_code=302)

        try:
            return await WebdavService.do_GET(request, path);
        except HTTPException as e:
            if os.path.exists(os.path.join(Resource.path.executable, path)):
                return responseFile(request, os.path.join(Resource.path.executable, path))
            elif os.path.exists(os.path.join(Resource.path.src, path)):
                if path.endswith(".py"):
                    raise Exception("禁止访问.py文件")
                return responseFile(request, os.path.join(Resource.path.src, path))
            elif os.path.exists(os.path.join(Resource.path.templates, path)):
                return templates.TemplateResponse(request, path)
            
            raise e
    except HTTPException as e:
        user_agent = request.headers.get("User-Agent","")
        if "Mozilla" in user_agent:
            return templates.TemplateResponse(request, "error.html", {"reason": str(e.detail) if hasattr(e, 'detail') else str(e), "status_code": str(e.status_code)}, status_code=e.status_code)
        else:
            raise e



app.include_router(WebdavService.router)
