"""独立 AI 运行时（8805）的 FastAPI 应用。

只挂载 /api/agent/*、/api/services/*、/api/workspace/* 与 /api/agent_ws；
8800/8900 作为同源入口反向代理到这里，8804 负责进程监管。

会话、审批、附件与 SQLite 状态只由本进程写入，因此必须保证全局只有一个实例。
"""

from contextlib import asynccontextmanager

from fastapi import FastAPI

from src.supervisor.facade import SupervisorProcessFacade

from .api import create_agent_router
from .manager import AgentService


@asynccontextmanager
async def _lifespan(app: FastAPI):
    service: AgentService = app.state.agent_service
    await service.start()
    try:
        yield
    finally:
        await service.shutdown()


def create_app() -> FastAPI:
    # router 需要引用 service，因此在挂载路由前创建；真正启动放到 lifespan。
    service = AgentService(SupervisorProcessFacade(), enable_task_manager=False)
    app = FastAPI(title="DragonServer AI Runtime", lifespan=_lifespan)
    app.state.agent_service = service
    app.include_router(create_agent_router(service))
    return app
