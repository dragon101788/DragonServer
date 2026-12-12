"""DragonServer AI Agent 模块。

保持包初始化轻量：不要在 __init__ 里 import AgentService，
否则 8804 仅导入 notify/events 时也会把 Claude SDK 拉进来。
调用方请显式 from src.agent.manager import AgentService。
"""

__all__ = []
__version__ = "0.1.0"
