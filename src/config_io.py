"""Python 配置文件（config = {...}）的精确读写工具。

只替换发生变化的字典值节点，保留文件其他内容、注释与格式；写入前编译校验，
使用临时文件 + os.replace 原子替换，并清理对应的 .pyc 缓存。
"""

from __future__ import annotations

import ast
import copy
import glob
import importlib
import os
import shutil
import tempfile

_MISSING = object()


class ConfigIOError(RuntimeError):
    """带 HTTP 语义的配置错误：客户端输入问题 400，文件问题 500。"""

    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code


def _read_text(path: str) -> str:
    try:
        with open(path, "r", encoding="utf-8", newline="") as handle:
            return handle.read()
    except OSError as exc:
        raise ConfigIOError(f"读取配置文件失败：{exc}", status_code=500)


def _find_config_assign(tree: ast.Module):
    for node in tree.body:
        if not isinstance(node, ast.Assign):
            continue
        for target in node.targets:
            if isinstance(target, ast.Name) and target.id == "config":
                if not isinstance(node.value, ast.Dict):
                    raise ConfigIOError("config 必须是字典字面量", status_code=500)
                return node.value
    raise ConfigIOError("配置文件中找不到 config 字典", status_code=500)


def _parse_config_node(text: str, path: str):
    try:
        tree = ast.parse(text)
    except SyntaxError as exc:
        raise ConfigIOError(f"配置文件语法错误：{exc}", status_code=500)
    return _find_config_assign(tree)


def load_config_dict(path: str) -> dict:
    """读取 config 字典；失败抛 ConfigIOError。"""
    text = _read_text(path)
    node = _parse_config_node(text, path)
    try:
        value = ast.literal_eval(node)
    except (ValueError, SyntaxError) as exc:
        raise ConfigIOError(f"config 必须是可解析的字面量：{exc}", status_code=500)
    if not isinstance(value, dict):
        raise ConfigIOError("config 必须是字典", status_code=500)
    return value


def _find_key_node(dict_node: ast.Dict, key: str):
    for key_node, value_node in zip(dict_node.keys, dict_node.values):
        if isinstance(key_node, ast.Constant) and key_node.value == key:
            return value_node
    return _MISSING


def _abs_pos(lines: list[str], lineno: int, col_bytes: int) -> int:
    prefix = sum(len(line) for line in lines[: lineno - 1])
    line = lines[lineno - 1] if lineno - 1 < len(lines) else ""
    raw = line.encode("utf-8")
    # ast 的 col_offset 是 UTF-8 字节偏移，需要转成字符偏移。
    prefix_bytes = raw[:col_bytes]
    char_col = len(prefix_bytes.decode("utf-8", errors="ignore"))
    return prefix + char_col


def _node_span(lines: list[str], node) -> tuple[int, int]:
    start = _abs_pos(lines, node.lineno, node.col_offset)
    end = _abs_pos(lines, node.end_lineno, node.end_col_offset)
    return start, end


def _collect_replacements(lines: list[str], dict_node: ast.Dict,
                          updates: dict, prefix: str = "") -> list[tuple[int, int, str]]:
    replacements = []
    for key, value in (updates or {}).items():
        field = f"{prefix}.{key}" if prefix else str(key)
        node = _find_key_node(dict_node, str(key))
        if node is _MISSING:
            raise ConfigIOError(f"配置文件里找不到字段: {field}", status_code=500)
        if isinstance(value, dict):
            if not isinstance(node, ast.Dict):
                raise ConfigIOError(f"配置字段 {field} 不是字典", status_code=500)
            replacements.extend(
                _collect_replacements(lines, node, value, field)
            )
        else:
            start, end = _node_span(lines, node)
            replacements.append((start, end, repr(value)))
    return replacements


def _invalidate_pyc(path: str) -> None:
    directory = os.path.dirname(os.path.abspath(path))
    stem = os.path.splitext(os.path.basename(path))[0]
    cache_dir = os.path.join(directory, "__pycache__")
    patterns = [
        os.path.join(cache_dir, f"{stem}.*.pyc"),
        os.path.join(directory, f"{stem}.pyc"),
    ]
    try:
        for pattern in patterns:
            for name in glob.glob(pattern):
                try:
                    os.remove(name)
                except OSError:
                    pass
    except OSError:
        pass
    importlib.invalidate_caches()


def update_config_dict(path: str, updates: dict) -> bool:
    """按嵌套字典更新 config 中的字段，返回是否有实际改动。

    updates 的值可以是任意可 repr 的 Python 值；嵌套 dict 表示逐层更新子字段。
    找不到字段时抛 ConfigIOError(500)，不会创建新键。
    """
    if not os.path.exists(path):
        raise ConfigIOError("配置文件不存在", status_code=500)
    text = _read_text(path)
    config_node = _parse_config_node(text, path)
    try:
        old_value = ast.literal_eval(config_node)
    except (ValueError, SyntaxError) as exc:
        raise ConfigIOError(f"config 必须是可解析的字面量：{exc}", status_code=500)
    if not isinstance(old_value, dict):
        raise ConfigIOError("config 必须是字典", status_code=500)

    # 先确认应用更新后确实有变化，避免无谓写盘/刷新 mtime。
    merged = copy.deepcopy(old_value)

    def _apply(target: dict, patch: dict, prefix: str = ""):
        for key, value in (patch or {}).items():
            field = f"{prefix}.{key}" if prefix else str(key)
            if key not in target:
                raise ConfigIOError(f"配置文件里找不到字段: {field}", status_code=500)
            if isinstance(value, dict):
                if not isinstance(target[key], dict):
                    raise ConfigIOError(f"配置字段 {field} 不是字典", status_code=500)
                _apply(target[key], value, field)
            else:
                target[key] = value

    _apply(merged, updates or {})
    if merged == old_value:
        return False

    lines = text.splitlines(keepends=True)
    replacements = _collect_replacements(lines, config_node, updates or {})
    if not replacements:
        return False
    # 按位置从后往前替换，避免偏移失效。
    new_text = text
    for start, end, literal in sorted(replacements, key=lambda item: item[0], reverse=True):
        new_text = new_text[:start] + literal + new_text[end:]
    try:
        compile(new_text, path, "exec")
    except SyntaxError as exc:
        raise ConfigIOError(f"更新后的配置语法错误：{exc}", status_code=500)

    directory = os.path.dirname(os.path.abspath(path))
    fd, tmp_path = tempfile.mkstemp(prefix=".dragon-cfg-", suffix=".tmp", dir=directory)
    os.close(fd)
    try:
        with open(tmp_path, "w", encoding="utf-8", newline="") as handle:
            handle.write(new_text)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            shutil.copymode(path, tmp_path)
        except OSError:
            pass
        os.replace(tmp_path, path)
    except OSError as exc:
        raise ConfigIOError(f"写入配置文件失败：{exc}", status_code=500)
    finally:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass

    _invalidate_pyc(path)
    return True
