"""DragonServer 启动器模块

该模块提供程序启动、管理和监控功能，包含进程管理和 FastAPI 服务。
界面由 launcher-ui（Electron）或浏览器提供。
"""

from .Process import ProcessManager
from .Server import LauncherServer

__all__ = ['ProcessManager', 'LauncherServer']
__version__ = '2.0.0'
