"""启动器 UI 设置与开机自启（Windows 注册表）。"""

import json
import os
import sys

import Resource

SETTINGS_PATH = os.path.join(Resource.get_executable_path(), "config", "ui_settings.json")
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_VALUE = "electron.app.DragonServerLauncher"
LEGACY_RUN_VALUE = "com.dragon.dragonserver.launcher"

DEFAULT_UI_SETTINGS = {"close_action": "tray"}


def read_ui_settings():
    data = {}
    try:
        with open(SETTINGS_PATH, "r", encoding="utf-8") as f:
            loaded = json.load(f)
        if isinstance(loaded, dict):
            data = loaded
    except (OSError, ValueError):
        data = {}
    result = dict(DEFAULT_UI_SETTINGS)
    if data.get("close_action") in ("tray", "quit"):
        result["close_action"] = data["close_action"]
    return result


def write_ui_settings(updates):
    data = read_ui_settings()
    if updates.get("close_action") in ("tray", "quit"):
        data["close_action"] = updates["close_action"]
    try:
        os.makedirs(os.path.dirname(SETTINGS_PATH), exist_ok=True)
        with open(SETTINGS_PATH, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
    except OSError:
        pass
    return data


def launcher_exe_path():
    """启动器 exe 路径：优先项目根目录，其次父进程（Electron）的可执行文件。"""
    candidate = os.path.join(Resource.get_executable_path(), "launcher.exe")
    if os.path.exists(candidate):
        return candidate
    try:
        import psutil
        exe = psutil.Process(os.getppid()).exe()
        if exe and os.path.basename(exe).lower() == "launcher.exe":
            return exe
    except Exception:
        pass
    return candidate


def get_autostart():
    if sys.platform != "win32":
        return False
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as key:
            value, _ = winreg.QueryValueEx(key, RUN_VALUE)
            return bool(value)
    except OSError:
        return False


def set_autostart(enabled):
    if sys.platform != "win32":
        return False
    import winreg
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as key:
        if enabled:
            exe = launcher_exe_path()
            winreg.SetValueEx(key, RUN_VALUE, 0, winreg.REG_SZ, f'"{exe}" --hidden')
        else:
            for name in (RUN_VALUE, LEGACY_RUN_VALUE):
                try:
                    winreg.DeleteValue(key, name)
                except FileNotFoundError:
                    pass
    return True
