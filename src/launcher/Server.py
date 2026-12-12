"""8804 极简监管服务。

只提供：
- 状态页 `/`
- 监管 API `/api/supervisor/*`（token 保护）
- Electron/看门狗用的 `/api/service/info`、`/healthz`、`/api/service/shutdown`

数据面（WebDAV/文件管理器/AI 会话）全部在 8800，不在这里。
"""

import json
import os
import threading

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse

from src.supervisor.api import create_supervisor_router
from src.supervisor.hub import SupervisorEventHub
from src.supervisor.token import load_token

STATUS_PAGE = os.path.join(os.path.dirname(__file__), "status.html")
ICON_PATH = os.path.join(os.path.dirname(__file__), "icon.ico")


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
