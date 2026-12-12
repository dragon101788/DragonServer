"""DragonServer AI 运行时入口（默认 8805）。

会话/工具/审批与 SQLite 状态只由本进程写入；8800/8900 通过同源反向代理访问，
8804 负责进程启停、健康检查与失败重启。

用法:
    python AgentApp.py --port 8805
"""

import argparse
import os
import time

import uvicorn

import Resource
from src.redirect_stdout import redirect_stdout


def parse_args():
    parser = argparse.ArgumentParser(description="DragonServer AI 运行时")
    parser.add_argument("--port", type=int, default=8805, help="监听端口，默认 8805")
    parser.add_argument("--host", type=str, default="127.0.0.1", help="监听地址，默认仅本机")
    return parser.parse_args()


def main():
    args = parse_args()

    log_file_path = os.path.join(
        Resource.get_executable_path(),
        "log",
        f"DragonAgent_{time.strftime('%Y%m%d%H%M%S')}.txt",
    )
    redirect_stdout.set_log_file(log_file_path)

    # 在日志重定向之后再导入，启动期的告警也写进日志文件。
    from src.agent.server import create_app

    app = create_app()
    uvicorn.run(app, host=args.host, port=args.port, log_level="error")


if __name__ == "__main__":
    main()
