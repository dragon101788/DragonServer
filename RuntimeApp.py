"""DragonServer 用户轻服务运行时入口（默认 8806）。

用户 JS 在由本进程管理的沙箱子进程里执行，本进程只监听本机；
8800/8900 通过内部 token 把用户子域的 /api/* 请求转发到这里。

用法:
    python RuntimeApp.py --port 8806
"""

import argparse
import os
import time

import uvicorn

import Resource
from src.redirect_stdout import redirect_stdout


def parse_args():
    parser = argparse.ArgumentParser(description="DragonServer 用户轻服务运行时")
    parser.add_argument("--port", type=int, default=8806, help="监听端口，默认 8806")
    parser.add_argument("--host", type=str, default="127.0.0.1", help="监听地址，默认仅本机")
    return parser.parse_args()


def main():
    args = parse_args()

    log_file_path = os.path.join(
        Resource.get_executable_path(),
        "log",
        f"UserRuntime_{time.strftime('%Y%m%d%H%M%S')}.txt",
    )
    redirect_stdout.set_log_file(log_file_path)

    from src.user_runtime.app import create_app

    app = create_app()
    uvicorn.run(app, host=args.host, port=args.port, log_level="error")


if __name__ == "__main__":
    main()
