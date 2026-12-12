"""FastAPI服务模块

提供远程HTTP API接口，用于程序的远程控制和状态查询。
"""

import threading
import sys
import os
from typing import Dict, Any, List, Optional, Set
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect, UploadFile, File, Form
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from pydantic import BaseModel
import sys
import jwt
from datetime import datetime, timedelta, timezone
import base64
import json
import shutil

from src.account import account_router ,verfiy_by_request ,send_to_all_clients ,is_superadmin
from src.webdav.ServerAPI import router as webdav_api_router
import src.webdav.WebdavService as WebdavService
import Resource
class ProgramInfo(BaseModel):
    """程序信息数据模型"""
    name: str
    path: str
    args: str = ""
    cwd: str = ""
    startup_with_windows: bool = False
    running: bool = False


def responseFile(file_path: str):
    if not os.path.exists(file_path):
        raise HTTPException(status_code=404, detail="File not found")
    # 获取文件大小
    file_size = os.path.getsize(file_path)
    
    # 对于大文件（>10MB）使用流式响应
    if file_size > 10 * 1024 * 1024:
        # 定义流式读取生成器函数
        async def file_streamer(file_path, chunk_size=8192):
            with open(file_path, "rb") as file:
                while chunk := file.read(chunk_size):
                    yield chunk
                    # 可以选择在每个chunk之间添加短暂的延迟
                    # await asyncio.sleep(0.001)
        
        # 获取文件的MIME类型
        import mimetypes
        content_type, _ = mimetypes.guess_type(file_path)
        content_type = content_type or "application/octet-stream"
        
        return StreamingResponse(
            file_streamer(file_path),
            media_type=content_type,
            headers={
                "Content-Disposition": f"inline; filename={os.path.basename(file_path)}",
                "Content-Length": str(file_size),
            }
        )
    else:
        # 小文件仍然使用普通的FileResponse
        return FileResponse(file_path)

class ProgramAction(BaseModel):
    """程序操作数据模型"""
    name: str


class ProgramUpdate(BaseModel):
    """程序更新数据模型"""
    name: Optional[str] = None
    display_name: Optional[str] = None
    kind: Optional[str] = None
    path: Optional[str] = None
    args: Optional[str] = None
    argv: Optional[List[str]] = None
    command: Optional[str] = None
    cwd: Optional[str] = None
    env: Optional[Dict[str, str]] = None
    port: Optional[int] = None
    url: Optional[str] = None
    health: Optional[Dict[str, Any]] = None
    startup_with_windows: Optional[bool] = None


async def require_superadmin(request: Request):
    """主机/托管服务接口只允许 SuperAdmin 访问。"""
    await verfiy_by_request(request)
    username = getattr(request, "username", None)
    if not username or not is_superadmin(username):
        raise HTTPException(status_code=403, detail="仅 SuperAdmin 可管理主机与托管服务")
    return username


class LauncherServer:
    """启动器FastAPI服务类"""
    
    def __init__(self, app_instance, process_manager, port: int = 8804,
                 host: str = None, shutdown_callback=None, agent_service=None):
        """初始化FastAPI服务

        Args:
            app_instance: 保留参数（原 PyQt 应用实例），当前未使用
            process_manager: 进程管理器实例
            port: 服务监听端口
            host: 监听地址，默认 0.0.0.0（局域网可访问）；设为 127.0.0.1 仅本机
            shutdown_callback: 收到关闭请求时调用的回调（用于退出整个服务）
            agent_service: AI Agent 服务（可选）
        """
        self.app = app_instance
        self.process_manager = process_manager
        self.port = port
        self.host = host or os.environ.get("LAUNCHER_HOST", "0.0.0.0")
        self.shutdown_callback = shutdown_callback
        self.agent_service = agent_service
        self.process_manager.register_notify(self.notify_status)
        self.fastapi_app = None
        self.server_thread = None
        self.running = False


    def notify_status(self, **kwargs):
        send_to_all_clients("status_update", kwargs)

    def log(self, message: str):
        print(message)

    
        
        
    
    def init_fastapi(self):
        """初始化FastAPI应用"""
        if self.agent_service is not None:
            from contextlib import asynccontextmanager

            @asynccontextmanager
            async def lifespan(_app):
                await self.agent_service.start()
                try:
                    yield
                finally:
                    await self.agent_service.shutdown()

            self.fastapi_app = FastAPI(title="DragonServer Launcher API", lifespan=lifespan)
        else:
            self.fastapi_app = FastAPI(title="DragonServer Launcher API")
        
        # 配置CORS：只允许启动器自身的来源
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

        self.fastapi_app.include_router(account_router)
        # 极简监管 API：供 8800 的 AI 工具与本机管理页调用
        from src.supervisor.api import create_supervisor_router

        self.fastapi_app.include_router(
            create_supervisor_router(self.process_manager)
        )
        # 用户/WebDAV 配置接口也暴露在 8804，供新管理台与 AI 使用
        self.fastapi_app.include_router(webdav_api_router)
        # 同源挂载完整 WebDAV，供启动器内嵌“我的文件”管理器
        self.fastapi_app.mount("/WEBDAV", WebdavService.app)

        # 新版文件管理器（React SPA）静态资源
        webapp_dir = (
            os.path.join(Resource.path.src, "webapp")
            if Resource.path.src
            else os.path.join(os.path.dirname(__file__), "..", "webapp")
        )
        os.makedirs(webapp_dir, exist_ok=True)
        self.fastapi_app.mount(
            "/files",
            StaticFiles(directory=webapp_dir, html=True, check_dir=False),
            name="files",
        )

        if self.agent_service is not None:
            from src.agent.api import create_agent_router

            self.fastapi_app.include_router(create_agent_router(self.agent_service))
        else:
            # AI 运行时在 8800；旧启动器界面通过本机代理继续使用它。
            from src.webdav.agent_proxy import mount_agent_proxy

            mount_agent_proxy(
                self.fastapi_app,
                "http://127.0.0.1:8800",
                "ws://127.0.0.1:8800",
                rest_prefixes=("/api/agent", "/api/services", "/api/workspace"),
            )

        # 服务信息（供 Electron 等客户端做健康检查，无需鉴权）
        @self.fastapi_app.get("/api/service/info")
        async def get_service_info():
            return {
                "service": "launcher",
                "pid": os.getpid(),
                "port": self.port,
            }

        # 关闭服务（仅允许本机调用）
        @self.fastapi_app.post("/api/service/shutdown")
        async def shutdown_service(request: Request):
            client_host = request.client.host if request.client else ""
            if client_host not in ("127.0.0.1", "::1", "localhost"):
                raise HTTPException(status_code=403, detail="仅允许本机调用")
            if self.shutdown_callback is None:
                raise HTTPException(status_code=501, detail="未配置关闭回调")
            threading.Thread(target=self.shutdown_callback, daemon=True).start()
            return {"status": "success", "message": "服务正在关闭"}

        # 获取所有程序列表
        @self.fastapi_app.get("/api/programs", response_model=List[ProgramInfo])
        async def get_programs(request: Request):
            await require_superadmin(request)
                
            programs = []
            for name, program in self.process_manager.programs.items():
                program_info = ProgramInfo(
                    name=program.get('name', '未命名'),
                    path=program.get('path', ''),
                    args=program.get('args', ''),
                    cwd=program.get('cwd', ''),
                    startup_with_windows=program.get('startup_with_windows', False),
                    running=self.process_manager.is_program_running(name)
                )
                programs.append(program_info)
            return programs
        
        # 获取单个程序信息
        @self.fastapi_app.get("/api/programs/{program_name}", response_model=ProgramInfo)
        async def get_program(request: Request, program_name: str):
            await require_superadmin(request)
                
            if(program_name in self.process_manager.programs):
                program = self.process_manager.programs[program_name]
                return ProgramInfo(
                    name=program.get('name', '未命名'),
                    path=program.get('path', ''),
                    args=program.get('args', ''),
                    cwd=program.get('cwd', ''),
                    startup_with_windows=program.get('startup_with_windows', False),
                    running=self.process_manager.is_program_running(name)
                )
            raise HTTPException(status_code=404, detail="程序未找到")
        
        # 启动程序
        @self.fastapi_app.post("/api/programs/start")
        async def start_program(request: Request, action: ProgramAction):
            await require_superadmin(request)
            
            result = self.process_manager.start_process_by_name(action.name)
            if result:
                return {"status": "success", "message": f"程序 '{action.name}' 启动成功"}
            else:
                return {"status": "error", "message": f"程序 '{action.name}' 启动失败"}
        
        # 停止程序
        @self.fastapi_app.post("/api/programs/stop")
        async def stop_program(request: Request, action: ProgramAction):
            await require_superadmin(request)
            
            result = self.process_manager.stop_process_by_name(action.name,3)
            if result:
                return {"status": "success", "message": f"程序 '{action.name}' 停止成功"}
            else:
                return {"status": "error", "message": f"程序 '{action.name}' 停止失败或未运行"}
        
        
        
        # 获取服务状态
        @self.fastapi_app.get("/api/status")
        async def get_status(request: Request):
            await require_superadmin(request)
                
            status = {
                "service": "running",
                "programs": []
            }
            status["programs"] = self.process_manager.get_program_status()
            return status
        
        # 添加程序
        @self.fastapi_app.post("/api/programs/add")
        async def add_program(request: Request, program: ProgramInfo):
            await require_superadmin(request)
                
            try:
                # 将ProgramInfo转换为字典格式
                program_dict = program.dict()
                # 移除running字段，因为它不是配置的一部分
                program_dict.pop('running', None)
                # 调用process_manager的add_program方法
                self.process_manager.add_program(program_dict)
                return {"status": "success", "message": f"程序 '{program.name}' 添加成功"}
            except Exception as e:
                return {"status": "error", "message": f"添加程序失败: {str(e)}"}
        
        # 删除程序
        @self.fastapi_app.post("/api/programs/remove")
        async def remove_program(request: Request, action: ProgramAction):
            await require_superadmin(request)
                
            try:
                # 检查程序是否存在
                if action.name not in self.process_manager.programs:
                    return {"status": "error", "message": f"程序 '{action.name}' 不存在"}
                # 调用process_manager的remove_program方法
                self.process_manager.remove_program(action.name)
                return {"status": "success", "message": f"程序 '{action.name}' 删除成功"}
            except Exception as e:
                return {"status": "error", "message": f"删除程序失败: {str(e)}"}
        
        # 更新程序（含端口、启动参数、环境变量等）
        @self.fastapi_app.post("/api/programs/update/{program_name}")
        async def update_program(request: Request, program_name: str, updates: ProgramUpdate):
            await require_superadmin(request)

            if program_name not in self.process_manager.programs:
                raise HTTPException(status_code=404, detail=f"程序 '{program_name}' 不存在")

            updates_dict = {k: v for k, v in updates.model_dump().items() if v is not None}
            if "argv" in updates_dict:
                argv = updates_dict["argv"]
                if not isinstance(argv, list) or not argv or \
                        not all(isinstance(item, str) and item for item in argv):
                    raise HTTPException(status_code=400, detail="argv 必须是非空字符串数组")

            try:
                result = self.process_manager.update_program(program_name, updates_dict)
            except ValueError as e:
                raise HTTPException(status_code=400, detail=str(e))
            except Exception as e:
                raise HTTPException(status_code=500, detail=f"更新程序失败: {e}")

            return {
                "status": "success",
                "message": f"程序 '{result['name']}' 更新成功",
                "name": result["name"],
                "port_rewritten": result.get("port_rewritten", True),
                "restart_required": result.get("restart_required", False),
            }
        
        def backup_program(program_name: str):
            program = self.process_manager.programs[program_name];
            program_path = self.process_manager.resolve_path(program.get("path"))
            print(f"备份程序路径: {program_path}")

            try:
                #备份到history 并命名YYMMDDHH
                os.makedirs(os.path.join(os.path.dirname(program_path), "history"), exist_ok=True)
                basename = os.path.basename(program_path)
                backup_path = os.path.join(os.path.dirname(program_path), f"history/{basename.replace(".exe","") + datetime.now().strftime("%y%m%d%H%M") + ".exe"}")
                shutil.move(program_path, backup_path)
                print(f"程序 '{program_name}' 已备份到: {backup_path}")
            except Exception as e:
                print(f"备份程序 '{program_name}' 失败: {str(e)}")

        # 升级程序 - 上传文件
        @self.fastapi_app.post("/api/programs/upgrade")
        async def upgrade_program(request: Request, file: UploadFile = File(...), program_name: str = Form(...)):
            await require_superadmin(request)
                
            try:
                # 检查程序是否存在
                if program_name not in self.process_manager.programs:
                    return {"status": "error", "message": f"程序 '{program_name}' 不存在"}
                
                program = self.process_manager.programs[program_name];
                program_path = self.process_manager.resolve_path(program.get("path"))
                print(f"升级程序路径: {program_path}")

                if self.process_manager.is_python_script(program_path):
                    return {"status": "error", "message": "Python 脚本程序不支持直接上传升级，请更新项目文件"}

                backup_program(program_name)

                
                # 写入文件
                # 获取文件大小（如果可用）
                file_size = 0
                if hasattr(file, 'size'):
                    file_size = file.size
                
                # 分片读取并写入文件，同时打印进度
                chunk_size = 1024 * 1024  # 1MB 分片
                total_written = 0
                
                with open(program_path, "wb") as buffer:
                    while True:
                        chunk = await file.read(chunk_size)
                        if not chunk:
                            break
                        buffer.write(chunk)
                        total_written += len(chunk)
                        
                        # 打印进度信息
                        if file_size > 0:
                            progress = (total_written / file_size) * 100
                            print(f"上传进度: {progress:.2f}% ({total_written}/{file_size} 字节)")
                            send_to_all_clients("upgrade_progress",{"progress": progress, "total_written": total_written, "file_size": file_size})
                        else:
                            print(f"上传进度: {total_written} 字节已上传")
                
                print(f"文件上传完成，总计写入 {total_written} 字节")
                self.log(f"程序 '{program_name}' 升级文件 '{file.filename}' 已上传，保存路径: {program_path}")
                
                return {"status": "success", "message": f"程序 '{program_name}' 升级文件 '{file.filename}' 上传成功"}
            except Exception as e:
                self.log(f"升级程序失败: {str(e)}")
                return {"status": "error", "message": f"升级程序失败: {str(e)}"}


        @self.fastapi_app.get("/{path:path}")
        async def AccessFiles(request: Request, path: str = ""):
            candidate = self._safe_static_path(path)
            if candidate is None:
                raise HTTPException(status_code=404, detail="文件不存在")
            return responseFile(candidate)


    BLOCKED_EXTENSIONS = (
        ".py", ".pyc", ".pyo", ".pyd", ".db", ".sqlite", ".key", ".crt",
        ".pem", ".env", ".log", ".spec", ".zip",
    )

    def _safe_static_path(self, path: str):
        """只允许访问 src/ 与 templates/ 下的静态资源，防止泄露 config/account 等目录。"""
        if not path:
            path = "launcher/index.html"
        path = str(path).replace("\\", "/").lstrip("/")
        if any(part == ".." for part in path.split("/")):
            return None
        if path.lower().endswith(self.BLOCKED_EXTENSIONS):
            return None

        roots = []
        for root in (Resource.path.src, Resource.path.templates):
            if root:
                roots.append(os.path.realpath(root))

        candidates = [
            os.path.join(Resource.path.src, "launcher", path),
            os.path.join(Resource.path.src, path),
            os.path.join(Resource.path.templates, path),
        ]
        for candidate in candidates:
            real = os.path.realpath(candidate)
            if not any(real == root or real.startswith(root + os.sep) for root in roots):
                continue
            if os.path.isfile(real):
                return real
        return None

    def run_fastapi_server(self):
        """在单独的线程中运行FastAPI服务"""
        try:
            import uvicorn
            
            self.log(f"当前工作目录: {os.getcwd()}")
            self.init_fastapi()
            self.log(f"FastAPI应用: {self.fastapi_app}")
            
            # 在指定端口上运行服务（默认 8804）
            config = uvicorn.Config(
                app=self.fastapi_app,
                host=self.host,
                port=self.port,
                log_level="info",
                log_config=None,  # 禁用默认日志配置，避免formatter错误
                access_log=True
            )
            self.log(f"FastAPI配置: {config}")

            server = uvicorn.Server(config)
            self.log(f"FastAPI服务器: {server}")

            self.log(f"FastAPI服务已启动，监听: {self.host}:{self.port}")
            self.log(f"API文档地址: http://localhost:{self.port}/docs")
            self.log(f"WebSocket日志端点: ws://localhost:{self.port}/api/account_websocket")
            
            # 运行服务器
            server.run()
            
        except Exception as e:
            self.log(f"FastAPI服务运行出错: {str(e)}")
    
    def start(self):
        """启动FastAPI服务"""
        if not self.running:
            self.running = True
            self.server_thread = threading.Thread(target=self.run_fastapi_server, daemon=True)
            self.server_thread.start()
            return True
        return False
    
    def stop(self):
        """停止FastAPI服务"""
        if self.running:
            self.running = False
            # FastAPI服务器需要通过其他方式停止，这里仅设置标志
            return True
        return False