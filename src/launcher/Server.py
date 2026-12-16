"""8804 极简监管服务。

只提供：
- 状态页 `/`
- 监管 API `/api/supervisor/*`（token 保护）
- Electron/看门狗用的 `/api/service/info`、`/healthz`、`/api/service/shutdown`

数据面（WebDAV/文件管理器/AI 会话）全部在 8800，不在这里。
"""

import asyncio
import json
import os
import threading

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse

from src.supervisor.api import create_supervisor_router
from src.supervisor.hub import SupervisorEventHub
from src.supervisor.token import load_token
from src.monitoring.api import create_monitor_router

STATUS_PAGE = os.path.join(os.path.dirname(__file__), "status.html")
LOGIN_PAGE = os.path.join(os.path.dirname(__file__), "login.html")
ICON_PATH = os.path.join(os.path.dirname(__file__), "icon.ico")

# 非本机访问需要 SuperAdmin 登录；cookie 与会话走主站的账号体系。
SESSION_COOKIE = "dragon_supervisor_session"
SESSION_MAX_AGE = 60 * 60 * 24
LOCAL_CLIENTS = {"127.0.0.1", "::1", "localhost"}
PUBLIC_PATHS = {"/healthz", "/favicon.ico", "/api/login", "/api/logout", "/api/session"}


class LauncherServer:
    def __init__(self, app_instance, process_manager, port: int = 8804,
                 host: str = None, shutdown_callback=None, agent_service=None,
                 task_scheduler=None):
        self.app = app_instance
        self.process_manager = process_manager
        self.port = port
        self.host = host or os.environ.get("LAUNCHER_HOST", "127.0.0.1")
        self.shutdown_callback = shutdown_callback
        # 保留参数以兼容旧调用；8804 不再运行 AgentService。
        self.agent_service = agent_service
        self.task_scheduler = task_scheduler
        self.event_hub = SupervisorEventHub(
            self.process_manager, task_scheduler=self.task_scheduler
        )
        self.fastapi_app = None
        self.server_thread = None
        self.running = False

    def log(self, message: str):
        print(message)

    @staticmethod
    def _is_local_client(request: Request) -> bool:
        """本机回环访问不需要登录（Electron 界面与本地工具）。"""
        client_host = request.client.host if request.client else ""
        return client_host in LOCAL_CLIENTS

    async def _session_user(self, request: Request):
        """返回已登录的 SuperAdmin 用户名；无效会话返回 None。"""
        token = request.cookies.get(SESSION_COOKIE)
        if not token:
            return None
        try:
            from src.account import is_superadmin, verfiy_by_token

            payload = await verfiy_by_token(token)
            username = str((payload or {}).get("username") or "")
            if username and is_superadmin(username):
                return username
        except Exception:
            return None
        return None

    @staticmethod
    def _login_page_html() -> str:
        try:
            with open(LOGIN_PAGE, "r", encoding="utf-8") as handle:
                return handle.read()
        except OSError:
            return "<!doctype html><meta charset='utf-8'><h1>登录页缺失</h1>"

    def init_fastapi(self):
        self.fastapi_app = FastAPI(title="DragonServer Supervisor")

        self.fastapi_app.add_middleware(
            CORSMiddleware,
            allow_origins=[
                f"http://127.0.0.1:{self.port}",
                f"http://localhost:{self.port}",
            ],
            allow_credentials=True,
            allow_methods=["*"],
            allow_headers=["*"],
        )

        self.fastapi_app.include_router(
            create_supervisor_router(
                self.process_manager,
                hub=self.event_hub,
                task_scheduler=self.task_scheduler,
            )
        )
        self.fastapi_app.include_router(create_monitor_router())

        @self.fastapi_app.middleware("http")
        async def require_supervisor_login(request: Request, call_next):
            # 本机访问、健康检查、登录接口和管理 API 直接放行；
            # 管理 API 自身仍校验监管 token，页面只对登录后的 SuperAdmin 开放。
            if self._is_local_client(request):
                return await call_next(request)
            path = request.url.path
            if path in PUBLIC_PATHS or path.startswith("/api/supervisor"):
                return await call_next(request)
            if await self._session_user(request):
                return await call_next(request)
            if path in ("/", ""):
                return HTMLResponse(
                    self._login_page_html(),
                    headers={"Cache-Control": "no-store"},
                )
            return JSONResponse({"detail": "请先登录"}, status_code=401)

        @self.fastapi_app.post("/api/login")
        async def login(request: Request):
            from src.account import create_access_token, is_superadmin, verfiy_by_userpassword

            try:
                data = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="请求格式错误")
            username = str((data or {}).get("username") or "").strip()
            password = str((data or {}).get("password") or "")
            if not username or not password:
                raise HTTPException(status_code=400, detail="请输入用户名和密码")

            try:
                valid = bool(verfiy_by_userpassword(username, password))
            except Exception:
                valid = False
            if not valid:
                # 稍微延迟，降低在线暴力尝试的速度。
                await asyncio.sleep(0.4)
                raise HTTPException(status_code=401, detail="用户名或密码错误")
            if not is_superadmin(username):
                raise HTTPException(status_code=403, detail="该账号没有监管权限")

            token = create_access_token({"username": username})
            response = JSONResponse({"username": username})
            response.set_cookie(
                SESSION_COOKIE,
                token,
                max_age=SESSION_MAX_AGE,
                httponly=True,
                samesite="lax",
                secure=request.url.scheme == "https",
                path="/",
            )
            return response

        @self.fastapi_app.post("/api/logout")
        async def logout():
            response = JSONResponse({"ok": True})
            response.delete_cookie(SESSION_COOKIE, path="/")
            return response

        @self.fastapi_app.get("/api/session")
        async def session_info(request: Request):
            username = await self._session_user(request)
            if not username:
                raise HTTPException(status_code=401, detail="未登录")
            return {"username": username}

        @self.fastapi_app.get("/", include_in_schema=False)
        async def status_page():
            try:
                with open(STATUS_PAGE, "r", encoding="utf-8") as handle:
                    html = handle.read()
            except OSError:
                raise HTTPException(status_code=500, detail="状态页文件缺失")
            html = html.replace(
                "__SUPERVISOR_TOKEN__", json.dumps(load_token())
            )
            return HTMLResponse(
                html,
                headers={"Cache-Control": "no-store"},
            )

        @self.fastapi_app.get("/favicon.ico", include_in_schema=False)
        async def favicon():
            if os.path.isfile(ICON_PATH):
                return FileResponse(ICON_PATH)
            raise HTTPException(status_code=404, detail="Not found")

        @self.fastapi_app.get("/healthz")
        async def healthz():
            return {"status": "ok", "service": "supervisor"}

        @self.fastapi_app.get("/api/service/info")
        async def get_service_info():
            return {
                "service": "supervisor",
                "pid": os.getpid(),
                "port": self.port,
            }

        @self.fastapi_app.post("/api/service/shutdown")
        async def shutdown_service(request: Request):
            client_host = request.client.host if request.client else ""
            if client_host not in ("127.0.0.1", "::1", "localhost"):
                raise HTTPException(status_code=403, detail="仅允许本机调用")
            if self.shutdown_callback is None:
                raise HTTPException(status_code=501, detail="未配置关闭回调")
            threading.Thread(target=self.shutdown_callback, daemon=True).start()
            return {"status": "success", "message": "服务正在关闭"}

    def run_fastapi_server(self):
        try:
            import uvicorn

            self.log(f"当前工作目录: {os.getcwd()}")
            self.init_fastapi()
            self.log(f"FastAPI应用: {self.fastapi_app}")

            config = uvicorn.Config(
                app=self.fastapi_app,
                host=self.host,
                port=self.port,
                log_level="info",
                log_config=None,
                access_log=True,
            )
            self.log(f"FastAPI配置: {config}")

            server = uvicorn.Server(config)
            self.log(f"FastAPI服务器: {server}")
            self.log(f"监管服务已启动，监听: {self.host}:{self.port}")
            self.log(f"状态页: http://127.0.0.1:{self.port}/")

            server.run()
        except Exception as e:
            self.log(f"FastAPI服务运行出错: {str(e)}")

    def start(self):
        if not self.running:
            self.running = True
            self.server_thread = threading.Thread(
                target=self.run_fastapi_server, daemon=True
            )
            self.server_thread.start()
            return True
        return False

    def stop(self):
        if self.running:
            self.running = False
            return True
        return False
