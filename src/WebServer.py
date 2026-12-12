
from fastapi import APIRouter, FastAPI, Request, HTTPException
from fastapi.responses import HTMLResponse, JSONResponse, FileResponse, RedirectResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from fastapi.middleware.cors import CORSMiddleware
from urllib3 import response
import Resource
import src.config as config
import os
import sys
import time
import io
from contextlib import asynccontextmanager
from src.server_config import *
import timestamp
import mimetypes
import aiofiles
from src.webdav.Thumb import ResponseThumb ,remove_cache
from src.http_security import LOCAL_ORIGIN_RE, OriginGuardMiddleware, allowed_origins

from src.account import account_router

import src.webdav.WebdavService as WebdavService
import src.webdav.ServerAPI as WebdavServiceAPI
from src.user_manager import router as user_manager_router
from src.site_api import router as site_router
from src.site_hosting import SiteHostMiddleware
import src.ffmpeg.Server as FFMPEGServer


def _cli_port(default=8800):
    argv = sys.argv
    for index, arg in enumerate(argv):
        if arg == "--port" and index + 1 < len(argv):
            try:
                return int(argv[index + 1])
            except (TypeError, ValueError):
                pass
        if arg.startswith("--port="):
            try:
                return int(arg.split("=", 1)[1])
            except (TypeError, ValueError):
                pass
    return default


_SERVER_PORT = _cli_port()
_AGENT_HOST_PORT = int(os.environ.get("DRAGON_AGENT_HOST_PORT", "8800"))
_IS_AGENT_HOST = _SERVER_PORT == _AGENT_HOST_PORT
_agent_service = None


def _get_agent_service():
    """AI 运行时只挂在 8800，其他实例走代理，避免两套会话状态。"""
    global _agent_service
    if _agent_service is None:
        from src.agent.manager import AgentService
        from src.supervisor.facade import SupervisorProcessFacade

        _agent_service = AgentService(
            SupervisorProcessFacade(), enable_task_manager=False
        )
    return _agent_service


@asynccontextmanager
async def _lifespan(_app):
    service = None
    if _IS_AGENT_HOST:
        service = _get_agent_service()
        await service.start()
        _app.state.agent_service = service
    try:
        yield
    finally:
        if service is not None:
            await service.shutdown()


app = FastAPI(lifespan=_lifespan)


# CORS 只放行主站/本机；用户站点是独立子域，不能读取主站 API 响应。
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins(),
    allow_origin_regex=LOCAL_ORIGIN_RE.pattern,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
# 带 Origin 的写请求必须是主站同源/白名单来源，阻断用户子域的 CSRF。
app.add_middleware(OriginGuardMiddleware)
# 必须最后添加：<slug>.<domain> 的请求直接由静态站点处理，不进入主应用。
app.add_middleware(SiteHostMiddleware)





templates = Jinja2Templates(Resource.path.templates)

# 设置WebDAV服务器的根目录

app.include_router(account_router)
app.include_router(WebdavServiceAPI.router)
app.include_router(user_manager_router)
app.include_router(site_router)

if _IS_AGENT_HOST:
    from src.agent.api import create_agent_router

    app.include_router(create_agent_router(_get_agent_service()))
else:
    from src.webdav.agent_proxy import mount_agent_proxy

    mount_agent_proxy(
        app,
        os.environ.get("DRAGON_AGENT_URL", f"http://127.0.0.1:{_AGENT_HOST_PORT}"),
        os.environ.get("DRAGON_AGENT_WS_URL", f"ws://127.0.0.1:{_AGENT_HOST_PORT}"),
        rest_prefixes=("/api/agent", "/api/services", "/api/workspace"),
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

# 路径化的视图入口：/list/、/file/、/albums/
for _view_prefix in ("list", "file", "albums"):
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

_user_manager_dir = os.path.join(_webapp_dir, "userManager")
os.makedirs(_user_manager_dir, exist_ok=True)
app.mount(
    "/userManager",
    StaticFiles(directory=_user_manager_dir, html=True, check_dir=False),
    name="userManager",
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


def scan_dir(path: str,dst : str,source : str):
    file_list = []
    try:
        real_path = dst+path
        for item in os.listdir(real_path):
            file_path = os.path.join(real_path, item)
            is_dir = os.path.isdir(file_path)
            size = os.path.getsize(file_path) if not is_dir else 0
            modified = time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(os.path.getmtime(file_path)))
            contentType = ""
            if not is_dir:
                contentType = mimetypes.guess_type(file_path)[0]
            elif is_dir:
                contentType = "application/directory"
            file_list.append ({
                "path": path+"/"+item,
                "is_dir": is_dir,
                "size": size,
                "modified": modified,
                "source": source,
                "contentType": contentType
            })
    except Exception as e:
        pass
    return file_list
#返回遍历目录下的所有文件
@app.get("/api/list_files/{path:path}")
async def list_files(path: str = ""):
    
    # 存储文件和目录信息
    file_list = []
    
    file_list.extend(scan_dir(path,Resource.path.src,"src"))
    file_list.extend(scan_dir(path,Resource.path.executable,"exec"))

    return JSONResponse(file_list)


#判断路径是否存在
@app.get("/api/check_path/{path:path}")
async def check_path(path: str = ""):
    try:
        if os.path.exists(os.path.join(Resource.path.templates, path)):
            return JSONResponse({"exists": True})
        elif os.path.exists(os.path.join(Resource.path.executable, path)):
            return JSONResponse({"exists": True})
        elif os.path.exists(os.path.join(Resource.path.src, path)):
            return JSONResponse({"exists": True})
        else:
            return JSONResponse({"exists": False})
    except Exception as e:
        return JSONResponse({"exists": False})

@app.api_route("/{path:path}",methods=["GET"])
async def AccessFiles(request: Request, path: str = ""):
    try:
        if not path:
            # 旧个人首页已退役，主站根路径直接进入文件管理器。
            return RedirectResponse(url="/files/", status_code=302)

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
