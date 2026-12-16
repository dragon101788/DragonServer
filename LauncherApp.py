"""DragonServer 启动器服务入口（无 PyQt 界面）

以纯 FastAPI 服务的形式运行在 8804 端口，界面由 launcher-ui 的 Electron 客户端
或浏览器访问 http://127.0.0.1:8804/ 提供。

用法:
    python LauncherApp.py                 # 服务 + 系统托盘
    python LauncherApp.py --no-tray       # 仅服务（由 Electron 拉起时使用）
    python LauncherApp.py --port 8804 --parent-pid <pid>
"""

import argparse
import ctypes
import json
import os
import socket
import sys
import threading
import time
import webbrowser

from src.launcher.Process import ProcessManager
from src.launcher.Server import LauncherServer
from src.supervisor.monitor import SupervisorMonitor
from src.monitoring.sampler import ResourceSampler
from src.supervisor.tasks import TaskScheduler
from src.redirect_stdout import redirect_stdout
import Resource

TRAY_NAME = "DragonServer 启动器"
_SINGLE_INSTANCE_HANDLE = None


def acquire_single_instance():
    """用 Windows 命名互斥量保证只有一个服务实例。

    Returns:
        bool: True 表示成功获得实例锁；False 表示已有实例在运行。
    """
    global _SINGLE_INSTANCE_HANDLE
    kernel32 = ctypes.windll.kernel32
    _SINGLE_INSTANCE_HANDLE = kernel32.CreateMutexW(None, False, "Local\\DragonServerLauncherMutex")
    if not _SINGLE_INSTANCE_HANDLE:
        return False
    ERROR_ALREADY_EXISTS = 183
    if kernel32.GetLastError() == ERROR_ALREADY_EXISTS:
        kernel32.CloseHandle(_SINGLE_INSTANCE_HANDLE)
        _SINGLE_INSTANCE_HANDLE = None
        return False
    return True


def is_port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.5)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def resolve_listen_host() -> str:
    """监听地址：config/ui_settings.json 优先，其次环境变量，默认仅本机。

    对外访问时可在 ui_settings.json 里配置 "launcher_host": "0.0.0.0"；
    默认值保持不变，避免无意中把监管服务暴露出去。
    """
    try:
        settings_path = os.path.join(
            Resource.get_executable_path(), "config", "ui_settings.json"
        )
        with open(settings_path, "r", encoding="utf-8") as handle:
            settings = json.load(handle)
        host = str(settings.get("launcher_host") or "").strip()
        if host:
            return host
    except (OSError, ValueError):
        pass
    return os.environ.get("LAUNCHER_HOST", "127.0.0.1")


class LauncherService:
    """启动器后台服务：进程管理 + HTTP API，可选系统托盘。"""

    def __init__(self, port: int = 8804, no_tray: bool = False, parent_pid: int = None):
        self.port = port
        self.no_tray = no_tray
        self.parent_pid = parent_pid
        self.tray_icon = None
        self._shutting_down = False

        self.process_manager = ProcessManager()
        # AI 运行时已迁到 8800；8804 只保留监管、代理与基础告警。
        self.agent_service = None
        self.supervisor_monitor = SupervisorMonitor(self.process_manager)
        # 通用计划任务（含 SSL 续期）由 8804 自己调度，不注册系统计划任务。
        self.task_scheduler = TaskScheduler()
        self.resource_sampler = ResourceSampler()
        self.server = LauncherServer(
            None,
            self.process_manager,
            port=self.port,
            host=resolve_listen_host(),
            shutdown_callback=self.shutdown,
            agent_service=self.agent_service,
            task_scheduler=self.task_scheduler,
        )

    def start(self):
        self.server.start()
        self.supervisor_monitor.start()
        self.task_scheduler.start()
        self.resource_sampler.start()
        print(
            f"启动器服务已启动: http://127.0.0.1:{self.port}/"
            f"（监听 {self.server.host}:{self.port}）"
        )
        print(f"API 文档: http://127.0.0.1:{self.port}/docs")

        # 启动设置为开机自启的受管程序
        count = self.process_manager.start_startup_programs()
        if count > 0:
            print(f"已自动启动 {count} 个开机自启程序")

        if self.parent_pid:
            threading.Thread(target=self._watch_parent, daemon=True).start()

        if self.no_tray:
            self._wait_forever()
        else:
            self._run_tray()

    def shutdown(self):
        """停止受管程序并退出服务。"""
        if self._shutting_down:
            return
        self._shutting_down = True
        print("正在关闭启动器服务...")

        try:
            self.task_scheduler.stop()
        except Exception:
            pass
        try:
            self.supervisor_monitor.stop()
        except Exception:
            pass
        try:
            self.resource_sampler.stop()
        except Exception:
            pass
        if self.agent_service is not None:
            try:
                self.agent_service.shutdown_sync()
            except Exception as e:
                print(f"关闭 Agent 服务时出错: {e}")
        try:
            self.process_manager.stop_all_running_programs()
        except Exception as e:
            print(f"停止受管程序时出错: {e}")
        try:
            self.process_manager.stop_process_monitor()
        except Exception:
            pass
        try:
            if self.tray_icon is not None:
                self.tray_icon.stop()
        except Exception:
            pass

        os._exit(0)

    def _watch_parent(self):
        """Electron 退出后（包括被强杀）自动结束服务。"""
        import psutil

        while not self._shutting_down:
            time.sleep(2)
            try:
                if not psutil.pid_exists(self.parent_pid):
                    print("父进程已退出，启动器服务随之关闭")
                    self.shutdown()
                    return
            except Exception:
                return

    def _wait_forever(self):
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            self.shutdown()

    def _run_tray(self):
        import pystray

        image = Resource.DragonImg(newsize=64, hue=170)
        menu = pystray.Menu(
            pystray.MenuItem("打开界面", lambda: webbrowser.open(f"http://127.0.0.1:{self.port}/"), default=True),
            pystray.MenuItem(f"端口: {self.port}", lambda: None),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("退出", lambda: threading.Thread(target=self.shutdown, daemon=True).start()),
        )
        self.tray_icon = pystray.Icon(TRAY_NAME, image, TRAY_NAME, menu)
        self.tray_icon.run()


def parse_args():
    parser = argparse.ArgumentParser(description="DragonServer 启动器服务")
    parser.add_argument("--port", type=int, default=8804, help="服务端口，默认 8804")
    parser.add_argument("--no-tray", action="store_true", help="不显示系统托盘图标")
    parser.add_argument("--parent-pid", type=int, default=None, help="父进程 PID，父进程退出时服务自动关闭")
    return parser.parse_args()


def main():
    args = parse_args()

    log_file_path = os.path.join(
        Resource.get_executable_path(),
        "log",
        f"launcher{time.strftime('%Y%m%d%H%M%S')}.log",
    )
    redirect_stdout.set_log_file(log_file_path)

    if not acquire_single_instance():
        print("DragonServer 启动器已在运行中，当前实例退出")
        sys.exit(0)

    if is_port_in_use(args.port):
        print(f"端口 {args.port} 已被占用，无法启动启动器服务")
        sys.exit(1)

    print(f"launcher service pid: {os.getpid()}")
    service = LauncherService(port=args.port, no_tray=args.no_tray, parent_pid=args.parent_pid)
    service.start()


if __name__ == "__main__":
    main()
