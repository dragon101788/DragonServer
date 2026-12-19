#!/usr/bin/env python
"""BOSS 直聘每日自动化：刷新简历 + 自动回复 Boss 消息。

用法：
  python scripts/boss_zhipin.py --login      # 手动扫码登录（打开浏览器，扫码后自动关闭）
  python scripts/boss_zhipin.py --login --qr-out 路径.png   # 同时把二维码截图保存到指定文件（会随刷新更新）
  python scripts/boss_zhipin.py --refresh    # 刷新简历（每天 08:30 计划任务调用）
  python scripts/boss_zhipin.py --reply      # 检查 Boss 新回复并自动回复（每 10 分钟计划任务调用）
  python scripts/boss_zhipin.py --dry-run    # 只检查不真正发送回复/不点刷新（调试用）
  python scripts/boss_zhipin.py --debug      # 额外保存页面截图/HTML 到 log/boss/debug/

浏览器驱动说明：
  BOSS 直聘会检测 Playwright 的启动参数并把页面跳成 about:blank，
  所以这里用普通方式启动本机 Chrome（独立配置目录），通过 DevTools 协议（CDP）驱动。

文件：
  data/boss/config.json   配置（回复风格、URL、是否用 8805 AI 等）
  data/boss/resume.md     我的简历内容（AI 自动回复时参考，请填写真实内容）
  data/boss/state.json    已处理消息指纹（避免重复回复）
  data/boss/chrome-profile/ 专用 Chrome 配置目录（保存 BOSS 登录状态）
  log/boss/boss.log       运行日志
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import os
import random
import re
import subprocess
import sys
import time
import traceback
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

DATA_DIR = os.path.join(ROOT, "data", "boss")
CONFIG_PATH = os.path.join(DATA_DIR, "config.json")
RESUME_PATH = os.path.join(DATA_DIR, "resume.md")
RESUME_EMBEDDED_PATH = os.path.join(DATA_DIR, "resume_embedded.md")
STATE_PATH = os.path.join(DATA_DIR, "state.json")
COOKIES_PATH = os.path.join(DATA_DIR, "cookies.json")
JOURNAL_PATH = os.path.join(DATA_DIR, "journal.jsonl")
LOCK_PATH = os.path.join(DATA_DIR, ".boss.lock")
LOG_PATH = os.path.join(ROOT, "log", "boss", "boss.log")
DEBUG_DIR = os.path.join(ROOT, "log", "boss", "debug")

LOCK_STALE_SEC = 1800
LOGIN_ALERT_INTERVAL_SEC = 6 * 3600
ERROR_ALERT_INTERVAL_SEC = 6 * 3600

DEFAULT_CONFIG = {
    "profile_dir": "data/boss/chrome-profile",
    "resume_file": "data/boss/resume.md",
    "resume_embedded_file": "data/boss/resume_embedded.md",
    "chat_url": "https://www.zhipin.com/web/geek/chat",
    "login_url": "https://www.zhipin.com/web/user/",
    "refresh_url": "https://www.zhipin.com/web/geek/recommend",
    "reply_backlog": False,
    "resume_map": {
        "medical": "医疗设备研发负责人",
        "embedded": "嵌入式软件工程师",
    },
    "default_resume": "medical",
    "wechat_prompt": True,
    "job_city": "101210100",
    "job_search_keywords": ["嵌入式软件工程师", "驱动开发工程师", "图像算法", "FPGA", "硬件工程师", "技术负责人", "研发经理", "海外", "出海", "驻外"],
    "job_searches": [
        {
            "keyword": "嵌入式软件工程师",
            "city": "101210100"
        },
        {
            "keyword": "海外",
            "city": "100010000"
        },
        {
            "keyword": "驱动开发工程师",
            "city": "101210100"
        },
        {
            "keyword": "出海",
            "city": "100010000"
        },
        {
            "keyword": "图像算法",
            "city": "101210100"
        },
        {
            "keyword": "驻外",
            "city": "100010000"
        },
        {
            "keyword": "FPGA",
            "city": "101210100"
        },
        {
            "keyword": "技术负责人",
            "city": "101210100"
        },
        {
            "keyword": "硬件工程师",
            "city": "101210100"
        },
        {
            "keyword": "研发经理",
            "city": "101210100"
        }
    ],
    "expected_salary_k": 26,
    "expected_city": "杭州",
    "job_max_per_day": 10,
    "job_max_evaluate_per_run": 30,
    "job_min_score": 60,
    "job_apply_delay_min_sec": 8,
    "job_apply_delay_max_sec": 18,
    "report_email": True,
    "report_inbox": True,
    "resume_urls": [
        "https://www.zhipin.com/web/geek/resume",
        "https://www.zhipin.com/web/user/",
    ],
    "login_timeout_sec": 600,
    "max_replies_per_run": 8,
    "after_send_wait_ms": 1800,
    "use_ai": True,
    "ai_username": "dragon",
    "ai_agent_port": 8805,
    "ai_timeout_sec": 150,
    # 通用消息中心：AI 拿不准的问题推送到手机消息页，用户回答后再发送
    "inbox_enabled": True,
    "inbox_thread_id": "boss-assistant",
    "inbox_thread_title": "BOSS 直聘助手",
    "persona": (
        "用第一人称，像真人在手机上打字，口语化、自然、简短（一般 15~60 字），不要用书面语和 AI 腔"
        "（避免“您好！感谢您的关注”“希望有机会与您共事”这类模板句，可以用“您好”“好的”“嗯嗯”等自然说法）。"
        "内容必须与简历一致，不要编造简历里没有的经历、学历、薪资或到岗时间；"
        "简历里没写的敏感信息（具体薪资期望、到岗时间等）用“这个可以再聊”“方便的话可以约个时间细聊”等自然带过。"
        "不要提到你是 AI、助手或“根据简历”之类的措辞。"
    ),
    "fallback_reply": "您好，刚看到消息～您说的这个我挺感兴趣的，方便的话可以再详细聊聊吗？",
    "notify_email": True,
    "notify_on_reply": True,
    "notify_on_refresh": True,
    "notify_on_error": True,
    "reply_delay_min_sec": 1.2,
    "reply_delay_max_sec": 3.5,
    "debug": False,
}

RESUME_TEMPLATE = """# 我的简历（请把这里换成你的真实简历内容，BOSS 自动回复时会参考它）

- 姓名：
- 求职意向：
- 工作年限：
- 期望城市：
- 期望薪资：
- 到岗时间：
- 教育经历：
- 工作经历：
- 项目经历：
- 技能标签：
- 其他补充：
"""

RESUME_EMBEDDED_TEMPLATE = """# 嵌入式软件工程师简历摘要

- 姓名：胡鑫培，38 岁，10 年以上经验，本科（北京航空航天大学 计算机软件 2004-2008），在职-月内到岗
- 求职意向：嵌入式软件工程师 / 驱动开发工程师 / 图像算法，杭州，26-35K
- 核心技能：Linux 驱动与系统移植（iMX6/Zynq/海思）、FPGA（Xilinx Zynq、Altera Cyclone）、嵌入式 C/C++、Python、USB 协议与驱动（USB gadget/68013/STM32）、单片机、图像采集与 ISP、机器视觉/视频目标检测/语义分割/动作识别
- 硬件能力：高速电路、DDR、LVDS、8~14 层 PCB（Altium Designer/PADS/OrCAD）、电源管理
- 工作经历：浙江医高医疗科技 软件项目经理（2017.07-至今，医疗内窥镜研发、手术 AI 算法、FPGA 图像系统、iMX6 软件架构）；杭州华澜微 硬件/固件工程师（2015.12-2017.07，USB3.0/SATA bridge、固件）；英特尔亚太 驱动开发（2014.08-2015.12，PMIC 电源管理驱动）；杭州利尔达 FAE（2012.12-2014.08，Nuvoton N32926 LCD/2D/声卡驱动、HUI 轻量 UI 框架创始人之一）；深圳布谷鸟 驱动开发（2009.10-2012.11，WinCE/Android 驱动，北斗卫星电话、车载终端）
- 个人优势：软硬件全栈，英语可工作交流，能独立负责项目
"""


class NotLoggedIn(RuntimeError):
    pass


class CDPError(RuntimeError):
    pass


# ---------------------------------------------------------------- logging / files

def _now() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


def _log(message: str) -> None:
    line = f"{_now()} {message}"
    try:
        os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
        with open(LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(line + "\n")
    except OSError:
        pass
    try:
        print(line, flush=True)
    except Exception:
        pass


def _load_json(path: str, default):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        if isinstance(default, dict) and isinstance(data, dict):
            merged = dict(default)
            merged.update(data)
            return merged
        return data
    except FileNotFoundError:
        return default
    except Exception as exc:
        _log(f"[warn] 读取 {path} 失败，使用默认值: {exc}")
        return default


def _save_json(path: str, data) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def load_config() -> dict:
    os.makedirs(DATA_DIR, exist_ok=True)
    created = not os.path.exists(CONFIG_PATH)
    if created:
        _save_json(CONFIG_PATH, DEFAULT_CONFIG)
    raw = _load_json(CONFIG_PATH, dict(DEFAULT_CONFIG))
    cfg = dict(DEFAULT_CONFIG)
    cfg.update(raw or {})
    if created:
        _log(f"[init] 已生成默认配置 {CONFIG_PATH}")
    if not os.path.exists(RESUME_PATH):
        with open(RESUME_PATH, "w", encoding="utf-8") as handle:
            handle.write(RESUME_TEMPLATE)
        _log(f"[init] 已生成简历模板 {RESUME_PATH}，请填写真实简历内容")
    if not os.path.exists(RESUME_EMBEDDED_PATH):
        with open(RESUME_EMBEDDED_PATH, "w", encoding="utf-8") as handle:
            handle.write(RESUME_EMBEDDED_TEMPLATE)
        _log(f"[init] 已生成嵌入式简历摘要 {RESUME_EMBEDDED_PATH}")
    return cfg


def load_resume_embedded(cfg: dict) -> str:
    path = cfg.get("resume_embedded_file") or "data/boss/resume_embedded.md"
    if not os.path.isabs(path):
        path = os.path.join(ROOT, path)
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return handle.read().strip()
    except OSError:
        return ""


def journal(event: str, **fields) -> None:
    """记录每日工作日志，供 22:00 汇总邮件使用。"""
    now = time.time()
    record = {
        "ts": int(now),
        "date": time.strftime("%Y-%m-%d", time.localtime(now)),
        "time": time.strftime("%H:%M:%S", time.localtime(now)),
        "event": event,
    }
    record.update(fields)
    try:
        os.makedirs(DATA_DIR, exist_ok=True)
        with open(JOURNAL_PATH, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")
    except Exception as exc:
        _log(f"[warn] 写入 journal 失败: {exc}")


def load_resume(cfg: dict) -> str:
    path = cfg.get("resume_file") or "data/boss/resume.md"
    if not os.path.isabs(path):
        path = os.path.join(ROOT, path)
    try:
        with open(path, "r", encoding="utf-8") as handle:
            text = handle.read().strip()
    except OSError:
        return ""
    if "请把这里换成你的真实简历内容" in text:
        _log("[warn] data/boss/resume.md 还是模板，AI 回复将缺乏简历信息，建议尽快填写")
    return text


def load_state() -> dict:
    state = _load_json(STATE_PATH, {})
    if not isinstance(state, dict):
        state = {}
    state.setdefault("conversations", {})
    if not isinstance(state["conversations"], dict):
        state["conversations"] = {}
    return state


def save_state(state: dict) -> None:
    try:
        _save_json(STATE_PATH, state)
    except OSError as exc:
        _log(f"[warn] 保存状态失败: {exc}")


def _resolve(path: str) -> str:
    return path if os.path.isabs(path) else os.path.join(ROOT, path)


def _profile_dir(cfg: dict) -> str:
    return _resolve(cfg.get("profile_dir") or "data/boss/chrome-profile")


class FileLock:
    def __init__(self, path: str, stale_sec: int = LOCK_STALE_SEC):
        self.path = path
        self.stale_sec = stale_sec
        self.acquired = False

    def acquire(self) -> bool:
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        try:
            if os.path.exists(self.path):
                age = time.time() - os.path.getmtime(self.path)
                if age > self.stale_sec:
                    os.remove(self.path)
            fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, str(os.getpid()).encode())
            os.close(fd)
            self.acquired = True
        except FileExistsError:
            self.acquired = False
        except OSError:
            self.acquired = False
        return self.acquired

    def release(self) -> None:
        if self.acquired:
            try:
                os.remove(self.path)
            except OSError:
                pass
            self.acquired = False


# ---------------------------------------------------------------- mail

def send_mail(cfg: dict, subject: str, body: str) -> None:
    if not cfg.get("notify_email"):
        return
    script = os.path.join(ROOT, "scripts", "send_mail.py")
    try:
        result = subprocess.run(
            [sys.executable, script, "--subject", subject, "--body", body, "--tag", "boss"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=60,
            encoding="utf-8",
            errors="replace",
        )
        out = ((result.stdout or "") + (result.stderr or "")).strip()
        _log(f"[mail] 发送通知 exit={result.returncode} {out[:200]}")
    except Exception as exc:
        _log(f"[mail] 发送通知失败: {exc}")


def _maybe_alert(state: dict, cfg: dict, key: str, interval: int, subject: str, body: str) -> None:
    last = float(state.get(key) or 0)
    if time.time() - last < interval:
        _log(f"[mail] 同类通知 {interval // 60} 分钟内已发过，跳过: {subject}")
        return
    state[key] = time.time()
    save_state(state)
    send_mail(cfg, subject, body)
    publish_inbox(cfg, kind="alert", body=f"{subject}\n{body}", sender_id="BOSS 助手")


# ---------------------------------------------------------------- 消息中心（8805 Inbox）

def _inbox_token(cfg: dict) -> str:
    from src.account import create_access_token
    username = str(cfg.get("ai_username") or "dragon")
    return create_access_token({"username": username}, expires_delta=5)


def _inbox_request(cfg: dict, method: str, path: str, payload: dict | None = None):
    if not cfg.get("inbox_enabled", True):
        return None
    port = int(cfg.get("ai_agent_port") or 8805)
    url = f"http://127.0.0.1:{port}{path}"
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "Authorization": "Bearer " + _inbox_token(cfg),
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))


def publish_inbox(cfg: dict, *, kind: str, body: str, payload: dict | None = None,
                  require_reply: bool = False, sender_id: str = "BOSS 助手") -> dict | None:
    """向 8805 消息中心发布通知/提问；失败只记日志返回 None。"""
    if not cfg.get("inbox_enabled", True):
        return None
    try:
        return _inbox_request(cfg, "POST", "/api/inbox/publish", {
            "thread_id": str(cfg.get("inbox_thread_id") or "boss-assistant"),
            "thread_title": str(cfg.get("inbox_thread_title") or "BOSS 直聘助手"),
            "thread_type": "task",
            "sender_type": "agent",
            "sender_id": sender_id,
            "kind": kind,
            "body": body,
            "payload": payload or {},
            "require_reply": bool(require_reply),
        })
    except Exception as exc:
        _log(f"[inbox] 发布失败: {exc}")
        return None


def _inbox_messages(cfg: dict, limit: int = 200) -> list:
    thread_id = str(cfg.get("inbox_thread_id") or "boss-assistant")
    try:
        data = _inbox_request(
            cfg, "GET",
            f"/api/inbox/threads/{thread_id}/messages?limit={int(limit)}",
        )
        return (data or {}).get("messages") or []
    except Exception as exc:
        _log(f"[inbox] 读取消息失败: {exc}")
        return []


def _inbox_answer_for(messages: list, question_id: int) -> str | None:
    """从消息列表里找某个问题的用户回答。"""
    if not question_id:
        return None
    answered = False
    answer_text = None
    for item in messages or []:
        if item.get("id") == question_id and item.get("kind") == "question":
            answered = item.get("status") == "answered"
        if item.get("kind") == "answer" and item.get("reply_to") == question_id:
            answer_text = str(item.get("body") or "").strip() or None
    if not answered or not answer_text:
        return None
    return answer_text


# ---------------------------------------------------------------- AI via 8805

async def _ask_agent_async(prompt: str, cfg: dict, timeout: int) -> str:
    import websockets
    from src.account import create_access_token
    from src.agent import events

    port = int(cfg.get("ai_agent_port") or 8805)
    username = str(cfg.get("ai_username") or "dragon")
    token = create_access_token({"username": username}, expires_delta=15)
    uri = f"ws://127.0.0.1:{port}/api/agent_ws?token={token}"
    deadline = time.monotonic() + max(30, timeout)
    cid = None
    reply_text = ""
    sent = False

    async with websockets.connect(uri, max_size=4 * 1024 * 1024, open_timeout=10) as ws:
        async def send_tag(tag, body=None):
            await ws.send(json.dumps({"tag": tag, "body": body or {}}, ensure_ascii=False))

        async def recv_json():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("AI 回复超时")
            raw = await asyncio.wait_for(ws.recv(), timeout=remaining)
            try:
                return json.loads(raw)
            except Exception:
                return {}

        try:
            while time.monotonic() < deadline:
                msg = await recv_json()
                if msg.get("tag") == events.EV_HELLO:
                    break
            await send_tag(events.CMD_NEW_CONVERSATION, {"title": "BOSS自动回复"})
            while cid is None:
                msg = await recv_json()
                tag = msg.get("tag")
                body = msg.get("body") or {}
                if tag == events.EV_CONVERSATION_CREATED:
                    cid = body.get("id") or (body.get("conversation") or {}).get("id")
                elif tag == events.EV_ERROR:
                    raise RuntimeError(f"创建会话失败: {body.get('message')}")
            await ws.send(json.dumps({
                "tag": events.CMD_SUBSCRIBE,
                "body": {"conversation_id": cid, "history": False},
            }, ensure_ascii=False))
            await send_tag(events.CMD_SEND, {"conversation_id": cid, "text": prompt})
            sent = True

            while True:
                msg = await recv_json()
                tag = msg.get("tag")
                body = msg.get("body") or {}
                if tag == events.EV_APPROVAL_REQUEST:
                    approval_id = body.get("approval_id") or body.get("id")
                    if approval_id:
                        try:
                            await send_tag(events.CMD_APPROVAL_RESPONSE,
                                           {"approval_id": approval_id, "decision": "deny",
                                            "note": "自动回复不需要工具"})
                        except Exception:
                            pass
                    await send_tag(events.CMD_CANCEL, {"conversation_id": cid})
                    raise RuntimeError("AI 尝试调用工具被拒绝")
                if tag == events.EV_TURN_COMPLETE and body.get("turn_id") and body.get("origin") != "background":
                    status = body.get("status") or ""
                    if status and status not in ("completed", "ok", "success", "done"):
                        _log(f"[ai] 回合结束 status={status}")
                    break
                if tag == events.EV_ERROR and body.get("conversation_id") in (None, cid):
                    raise RuntimeError(f"AI 错误: {body.get('message') or body.get('code')}")

            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/api/agent/conversations/{cid}/history",
                headers={"Authorization": "Bearer " + token},
            )
            with urllib.request.urlopen(req, timeout=20) as resp:
                hist = json.loads(resp.read().decode("utf-8"))
            texts = []
            for item in hist.get("messages") or []:
                if item.get("role") != "assistant":
                    continue
                content = item.get("content") or {}
                if isinstance(content, dict):
                    t = content.get("text")
                    if t:
                        texts.append(str(t))
            reply_text = texts[-1].strip() if texts else ""
        finally:
            if cid:
                try:
                    await asyncio.wait_for(send_tag(events.CMD_DELETE, {"conversation_id": cid}), timeout=5)
                    await asyncio.sleep(0.2)
                except Exception:
                    pass
    if not sent:
        raise RuntimeError("未发送请求")
    return reply_text


def ask_agent(prompt: str, cfg: dict) -> str:
    timeout = int(cfg.get("ai_timeout_sec") or 150)
    return asyncio.run(_ask_agent_async(prompt, cfg, timeout))


def _clean_reply(text: str) -> str:
    text = (text or "").strip()
    if not text:
        return ""
    text = re.sub(r"^```[a-zA-Z]*\s*", "", text)
    text = re.sub(r"\s*```$", "", text)
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if not lines:
        return ""
    first = lines[0]
    first = re.sub(r"^(回复|自动回复|消息内容|正文)\s*[:：]\s*", "", first)
    first = first.strip().strip("“”\"'「」『』")
    if first.startswith("SKIP") or first == "跳过":
        return "SKIP"
    first = re.sub(r"\s+", " ", first).strip()
    if len(first) > 140:
        cut = first[:140]
        m = re.search(r"[。！？!?～~，,…\.][^。！？!?～~，,…\.]*$", cut)
        if m and m.start() > 40:
            cut = cut[:m.start() + 1]
        first = cut
    return first


def build_prompt(cfg: dict, resume: str, boss_name: str, job_title: str, history: list[dict]) -> str:
    persona = str(cfg.get("persona") or "")
    lines = []
    for item in history[-16:]:
        who = "我" if item.get("mine") else f"对方（{boss_name or 'BOSS'}）"
        lines.append(f"{who}：{item.get('text', '')}")
    chat_text = "\n".join(lines) or "（暂无历史消息）"
    return f"""【自动回复任务】
我在 BOSS 直聘上找工作，招聘方刚给我发了新消息。请参考【我的简历】和【对话记录】，帮我写一条直接发给对方的回复。

要求：
1. {persona}
2. 直接回答或回应对方最后一条消息；对方提问就正面回答，可以自然地带一句反问（比如岗位职责、工作地点、薪资范围、面试安排）来推进对话。
3. 只输出要发送的回复正文本身：不要引号、不要解释、不要备选方案、不要换行、不要调用任何工具、不要输出任何其他文字。
4. 如果对方最后一条只是系统提示、表情、无意义内容或完全不需要回复，只输出：SKIP

【我的简历】
{resume or "（暂无简历信息，请保守回复，不要编造具体经历）"}

【岗位】
{job_title or "（未知）"}

【对话记录】
{chat_text}
"""


def generate_reply(cfg: dict, resume: str, boss_name: str, job_title: str,
                   history: list[dict], last_boss_text: str) -> str:
    if cfg.get("use_ai", True):
        prompt = build_prompt(cfg, resume, boss_name, job_title, history)
        try:
            raw = ask_agent(prompt, cfg)
            reply = _clean_reply(raw)
            if reply:
                return reply
            _log("[ai] AI 返回空内容，使用兜底话术")
        except Exception as exc:
            _log(f"[ai] 调用 8805 失败: {exc}；使用兜底话术")
    return _clean_reply(cfg.get("fallback_reply") or DEFAULT_CONFIG["fallback_reply"])


def _extract_json(text: str):
    """从 AI 输出中提取第一个 JSON 对象。"""
    if not text:
        return None
    s = text.strip()
    s = re.sub(r"^```[a-zA-Z]*\s*", "", s)
    s = re.sub(r"\s*```$", "", s)
    try:
        return json.loads(s)
    except Exception:
        pass
    start = s.find("{")
    while start >= 0:
        depth = 0
        in_str = False
        esc = False
        for i in range(start, len(s)):
            ch = s[i]
            if in_str:
                if esc:
                    esc = False
                elif ch == "\\":
                    esc = True
                elif ch == '"':
                    in_str = False
                continue
            if ch == '"':
                in_str = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    try:
                        return json.loads(s[start:i + 1])
                    except Exception:
                        break
        start = s.find("{", start + 1)
    return None


MEDICAL_HINTS = ("医疗", "医械", "医疗器械", "医工", "临床", "内窥镜", "医学", "生物医学", "影像")
MANAGE_HINTS = ("负责人", "总监", "经理", "主管", "项目管理", "项目负责人", "技术负责人", "合伙人", "总裁助理",
                "海外", "出海", "驻外", "外派", "国际业务", "海外项目", "技术支持", "售前", "解决方案")
TECH_HINTS = ("嵌入式", "驱动", "单片机", "FPGA", "PCB", "硬件", "固件", "Linux", "内核", "BSP",
              "算法", "图像", "机器视觉", "电子", "电气", "C++", "Python", "USB", "DSP", "MCU", "软件工程师", "开发工程师")


def _guess_resume_type(cfg: dict, text: str) -> str:
    t = text or ""
    med = sum(1 for k in MEDICAL_HINTS if k in t)
    tech = sum(1 for k in TECH_HINTS if k in t)
    mgmt = sum(1 for k in MANAGE_HINTS if k in t)
    default = str(cfg.get("default_resume") or "medical")
    if med > 0:
        return "medical"
    if mgmt > 0 and mgmt >= tech:
        return "medical"
    if tech > 0:
        return "embedded"
    return default


def analyze_and_reply(cfg: dict, boss_name: str, job: dict, jd_text: str,
                      history: list[dict], last_boss_text: str) -> dict:
    """用 8805 同时决定发哪份简历 + 生成回复文本。"""
    resume_med = load_resume(cfg)
    resume_emb = load_resume_embedded(cfg)
    job_line = (f"{job.get('jobName', '')}｜{job.get('brandName', '') or job.get('companyName', '')}｜"
                f"{job.get('salaryDesc', '')}｜{job.get('locationName', '')}｜{job.get('experienceName', '')}｜{job.get('degreeName', '')}")
    chat_lines = []
    for item in history[-14:]:
        who = "我" if item.get("mine") else f"对方（{boss_name or 'Boss'}）"
        chat_lines.append(f"{who}：{item.get('text', '')}")
    chat_text = "\n".join(chat_lines) or "（暂无历史消息）"
    resume_map = cfg.get("resume_map") or DEFAULT_CONFIG["resume_map"]
    prompt = f"""【BOSS直聘聊天处理任务】
我在 BOSS 直聘上找工作，招聘方刚给我发了新消息。请完成两件事：选一份最合适的附件简历发给对方，并写一条要发送的回复。
我的关键背景：曾在浙江医高医疗科技担任研发负责人（医疗内窥镜、手术 AI 算法、FPGA 图像系统），10 年以上软硬件研发与项目管理经验；熟悉瑞芯微 RK3588 / RK3399 平台 Linux 驱动与系统移植（iMX6 是早期平台，不必主动提）；英语 B2 水平，去过十几个国家，可接受海外/驻外。

一、选择附件简历（只能选 medical 或 embedded 之一）：
- medical =「医高简历」（附件名：{resume_map.get('medical')}）：适合偏医疗/医疗器械、偏管理（项目经理/负责人/总监/主管/技术负责人/合伙人）、海外/驻外/海外项目/国际业务/技术支持/售前等综合岗位。
- embedded =「嵌入式软件工程师」简历（附件名：{resume_map.get('embedded')}）：适合偏技术、软件开发、硬件、嵌入式、驱动、单片机、FPGA、图像算法、电子电气等研发技术岗位。
判断依据：优先看下面的【岗位信息】和【职位描述(JD)】，其次看对话内容。若两者都不明显，按 JD 岗位职责里的关键技术/管理要求判断。

二、写回复正文（15~60 字，口语化、像真人在手机上打字）：
1. 明确告诉对方简历已经发过去了（例如“简历发您了”“简历刚发您，您看下”）。
2. 核心目标是把聊天引导到微信：尽可能用“方便的话加个微信细聊？”“细节咱们加个微信聊更方便”这类话术收尾，不要写具体微信号/手机号，不要出现“换微信”按钮字样。
3. 如果对方在消息里提了问题（薪资、经验、地点、到岗时间等）：只做一句简短、自然的回应（例如“这块没问题”“相关项目我做过”），不要展开长篇回答，然后把话题带到微信上（例如“细节咱们加个微信细聊？”）；拿不准或敏感的问题（具体薪资、到岗时间）直接说“这个微信细聊更方便”。
4. 如果对方只是打招呼/要简历，没有提问题：告诉对方简历已发，直接引导加微信即可，不必主动反问太多。
5. 内容必须与简历一致，不编造经历；不承诺具体薪资/到岗时间/入职时间；避免“您好！感谢您的关注”“希望有机会与您共事”等模板句与 AI 腔；不要提到 AI 或“根据简历”。
6. 只输出纯文本一行。
7. 如果遇到你拿不准、必须由我本人决定的问题（例如：对方问具体薪资期望且低于我的底线、能否立即到岗/长期出差/驻外、要求提供敏感个人信息、岗位与预期明显不符但对方条件不错、对方提出特殊要求或你无法从简历确定答案），不要编造也不要冒险回复：输出 action=ask_user，由我本人在手机消息中心回答后你再说。

只输出一个 JSON 对象，不要输出其他文字：
正常回复：{{"action":"reply","resume":"medical 或 embedded","reply":"回复正文","reason":"一句话理由"}}
需要我决定：{{"action":"ask_user","resume":"medical 或 embedded","question":"要问我的问题（包含对方是谁、对方问了什么、背景，尽量简洁）","draft":"你建议的回复，可留空","options":["快捷回答1","快捷回答2"],"reason":"为什么拿不准"}}

【岗位信息】
{job_line}
【职位描述(JID)】
{(jd_text or '（暂未获取到职位描述）')[:1800]}

【我投的 medical 简历（医高简历）】
{resume_med[:1800] or '（暂无）'}

【我投的 embedded 简历（嵌入式软件工程师）摘要】
{resume_emb[:900] or '（暂无）'}

【对话记录】
{chat_text}

对方最后一条消息：{last_boss_text}
"""
    default_resume = _guess_resume_type(cfg, f"{job_line}\n{jd_text}")
    fallback_reply = _clean_reply(cfg.get("fallback_reply") or DEFAULT_CONFIG["fallback_reply"])
    if not cfg.get("use_ai", True):
        return {"resume": default_resume, "reply": "简历发您了，方便的话加个微信细聊？", "reason": "use_ai=false"}
    try:
        raw = ask_agent(prompt, cfg)
        data = _extract_json(raw) or {}
        resume_type = str(data.get("resume") or "").strip().lower()
        if resume_type not in ("medical", "embedded"):
            resume_type = default_resume
        action = str(data.get("action") or "reply").strip().lower()
        question = str(data.get("question") or "").strip()
        if action == "ask_user" and question:
            draft = str(data.get("draft") or "").strip()[:200]
            if draft == "SKIP":
                draft = ""
            raw_options = data.get("options")
            options = []
            if isinstance(raw_options, list):
                options = [str(item).strip()[:80] for item in raw_options if str(item).strip()][:4]
            return {
                "action": "ask_user",
                "resume": resume_type,
                "question": question[:1500],
                "draft": draft,
                "options": options,
                "reason": str(data.get("reason") or "")[:120],
            }
        reply = _clean_reply(str(data.get("reply") or ""))
        if not reply or reply == "SKIP":
            reply = "简历发您了，方便的话加个微信细聊？"
        return {"action": "reply", "resume": resume_type, "reply": reply,
                "reason": str(data.get("reason") or "")[:120]}
    except Exception as exc:
        _log(f"[ai] 分类/回复生成失败: {exc}；使用兜底策略")
        return {"action": "reply", "resume": default_resume,
                "reply": "简历发您了，方便的话加个微信细聊？", "reason": f"fallback: {exc}"}


def evaluate_job(cfg: dict, job: dict, jd_text: str) -> dict:
    """每日找海外/出海/负责人岗位时：用 8805 判断匹配度并生成开场白。"""
    resume_med = load_resume(cfg)
    resume_emb = load_resume_embedded(cfg)
    title = str(job.get("name") or job.get("jobName") or "")
    company = str(job.get("company") or job.get("brandName") or "")
    job_line = f"{title}｜{company}｜{job.get('salary', '') or job.get('salaryDesc', '')}｜{job.get('loc', '') or job.get('locationName', '')}｜{' '.join(job.get('tags', []) or [])}"
    expected_k = cfg.get("expected_salary_k") or 26
    expected_city = cfg.get("expected_city") or "杭州"
    prompt = f"""【BOSS直聘刷简历岗位筛选任务】
我每天在 BOSS 直聘刷合适的岗位并主动打招呼。我的期望：{expected_city}（或海外/驻外机会），期望薪资约 {expected_k}-35K，10 年以上软硬件研发与项目管理经验（嵌入式软件/驱动/FPGA/图像算法/硬件/技术管理均可）。曾在浙江医高医疗科技担任研发负责人（医疗内窥镜/手术 AI 算法/FPGA 图像），英语 B2 水平，去过十几个国家。
我会在对方回复后发送最合适的附件简历：偏医疗/管理/海外/负责人方向发「医高简历」（医疗设备研发负责人）；偏技术/软件/硬件/嵌入式方向发「嵌入式软件工程师」简历。
请判断下面这个岗位是否值得我主动打招呼（点击立即沟通会发送一条开场消息），并写开场消息。

要求：
1. 结合【我的简历】和薪资判断匹配度（0~100）。薪资明显低于期望（如上限低于 {expected_k}K）、应届/在校岗、明显不相关的岗位（养老护理、短剧/小说编辑、纯外语翻译、纯销售地推、纯运营营销、与我经验/学历明显不符）给低分（<60）。
2. 选择对方回复后应发送的附件简历（resume 字段，只能填 medical 或 embedded 之一）：偏医疗/医疗器械、偏管理/负责人/总监/经理/主管、海外/驻外/海外项目/国际业务/技术支持/售前 → medical（医高简历）；偏技术、软件、硬件、嵌入式、驱动、单片机、FPGA、图像算法、电子电气研发 → embedded（嵌入式软件工程师简历）。
3. 匹配相关则写一条 15~55 字、口语化、像真人打字的开场消息，并且必须先分析该岗位/公司的需求，针对性地突出我最匹配的亮点（可从下面选最关键的一两条，不要罗列简历）：
   - 如果公司/岗位偏医疗、医疗器械、医疗内窥镜、医用影像等：突出“之前在浙江医高医疗科技做研发负责人，做过医疗内窥镜和手术 AI 算法/图像研发”；
   - 如果岗位是驻外、海外、出海、国际业务、海外项目/技术支持等：突出“英语 B2、去过十几个国家，有十多年技术研发和项目管理经验，能适应长期驻外/海外出差”；
   - 如果是技术研发岗（嵌入式/驱动/单片机/FPGA/图像算法/硬件）：突出对应的硬核经历，优先提当前吃香的平台与技术：**瑞芯微 RK3588 / RK3399 平台 Linux 驱动与系统移植**、Linux 驱动、FPGA/Zynq 图像、STM32/单片机、软硬件全栈等；**不要把 iMX6 当作主打卖点**（它是早期平台经历，除非 JD 明确要求 iMX6 才提）；
   - 如果是研发管理/负责人/项目岗：突出“研发负责人/软件项目经理，带过医疗设备从硬件、FPGA 到软件整机研发”。
4. 开场白结尾主动引导对方加微信细聊（例如“方便的话加个微信细聊？”）；不要写具体微信号/手机号/电话号码；不要写“根据简历”，不要 AI 腔，不要夸大或编造简历里没有的内容。
5. 不相关时 opening 留空字符串。

只输出一个 JSON 对象，不要输出其他文字：
{{"relevant":true 或 false,"score":0到100的整数,"resume":"medical 或 embedded","opening":"开场消息","reason":"一句话理由"}}

【岗位信息】
{job_line}
【职位描述(JID)】
{(jd_text or '（未获取到职位描述）')[:1800]}

【我的简历（医高简历方向）】
{resume_med[:1800] or '（暂无）'}

【技术简历摘要】
{resume_emb[:900] or '（暂无）'}
"""
    title_hint = f"{title}\n{jd_text}"
    guess_rel = any(k in (title + jd_text) for k in ("嵌入式", "驱动", "FPGA", "硬件", "图像算法", "研发", "技术负责人", "海外", "出海", "驻外", "外派", "国际", "负责人", "总监", "经理", "主管", "项目管理"))
    fallback = {
        "relevant": guess_rel,
        "score": 55 if guess_rel else 20,
        "resume": _guess_resume_type(cfg, title_hint),
        "opening": "您好，我有10年以上软硬件研发和项目管理经验，英语可以工作交流，对这个岗位很感兴趣，方便的话加个微信细聊？" if guess_rel else "",
        "reason": "fallback heuristic",
    }
    if not cfg.get("use_ai", True):
        return fallback
    try:
        raw = ask_agent(prompt, cfg)
        data = _extract_json(raw) or {}
        if not data:
            return fallback
        relevant = bool(data.get("relevant"))
        try:
            score = int(float(data.get("score") or 0))
        except (TypeError, ValueError):
            score = 0
        opening = _clean_reply(str(data.get("opening") or ""))
        if opening == "SKIP":
            opening = ""
        resume_type = str(data.get("resume") or "").strip().lower()
        if resume_type not in ("medical", "embedded"):
            resume_type = _guess_resume_type(cfg, title_hint)
        return {"relevant": relevant, "score": score, "resume": resume_type, "opening": opening,
                "reason": str(data.get("reason") or "")[:160]}
    except Exception as exc:
        _log(f"[ai] 岗位评估失败: {exc}；使用兜底判断")
        return fallback


# ---------------------------------------------------------------- Chrome + CDP

CHROME_CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def _find_chrome() -> str:
    for path in CHROME_CANDIDATES:
        if os.path.exists(path):
            return path
    return ""


def _free_port() -> int:
    import socket
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


class ChromeCDP:
    """用普通方式启动 Chrome，通过 DevTools 协议操作第一个页面。"""

    def __init__(self, cfg: dict, foreground: bool = False, initial_url: str = "about:blank"):
        self.cfg = cfg
        self.port = _free_port()
        self.proc = None
        self.ws = None
        self._id = 0
        self.events = []
        profile = _profile_dir(cfg)
        os.makedirs(profile, exist_ok=True)
        exe = _find_chrome()
        if not exe:
            raise RuntimeError("未找到 Chrome / Edge 浏览器")
        args = [
            exe,
            f"--user-data-dir={profile}",
            f"--remote-debugging-port={self.port}",
            "--remote-allow-origins=*",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-blink-features=AutomationControlled",
            "--disable-features=Translate,OptimizationHints",
            "--lang=zh-CN",
            "--window-size=1280,900",
        ]
        if foreground:
            args += ["--window-position=100,50"]
        else:
            # 计划任务运行时窗口放到屏幕外，尽量不打扰
            args += ["--window-position=-2600,-2600"]
        args.append(initial_url or "about:blank")
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self.proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                     creationflags=creationflags)
        self._connect()

    def _connect(self) -> None:
        deadline = time.time() + 30
        last = None
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/json/list", timeout=3) as resp:
                    tabs = json.loads(resp.read().decode("utf-8"))
                pages = [t for t in tabs if t.get("type") == "page" and t.get("webSocketDebuggerUrl")]
                if pages:
                    target = pages[0]
                    for t in pages:
                        if "zhipin" in (t.get("url") or ""):
                            target = t
                            break
                    from websockets.sync.client import connect as ws_connect
                    self.ws = ws_connect(target["webSocketDebuggerUrl"], max_size=64 * 1024 * 1024, open_timeout=10)
                    break
            except Exception as exc:
                last = exc
            time.sleep(0.4)
        if self.ws is None:
            self.close()
            raise CDPError(f"无法连接 Chrome 调试端口: {last}")
        try:
            self.call("Emulation.setDeviceMetricsOverride", {
                "width": 1280, "height": 860, "deviceScaleFactor": 1, "mobile": False,
                "screenWidth": 1280, "screenHeight": 860,
            })
        except Exception:
            pass
        self.restore_cookies()

    # ---- cookies 持久化：BOSS 的登录 cookie 多为会话 cookie，关掉浏览器会丢，所以单独存一份 ----
    def export_cookies(self) -> list:
        try:
            res = self.call("Storage.getCookies", {})
            cookies = res.get("cookies") or []
            if cookies:
                return cookies
        except Exception:
            pass
        try:
            res = self.call("Network.getAllCookies", {})
            return res.get("cookies") or []
        except Exception:
            return []

    def save_cookies(self) -> None:
        try:
            cookies = self.export_cookies()
        except Exception as exc:
            _log(f"[cookie] 导出失败: {exc}")
            return
        zhipin = [c for c in cookies if "zhipin" in str(c.get("domain") or "")]
        if not zhipin:
            _log("[cookie] 没有可保存的 zhipin cookie")
            return
        try:
            _save_json(COOKIES_PATH, zhipin)
            _log(f"[cookie] 已保存 {len(zhipin)} 个 zhipin cookie")
        except Exception as exc:
            _log(f"[cookie] 保存失败: {exc}")

    def restore_cookies(self) -> None:
        try:
            if not os.path.exists(COOKIES_PATH):
                return
            raw = _load_json(COOKIES_PATH, [])
            if not isinstance(raw, list) or not raw:
                return
            cookies = []
            for c in raw:
                if not isinstance(c, dict) or not c.get("name") or not c.get("domain"):
                    continue
                item = {
                    "name": c["name"], "value": c.get("value", ""),
                    "domain": c["domain"], "path": c.get("path", "/"),
                    "secure": bool(c.get("secure")), "httpOnly": bool(c.get("httpOnly")),
                }
                expires = c.get("expires")
                if isinstance(expires, (int, float)) and expires > 0:
                    item["expires"] = expires
                if c.get("sameSite"):
                    item["sameSite"] = c["sameSite"]
                if c.get("priority"):
                    item["priority"] = c["priority"]
                cookies.append(item)
            # 分批写入，避免单次参数过大
            for i in range(0, len(cookies), 30):
                self.call("Network.setCookies", {"cookies": cookies[i:i + 30]})
            _log(f"[cookie] 已恢复 {len(cookies)} 个 cookie")
        except Exception as exc:
            _log(f"[cookie] 恢复失败: {exc}")

    def call(self, method: str, params: dict | None = None, timeout: float = 30):
        if self.ws is None:
            raise CDPError("调试连接已关闭")
        self._id += 1
        mid = self._id
        self.ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        deadline = time.time() + timeout
        while True:
            remaining = deadline - time.time()
            if remaining <= 0:
                raise CDPError(f"CDP 超时: {method}")
            raw = self.ws.recv(timeout=remaining)
            msg = json.loads(raw)
            if msg.get("id") is None and "method" in msg:
                self.events.append(msg)
                if len(self.events) > 2000:
                    del self.events[:1000]
                continue
            if msg.get("id") == mid:
                if "error" in msg:
                    raise CDPError(f"{method}: {(msg.get('error') or {}).get('message')}")
                return msg.get("result") or {}

    def eval(self, expr: str, timeout: float = 20):
        res = self.call("Runtime.evaluate", {
            "expression": expr, "returnByValue": True, "awaitPromise": True,
        }, timeout=timeout)
        if res.get("exceptionDetails"):
            details = res["exceptionDetails"]
            desc = (details.get("exception") or {}).get("description") or details.get("text") or "unknown"
            raise CDPError(f"JS 异常: {str(desc)[:300]}")
        return (res.get("result") or {}).get("value")

    def wait_for(self, expr: str, timeout: float = 10.0, interval: float = 0.4):
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                value = self.eval(expr)
                if value:
                    return value
            except Exception:
                pass
            time.sleep(interval)
        return None

    def screenshot(self, path: str, clip: tuple | None = None) -> None:
        params = {"format": "png"}
        if clip:
            params["clip"] = {"x": float(clip[0]), "y": float(clip[1]),
                              "width": float(clip[2]), "height": float(clip[3]), "scale": 1}
        res = self.call("Page.captureScreenshot", params, timeout=20)
        data = base64.b64decode(res["data"])
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "wb") as handle:
            handle.write(data)
        os.replace(tmp, path)

    def click_at(self, x: float, y: float) -> None:
        x, y = round(float(x), 1), round(float(y), 1)
        self.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y})
        time.sleep(random.uniform(0.06, 0.16))
        self.call("Input.dispatchMouseEvent", {
            "type": "mousePressed", "x": x, "y": y, "button": "left", "buttons": 1, "clickCount": 1,
        })
        time.sleep(random.uniform(0.05, 0.12))
        self.call("Input.dispatchMouseEvent", {
            "type": "mouseReleased", "x": x, "y": y, "button": "left", "buttons": 0, "clickCount": 1,
        })

    def press_key(self, key: str, code: str, vk: int, text: str | None = None, modifiers: int = 0) -> None:
        base = {"key": key, "code": code, "windowsVirtualKeyCode": vk,
                "nativeVirtualKeyCode": vk, "modifiers": modifiers}
        first = dict(base)
        if text is not None:
            first["text"] = text
        self.call("Input.dispatchKeyEvent", {**first, "type": "rawKeyDown" if text is None else "keyDown"})
        if text is not None:
            self.call("Input.dispatchKeyEvent", {**first, "type": "char"})
        self.call("Input.dispatchKeyEvent", {**base, "type": "keyUp"})

    def press_enter(self) -> None:
        self.press_key("Enter", "Enter", 13, text="\r")

    def press_backspace(self) -> None:
        self.press_key("Backspace", "Backspace", 8)

    def press_escape(self) -> None:
        self.press_key("Escape", "Escape", 27)

    def insert_text(self, text: str) -> None:
        self.call("Input.insertText", {"text": text})

    def close(self) -> None:
        try:
            if self.ws is not None:
                self.ws.close()
        except Exception:
            pass
        self.ws = None
        # 优先让 Chrome 正常退出（刷新 Cookie/profile 到磁盘）
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/json/version", timeout=2) as resp:
                ver = json.loads(resp.read().decode("utf-8"))
            browser_ws = ver.get("webSocketDebuggerUrl")
            if browser_ws:
                from websockets.sync.client import connect as ws_connect
                with ws_connect(browser_ws, max_size=1024 * 1024, open_timeout=3) as bws:
                    bws.send(json.dumps({"id": 1, "method": "Browser.close"}))
                    try:
                        bws.recv(timeout=2)
                    except Exception:
                        pass
        except Exception:
            pass
        if self.proc is not None:
            try:
                if self.proc.poll() is None:
                    try:
                        self.proc.wait(timeout=5)
                    except Exception:
                        pass
                if self.proc.poll() is None:
                    subprocess.run(
                        ["taskkill", "/T", "/F", "/PID", str(self.proc.pid)],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    )
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
            self.proc = None


# ---------------------------------------------------------------- page helpers

def dismiss_popups(cdp: ChromeCDP) -> None:
    try:
        cdp.press_escape()
    except Exception:
        pass
    try:
        cdp.eval(r"""(() => {
            const words = ['我知道了', '知道了', '稍后再说', '下次再说', '暂不需要', '取消', '关闭'];
            let n = 0;
            const nodes = [...document.querySelectorAll('button, a, span, div, i')];
            for (const el of nodes) {
                if (el.offsetParent === null) continue;
                const t = (el.innerText || '').trim();
                if (!t || t.length > 6 || !words.includes(t)) continue;
                const cls = String(el.className || '');
                const pcls = el.parentElement ? String(el.parentElement.className || '') : '';
                if (!/btn|close|dialog|modal|popup/i.test(cls + ' ' + pcls)) continue;
                try { el.click(); n++; } catch (e) {}
            }
            return n;
        })()""")
    except Exception:
        pass


def goto(cdp: ChromeCDP, url: str, wait_ms: int = 3500) -> None:
    _log(f"[browser] 打开 {url}")
    try:
        cdp.call("Page.navigate", {"url": url}, timeout=45)
    except Exception as exc:
        _log(f"[warn] 打开页面异常: {exc}")
    time.sleep(wait_ms / 1000.0)
    dismiss_popups(cdp)


LOGIN_CHECK_JS = r"""(() => {
  const vis = (el) => el && el.offsetParent !== null;
  const txt = (document.body && document.body.innerText) || '';
  const path = location.pathname || '';
  const loginDom = !!document.querySelector('.login-entry-page, .login-register-content, .page-sign, [class*="login-qrcode"], .login-qrcode');
  const qr = [...document.querySelectorAll('img, canvas')].some(el => vis(el) && (() => {
      const r = el.getBoundingClientRect();
      return r.width >= 120 && r.width <= 320 && Math.abs(r.width - r.height) <= 10 && String(el.src || '').startsWith('blob:');
  })());
  const loginBtn = [...document.querySelectorAll('a, button, div, span')].some(el => vis(el) &&
      /^(登录|登录\/注册|立即登录|注册)$/.test((el.innerText || '').trim()));
  const loggedSel = [...document.querySelectorAll(
      '#chat-input, [contenteditable="true"], [class*="user-list"], [class*="chat-list"], ' +
      '[class*="conversation-list"], [class*="session-list"], [class*="header-user"], [class*="nav-figure"], ' +
      '[class*="user-info"], [class*="geek-header"], [class*="friend-list"], [class*="boss-list"], [class*="job-list"]')].some(vis);
  const isLoginUrl = /^\/web\/user\/?$/.test(path) || /login|passport/i.test(path);
  const logged = !isLoginUrl && !loginDom && (loggedSel || /^\/web\/geek\//.test(path));
  return {url: location.href, path, title: document.title, loginDom, qr, loginBtn, loggedSel,
          logged, isLoginUrl, login_required: isLoginUrl || loginDom || (!!qr && !!loginBtn),
          sample: txt.replace(/\s+/g, ' ').slice(0, 160)};
})()"""


def check_login(cdp: ChromeCDP) -> dict:
    info = cdp.eval(LOGIN_CHECK_JS) or {}
    return info


def ensure_logged_in(cdp: ChromeCDP, cfg: dict) -> None:
    goto(cdp, cfg.get("chat_url") or DEFAULT_CONFIG["chat_url"], 4500)
    info = check_login(cdp)
    keys = ("logged_in", "login_required", "logged", "isLoginUrl", "loginDom", "qr", "loginBtn", "title", "path")
    _log(f"[login] 状态检测: {json.dumps({k: info.get(k) for k in keys}, ensure_ascii=False)}")
    if info.get("login_required") or not info.get("logged"):
        if not info.get("logged"):
            cdp.wait_for("!!document.querySelector('#chat-input, [contenteditable=\"true\"], [class*=\"user-list\"], [class*=\"chat-list\"]')", timeout=4)
            info2 = check_login(cdp)
            if not info2.get("logged"):
                raise NotLoggedIn(f"BOSS 直聘登录已失效，需要重新扫码登录（{info2.get('title')} / {info2.get('path')}）")
    cdp.save_cookies()


def debug_dump(cdp: ChromeCDP, cfg: dict, tag: str) -> None:
    if not cfg.get("debug"):
        return
    try:
        os.makedirs(DEBUG_DIR, exist_ok=True)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        png = os.path.join(DEBUG_DIR, f"{tag}-{stamp}.png")
        html = os.path.join(DEBUG_DIR, f"{tag}-{stamp}.html")
        try:
            cdp.screenshot(png)
        except Exception as exc:
            _log(f"[debug] 截图失败: {exc}")
        try:
            content = cdp.eval("document.documentElement.outerHTML") or ""
            with open(html, "w", encoding="utf-8") as handle:
                handle.write(content[:500000])
        except Exception as exc:
            _log(f"[debug] 保存 HTML 失败: {exc}")
        _log(f"[debug] 已保存 {png} / {html}")
    except Exception as exc:
        _log(f"[debug] dump 失败: {exc}")


# ---------------------------------------------------------------- 刷新简历

FIND_REFRESH_JS = r"""(() => {
  const vis = (el) => el && el.offsetParent !== null;
  const body = (document.body && document.body.innerText) || '';
  const words = ['刷新简历', '简历刷新'];
  document.querySelectorAll('[data-boss-refresh]').forEach(e => e.removeAttribute('data-boss-refresh'));
  const clicks = [];
  for (const el of document.querySelectorAll('a, button, div, span')) {
    if (!vis(el)) continue;
    const t = (el.innerText || '').replace(/\s+/g, '');
    if (!t || t.length > 8 || !words.includes(t)) continue;
    if ([...el.children].some(c => words.includes((c.innerText || '').replace(/\s+/g, '')))) continue;
    const disabled = el.disabled || /disabled/.test(String(el.className || '')) ||
        el.getAttribute('aria-disabled') === 'true' || /disabled/.test(String((el.parentElement || {}).className || ''));
    clicks.push({el, disabled, text: t});
  }
  let out = {found: false, x: 0, y: 0, disabled: false,
             already: /今日已刷新|今天已刷新|已刷新|明天再来|明天可|刷新次数已用完|已达上限/.test(body),
             sample: body.replace(/\s+/g, ' ').slice(0, 160)};
  if (clicks.length) {
    const first = clicks[0];
    first.el.setAttribute('data-boss-refresh', '1');
    try { first.el.scrollIntoView({block: 'center'}); } catch (e) {}
    const r = first.el.getBoundingClientRect();
    out = {...out, found: true, disabled: !!first.disabled, text: first.text,
           x: r.left + r.width / 2, y: r.top + r.height / 2};
  }
  return out;
})()"""


def _click_text_button(cdp: ChromeCDP, words: list[str]) -> bool:
    words_json = json.dumps(words, ensure_ascii=False)
    expr = (
        "((words) => { const vis = (el) => el && el.offsetParent !== null; "
        "for (const el of document.querySelectorAll('button, a, span, div')) { "
        "if (!vis(el)) continue; "
        "const t = (el.innerText || '').replace(/\\s+/g, ''); "
        "if (!t || t.length > 8 || !words.includes(t)) continue; "
        "if ([...el.children].some(c => words.includes((c.innerText || '').replace(/\\s+/g, '')))) continue; "
        "try { el.click(); return true; } catch (e) {} } return false; })(" + words_json + ")"
    )
    try:
        return bool(cdp.eval(expr))
    except Exception:
        return False


REFRESH_API_JS = r"""(async (dryRun) => {
  const page = window._PAGE || {};
  const bstMatch = document.cookie.match(/(?:^|; )bst=([^;]*)/);
  const bst = bstMatch ? decodeURIComponent(bstMatch[1]) : '';
  const token = page.token ? String(page.token).split('|')[0] : '';
  function headers(ct) {
    const h = {
      'Accept': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      'traceId': String(Date.now()) + Math.random().toString(16).slice(2, 10),
    };
    if (ct) h['Content-Type'] = ct;
    if (token) h['token'] = token;
    if (bst) h['zp_token'] = bst;
    return h;
  }
  function qs(obj) {
    return Object.keys(obj).map(k => k + '=' + encodeURIComponent(obj[k] == null ? '' : obj[k])).join('&');
  }
  async function getStatus() {
    const r = await fetch('/wapi/zpitem/web/resumeRefresh/activeness.json?_=' + Date.now(), {
      credentials: 'include', headers: headers(null)
    });
    const j = await r.json();
    const a = (j.zpData || {}).resumeActiveness || {};
    return {
      code: j.code, message: j.message || '',
      refreshed: !!a.refreshed, leftCount: a.leftCount || 0, free: !!a.free,
      vip: !!(j.zpData || {}).geekVip, freeRefreshedCount: a.freeRefreshedCount || 0,
      refreshDays: a.refreshDays || 0, activeness: a.activeness || 0,
      encryptUserItemId: a.encryptUserItemId || '',
      sale: !!(j.zpData || {}).saleResumeRefresh,
    };
  }
  const before = await getStatus();
  const out = {before};
  if (before.code !== 0) return JSON.stringify(out);
  if (before.refreshed || dryRun) return JSON.stringify(out);
  const body = {from: 1};
  if (!before.free && before.leftCount > 0 && before.encryptUserItemId) {
    body.encryptUserItemId = before.encryptUserItemId;
  }
  try {
    const r = await fetch('/wapi/zpitem/web/resumeRefresh/useItem?_=' + Date.now(), {
      method: 'POST', credentials: 'include', headers: headers('application/x-www-form-urlencoded'), body: qs(body)
    });
    out.refresh = await r.json();
  } catch (e) {
    out.refresh = {code: -1, message: String(e)};
  }
  await new Promise(res => setTimeout(res, 800));
  out.after = await getStatus();
  return JSON.stringify(out);
})"""


def do_refresh(cdp: ChromeCDP, cfg: dict, state: dict, dry_run: bool = False) -> dict:
    refresh_url = cfg.get("refresh_url") or DEFAULT_CONFIG["refresh_url"]
    goto(cdp, refresh_url, 5000)
    info = check_login(cdp)
    if info.get("login_required"):
        raise NotLoggedIn("BOSS 直聘登录已失效，需要重新扫码登录")
    try:
        raw = cdp.eval(f"({REFRESH_API_JS})({json.dumps(bool(dry_run))})", timeout=40)
        data = json.loads(raw) if isinstance(raw, str) else (raw or {})
    except Exception as exc:
        _log(f"[refresh] 调用刷新接口失败: {exc}")
        data = {}
    before = data.get("before") or {}
    refresh_resp = data.get("refresh") or {}
    after = data.get("after") or {}
    _log(f"[refresh] 状态: code={before.get('code')} refreshed={before.get('refreshed')} leftCount={before.get('leftCount')} "
         f"free={before.get('free')} vip={before.get('vip')} activeness={before.get('activeness')} | 响应={json.dumps(refresh_resp, ensure_ascii=False)[:160]} "
         f"| 刷新后: refreshed={after.get('refreshed')} activeness={after.get('activeness')}")
    if before.get("code") == 0:
        if before.get("refreshed"):
            return {"ok": True, "detail": "今天已经刷新过了，无需重复刷新"}
        if dry_run:
            if before.get("vip") or before.get("leftCount", 0) > 0 or before.get("free"):
                return {"ok": True, "detail": f"dry-run：今日未刷新，有可用刷新次数（leftCount={before.get('leftCount')} vip={before.get('vip')}）"}
            return {"ok": False, "detail": f"dry-run：今日未刷新，但当前账号没有可用刷新次数（非VIP、道具 0）"}
        code = refresh_resp.get("code")
        if code == 0:
            if after.get("refreshed"):
                return {"ok": True, "detail": f"刷新简历成功（活跃度 {before.get('activeness')} → {after.get('activeness')}）"}
            try:
                if int(after.get("activeness") or 0) > int(before.get("activeness") or 0):
                    return {"ok": True, "detail": f"刷新简历成功（活跃度 {before.get('activeness')} → {after.get('activeness')}）"}
            except (TypeError, ValueError):
                pass
            if not before.get("vip") and before.get("leftCount", 0) < 1 and not before.get("free"):
                return {"ok": False, "detail": "接口返回成功但未生效：当前账号没有可用刷新次数（非 VIP、道具 0），需要开通 VIP 或兑换刷新道具后才能刷新简历"}
            return {"ok": False, "detail": "刷新接口返回成功但状态未变化"}
        return {"ok": False, "detail": f"刷新失败：{refresh_resp.get('message') or ('code=' + str(code))}"}
    # 接口异常时回退到页面上找“刷新简历”按钮
    _log(f"[refresh] 接口状态码异常（{before.get('code')} {before.get('message')}），尝试页面按钮方式")
    urls = cfg.get("resume_urls") or DEFAULT_CONFIG["resume_urls"]
    for url in urls:
        goto(cdp, url, 4500)
        found = cdp.eval(FIND_REFRESH_JS) or {}
        _log(f"[refresh] {url} -> found={found.get('found')} already={found.get('already')} disabled={found.get('disabled')}")
        if found.get("found") and not found.get("disabled") and not dry_run:
            try:
                cdp.click_at(found.get("x", 0), found.get("y", 0))
            except Exception:
                cdp.eval("(() => { const el = document.querySelector('[data-boss-refresh=\"1\"]'); if (el) el.click(); })()")
            time.sleep(2.0)
            _click_text_button(cdp, ["确定", "确认刷新", "立即刷新", "确认", "好的"])
            time.sleep(1.5)
            return {"ok": True, "detail": "已点击页面上的刷新简历按钮"}
        if found.get("already"):
            return {"ok": True, "detail": "页面显示今天已刷新"}
    debug_dump(cdp, cfg, "refresh-none")
    return {"ok": False, "detail": f"刷新接口不可用（{before.get('message') or before.get('code')}），页面也未找到刷新入口"}


# ---------------------------------------------------------------- 自动回复

SCAN_LIST_JS = r"""(() => {
  const vis = (el) => el && el.offsetParent !== null;
  document.querySelectorAll('[data-boss-auto-idx]').forEach(e => e.removeAttribute('data-boss-auto-idx'));
  const items = [...document.querySelectorAll('.chat-user .user-list li, .user-list li')].filter(vis);
  const out = [];
  items.forEach((el) => {
    const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
    if (!text) return;
    el.setAttribute('data-boss-auto-idx', String(out.length));
    let badge = '';
    const badgeEl = el.querySelector('.notice-badge, [class*="notice-badge"], [class*="unread"], [class*="badge"]');
    if (badgeEl && vis(badgeEl)) {
      const t = (badgeEl.innerText || '').trim();
      if (t) badge = t;
      else if (/notice-badge|unread|badge/i.test(String(badgeEl.className || ''))) badge = '1';
    }
    const nameEl = el.querySelector('.name-text, [class*="name-text"]');
    let name = nameEl ? (nameEl.innerText || '').trim() : '';
    if (!name) {
      const nb = el.querySelector('.name-box, [class*="name-box"]');
      name = nb ? (nb.innerText || '').split('\n')[0].split(' ')[0].trim() : text.split(' ')[0].slice(0, 20);
    }
    let company = '';
    const spans = el.querySelectorAll('.name-box > span');
    if (spans.length >= 2) {
      const parts = [];
      for (let i = 1; i < spans.length; i++) {
        const t = (spans[i].innerText || '').trim();
        if (t) parts.push(t);
      }
      company = parts.join('\u00b7').slice(0, 50);
    }
    const previewEl = el.querySelector('.last-msg-text');
    const preview = previewEl ? (previewEl.innerText || '').replace(/\s+/g, ' ').trim() : '';
    const timeEl = el.querySelector('.time');
    const time = timeEl ? (timeEl.innerText || '').trim() : '';
    out.push({idx: out.length, name, company, badge, preview, time, text: text.slice(0, 300)});
  });
  return out;
})()"""

SCAN_MESSAGES_JS = r"""((bossName) => {
  const vis = (el) => el && el.offsetParent !== null;
  const conv = document.querySelector('.chat-conversation') || document.querySelector('[class*="chat-conversation"]');
  if (!conv) return {mode: 'none', messages: [], header: ''};
  let els = [...conv.querySelectorAll('.im-list li.message-item, li.message-item')].filter(vis);
  let mode = 'im-list';
  if (!els.length) {
    mode = 'none';
  }
  const header = (conv.querySelector('.top-info-content') || {}).innerText || '';
  const messages = [];
  for (const el of els) {
    const cls = String(el.className || '');
    if (/item-system|item-card|item-time/.test(cls)) continue;
    const isMyself = /item-myself|myself|mine/i.test(cls);
    const isFriend = /item-friend/i.test(cls);
    if (!isMyself && !isFriend) continue;
    const textEl = el.querySelector('.text .text-content, .text-content');
    let text = textEl ? (textEl.innerText || '').replace(/\r/g, '').replace(/\s+/g, ' ').trim() : '';
    let kind = 'text';
    if (!text) {
      // 图片/表情/卡片/附件等非文本消息
      const hasImage = !!el.querySelector('img.image-circle, .text img, [class*="image"] img');
      kind = hasImage ? 'image' : 'card';
    }
    const timeEl = el.querySelector('.item-time .time');
    messages.push({mine: isMyself, text, kind, time: timeEl ? (timeEl.innerText || '').trim() : '', mid: el.getAttribute('data-mid') || ''});
  }
  return {mode, messages, header: (header || '').replace(/\s+/g, ' ').slice(0, 120)};
})"""

SYSTEM_RE = re.compile(
    r"(对方已|已查看|已发送简历|交换了|系统消息|撤回了一条|以上是历史消息|查看更多消息|你已读|对方已读|附件简历|已向对方发送)"
)


def _is_real_boss_message(msg: dict, boss_name: str) -> bool:
    if msg.get("mine"):
        return False
    text = (msg.get("text") or "").strip()
    if not text:
        return False
    if SYSTEM_RE.search(text):
        return False
    if boss_name and text == boss_name:
        return False
    if re.fullmatch(r"[\W_]+", text):
        return False
    return True


# ---------------------------------------------------------------- 发简历 / 换微信 / 职位信息

TOOLBAR_JS = r"""(() => {
  const vis = (e) => e && e.offsetParent !== null;
  const findBtn = (txt) => {
    const els = [...document.querySelectorAll('.toolbar-btn, .btn-weixin')].filter(vis)
      .filter(e => (e.innerText || '').trim() === txt);
    if (!els.length) return null;
    const el = els[els.length - 1];
    const cls = String(el.className || '');
    return {cls, unable: /unable/.test(cls)};
  };
  const input = document.querySelector('#chat-input');
  return {resume: findBtn('发简历'), wechat: findBtn('换微信'), input: !!(input && vis(input))};
})()"""

CONV_EXTRA_JS = r"""(() => {
  const conv = document.querySelector('.chat-conversation');
  const t = conv ? (conv.innerText || '') : '';
  const names = [];
  if (t.includes('医疗设备研发负责人')) names.push('medical');
  if (t.includes('嵌入式软件工程师')) names.push('embedded');
  return {
    sentResume: /已发送给Boss|点击查看附件|已收到您的附件简历|附件简历.{0,16}已发送/.test(t),
    resumeNames: names,
    wechatExchanged: /已交换微信|微信已交换|已添加微信/.test(t),
    hasInterview: /面试邀请|邀请面试|视频面试|现场面试/.test(t),
  };
})()"""

SCAN_DIALOGS_JS = r"""(() => {
  const vis = (e) => e && e.offsetParent !== null;
  const conv = document.querySelector('.chat-conversation');
  if (!conv) return [];
  const cards = [...conv.querySelectorAll('.message-dialog-both, .message-dialog-myself, [class*="message-dialog"]')].filter(vis);
  return cards.map((c) => {
    const btns = [...c.querySelectorAll('.card-btn, button')].filter(vis).map(b => ({
      t: (b.innerText || '').trim(),
      disabled: /disabled/.test(String(b.className || '')) || b.getAttribute('disabled') !== null,
    }));
    return {text: (c.innerText || '').replace(/\s+/g, ' ').slice(0, 240), btns};
  });
})()"""

ACCEPT_DIALOG_JS = r"""(() => {
  const vis = (e) => e && e.offsetParent !== null;
  const conv = document.querySelector('.chat-conversation');
  if (!conv) return false;
  const cards = [...conv.querySelectorAll('.message-dialog-both, .message-dialog-myself, [class*="message-dialog"]')].filter(vis);
  for (const c of cards) {
    const t = c.innerText || '';
    if (!/附件简历|简历/.test(t)) continue;
    const btn = [...c.querySelectorAll('.card-btn, button')].filter(vis).find(b =>
      /^(同意|接受|确定)$/.test((b.innerText || '').trim()) &&
      !/disabled/.test(String(b.className || '')) && b.getAttribute('disabled') === null);
    if (btn) { btn.click(); return true; }
  }
  return false;
})()"""


def _pick_resume_dialog_js(substr: str) -> str:
    sub = json.dumps(substr, ensure_ascii=False)
    return (
        "((want) => { const vis=(e)=>e&&e.offsetParent!==null; "
        "const dlg=[...document.querySelectorAll('.choose-resume-dialog')].find(vis); "
        "if(!dlg) return null; "
        "const items=[...dlg.querySelectorAll('.resume-list li.list-item, li.list-item')].filter(vis); "
        "const names=items.map(li=>(li.querySelector('.resume-name')?.innerText||li.innerText||'').replace(/\\s+/g,' ').trim()); "
        "let picked=-1; "
        "items.forEach((li,i)=>{ li.removeAttribute('data-boss-pick'); const name=(li.querySelector('.resume-name')?.innerText||li.innerText||''); "
        "if(picked<0 && name.indexOf(want)>=0){ picked=i; li.setAttribute('data-boss-pick','1'); } }); "
        "const btn=dlg.querySelector('.btn-confirm, button.btn-sure-v2, button'); "
        "return {names, picked, btnDisabled: btn ? (/disabled/.test(String(btn.className||'')) || btn.disabled === true) : true}; "
        f"}})({sub})"
    )


def _close_choose_dialog(cdp: ChromeCDP) -> None:
    try:
        cdp.eval("""(() => {
            const dlg = [...document.querySelectorAll('.choose-resume-dialog')].find(e => e.offsetParent !== null);
            if (!dlg) return false;
            const wrap = dlg.closest('.boss-popup__wrapper') || document;
            const c = [...wrap.querySelectorAll('.boss-popup__close, .icon-close')].find(e => e.offsetParent !== null);
            if (c) { c.click(); return true; }
            return false;
        })()""")
    except Exception:
        pass


def _confirm_choose_dialog(cdp: ChromeCDP, cfg: dict, resume_type: str) -> tuple:
    """如果当前打开了「请选择要发送的简历」弹窗，选中目标附件并点发送。返回 (ok, detail)。"""
    sub = str((cfg.get("resume_map") or DEFAULT_CONFIG["resume_map"]).get(resume_type) or "")
    dlg = None
    for _ in range(10):
        time.sleep(0.4)
        try:
            dlg = cdp.eval(_pick_resume_dialog_js(sub))
        except Exception:
            dlg = None
        if dlg and dlg.get("names"):
            break
    if not dlg:
        return False, "未弹出选择简历窗口"
    names = dlg.get("names") or []
    if dlg.get("picked", -1) < 0:
        _log(f"[resume] 弹窗里没有匹配“{sub}”的附件：{names}")
        _close_choose_dialog(cdp)
        return False, f"附件列表中没有 {sub}（现有：{names}）"
    try:
        cdp.eval("(() => { const li=document.querySelector('[data-boss-pick=\"1\"]'); if (li) li.click(); })()")
        time.sleep(0.45)
        ready = cdp.eval("(() => { const dlg=document.querySelector('.choose-resume-dialog'); if(!dlg) return false; const btn=dlg.querySelector('.btn-confirm, button.btn-sure-v2, button'); if(!btn) return false; if(/disabled/.test(String(btn.className||'')) || btn.disabled===true) return false; btn.click(); return true; })()")
        if not ready:
            time.sleep(0.4)
            ready = cdp.eval("(() => { const dlg=document.querySelector('.choose-resume-dialog'); if(!dlg) return false; const btn=dlg.querySelector('.btn-confirm, button.btn-sure-v2, button'); if(!btn) return false; if(/disabled/.test(String(btn.className||'')) || btn.disabled===true) return false; btn.click(); return true; })()")
        if not ready:
            _close_choose_dialog(cdp)
            return False, "发送按钮不可点（未选中附件？）"
    except Exception as exc:
        _log(f"[resume] 选择/发送附件失败: {exc}")
        _close_choose_dialog(cdp)
        return False, f"选择/发送附件失败: {exc}"
    time.sleep(1.8)
    left = False
    try:
        left = bool(cdp.eval("(() => { const dlg=[...document.querySelectorAll('.choose-resume-dialog')].find(e=>e.offsetParent!==null); return !!dlg; })()"))
    except Exception:
        pass
    if left:
        _log("[resume] 选择简历窗口未关闭，可能仍在加载/需再次点击")
    return True, f"已发送附件简历：{sub}"


def _send_resume_attachment(cdp: ChromeCDP, cfg: dict, resume_type: str) -> tuple:
    """在当前会话里通过「发简历」按钮发送指定附件简历。返回 (status, detail)：status ∈ sent/unavailable/failed。"""
    tb = cdp.eval(TOOLBAR_JS) or {}
    r = tb.get("resume")
    if not r:
        return "failed", "未找到发简历按钮"
    if r.get("unable"):
        return "unavailable", "发简历按钮暂不可用"
    try:
        cdp.eval("(() => { const el=[...document.querySelectorAll('.toolbar-btn')].filter(e=>e.offsetParent!==null && (e.innerText||'').trim()==='发简历').pop(); if (el) el.click(); })()")
    except Exception as exc:
        return "failed", f"点击发简历失败: {exc}"
    ok, detail = _confirm_choose_dialog(cdp, cfg, resume_type)
    return ("sent" if ok else "failed"), detail


def _request_wechat(cdp: ChromeCDP) -> bool:
    tb = cdp.eval(TOOLBAR_JS) or {}
    w = tb.get("wechat")
    if not w or w.get("unable"):
        return False
    try:
        cdp.eval("(() => { const el=[...document.querySelectorAll('.btn-weixin, .toolbar-btn')].filter(e=>e.offsetParent!==null && (e.innerText||'').trim()==='换微信').pop(); if (el) el.click(); })()")
    except Exception:
        return False
    time.sleep(1.0)
    try:
        ok = cdp.eval("""(() => {
            const pop = document.querySelector('.panel-wechat');
            if (!pop || pop.offsetParent === null) return false;
            const btn = [...pop.querySelectorAll('.btn-sure-v2, .btn, button, span')].find(e => /^确定$/.test((e.innerText || '').trim()));
            if (!btn) return false;
            btn.click();
            return true;
        })()""")
    except Exception:
        ok = False
    time.sleep(0.8)
    return bool(ok)


def _get_boss_data(cdp: ChromeCDP) -> dict:
    """从页面刚发出的 getBossData 请求里拿到 bossId/securityId 并回放，获得岗位信息与 encryptJobId。"""
    try:
        urls = cdp.eval("performance.getEntriesByType('resource').map(e=>e.name).filter(n=>n.indexOf('/wapi/zpchat/geek/getBossData')>=0)")
    except Exception:
        urls = None
    if not urls:
        return {}
    url = urls[-1]
    expr = ("(async (u) => { const r = await fetch(u, {credentials:'include', headers:{'X-Requested-With':'XMLHttpRequest','Accept':'application/json'}}); "
            "const j = await r.json(); return JSON.stringify(j); })(" + json.dumps(url) + ")")
    try:
        raw = cdp.eval(expr, timeout=20)
        data = json.loads(raw) if isinstance(raw, str) else (raw or {})
    except Exception as exc:
        _log(f"[job] 获取 getBossData 失败: {exc}")
        return {}
    if data.get("code") != 0:
        return {}
    zp = data.get("zpData") or {}
    boss = zp.get("data") or {}
    job = zp.get("job") or {}
    return {
        "bossName": boss.get("name") or "",
        "company": boss.get("companyName") or job.get("brandName") or "",
        "bossTitle": boss.get("title") or "",
        "encryptJobId": boss.get("encryptJobId") or "",
        "bothTalked": bool(boss.get("bothTalked")),
        "jobId": job.get("jobId") or "",
        "jobName": job.get("jobName") or "",
        "salaryDesc": job.get("salaryDesc") or "",
        "brandName": job.get("brandName") or "",
        "locationName": job.get("locationName") or "",
        "degreeName": job.get("degreeName") or "",
        "experienceName": job.get("experienceName") or "",
    }


def _fetch_job_desc(cdp: ChromeCDP, cfg: dict, state: dict, encrypt_job_id: str, seed: dict | None = None) -> str:
    """读取并缓存职位详情(JD)。需要离开聊天页导航到职位详情页，调用方随后需重新回到聊天页。"""
    if not encrypt_job_id:
        return ""
    jobs = state.setdefault("jobs", {})
    cached = jobs.get(encrypt_job_id) or {}
    if cached.get("jd"):
        return cached["jd"]
    url = f"https://www.zhipin.com/job_detail/{encrypt_job_id}.html"
    goto(cdp, url, 5500)
    jd = ""
    for attempt in range(2):
        try:
            jd = cdp.eval(r"""(() => {
                const clean = (s) => (s || '').replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
                const parts = [];
                for (const sel of ['.job-detail-section .job-sec-text', '.job-detail-section', '.job-detail-box']) {
                    const els = [...document.querySelectorAll(sel)].filter(e => e.offsetParent !== null);
                    if (els.length) {
                        els.forEach(e => { const t = clean(e.innerText); if (t && !parts.includes(t)) parts.push(t); });
                        if (parts.length) break;
                    }
                }
                let text = clean(parts.join('\n'));
                if (!text) {
                    const body = clean(document.body.innerText || '');
                    const idx = body.search(/职位描述|岗位职责|任职要求/);
                    if (idx >= 0) text = body.slice(idx, idx + 3000);
                }
                return text.slice(0, 4000);
            })()""") or ""
        except Exception as exc:
            _log(f"[job] 读取职位详情失败: {exc}")
            jd = ""
        if jd:
            break
        time.sleep(2.0)
    record = dict(seed or {})
    record.update({"jd": jd, "updated_at": int(time.time())})
    jobs[encrypt_job_id] = record
    save_state(state)
    _log(f"[job] 岗位 {seed.get('jobName') if seed else encrypt_job_id} JD 长度={len(jd)}")
    return jd


def _item_center(cdp: ChromeCDP, idx: int):
    try:
        return cdp.eval(f"""(() => {{
            const el = document.querySelector('[data-boss-auto-idx="{int(idx)}"]');
            if (!el) return null;
            el.scrollIntoView({{block: 'center'}});
            const r = el.getBoundingClientRect();
            return {{x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 30), w: r.width, h: r.height}};
        }})()""")
    except Exception:
        return None


FIND_INPUT_JS = r"""(() => {
  const sels = ['#chat-input', "[class*='chat-input'] [contenteditable='true']",
                ".chat-input [contenteditable='true']", "div[contenteditable='true']", "textarea"];
  let el = null, sel = '';
  for (const s of sels) {
    const list = [...document.querySelectorAll(s)].filter(e => e.offsetParent !== null);
    if (list.length) { el = list[list.length - 1]; sel = s; break; }
  }
  if (!el) return null;
  el.setAttribute('data-boss-chat-input', '1');
  el.scrollIntoView({block: 'center'});
  const r = el.getBoundingClientRect();
  return {tag: el.tagName, sel, x: r.left + r.width / 2, y: r.top + r.height / 2,
          editable: !!el.isContentEditable};
})()"""

SELECT_INPUT_JS = r"""(() => {
  const el = document.querySelector('[data-boss-chat-input="1"]');
  if (!el) return false;
  el.focus();
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    try { el.select(); document.execCommand('delete'); } catch (e) {}
  } else {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    try { document.execCommand('delete'); } catch (e) {}
  }
  return true;
})()"""

INPUT_TEXT_JS = r"""(() => {
  const el = document.querySelector('[data-boss-chat-input="1"]');
  if (!el) return '';
  return el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? (el.value || '') : (el.innerText || '');
})()"""


def _send_reply(cdp: ChromeCDP, text: str, cfg: dict) -> bool:
    try:
        box = cdp.eval(FIND_INPUT_JS)
    except Exception as exc:
        _log(f"[reply] 查找输入框失败: {exc}")
        box = None
    if not box:
        _log("[reply] 找不到聊天输入框")
        debug_dump(cdp, cfg, "no-input")
        return False
    try:
        cdp.click_at(box["x"], box["y"])
        time.sleep(0.35)
    except Exception as exc:
        _log(f"[reply] 点击输入框失败: {exc}")
    try:
        cdp.eval(SELECT_INPUT_JS)
        time.sleep(0.15)
    except Exception:
        pass
    # 分段输入，接近真人打字节奏
    i = 0
    while i < len(text):
        step = random.randint(2, 4)
        chunk = text[i:i + step]
        try:
            cdp.insert_text(chunk)
        except Exception as exc:
            _log(f"[reply] 输入失败: {exc}")
            return False
        i += step
        time.sleep(random.uniform(0.06, 0.16))
    time.sleep(random.uniform(0.3, 0.8))
    try:
        cdp.press_enter()
    except Exception as exc:
        _log(f"[reply] 回车发送失败: {exc}")
    time.sleep(0.9)
    try:
        remaining = (cdp.eval(INPUT_TEXT_JS) or "").strip()
    except Exception:
        remaining = ""
    if remaining:
        # 回车没发出：点发送按钮
        try:
            cdp.eval(r"""(() => {
                const cands = [...document.querySelectorAll('button, [class*="send"]')].filter(e => e.offsetParent !== null);
                const btn = cands.find(e => /发送/.test(e.innerText || '')) || cands.find(e => /send/i.test(String(e.className || '')));
                if (btn) { const r = btn.getBoundingClientRect(); btn.setAttribute('data-boss-send-btn', '1'); btn.dataset.x = r.left + r.width/2; btn.dataset.y = r.top + r.height/2; return true; }
                return false;
            })()""")
            coords = cdp.eval("(() => { const b = document.querySelector('[data-boss-send-btn=\"1\"]'); return b ? {x: +b.dataset.x, y: +b.dataset.y} : null; })()")
            if coords:
                cdp.click_at(coords["x"], coords["y"])
            else:
                cdp.eval(r"""(() => {
                    const btn = [...document.querySelectorAll('button, [class*="send"]')].find(e => e.offsetParent !== null && /发送/.test(e.innerText || ''));
                    if (btn) btn.click();
                })()""")
            time.sleep(0.9)
        except Exception as exc:
            _log(f"[reply] 点击发送按钮失败: {exc}")
    return True


def _click_conversation_item(cdp: ChromeCDP, name: str, company: str = ""):
    """在当前会话列表里按名字(+公司)定位并点击会话；返回 (ok, item)。"""
    items = cdp.eval(SCAN_LIST_JS) or []
    target = None
    for it in items:
        if it.get("name") == name and (not company or (company or "")[:6] in (it.get("company") or "") or (it.get("company") or "")[:6] in company):
            target = it
            break
    if not target:
        for it in items:
            if it.get("name") == name:
                target = it
                break
    if not target:
        return False, None
    try:
        cdp.eval("performance.clearResourceTimings()")
    except Exception:
        pass
    ok = False
    try:
        ok = bool(cdp.eval(f"""(() => {{
            const el = document.querySelector('[data-boss-auto-idx="{int(target['idx'])}"]');
            if (!el) return false;
            el.scrollIntoView({{block: 'center'}});
            const t = el.querySelector('.friend-content') || el;
            t.click();
            return true;
        }})()"""))
    except Exception as exc:
        _log(f"[reply] 点击会话 {name} 失败: {exc}")
    return ok, target


def _wait_conv_messages(cdp: ChromeCDP, name: str, tries: int = 8) -> dict:
    data = {"messages": []}
    for _ in range(tries):
        try:
            data = cdp.eval(f"({SCAN_MESSAGES_JS})({json.dumps(name, ensure_ascii=False)})") or {"messages": []}
        except Exception:
            data = {"messages": []}
        if data.get("messages"):
            break
        time.sleep(0.5)
    return data


def _has_accept_resume_dialog(dialogs: list) -> bool:
    for d in dialogs or []:
        if "简历" not in (d.get("text") or ""):
            continue
        for b in d.get("btns") or []:
            if b.get("t") in ("同意", "接受", "确定") and not b.get("disabled"):
                return True
    return False


def _find_accept_resume_dialog_text(dialogs: list) -> str:
    for d in dialogs or []:
        if "简历" in (d.get("text") or "") and _has_accept_resume_dialog([d]):
            return d.get("text") or ""
    return ""


def do_reply(cdp: ChromeCDP, cfg: dict, state: dict, dry_run: bool = False) -> dict:
    result = {"checked": 0, "replied": [], "resumes": [], "wechats": [], "skipped": []}
    inbox_cache = {"messages": None}
    goto(cdp, cfg.get("chat_url") or DEFAULT_CONFIG["chat_url"], 5000)
    info = check_login(cdp)
    _log(f"[reply] 登录检测: logged={info.get('logged')} login_required={info.get('login_required')}")
    if info.get("login_required") or not info.get("logged"):
        raise NotLoggedIn("BOSS 直聘登录已失效，需要重新扫码登录")
    cdp.wait_for("!!document.querySelector('.chat-user .user-list li, .user-list li')", timeout=6)
    targets = cdp.eval(SCAN_LIST_JS) or []
    _log(f"[reply] 会话列表数量: {len(targets)}")
    if not targets:
        debug_dump(cdp, cfg, "no-list")
        _log("[warn] 未能识别会话列表；如页面是空的说明还没有 Boss 联系过你")
        return result

    convs = state["conversations"]
    reply_backlog = bool(cfg.get("reply_backlog"))
    names_seen: dict[str, int] = {}
    for item in targets:
        names_seen[item["name"]] = names_seen.get(item["name"], 0) + 1

    def preview_key(it: dict) -> str:
        return f"{it.get('preview', '')}\x1f{it.get('badge', '')}"

    pending = []
    for item in targets:
        base_key = f"{item['name']}|{item['company']}"
        if names_seen.get(item["name"], 0) > 1:
            base_key += f"|{item['idx']}"
        key = base_key
        prev = convs.get(key) or {}
        badge = item.get("badge") or ""
        pkey = preview_key(item)
        changed = bool(prev) and prev.get("preview") != pkey
        first_seen = not bool(prev)
        if first_seen and (not badge or not reply_backlog):
            convs[key] = {"name": item["name"], "company": item.get("company", ""),
                          "preview": pkey, "baseline_only": True,
                          "baseline_skip": bool(badge),
                          "updated_at": int(time.time())}
            continue
        if prev.get("baseline_skip") and not changed:
            continue
        if badge or changed:
            pending.append((key, item, prev))
        elif prev.get("preview") != pkey:
            convs[key]["preview"] = pkey
    save_state(state)
    _log(f"[reply] 待检查会话: {len(pending)} -> {[p[1]['name'] for p in pending]}")

    max_replies = int(cfg.get("max_replies_per_run") or 8)
    resume_map = cfg.get("resume_map") or DEFAULT_CONFIG["resume_map"]
    actions_done = 0
    for key, item, prev in pending:
        if actions_done >= max_replies:
            _log(f"[reply] 达到单次处理上限 {max_replies}，剩余留到下次")
            break
        if dry_run and len(result["replied"]) >= 6:
            _log("[reply] dry-run 已检查 6 个会话，停止")
            break
        result["checked"] += 1
        name = item["name"]
        company = item.get("company", "")
        ok_click, _ = _click_conversation_item(cdp, name, company)
        if not ok_click:
            _log(f"[reply] 找不到会话 {name} 的列表项")
            continue
        time.sleep(1.5)
        data = _wait_conv_messages(cdp, name)
        msgs = data.get("messages") or []
        text_msgs = [m for m in msgs if m.get("kind", "text") == "text" and (m.get("text") or "").strip()]
        boss_msgs = [m for m in text_msgs if _is_real_boss_message(m, name)]
        header = (data.get("header") or "").strip()
        boss_job = _get_boss_data(cdp) or {}
        if not boss_job:
            time.sleep(0.8)
            boss_job = _get_boss_data(cdp) or {}
        job_name = boss_job.get("jobName") or header[:80]
        company_name = boss_job.get("company") or boss_job.get("brandName") or company
        try:
            extra = cdp.eval(CONV_EXTRA_JS) or {}
        except Exception:
            extra = {}
        try:
            dialogs = cdp.eval(SCAN_DIALOGS_JS) or []
        except Exception:
            dialogs = []
        accept_dialog = _has_accept_resume_dialog(dialogs)
        dialog_text = _find_accept_resume_dialog_text(dialogs) if accept_dialog else ""
        last_text = text_msgs[-1] if text_msgs else None
        new_boss_text = bool(last_text and not last_text.get("mine") and boss_msgs and boss_msgs[-1].get("mid") == last_text.get("mid"))
        _log(f"[reply] 会话 {name}（{company_name} / {job_name}）: 消息={len(msgs)} 文本={len(text_msgs)} "
             f"Boss文本={len(boss_msgs)} 新Boss文本={new_boss_text} 简历请求={accept_dialog} "
             f"已发简历={bool(extra.get('sentResume'))} {extra.get('resumeNames')} 换微信={bool(extra.get('wechatExchanged'))}")
        if not new_boss_text and not accept_dialog:
            convs.setdefault(key, {})["preview"] = preview_key(item)
            convs[key]["updated_at"] = int(time.time())
            if text_msgs and text_msgs[-1].get("mine"):
                convs[key]["handled_hash"] = hashlib.sha1(
                    "\n".join(m.get("text", "") for m in boss_msgs).encode("utf-8")).hexdigest()
            save_state(state)
            continue

        fingerprint_src = "\n".join(m.get("text", "") for m in boss_msgs) + ("\x1fDIALOG:" + dialog_text if accept_dialog else "")
        fingerprint = hashlib.sha1(fingerprint_src.encode("utf-8")).hexdigest()
        if prev.get("handled_hash") == fingerprint and not accept_dialog:
            _log(f"[reply] 会话 {name}: 该消息已处理过，跳过")
            convs.setdefault(key, {})["preview"] = preview_key(item)
            save_state(state)
            continue

        # 之前 AI 拿不准、已推送到消息中心的问题：等待用户回答；已回答则用回答作为回复内容。
        pending_decision = None
        answered_via_inbox = False
        pending_q = prev.get("pending_question") or {}
        if pending_q and pending_q.get("fingerprint") == fingerprint:
            if inbox_cache["messages"] is None:
                inbox_cache["messages"] = _inbox_messages(cfg)
            answer_text = _inbox_answer_for(
                inbox_cache["messages"], int(pending_q.get("question_id") or 0))
            if not answer_text:
                _log(f"[reply] 会话 {name}: 已提问，等待你在消息中心回复（问题 id={pending_q.get('question_id')}）")
                convs.setdefault(key, {})["preview"] = preview_key(item)
                convs[key]["updated_at"] = int(time.time())
                save_state(state)
                result["skipped"].append({"name": name, "reason": "等待你回答"})
                continue
            _log(f"[reply] 会话 {name}: 收到你在消息中心的回答：{answer_text[:120]!r}")
            answered_via_inbox = True
            pending_decision = {
                "action": "reply",
                "resume": pending_q.get("resume") or cfg.get("default_resume") or "medical",
                "reply": answer_text,
                "reason": "user answer via inbox",
            }

        # 先获取该岗位 JD（若未缓存，需要暂离聊天页；之后回到聊天页重新打开该会话）
        encrypt_job_id = boss_job.get("encryptJobId") or ""
        if not encrypt_job_id:
            m_job = re.search(r"jobId=([A-Za-z0-9_~-]+)", "")  # 占位，无 jobId 时只能用 header
        jd = ""
        jobs = state.setdefault("jobs", {})
        if encrypt_job_id:
            cached = jobs.get(encrypt_job_id) or {}
            if cached.get("jd"):
                jd = cached["jd"]
            else:
                seed = {k: boss_job.get(k) for k in ("jobName", "brandName", "company", "salaryDesc", "locationName", "degreeName", "experienceName") if boss_job.get(k)}
                jd = _fetch_job_desc(cdp, cfg, state, encrypt_job_id, seed=seed)
                goto(cdp, cfg.get("chat_url") or DEFAULT_CONFIG["chat_url"], 5000)
                ok2, _ = False, None
                for _attempt in range(2):
                    cdp.wait_for("!!document.querySelector('.chat-user .user-list li, .user-list li')", timeout=5)
                    ok2, _ = _click_conversation_item(cdp, name, company_name)
                    if ok2:
                        break
                    goto(cdp, cfg.get("chat_url") or DEFAULT_CONFIG["chat_url"], 4000)
                if not ok2:
                    _log(f"[reply] 会话 {name}: 读取 JD 后未能重新打开会话，跳过本次")
                    continue
                time.sleep(1.4)
                data = _wait_conv_messages(cdp, name)
                try:
                    extra = cdp.eval(CONV_EXTRA_JS) or extra
                except Exception:
                    pass
                try:
                    dialogs = cdp.eval(SCAN_DIALOGS_JS) or []
                except Exception:
                    pass
                accept_dialog = _has_accept_resume_dialog(dialogs)
                dialog_text = _find_accept_resume_dialog_text(dialogs) if accept_dialog else ""
        job_ctx = dict(boss_job)
        job_ctx["jobName"] = job_name
        job_ctx["brandName"] = company_name
        last_boss_text = boss_msgs[-1].get("text", "") if boss_msgs else dialog_text[:120]
        if pending_decision is not None:
            decision = pending_decision
        else:
            decision = analyze_and_reply(cfg, name, job_ctx, jd, text_msgs, last_boss_text)
        resume_type = decision.get("resume") or cfg.get("default_resume") or "medical"
        if decision.get("action") == "ask_user":
            question_text = str(decision.get("question") or "").strip()
            if dry_run:
                _log(f"[reply] 会话 {name}: dry-run 需要你回答：{question_text[:120]}")
                result["skipped"].append({"name": name, "reason": "需要你回答（dry-run）",
                                          "question": question_text})
                continue
            published = publish_inbox(
                cfg,
                kind="question",
                body=question_text,
                require_reply=True,
                payload={
                    "title": f"{name}（{company_name} / {job_name}）",
                    "draft": decision.get("draft") or "",
                    "options": decision.get("options") or [],
                    "conversation_key": key,
                    "boss_name": name,
                    "company": company_name,
                    "job": job_name,
                    "boss_message": last_boss_text,
                },
            )
            question_id = ((published or {}).get("message") or {}).get("id")
            if not published or not question_id:
                _log(f"[reply] 会话 {name}: 问题推送到消息中心失败，暂不发送回复")
                result["skipped"].append({"name": name, "reason": "消息中心推送失败"})
                continue
            convs.setdefault(key, {})
            convs[key]["pending_question"] = {
                "question_id": int(question_id),
                "fingerprint": fingerprint,
                "question": question_text,
                "draft": decision.get("draft") or "",
                "resume": resume_type,
                "asked_at": int(time.time()),
            }
            convs[key]["preview"] = preview_key(item)
            convs[key]["updated_at"] = int(time.time())
            save_state(state)
            if last_boss_text:
                journal("boss_message", key=key, name=name, company=company_name, job=job_name,
                        text=last_boss_text)
            journal("question_asked", key=key, name=name, company=company_name, job=job_name,
                    question=question_text)
            result["skipped"].append({"name": name, "reason": "已推送问题，等待你回答"})
            _log(f"[reply] 会话 {name}: 已推送问题到消息中心（id={question_id}）：{question_text[:100]}")
            continue
        reply_text = decision.get("reply") or "简历发您了，方便的话加个微信细聊？"
        resume_file = resume_map.get(resume_type, resume_type)
        _log(f"[reply] 会话 {name}: 选简历={resume_type}（{resume_file}） 拟回复={reply_text!r} | {decision.get('reason', '')[:100]}")
        if dry_run:
            result["replied"].append({"name": name, "boss_message": last_boss_text, "reply": reply_text,
                                      "resume": resume_type, "wechat": bool(cfg.get("wechat_prompt", True)),
                                      "dry_run": True})
            continue
        actions_done += 1
        if last_boss_text:
            journal("boss_message", key=key, name=name, company=company_name, job=job_name, text=last_boss_text)
        if accept_dialog:
            journal("resume_request", key=key, name=name, company=company_name, job=job_name, text=dialog_text[:120])

        already_sent_names = set(extra.get("resumeNames") or [])
        already_sent = bool(extra.get("sentResume") or already_sent_names)
        resume_sent_now = False

        # 1) 处理 Boss 的「请求附件简历」卡片
        if accept_dialog:
            clicked = False
            try:
                clicked = bool(cdp.eval(ACCEPT_DIALOG_JS))
            except Exception as exc:
                _log(f"[reply] 点击同意简历请求失败: {exc}")
            if clicked:
                _log(f"[reply] 会话 {name}: 已点击同意简历请求")
                time.sleep(1.4)
                ok_dlg, detail = _confirm_choose_dialog(cdp, cfg, resume_type)
                if ok_dlg:
                    resume_sent_now = True
                    result["resumes"].append({"name": name, "resume": resume_type, "file": resume_file})
                    journal("resume_sent", key=key, name=name, company=company_name, job=job_name,
                            resume=resume_type, file=resume_file, via="request_dialog")
                    _log(f"[reply] 会话 {name}: {detail}")
                else:
                    _log(f"[reply] 会话 {name}: 同意后未出现/未完成选简历弹窗（{detail}）")
                time.sleep(1.0)
                try:
                    extra2 = cdp.eval(CONV_EXTRA_JS) or {}
                    already_sent_names |= set(extra2.get("resumeNames") or [])
                    already_sent = bool(extra2.get("sentResume") or already_sent_names)
                except Exception:
                    pass

        # 2) 通过「发简历」按钮推送附件简历（会话里还没发过简历时）
        if not already_sent and not resume_sent_now:
            st, detail = _send_resume_attachment(cdp, cfg, resume_type)
            if st == "sent":
                resume_sent_now = True
                result["resumes"].append({"name": name, "resume": resume_type, "file": resume_file})
                journal("resume_sent", key=key, name=name, company=company_name, job=job_name,
                        resume=resume_type, file=resume_file, via="toolbar")
                _log(f"[reply] 会话 {name}: {detail}")
            elif st == "unavailable":
                _log(f"[reply] 会话 {name}: 发简历按钮暂不可用，先发文字回复后再试")
            else:
                _log(f"[reply] 会话 {name}: 发送简历失败：{detail}")
                journal("resume_failed", key=key, name=name, company=company_name, job=job_name,
                        resume=resume_type, detail=detail)
        elif already_sent:
            _log(f"[reply] 会话 {name}: 会话里已有发过的简历（{sorted(already_sent_names)}），不重复发送")

        # 3) 发送文字回复（已在文字里说明发简历+引导加微信）
        time.sleep(random.uniform(float(cfg.get("reply_delay_min_sec") or 1.2),
                                  float(cfg.get("reply_delay_max_sec") or 3.5)))
        ok_text = _send_reply(cdp, reply_text, cfg)
        time.sleep(int(cfg.get("after_send_wait_ms") or 1800) / 1000.0)
        verified = True
        try:
            after = cdp.eval(f"({SCAN_MESSAGES_JS})({json.dumps(name, ensure_ascii=False)})") or {}
            amsgs = after.get("messages") or []
            head = reply_text[:8]
            verified = any(m.get("mine") and head in (m.get("text") or "") for m in amsgs[-4:])
        except Exception:
            verified = ok_text
        if ok_text and verified:
            _log(f"[reply] 会话 {name}: 已发送文字回复")
            journal("reply_sent", key=key, name=name, company=company_name, job=job_name, text=reply_text)
            result["replied"].append({"name": name, "company": company_name, "job": job_name,
                                      "boss_message": last_boss_text, "reply": reply_text,
                                      "resume": resume_type if resume_sent_now else ""})
        else:
            _log(f"[reply] 会话 {name}: 文字回复可能发送失败 ok={ok_text} verified={verified}")
            debug_dump(cdp, cfg, "send-failed")
            journal("reply_failed", key=key, name=name, company=company_name, job=job_name,
                    text=reply_text, detail=f"ok={ok_text} verified={verified}")
            result["skipped"].append({"name": name, "reason": "文字发送失败"})

        # 4) 文字回复后如果还没发出简历，再试一次（有时发第一句话后按钮才可用）
        if not already_sent and not resume_sent_now:
            time.sleep(1.0)
            st, detail = _send_resume_attachment(cdp, cfg, resume_type)
            if st == "sent":
                resume_sent_now = True
                result["resumes"].append({"name": name, "resume": resume_type, "file": resume_file})
                journal("resume_sent", key=key, name=name, company=company_name, job=job_name,
                        resume=resume_type, file=resume_file, via="toolbar_after_reply")
                _log(f"[reply] 会话 {name}: {detail}")
            else:
                _log(f"[reply] 会话 {name}: 文字回复后仍无法发送简历（{st}: {detail}），等对方回复后再试")

        # 5) 请求交换微信（双方同意后即可在平台内看到微信）
        wechat_requested = False
        if cfg.get("wechat_prompt", True) and not extra.get("wechatExchanged") and not prev.get("wechat_requested"):
            try:
                wechat_requested = _request_wechat(cdp)
            except Exception as exc:
                _log(f"[reply] 请求换微信失败: {exc}")
            if wechat_requested:
                _log(f"[reply] 会话 {name}: 已发起换微信请求")
                result["wechats"].append(name)
                journal("wechat_request", key=key, name=name, company=company_name, job=job_name)
            else:
                _log(f"[reply] 会话 {name}: 换微信按钮当前不可用（可能需对方回复/已交换）")

        # 6) 更新状态与列表预览
        convs.setdefault(key, {})
        had_pending_question = bool(convs[key].pop("pending_question", None))
        if answered_via_inbox or had_pending_question:
            publish_inbox(
                cfg,
                kind="result",
                body=f"已回复 {name}（{company_name} / {job_name}）：{reply_text}",
                payload={"conversation_key": key, "boss_name": name,
                         "company": company_name, "job": job_name, "reply": reply_text},
                sender_id="BOSS 助手",
            )
        convs[key]["handled_hash"] = fingerprint
        convs[key]["last_reply"] = reply_text
        convs[key]["last_boss_message"] = last_boss_text
        convs[key]["updated_at"] = int(time.time())
        convs[key]["baseline_only"] = False
        convs[key]["baseline_skip"] = False
        sent_types = set(already_sent_names)
        if resume_sent_now:
            sent_types.add(resume_type)
        if sent_types:
            convs[key]["resumes_sent"] = sorted(sent_types)
        if wechat_requested:
            convs[key]["wechat_requested"] = int(time.time())
        try:
            time.sleep(0.6)
            fresh = cdp.eval(SCAN_LIST_JS) or []
            for it in fresh:
                if it["name"] == name and (it["company"] == item.get("company") or not item.get("company")):
                    convs[key]["preview"] = preview_key(it)
                    break
        except Exception:
            pass
        save_state(state)
    return result


# ---------------------------------------------------------------- 每日找海外岗位并投递

SCAN_JOBS_JS = r"""(() => {
  const vis = (e) => e && e.offsetParent !== null;
  const cards = [...document.querySelectorAll('.rec-job-list li.job-card-box')].filter(vis);
  return cards.map((c) => {
    const a = c.querySelector('a.job-name');
    const href = a ? (a.getAttribute('href') || '') : '';
    const m = href.match(/job_detail\/([^.?]+)\.html/);
    return {
      name: (a ? a.innerText : '').trim().slice(0, 100),
      href,
      encryptJobId: m ? m[1] : '',
      salary: ((c.querySelector('.job-salary') || {}).innerText || '').trim(),
      tags: [...c.querySelectorAll('.tag-list li')].map(x => (x.innerText || '').trim()),
      company: ((c.querySelector('.boss-name') || {}).innerText || '').trim(),
      loc: ((c.querySelector('.company-location') || {}).innerText || '').trim(),
    };
  }).filter(x => x.encryptJobId && x.name);
})()"""

SCAN_JOB_DETAIL_JS = r"""(() => {
  const vis = (e) => e && e.offsetParent !== null;
  const clean = (s) => (s || '').replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  let jd = '';
  const sec = [...document.querySelectorAll('.job-detail-section .job-sec-text, .job-sec-text, .job-detail-section')].filter(vis);
  if (sec.length) jd = clean(sec.map(e => e.innerText).join('\n'));
  if (!jd) {
    const body = clean(document.body.innerText || '');
    const i = body.search(/职位描述|岗位职责|任职要求/);
    if (i >= 0) jd = body.slice(i, i + 3500);
  }
  const btnEl = [...document.querySelectorAll('a.btn-startchat, .btn-startchat')].filter(vis).find(e => /沟通/.test(e.innerText || ''));
  const pick = (sels) => { for (const s of sels) { const el = document.querySelector(s); if (el && vis(el)) return (el.innerText || '').trim(); } return ''; };
  return {
    jd: jd.slice(0, 4000),
    title: pick(['.job-banner .name', '.job-name', '.job-info .name', 'h1']) || document.title,
    salary: pick(['.job-banner .salary', '.job-salary', '.salary']),
    company: pick(['.company-info .company-name', '.company-name', '.sider-company .company-name']),
    loc: pick(['.job-banner .text-city', '.job-area', '.location-address']),
    btn: btnEl ? {text: (btnEl.innerText || '').trim(), redirect: btnEl.getAttribute('redirect-url') || '',
                  disabled: /disabled/.test(String(btnEl.className || ''))} : null,
  };
})()"""


PUA_DIGIT_MAP = {chr(0xE031 + i): str(i) for i in range(10)}


def _decode_salary_text(text: str) -> str:
    """BOSS 搜索卡片薪资数字使用 PUA 字体字符（~ 对应 0~9），还原成正常数字。"""
    return "".join(PUA_DIGIT_MAP.get(ch, ch) for ch in (text or ""))


def _salary_meets_expectation(salary_text: str, expected_k: float):
    """解析 BOSS 薪资文本（如 20-35K·13薪），返回 True/False/None（无法解析）。"""
    m = re.search(r"(\d+(?:\.\d+)?)\s*[-~至]\s*(\d+(?:\.\d+)?)\s*K", salary_text or "", re.I)
    if not m:
        return None
    try:
        high = float(m.group(2))
    except ValueError:
        return None
    return high >= expected_k


def do_apply(cdp: ChromeCDP, cfg: dict, state: dict, dry_run: bool = False) -> dict:
    """每天搜索海外/出海/负责人岗位，筛选后投递（立即沟通 + 开场消息 + 尽可能发医高简历）。"""
    import urllib.parse

    result = {"scanned": 0, "candidates": 0, "applied": [], "skipped": [], "errors": []}
    applied = state.setdefault("applied_jobs", {})
    if not isinstance(applied, dict):
        applied = {}
        state["applied_jobs"] = applied
    today = time.strftime("%Y-%m-%d")
    max_per_day = int(cfg.get("job_max_per_day") or 5)
    min_score = int(cfg.get("job_min_score") or 60)
    keywords = cfg.get("job_search_keywords") or DEFAULT_CONFIG["job_search_keywords"]
    city = str(cfg.get("job_city") or "100010000")
    today_count = sum(1 for v in applied.values() if isinstance(v, dict) and v.get("date") == today)
    _log(f"[apply] 今日已投递 {today_count}/{max_per_day}，开始搜索关键词：{keywords}（城市={city}）")
    if today_count >= max_per_day and not dry_run:
        _log("[apply] 今日投递数量已达上限，跳过")
        return result

    # 1) 搜索并收集候选岗位
    searches = cfg.get("job_searches")
    if not isinstance(searches, list) or not searches:
        searches = [{"keyword": kw, "city": city} for kw in keywords]
    candidates = []
    seen_ids = set()
    for entry in searches:
        if isinstance(entry, dict):
            kw = str(entry.get("keyword") or "").strip()
            qcity = str(entry.get("city") or city)
        else:
            kw = str(entry).strip()
            qcity = city
        if not kw:
            continue
        if len(candidates) >= max(max_per_day * 5, 40):
            break
        url = "https://www.zhipin.com/web/geek/jobs?query=" + urllib.parse.quote(kw) + "&city=" + qcity
        goto(cdp, url, 6500)
        info = check_login(cdp)
        if info.get("login_required"):
            raise NotLoggedIn("BOSS 直聘登录已失效，需要重新扫码登录")
        for _ in range(2):
            try:
                cdp.eval("window.scrollTo(0, document.body.scrollHeight)")
            except Exception:
                pass
            time.sleep(1.2)
        cards = cdp.eval(SCAN_JOBS_JS) or []
        for _c in cards:
            _c["salary"] = _decode_salary_text(_c.get("salary") or "")
        _log(f"[apply] 搜索“{kw}”（城市={qcity}）扫描到 {len(cards)} 个岗位")
        for c in cards:
            jid = c.get("encryptJobId") or ""
            if not jid or jid in seen_ids:
                continue
            seen_ids.add(jid)
            result["scanned"] += 1
            if jid in applied:
                continue
            candidates.append(c)
    result["candidates"] = len(candidates)
    _log(f"[apply] 去重后新候选岗位 {len(candidates)} 个")

    # 2) 逐个岗位：薪资预筛 → 读取 JD → AI 评估 → 打招呼
    expected_k = float(cfg.get("expected_salary_k") or 26)
    bad_title_hints = ("养老", "护工", "护理", "保姆", "照顾老人", "短剧", "小说", "推文", "主播", "保洁", "月嫂", "司机", "外卖", "兼职", "日结", "房产中介")
    max_eval = int(cfg.get("job_max_evaluate_per_run") or 30)
    ai_evaluated = 0
    for c in candidates:
        today_count = sum(1 for v in applied.values() if isinstance(v, dict) and v.get("date") == today)
        if today_count >= max_per_day:
            _log(f"[apply] 已达每日上限 {max_per_day}，停止打招呼")
            break
        if dry_run and (len(result["applied"]) >= max_per_day or ai_evaluated >= 12):
            _log("[apply] dry-run 已评估足够候选，停止")
            break
        if not dry_run and (len(result["applied"]) >= max_per_day or ai_evaluated >= max_eval):
            _log("[apply] 本轮评估数量已达上限，停止")
            break
        if any(h in (c.get("name") or "") for h in bad_title_hints):
            _log(f"[apply] 预过滤明显不相关岗位：{c.get('name')}")
            result["skipped"].append({"name": c.get("name"), "company": c.get("company"), "score": 0})
            journal("job_skip", jobId=c.get("encryptJobId"), name=c.get("name"), company=c.get("company"),
                    score=0, reason="标题明显不相关")
            if not dry_run:
                applied[c["encryptJobId"]] = {"title": c.get("name"), "company": c.get("company"), "date": today,
                                              "ts": int(time.time()), "status": "filtered"}
                save_state(state)
            continue
        sal_ok = _salary_meets_expectation(c.get("salary") or "", expected_k)
        if sal_ok is False:
            _log(f"[apply] 薪资低于预期，跳过：{c.get('name')}（{c.get('salary')}）")
            result["skipped"].append({"name": c.get("name"), "company": c.get("company"), "score": 0})
            journal("job_skip", jobId=c.get("encryptJobId"), name=c.get("name"), company=c.get("company"),
                    score=0, reason=f"薪资低于预期({c.get('salary')})")
            if not dry_run:
                applied[c["encryptJobId"]] = {"title": c.get("name"), "company": c.get("company"), "date": today,
                                              "ts": int(time.time()), "status": "filtered"}
                save_state(state)
            continue
        ai_evaluated += 1
        jid = c["encryptJobId"]
        detail_url = f"https://www.zhipin.com/job_detail/{jid}.html"
        try:
            goto(cdp, detail_url, 5500)
            detail = cdp.eval(SCAN_JOB_DETAIL_JS) or {}
            jd = detail.get("jd") or ""
            if not jd:
                time.sleep(2.0)
                detail = cdp.eval(SCAN_JOB_DETAIL_JS) or detail
                jd = detail.get("jd") or ""
            job_jobs = state.setdefault("jobs", {})
            rec = dict(job_jobs.get(jid) or {})
            detail_sal = _decode_salary_text(detail.get("salary") or "")
            salary_final = detail_sal if re.search(r"\d", detail_sal) else (c.get("salary") or "")
            rec.update({"jobName": c.get("name"), "company": c.get("company"), "salaryDesc": salary_final,
                        "locationName": c.get("loc"), "jd": jd, "updated_at": int(time.time())})
            job_jobs[jid] = rec
            save_state(state)
            job_ctx = {"name": c.get("name"), "company": c.get("company"), "salary": salary_final,
                       "loc": c.get("loc"), "tags": c.get("tags") or [],
                       "jobName": c.get("name"), "brandName": c.get("company"),
                       "salaryDesc": salary_final, "locationName": c.get("loc")}
            ev = evaluate_job(cfg, job_ctx, jd)
            score = int(ev.get("score") or 0)
            relevant = bool(ev.get("relevant")) and score >= min_score
            resume_type = ev.get("resume") if ev.get("resume") in ("medical", "embedded") else _guess_resume_type(cfg, f"{c.get('name')}\n{jd}")
            _log(f"[apply] 评估 {c.get('name')} @ {c.get('company')}（{salary_final}）：score={score} relevant={ev.get('relevant')} 简历={resume_type} -> {'投递' if relevant else '跳过'} | {str(ev.get('reason',''))[:80]}")
            if not relevant:
                result["skipped"].append({"name": c.get("name"), "company": c.get("company"), "score": score})
                journal("job_skip", jobId=jid, name=c.get("name"), company=c.get("company"), score=score,
                        reason=str(ev.get("reason") or "")[:120])
                continue
            opening = ev.get("opening") or "您好，我对这个岗位很感兴趣，我有10年以上软硬件研发和项目管理经验，英语可以工作交流，方便的话加个微信细聊？"
            btn = detail.get("btn") or {}
            btn_text = btn.get("text") or ""
            if "继续沟通" in btn_text or btn.get("disabled"):
                _log(f"[apply] 该岗位已沟通过（按钮：{btn_text}），记录后跳过")
                applied[jid] = {"title": c.get("name"), "company": c.get("company"), "date": today,
                                "ts": int(time.time()), "status": "already_chatted"}
                save_state(state)
                continue
            if dry_run:
                result["applied"].append({"title": c.get("name"), "company": c.get("company"),
                                          "score": score, "opening": opening, "dry_run": True})
                continue
            # 点击「立即沟通」（会自动发出默认打招呼语）
            clicked = False
            try:
                clicked = bool(cdp.eval("""(() => {
                    const a = [...document.querySelectorAll('a.btn-startchat, .btn-startchat')].filter(e => e.offsetParent !== null)
                      .find(e => /立即沟通/.test(e.innerText || '') && !/disabled/.test(String(e.className || '')));
                    if (!a) return false;
                    a.click();
                    return true;
                })()"""))
            except Exception as exc:
                _log(f"[apply] 点击立即沟通失败: {exc}")
            if not clicked:
                _log(f"[apply] 未找到可点击的立即沟通按钮，跳过 {c.get('name')}")
                result["errors"].append({"name": c.get("name"), "error": "no-startchat"})
                continue
            time.sleep(2.4)
            redirect = ""
            try:
                redirect = cdp.eval("""(() => {
                    const a = [...document.querySelectorAll('a.btn-startchat, .btn-startchat')].filter(e => e.offsetParent !== null)[0];
                    if (!a) return '';
                    const u = a.getAttribute('redirect-url') || '';
                    const c = document.querySelector('.boss-popup__close, .boss-dialog__wrapper .icon-close, .boss-popup__wrapper .boss-popup__close');
                    if (c && c.offsetParent !== null) { try { c.click(); } catch (e) {} }
                    return u;
                })()""") or ""
            except Exception:
                redirect = ""
            # 进入聊天页打开该会话
            chat_base = "https://www.zhipin.com"
            if redirect and redirect.startswith("/"):
                goto(cdp, chat_base + redirect, 5500)
            else:
                goto(cdp, cfg.get("chat_url") or DEFAULT_CONFIG["chat_url"], 5500)
            time.sleep(1.5)
            header = ""
            try:
                header = cdp.eval("(document.querySelector('.chat-conversation .top-info-content')?.innerText || '').replace(/\\s+/g, ' ').slice(0, 120)") or ""
            except Exception:
                header = ""
            _log(f"[apply] 进入会话：{header[:80]}")
            # 发开场消息
            _log(f"[apply] 开场消息：{opening!r}")
            ok_text = _send_reply(cdp, opening, cfg)
            time.sleep(int(cfg.get("after_send_wait_ms") or 1800) / 1000.0)
            # 尝试发医高简历（新会话通常按钮不可用，等对方回复后由回复任务补发）
            st, detail_msg = _send_resume_attachment(cdp, cfg, resume_type)
            if st == "sent":
                _log(f"[apply] {detail_msg}")
            else:
                _log(f"[apply] 暂不能直接发附件简历（{st}: {detail_msg}），对方回复后会自动补发对应简历")
            wx_ok = False
            try:
                wx_ok = _request_wechat(cdp)
            except Exception:
                wx_ok = False
            boss_name = ""
            try:
                boss_name = (header.split(" ")[0] if header else "").strip()
            except Exception:
                boss_name = ""
            applied[jid] = {
                "title": c.get("name"), "company": c.get("company"), "salary": c.get("salary"),
                "loc": c.get("loc"), "date": today, "ts": int(time.time()), "status": "applied",
                "boss": boss_name, "opening": opening, "score": score,
                "resume": resume_type, "resume_sent": st == "sent", "wechat_requested": wx_ok,
            }
            save_state(state)
            journal("applied", jobId=jid, title=c.get("name"), company=c.get("company"),
                    salary=c.get("salary"), loc=c.get("loc"), score=score, opening=opening,
                    boss=boss_name, resume=resume_type, resume_sent=st == "sent", wechat_requested=wx_ok,
                    reason=str(ev.get("reason") or "")[:120])
            result["applied"].append({"title": c.get("name"), "company": c.get("company"),
                                      "salary": c.get("salary"), "score": score})
            time.sleep(random.uniform(float(cfg.get("job_apply_delay_min_sec") or 8),
                                      float(cfg.get("job_apply_delay_max_sec") or 18)))
        except NotLoggedIn:
            raise
        except Exception as exc:
            _log(f"[apply] 处理岗位 {c.get('name')} 出错: {exc}")
            result["errors"].append({"name": c.get("name"), "error": str(exc)[:120]})
    save_state(state)
    _log(f"[apply] 完成：扫描={result['scanned']} 候选={result['candidates']} 投递={len(result['applied'])} 跳过={len(result['skipped'])}")
    return result


# ---------------------------------------------------------------- 每日 22:00 汇报邮件

def _read_journal(date_str: str) -> list:
    rows = []
    try:
        with open(JOURNAL_PATH, "r", encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                if rec.get("date") == date_str:
                    rows.append(rec)
    except OSError:
        pass
    return rows


def do_report(cfg: dict, state: dict) -> int:
    today = time.strftime("%Y-%m-%d")
    rows = _read_journal(today)
    # 昨天/今天的会话也没有关系：只汇报今天
    lines = [f"BOSS 直聘每日工作汇报（{today}）", ""]

    # 1) 概览
    refresh_rows = [r for r in rows if r.get("event") == "refresh"]
    boss_msgs = [r for r in rows if r.get("event") == "boss_message"]
    replies = [r for r in rows if r.get("event") == "reply_sent"]
    resumes = [r for r in rows if r.get("event") == "resume_sent"]
    wechats = [r for r in rows if r.get("event") == "wechat_request"]
    applied = [r for r in rows if r.get("event") == "applied"]
    skipped_jobs = [r for r in rows if r.get("event") == "job_skip"]
    resume_reqs = [r for r in rows if r.get("event") == "resume_request"]
    failures = [r for r in rows if r.get("event") in ("reply_failed", "resume_failed")]
    lines.append("【今日概览】")
    if refresh_rows:
        r = refresh_rows[-1]
        lines.append(f"- 简历刷新：{'成功' if r.get('ok') else '未生效'} - {r.get('detail', '')}")
    else:
        lines.append("- 简历刷新：今日无记录（任务 08:30 运行）")
    lines.append(f"- 收到 Boss 新消息：{len(boss_msgs)} 条（{len(set(r.get('key') for r in boss_msgs))} 位 Boss）")
    lines.append(f"- 自动回复消息：{len(replies)} 条")
    med_n = sum(1 for r in resumes if r.get("resume") == "medical")
    emb_n = sum(1 for r in resumes if r.get("resume") == "embedded")
    lines.append(f"- 推送附件简历：{len(resumes)} 份（医高简历 {med_n} 份 / 嵌入式软件简历 {emb_n} 份）")
    lines.append(f"- 发起换微信请求：{len(wechats)} 次")
    if resume_reqs:
        lines.append(f"- 对方请求简历：{len(resume_reqs)} 次")
    lines.append(f"- 今日刷简历主动打招呼：{len(applied)} 个岗位（另有 {len(skipped_jobs)} 个不匹配/薪资不符已跳过）")
    if failures:
        lines.append(f"- 异常：{len(failures)} 条（详见 log/boss/boss.log）")
    lines.append("")

    # 2) 今日聊天对象与进展
    conv_events = {}
    for r in rows:
        if r.get("event") in ("boss_message", "reply_sent", "resume_sent", "wechat_request", "resume_request", "reply_failed", "resume_failed"):
            key = r.get("key") or r.get("name") or "未知"
            conv_events.setdefault(key, []).append(r)
    lines.append(f"【今日聊天对象与进展】（共 {len(conv_events)} 位）")
    if not conv_events:
        lines.append("- 今天没有新的 Boss 对话")
    for key, evs in conv_events.items():
        evs.sort(key=lambda x: x.get("ts") or 0)
        first = evs[0]
        name = first.get("name") or key.split("|")[0]
        company = first.get("company") or ""
        job = first.get("job") or ""
        lines.append(f"▪ {name}（{company}｜{job}）")
        sent_resumes = []
        wx = False
        last_kind = ""
        last_reply = ""
        for r in evs:
            et = r.get("event")
            if et == "boss_message":
                lines.append(f"   对方 {r.get('time','')}：{str(r.get('text',''))[:120]}")
                last_kind = "boss"
            elif et == "reply_sent":
                lines.append(f"   我 {r.get('time','')}：{str(r.get('text',''))[:120]}")
                last_reply = r.get("text", "")
                last_kind = "me"
            elif et == "resume_sent":
                f = r.get("file") or ("医高简历" if r.get("resume") == "medical" else "嵌入式软件简历")
                sent_resumes.append(f)
                lines.append(f"   已发附件简历：{f}（{r.get('time','')}）")
            elif et == "resume_request":
                lines.append(f"   对方请求附件简历（{r.get('time','')}）")
            elif et == "wechat_request":
                wx = True
                lines.append(f"   已向对方发起换微信（{r.get('time','')}）")
            elif et == "reply_failed":
                lines.append(f"   ⚠ 自动回复失败（{r.get('time','')}）：{str(r.get('detail',''))[:80]}")
            elif et == "resume_failed":
                lines.append(f"   ⚠ 发简历失败（{r.get('time','')}）：{str(r.get('detail',''))[:80]}")
        # 当前进展判断
        progress = []
        if sent_resumes:
            progress.append("已发简历(" + "/".join(sent_resumes) + ")")
        else:
            progress.append("未发简历")
        progress.append("已请求换微信" if wx else "未换微信")
        if last_kind == "boss":
            progress.append("对方最新消息尚未自动处理，需你留意")
        elif last_kind == "me":
            progress.append("已回复，等待对方回应")
        lines.append("   当前进展：" + "，".join(progress))
        lines.append("")

    # 3) 今日主动投递
    lines.append("【今日刷简历打招呼岗位】")
    if not applied:
        lines.append("- 今日未打招呼新岗位")
    for r in applied:
        lines.append(f"▪ {r.get('title','')} @ {r.get('company','')}（{r.get('salary','')}｜{r.get('loc','')}）匹配度 {r.get('score','')}")
        lines.append(f"   开场白：{str(r.get('opening',''))[:120]}")
        extra = []
        extra.append(("已发" + ("医高简历" if r.get("resume") == "medical" else "嵌入式简历")) if r.get("resume_sent") else "简历待对方回复后补发")
        if r.get("wechat_requested"):
            extra.append("已请求换微信")
        lines.append("   " + "，".join(extra))
    if skipped_jobs:
        lines.append("（已跳过不相关岗位：" + "、".join(f"{x.get('name','')}@{x.get('company','')}" for x in skipped_jobs[:8]) + "）")
    lines.append("")
    lines.append("—— 自动发送自 DragonServer BOSS 直聘助手")

    body = "\n".join(lines)
    _log("[report] 汇报内容：\n" + body)
    if cfg.get("_dry_run"):
        return 0
    # 优先走内部消息通道（消息页 + 手机通知）；推送失败再回退邮件。
    published = None
    if cfg.get("report_inbox", True):
        published = publish_inbox(
            cfg,
            kind="notice",
            body=body,
            payload={"title": f"BOSS直聘每日汇报 {today}", "report_date": today},
            sender_id="BOSS 助手",
        )
        if published:
            _log("[report] 已通过内部消息通道发送")
    if not published and cfg.get("report_email", True):
        send_mail(cfg, f"BOSS直聘每日汇报 {today}", body)
    return 0


# ---------------------------------------------------------------- 登录


QR_FIND_JS = r"""(() => {
  const vis = (el) => el && el.offsetParent !== null;
  const cands = [...document.querySelectorAll('img, canvas')].filter(vis).map(el => ({
      el, r: el.getBoundingClientRect()
  })).filter(o => o.r.width >= 120 && o.r.width <= 320 && Math.abs(o.r.width - o.r.height) <= 12);
  if (!cands.length) return null;
  cands.sort((a, b) => {
    const sa = String(a.el.src || '').startsWith('blob:') ? 0 : 1;
    const sb = String(b.el.src || '').startsWith('blob:') ? 0 : 1;
    return sa - sb || (Math.abs(a.r.width - 200) - Math.abs(b.r.width - 200));
  });
  const o = cands[0];
  return {x: o.r.left, y: o.r.top, w: o.r.width, h: o.r.height, src: String(o.el.src || '')};
})()"""


def _find_qr_rect(cdp: ChromeCDP):
    try:
        return cdp.eval(QR_FIND_JS)
    except Exception:
        return None


def _switch_to_qr(cdp: ChromeCDP) -> None:
    if _find_qr_rect(cdp):
        return
    # 点击“APP扫码登录”切换按钮
    cdp.eval(r"""(() => {
        const cands = [...document.querySelectorAll('.btn-sign-switch, [class*="ewm"], [class*="qr-switch"], [title*="扫码"], [class*="scan"]')];
        for (const el of cands) {
            try { el.click(); return true; } catch (e) {}
        }
        const byText = [...document.querySelectorAll('a, button, span, div, li')].find(e =>
            e.offsetParent !== null && /扫码登录|APP扫码|二维码/.test((e.innerText || '').trim()) && (e.innerText || '').trim().length <= 10);
        if (byText) { try { byText.click(); return true; } catch (e) {} }
        return false;
    })()""")
    time.sleep(1.6)


def do_login(cdp: ChromeCDP, cfg: dict, qr_out: str = "") -> bool:
    goto(cdp, cfg.get("login_url") or DEFAULT_CONFIG["login_url"], 4000)
    info = check_login(cdp)
    if info.get("logged"):
        _log("[login] 检测到已登录")
        return True
    _log("[login] 打开登录页，切换扫码登录…")
    _switch_to_qr(cdp)
    timeout = int(cfg.get("login_timeout_sec") or 600)
    deadline = time.time() + timeout
    last_src = None
    last_dump = 0
    qr_seen = False
    while time.time() < deadline:
        try:
            info = check_login(cdp)
        except Exception:
            info = {}
        if info.get("logged"):
            _log("[login] 检测到已登录，保存状态中…")
            time.sleep(2.5)
            cdp.save_cookies()
            return True
        # 二维码过期后页面会提示「点击刷新/请重新刷新二维码」
        expired = False
        try:
            expired = bool(cdp.eval(
                "(() => { const t = (document.body.innerText || ''); "
                "return /点击刷新|请重新刷新二维码|二维码已失效|二维码过期/.test(t); })()"
            ))
        except Exception:
            expired = False
        if expired:
            clicked = _click_text_button(cdp, ["点击刷新", "刷新二维码", "刷新"])
            if not clicked:
                try:
                    clicked = bool(cdp.eval(
                        "(() => { const el = [...document.querySelectorAll('[class*=\"refresh\"], [class*=\"reload\"]')]"
                        ".find(e => e.offsetParent !== null); if (el) { el.click(); return true; } return false; })()"
                    ))
                except Exception:
                    clicked = False
            if clicked:
                last_src = None
                _log("[login] 二维码已过期，已点击刷新，等待新二维码…")
                time.sleep(1.5)
                continue
        qr = _find_qr_rect(cdp)
        if qr:
            if not qr_seen:
                qr_seen = True
                _log(f"[login] 二维码已生成 ({round(qr['w'])}x{round(qr['h'])})，等待扫码…")
            if qr_out and qr.get("src") != last_src:
                last_src = qr.get("src")
                try:
                    clip = (max(0, qr["x"] - 6), max(0, qr["y"] - 6), qr["w"] + 12, qr["h"] + 12)
                    cdp.screenshot(qr_out, clip=clip)
                    _log(f"[login] 二维码已保存到 {qr_out}")
                except Exception as exc:
                    _log(f"[warn] 保存二维码失败: {exc}")
        else:
            # 二维码可能过期/页面切换，尝试重新切回扫码
            if time.time() - last_dump > 15:
                last_dump = time.time()
                try:
                    _switch_to_qr(cdp)
                except Exception:
                    pass
                if cfg.get("debug"):
                    debug_dump(cdp, cfg, "login-no-qr")
        time.sleep(1.2)
    _log("[login] 等待扫码超时")
    return False


# ---------------------------------------------------------------- main

def _summary_mail(cfg: dict, result: dict, kind: str) -> None:
    if kind == "reply" and result.get("replied") and cfg.get("notify_on_reply"):
        lines = ["BOSS 直聘自动回复了以下消息：", ""]
        for item in result["replied"]:
            lines.append(f"【{item.get('name')}】{item.get('company', '')} {item.get('job', '')}".strip())
            lines.append(f"对方：{item.get('boss_message', '')}")
            lines.append(f"回复：{item.get('reply', '')}")
            if item.get("resume"):
                lines.append(f"简历：已推送 {item.get('resume')} 附件简历")
            lines.append("")
        if result.get("wechats"):
            lines.append("已发起换微信请求：" + "、".join(result["wechats"]))
        send_mail(cfg, f"BOSS直聘：已自动回复 {len(result['replied'])} 条消息", "\n".join(lines).strip())
    elif kind == "refresh" and result.get("ok") and cfg.get("notify_on_refresh"):
        send_mail(cfg, "BOSS直聘：简历刷新结果", f"简历刷新：{result.get('detail') or '完成'}")


def run_mode(mode: str, cfg: dict, dry_run: bool = False, foreground: bool = False, qr_out: str = "") -> int:
    state = load_state()
    cdp = None
    try:
        if mode == "report":
            if dry_run:
                cfg["_dry_run"] = True
            return do_report(cfg, state)
        if mode == "apply" and dry_run:
            cfg["notify_email"] = False
        initial = cfg.get("login_url") if mode == "login" else "about:blank"
        cdp = ChromeCDP(cfg, foreground=foreground or mode == "login", initial_url=initial or "about:blank")
        if mode == "login":
            ok = do_login(cdp, cfg, qr_out=qr_out)
            _log("登录成功" if ok else "登录未完成")
            return 0 if ok else 2
        if mode == "refresh":
            ensure_logged_in(cdp, cfg)
            result = do_refresh(cdp, cfg, state, dry_run=dry_run)
            _log(f"[task] 刷新简历结果: {result}")
            detail = str(result.get("detail") or "")
            if not dry_run:
                journal("refresh", ok=bool(result.get("ok")), detail=detail)
            if result.get("ok"):
                _summary_mail(cfg, result, "refresh")
            elif "没有可用刷新次数" in detail:
                # 账号当前没有 VIP/刷新道具：属于已知状态，不反复发失败告警
                _log("[task] 今日无可用刷新次数（非 VIP、道具 0），跳过刷新，不计为任务失败")
            else:
                _maybe_alert(state, cfg, "last_refresh_alert_ts", ERROR_ALERT_INTERVAL_SEC,
                             "BOSS直聘：刷新简历失败",
                             f"刷新简历失败：{detail}\n请登录服务器查看 log/boss/boss.log，或运行 python scripts/boss_zhipin.py --debug --refresh 排查。")
                return 1
            return 0
        if mode == "reply":
            ensure_logged_in(cdp, cfg)
            result = do_reply(cdp, cfg, state, dry_run=dry_run)
            _log(f"[task] 自动回复结果: checked={result['checked']} replied={len(result['replied'])} resumes={len(result.get('resumes', []))} wechats={len(result.get('wechats', []))} skipped={len(result['skipped'])}")
            _summary_mail(cfg, result, "reply")
            return 0
        if mode == "apply":
            ensure_logged_in(cdp, cfg)
            result = do_apply(cdp, cfg, state, dry_run=dry_run)
            _log(f"[task] 刷简历打招呼结果: scanned={result['scanned']} candidates={result['candidates']} greeted={len(result['applied'])} skipped={len(result['skipped'])} errors={len(result['errors'])}")
            return 0
        ensure_logged_in(cdp, cfg)
        r1 = do_refresh(cdp, cfg, state, dry_run=dry_run)
        _log(f"[task] 刷新简历结果: {r1}")
        r2 = do_reply(cdp, cfg, state, dry_run=dry_run)
        _log(f"[task] 自动回复结果: {r2}")
        r3 = do_apply(cdp, cfg, state, dry_run=dry_run)
        _log(f"[task] 刷简历打招呼结果: {r3}")
        return 0
    except NotLoggedIn as exc:
        _log(f"[warn] {exc}")
        _maybe_alert(
            state, cfg, "last_login_alert_ts", LOGIN_ALERT_INTERVAL_SEC,
            "BOSS直聘：登录已失效，请重新扫码",
            "BOSS 直聘自动任务检测到登录已失效。\n请登录 DragonServer 所在电脑，运行：\n"
            "python scripts/boss_zhipin.py --login\n，在弹出的浏览器里扫码登录一次即可恢复。",
        )
        return 3
    except Exception as exc:
        _log(f"[error] {exc}\n{traceback.format_exc()}")
        if cfg.get("debug") and cdp is not None:
            try:
                debug_dump(cdp, cfg, "error")
            except Exception:
                pass
        _maybe_alert(
            state, cfg, "last_error_alert_ts", ERROR_ALERT_INTERVAL_SEC,
            "BOSS直聘：自动任务出错", f"BOSS 直聘自动任务出错：{exc}\n详见 log/boss/boss.log",
        )
        return 1
    finally:
        if cdp is not None:
            try:
                cdp.close()
            except Exception:
                pass


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="BOSS 直聘刷新简历与自动回复")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--login", action="store_true", help="手动扫码登录")
    group.add_argument("--refresh", action="store_true", help="刷新简历")
    group.add_argument("--reply", action="store_true", help="检查并自动回复 Boss 消息")
    group.add_argument("--apply", action="store_true", help="每日刷简历：搜索合适岗位并主动打招呼")
    group.add_argument("--report", action="store_true", help="生成今日工作汇报并发送到内部消息通道（失败回退邮件）")
    parser.add_argument("--dry-run", action="store_true", help="只读演练，不点击/不发送")
    parser.add_argument("--debug", action="store_true", help="保存页面截图与 HTML 便于排查")
    parser.add_argument("--foreground", action="store_true", help="浏览器窗口正常显示")
    parser.add_argument("--qr-out", default="", help="登录模式：把二维码截图保存/更新到该文件路径")
    args = parser.parse_args(argv)

    cfg = load_config()
    if args.debug:
        cfg["debug"] = True
    if args.dry_run:
        cfg["notify_email"] = False

    if args.login:
        mode = "login"
    elif args.refresh:
        mode = "refresh"
    elif args.reply:
        mode = "reply"
    elif args.apply:
        mode = "apply"
    elif args.report:
        mode = "report"
    else:
        mode = "all"

    lock = FileLock(LOCK_PATH)
    if not lock.acquire():
        # 每日 22:00 汇报与每 10 分钟一次的自动回复检查会在整点相撞：
        # 汇报任务只读状态并发送消息，允许等待其他 BOSS 任务结束，避免直接跳过。
        if mode == "report":
            try:
                wait_sec = max(0, int(cfg.get("report_lock_wait_sec", 240) or 240))
            except (TypeError, ValueError):
                wait_sec = 240
            deadline = time.time() + wait_sec
            waited = False
            while not lock.acquire() and time.time() < deadline:
                if not waited:
                    _log(f"[wait] 另一个 BOSS 任务正在运行，等待结束后再生成汇报（最多 {wait_sec} 秒）")
                    waited = True
                time.sleep(2)
    if not lock.acquired:
        _log("[skip] 另一个 BOSS 任务正在运行，跳过本次")
        return 0
    try:
        return run_mode(mode, cfg, dry_run=args.dry_run, foreground=args.foreground,
                        qr_out=args.qr_out)
    finally:
        lock.release()


if __name__ == "__main__":
    sys.exit(main())
