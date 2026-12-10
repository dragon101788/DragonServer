"""进程管理模块

负责程序的启动、停止和状态监控功能。
"""

import os
import sys
import psutil
import ctypes
import time
import json
import subprocess
import threading
from src.config import PythonConfig
from typing import Dict, Any, Optional
import Resource



class ProcessManager:
    """进程管理器类，负责程序的启动、停止和状态监控，以及程序配置管理"""
    
    def __init__(self):
        """初始化进程管理器"""
        self.notify_chain = []
        self.process_status_cache = {}
        self.monitor_thread = None
        self.monitor_interval = 5  # 监控间隔（秒）
        self.running = False
        self.child_processes: Dict[str, subprocess.Popen] = {}
        self.programs = PythonConfig("config/launcher.py",default_config={})
        self.start_process_monitor()

    def register_notify(self, callback):
        """注册状态更新回调
        
        Args:
            callback: 状态更新回调函数，参数为(status: str, data: Dict[str, Any])
        """
        self.notify_chain.append(callback)
    
    def notify_status(self, **kwargs):
        """通知所有注册的回调函数状态更新
        
        Args:
            **kwargs: 包含状态相关数据的关键字参数
        """
        for callback in self.notify_chain:
            callback(**kwargs)
    

    def log(self, message: str):
        print(message)
        
    def start_process_monitor(self):
        """启动进程监控后台线程"""
        # 如果线程已存在且正在运行，先停止
        if self.monitor_thread and self.monitor_thread.is_alive():
            self.running = False
            self.monitor_thread.join(timeout=2)
            
        # 设置运行标志并创建新线程
        self.running = True
        self.monitor_thread = threading.Thread(target=self.check_process_status)
        self.monitor_thread.daemon = True  # 设置为守护线程，主线程结束时自动终止
        self.monitor_thread.start()
        self.log("进程监控后台线程已启动")
        
    def check_process_status(self):
        """进程监控循环，持续运行在后台线程中"""
        while self.running:
            try:
                for name in list(self.programs.keys()):
                    is_running = self.is_program_running(name)
                    
                    # 获取之前的状态
                    previous_status = self.process_status_cache.get(name, None)
                    
                    # 如果状态发生变化，发送通知
                    if previous_status is True and is_running is False:
                        self.log(f"检测到进程已结束: {name}")
                        self.notify_status(status="stopped", name=name)
                    elif previous_status is False and is_running is True:
                        self.log(f"检测到进程已启动: {name}")
                        self.notify_status(status="running", name=name)
                    
                    # 更新状态缓存
                    self.process_status_cache[name] = is_running
            except Exception as e:
                self.log(f"进程监控循环出错: {str(e)}")
            
            time.sleep(self.monitor_interval)

        
        self.log("进程监控后台线程已停止")
        
        
                
    def stop_process_monitor(self):
        """停止进程监控线程"""
        self.running = False
        if self.monitor_thread and self.monitor_thread.is_alive():
            self.monitor_thread.join(timeout=2)
    @staticmethod
    def is_python_script(path: str) -> bool:
        """判断配置项指向的是否为 Python 脚本"""
        return str(path).lower().endswith(".py")

    @staticmethod
    def resolve_path(path: str) -> str:
        """相对路径按启动器所在目录解析，避免在配置里写死盘符。"""
        if not path:
            return path
        if os.path.isabs(path):
            return os.path.normpath(path)
        return os.path.normpath(os.path.join(Resource.get_executable_path(), path))

    def get_python_executable(self) -> str:
        """获取运行 Python 脚本用的解释器，优先项目 .venv。"""
        base = Resource.get_executable_path()
        candidates = [
            os.environ.get("LAUNCHER_PROGRAM_PYTHON"),
            os.path.join(base, ".venv", "Scripts", "python.exe"),
            os.path.join(base, "venv", "Scripts", "python.exe"),
        ]
        for candidate in candidates:
            if candidate and os.path.exists(candidate):
                return candidate
        return sys.executable

    def is_program_running(self, name) -> bool:
        """检查程序是否正在运行

        Args:
            name: 程序名称（配置字典的键），也兼容传入程序配置字典

        Returns:
            bool: 程序是否在运行
        """
        if isinstance(name, dict):
            name = name.get("name")
        if name not in self.programs:
            return False
        return self.find_process_by_name(name) is not None

    def start_process_by_name(self, name: str) -> bool:
        """启动指定的程序

        - path 以 .py 结尾时，用项目 .venv 的 python 执行该脚本
        - 其它情况仍按原来的 ShellExecuteW 方式启动

        Args:
            name: 程序名称

        Returns:
            bool: 启动是否成功
        """
        try:
            path = self.resolve_path(self.programs[name]['path'])

            # 检查程序文件是否存在
            if not os.path.exists(path):
                self.log(f"程序文件不存在: {path}")
                return False

            # 检查程序是否已经在运行
            if self.is_program_running(name):
                self.log(f"程序 '{name}' 已经在运行")
                return False

            cwd = self.programs[name].get('cwd', None)
            if cwd:
                cwd = self.resolve_path(cwd)
            args = self.programs[name].get('args', '')

            if self.is_python_script(path):
                return self._start_python_script(name, path, args, cwd)

            self.log(f"启动程序: {path}")

            # 使用ShellExecuteW启动程序
            SW_SHOW = 5
            result = ctypes.windll.shell32.ShellExecuteW(
                None,          # 父窗口句柄
                "open",        # 操作类型
                path,          # 程序路径
                args,          # 命令行参数
                cwd if cwd else None,  # 工作目录
                SW_SHOW        # 显示方式
            )

            # 检查结果
            if result <= 32:
                self.log(f"ShellExecute失败，错误代码: {result}")
                return False

            self.log(f"程序 '{name}' 已启动")
            self.notify_status(status="running", name=name)
            return True
        except Exception as e:
            self.log(f"启动程序 '{name}' 失败: {str(e)}")
            return False

    def _start_python_script(self, name: str, script: str, args: str, cwd: str) -> bool:
        """用 venv 里的 python 启动 .py 程序"""
        python = self.get_python_executable()
        work_dir = cwd or os.path.dirname(os.path.abspath(script))
        self.log(f"启动Python脚本: {python} {script} {args}")

        try:
            cmd = [python, "-u", script] + args.split()
            creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
            self.child_processes[name] = subprocess.Popen(
                cmd,
                cwd=work_dir,
                creationflags=creationflags,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except Exception as e:
            self.log(f"启动Python脚本 '{name}' 失败: {str(e)}")
            return False

        self.log(f"程序 '{name}' 已启动")
        self.notify_status(status="running", name=name)
        return True

    def find_process_by_name(self, name):
        if name not in self.programs:
            return None
        path = self.resolve_path(self.programs[name]['path'])
        args = self.programs[name].get('args', '')

        if self.is_python_script(path):
            return self._find_python_process(path, args)

        path_norm = os.path.normcase(os.path.normpath(path))
        arg_tokens = args.split()
        for proc in psutil.process_iter(['name', 'exe', 'cmdline']):
            try:
                proc_info = proc.info
                exe = proc_info['exe']
                if not exe or os.path.normcase(os.path.normpath(exe)) != path_norm:
                    continue
                proc_cmdline = proc_info['cmdline'] or []
                if all(token in proc_cmdline for token in arg_tokens):
                    return proc
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue

        return None

    def _find_python_process(self, script_path: str, args: str):
        """按 'python 脚本路径 参数' 匹配正在运行的 Python 进程"""
        script_abs = os.path.normcase(os.path.abspath(script_path))
        arg_tokens = args.split()

        for proc in psutil.process_iter(['name', 'exe', 'cmdline']):
            try:
                proc_cmdline = proc.info['cmdline'] or []
                if len(proc_cmdline) < 2:
                    continue
                if 'python' not in os.path.basename(proc_cmdline[0]).lower():
                    continue

                script_matched = False
                for arg in proc_cmdline[1:]:
                    if arg.startswith('-'):
                        continue
                    if os.path.normcase(os.path.abspath(arg)) == script_abs:
                        script_matched = True
                        break
                if not script_matched:
                    continue
                if all(token in proc_cmdline for token in arg_tokens):
                    return proc
            except (psutil.NoSuchProcess, psutil.AccessDenied, ValueError, OSError):
                continue

        return None
    def stop_process_by_name(self, name: str, retry: int = 1) -> bool:
        """通过进程名终止程序
        
        Args:
            name: 程序名称（作为字典键）
            retry: 重试次数
            
        Returns:
            bool: 是否成功终止进程
        """
        try:
            self.child_processes.pop(name, None)
            proc = self.find_process_by_name(name)
            if proc is None:
                self.log(f"未找到进程: {name}")
                self.notify_status(status="stopped", name=name)
                return True

            # conda 的 venv python 会再拉起一个真实解释器子进程，
            # 所以这里连同子进程一起结束，避免只杀掉外壳。
            try:
                procs = [proc] + proc.children(recursive=True)
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                procs = [proc]

            self.log(f"终止进程: {', '.join(str(p.pid) for p in procs)}")
            for p in procs:
                try:
                    p.terminate()
                except (psutil.NoSuchProcess, psutil.AccessDenied):
                    pass

            _, alive = psutil.wait_procs(procs, timeout=3)
            if alive:
                self.log(f"{len(alive)} 个进程超时未退出，尝试强制终止")
                for p in alive:
                    try:
                        p.kill()
                    except (psutil.NoSuchProcess, psutil.AccessDenied):
                        pass
                _, alive = psutil.wait_procs(alive, timeout=2)
                if alive:
                    self.log(f"无法终止进程: {name}")
                    self.notify_status(status="stopped", name=name)
                    return False

            self.log(f"已终止程序: {name}")
            self.notify_status(status="stopped", name=name)
            return True

        except Exception as e:
            self.log(f"终止程序 '{name}' 时出错: {str(e)}")
            # 如果发生其他异常且还有重试次数，也进行重试
            if retry > 0:
                self.log(f"发生异常，尝试再次终止进程: {name}")
                time.sleep(0.5)
                return self.stop_process_by_name(name, retry - 1)

            self.notify_status(status="stopped", name=name)
            return False
        
    
    def start_all_programs(self) -> int:
        """启动所有程序
        
        Args:
            programs: 程序字典（内部使用）
            
        Returns:
            int: 成功启动的程序数量
        """
        success_count = 0
        for name, program in self.programs.items():
            if not self.is_program_running(name):
                if self.start_process_by_name(name):
                    success_count += 1
                    # 添加短暂延迟，避免同时启动太多进程
                    time.sleep(0.5)
        return success_count
    
    def stop_all_running_programs(self) -> int:
        """停止所有正在运行的程序
        
        Args:
            programs: 程序字典（内部使用）
            
        Returns:
            int: 成功停止的程序数量
        """
        success_count = 0
        for name, program in self.programs.items():
            if self.is_program_running(name):
                if self.stop_process_by_name(name):
                    success_count += 1
                    # 添加短暂延迟，避免同时停止太多进程
                    time.sleep(0.3)
        return success_count
    
    def start_startup_programs(self) -> int:
        """启动所有设置为开机启动的程序
        
        Args:
            programs: 程序字典（内部使用）
            
        Returns:
            int: 成功启动的程序数量
        """
        # 从字典值中筛选开机启动程序
        startup_programs = [p for p in self.programs.values() if p.get('startup_with_windows', False)]
        success_count = 0
        for program in startup_programs:
            name = program.get('name', '未命名')
            if not self.is_program_running(name):
                if self.start_process_by_name(name):
                    success_count += 1
                    # 添加短暂延迟，避免同时启动太多进程
                    time.sleep(0.5)
        return success_count
    
    def get_program_status(self) -> list:
        """获取所有程序的运行状态
        
        Args:
            programs: 程序字典（内部使用）
            
        Returns:
            list: 包含每个程序状态的字典列表
        """
            
        status_list = []
        for program in self.programs.values():
            status_list.append({
                "name": program.get('name', '未命名'),
                "running": self.is_program_running(program),
                "path": program.get('path', ''),
                "startup": program.get('startup_with_windows', False),
            })
        return status_list
        
   
    
    def add_program(self, program: Dict[str, Any]):
        """添加新程序
        
        Args:
            program: 程序信息字典
        """
        program_name = program.get('name', f'未命名程序_{len(self.programs)}')
        self.programs[program_name] = program
        self.notify_status(status="added", name=program_name)
    
    def remove_program(self, program_name: str):
        """删除程序
        
        Args:
            program_name: 程序名称（字典键）
        """
        try:
           # 停止可能正在运行的程序
            if self.is_program_running(program_name):
                self.stop_process_by_name(program_name)
            
            del self.programs[program_name]
            self.notify_status(status="removed", name=program_name)
        except Exception as e:
            self.log(f"删除程序时出错: {str(e)}")
        
    
    def update_program(self, program_name: str, updates: Dict[str, Any]):
        """更新程序信息
        
        Args:
            program_name: 程序名称（字典键）
            updates: 要更新的字段字典
        """
        if program_name in self.programs:
            # 如果更新内容中包含新的名称，需要重新构建字典条目
            if 'name' in updates and updates['name'] != program_name:
                new_name = updates['name']
                # 创建程序副本并更新
                program_copy = self.programs[program_name].copy()
                program_copy.update(updates)
                # 删除旧条目并添加新条目
                del self.programs[program_name]
                self.programs[new_name] = program_copy
            else:
                # 直接更新现有条目
                self.programs[program_name].update(updates)
            self.notify_status(status="updated", name=program_name)