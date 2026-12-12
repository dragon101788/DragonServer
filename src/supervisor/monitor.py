"""8804 的基础异常告警：不依赖 AI，只做检测 + SMTP。"""

import asyncio
import collections
import json
import os
import threading
import time

from src.agent.notify import send_notification
from src.agent.events import redact

from .config import SupervisorConfig
from .logs import read_log_tail

KIND_LABELS = {
    "crash": "意外退出",
    "unhealthy": "健康异常",
    "restart_given_up": "重启放弃",
}

EVENT_STATUSES = {
    ("stopped", "exited"): "crash",
    ("restart_given_up", None): "restart_given_up",
    ("health_restart", None): "unhealthy",
    ("unhealthy", None): "unhealthy",
}


class SupervisorMonitor:
    def __init__(self, process_manager, config=None):
        self.pm = process_manager
        self.config = config or SupervisorConfig()
        self._running = False
        self._lock = threading.Lock()
        self._last_sent = {}
        self._hour = collections.deque()

    def start(self):
        if self._running:
            return
        self._running = True
        self.pm.register_notify(self._on_status)
        print("[supervisor] 基础异常告警已启动")

    def stop(self):
        self._running = False

    # ---------- detection ----------
    def _on_status(self, **event):
        if not self._running:
            return
        name = str(event.get("name") or "").strip()
        status = str(event.get("status") or "").strip()
        reason = str(event.get("reason") or "").strip() or None
        if not name:
            return

        kind = EVENT_STATUSES.get((status, reason))
        if kind is None:
            return

        cfg = self.config.cfg()
        if not cfg.get("enabled", True):
            return
        ignored = {str(item) for item in (cfg.get("ignore_services") or [])}
        if name in ignored:
            return

        now = time.time()
        cooldown = float(cfg.get("cooldown_sec") or 900)
        limit = int(cfg.get("max_alerts_per_hour") or 10)
        with self._lock:
            if now - float(self._last_sent.get(name, 0)) < cooldown:
                return
            cutoff = now - 3600
            while self._hour and self._hour[0] < cutoff:
                self._hour.popleft()
            if len(self._hour) >= limit:
                return
            self._last_sent[name] = now
            self._hour.append(now)

        incident = {
            "id": f"sup-{int(now * 1000)}-{name}",
            "service": name,
            "kind": kind,
            "created_at": int(now * 1000),
            "details": {
                key: event.get(key)
                for key in (
                    "reason", "exit_code", "started_at", "restart_count",
                    "status", "healthy", "pid", "port",
                )
                if event.get(key) is not None
            },
        }

        log_text = read_log_tail(
            self.config, self.pm, name,
            max_bytes=int(cfg.get("log_max_bytes") or 65536),
        )
        body = self._format_body(
            incident, log_text, str(cfg.get("launcher_url") or ""),
            int(cfg.get("log_lines") or 30),
        )
        subject = f"服务异常：{name}（{KIND_LABELS.get(kind, kind)}）"
        self._write_event(incident, status, reason)
        self._send(incident, subject, body, cfg)

    # ---------- formatting ----------
    def _format_body(self, incident, log_text, launcher_url, log_lines):
        details = incident.get("details") or {}
        started_at = details.get("started_at")
        uptime = None
        if started_at:
            try:
                uptime = max(0, int(incident["created_at"] / 1000 - int(started_at) / 1000))
            except (TypeError, ValueError):
                uptime = None

        lines = [
            "DragonServer 服务异常",
            "",
            f"服务：{incident.get('service')}",
            f"类型：{KIND_LABELS.get(incident.get('kind'), incident.get('kind'))}",
            f"时间：{time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(incident.get('created_at', 0) / 1000))}",
        ]
        if details.get("exit_code") is not None:
            lines.append(f"退出码：{details.get('exit_code')}")
        if uptime is not None:
            lines.append(f"运行时长：{uptime} 秒")
        if details.get("restart_count") is not None:
            lines.append(f"重启计数：{details.get('restart_count')}")
        if details.get("status"):
            lines.append(f"状态：{details.get('status')}")
        lines.extend([
            "",
            f"最近日志（脱敏，最后 {int(log_lines)} 行）：",
            *(str(log_text or "").splitlines()[-int(log_lines):]),
            "",
            "请打开启动器查看并处理。",
            f"启动器：{launcher_url}",
        ])
        return redact("\n".join(lines))

    # ---------- side effects ----------
    def _write_event(self, incident, status, reason):
        try:
            folder = self.config.resolve("log/supervisor")
            os.makedirs(folder, exist_ok=True)
            path = os.path.join(folder, "events.jsonl")
            record = {
                "ts": incident.get("created_at"),
                "service": incident.get("service"),
                "kind": incident.get("kind"),
                "status": status,
                "reason": reason,
                "details": incident.get("details") or {},
            }
            with open(path, "a", encoding="utf-8") as handle:
                handle.write(json.dumps(record, ensure_ascii=False) + "\n")
        except OSError:
            pass

    def _send(self, incident, subject, body, cfg):
        def worker():
            try:
                result = asyncio.run(
                    send_notification(
                        self.config, cfg, incident["id"], "alert", subject, body
                    )
                )
                if result.get("error"):
                    print(f"[supervisor] 告警邮件失败: {result['error']}")
                elif result.get("dry_run"):
                    print(f"[supervisor] 告警邮件 dry-run: {result.get('path')}")
                else:
                    print(f"[supervisor] 告警邮件已发送: {incident['service']}")
            except Exception as exc:
                print(f"[supervisor] 告警邮件异常: {exc}")

        threading.Thread(target=worker, daemon=True).start()
