"""AI 任务管理器：服务异常检测、隔离分析、邮件通知与决策。"""

import asyncio
import collections
import json
import os
import time

from src.config import PythonConfig

from . import events
from .incidents import analyze_incident, read_log_tail
from .notify import (
    format_alert_body, format_analysis_body, notification_status,
    send_notification,
)
from .storage import now_ms

DEFAULT_CONFIG = {
    "enabled": False,
    "launcher_url": "http://127.0.0.1:8804/",
    "ignore_services": [],
    "health_verify_sec": 20,
    "unhealthy_confirm_sec": 15,
    "recovery_settle_sec": 60,
    "reopen_window_sec": 900,
    "restart_loop": {"count": 3, "window_sec": 600},
    "cooldown_sec": 900,
    "max_alerts_per_hour": 10,
    "log_max_bytes": 65536,
    "analysis_log_lines": 200,
    "analysis_log_bytes": 24576,
    "email": {
        "enabled": False,
        "dry_run": True,
        "host": "",
        "port": 465,
        "use_ssl": True,
        "use_starttls": False,
        "username": "",
        "password": "",
        "from": "",
        "to": [],
        "subject_prefix": "[DragonServer]",
        "log_lines": 30,
        "send_analysis_followup": True,
    },
    "analysis": {
        "enabled": True,
        "model": "haiku",
        "effort": "low",
        # 自定义网关/别名模型会被 CLI 按高价估算，0.05 在 24KB 日志下会直接触发
        # "Reached maximum budget"；0.5 足够覆盖单次诊断。
        "max_budget_usd": 0.5,
        "timeout_sec": 90,
    },
    "retention_days": 90,
}

TERMINAL_STATUSES = {"resolving", "resolved", "ignored"}
ACTION_NAMES = {"restart", "start", "stop", "ignore", "resolve"}


def _deep_merge(base, override):
    result = dict(base)
    for key, value in (override or {}).items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = _deep_merge(result[key], value)
        else:
            result[key] = value
    return result


class TaskManager:
    def __init__(self, service):
        self.service = service
        self.storage = service.storage
        self.pm = service.process_manager
        self.config_obj = PythonConfig(
            "config/task_manager.py", default_config=DEFAULT_CONFIG
        )
        self._cfg_mtime = 0
        self.queue = None
        self.analysis_queue = None
        self.consumer_task = None
        self.analysis_task = None
        self.prune_task = None
        self.timers = {}
        self.exit_history = collections.defaultdict(collections.deque)
        self.email_tasks = set()
        self.analysis_pending = set()
        self.started = False
        self.loop = None

    # ---------- config ----------
    def cfg(self):
        # watchdog 在部分 Windows 路径大小写场景下可能漏事件；这里按 mtime 兜底重载
        try:
            path = getattr(self.config_obj, "config_path", None)
            if path:
                mtime = os.path.getmtime(path)
                if mtime != self._cfg_mtime:
                    self.config_obj.update_from_file(path)
                    self._cfg_mtime = mtime
        except Exception:
            pass
        try:
            raw = self.config_obj.config or {}
        except Exception:
            raw = {}
        return _deep_merge(DEFAULT_CONFIG, raw)

    def _log(self, message):
        try:
            print(f"[task-manager] {message}")
        except Exception:
            pass

    # ---------- lifecycle ----------
    async def start(self):
        if self.started:
            return
        self.started = True
        self.loop = asyncio.get_running_loop()
        self.queue = asyncio.Queue(maxsize=1000)
        self.analysis_queue = asyncio.Queue(maxsize=20)
        try:
            self.storage.recover_interrupted_incidents()
        except Exception as exc:
            self._log(f"恢复中断事件失败: {exc}")
        self.consumer_task = asyncio.create_task(self._consumer())
        self.analysis_task = asyncio.create_task(self._analysis_worker())
        self.prune_task = asyncio.create_task(self._prune_loop())

    async def stop(self):
        self.started = False
        tasks = [
            self.consumer_task, self.analysis_task, self.prune_task,
            *self.timers.values(), *self.email_tasks,
        ]
        tasks = [task for task in tasks if task is not None and not task.done()]
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.wait(tasks, timeout=2)
        self.timers.clear()
        self.email_tasks.clear()
        self.queue = None
        self.analysis_queue = None

    def notify_status_threadsafe(self, payload):
        loop = self.service.loop or self.loop
        queue = self.queue
        if loop is None or queue is None:
            return
        try:
            loop.call_soon_threadsafe(self._put_event, dict(payload))
        except RuntimeError:
            pass

    def _put_event(self, event):
        try:
            self.queue.put_nowait(event)
        except (asyncio.QueueFull, AttributeError):
            self._log("事件队列已满，丢弃一条进程事件")

    # ---------- event consumer ----------
    async def _consumer(self):
        while True:
            event = await self.queue.get()
            try:
                await self._handle_event(event)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._log(f"处理事件失败: {exc}")
            finally:
                self.queue.task_done()

    async def _handle_event(self, event):
        cfg = self.cfg()
        if not cfg.get("enabled"):
            return
        name = event.get("name")
        if not name or name in (cfg.get("ignore_services") or []):
            return
        status = event.get("status")

        if status == "_verified_unhealthy":
            await self._handle_verified_unhealthy(event)
            return

        if status == "_verified_recovered":
            self._handle_verified_recovered(name)
            return

        if status in ("running", "healthy"):
            self._cancel_timer(f"health:{name}")
            self._schedule_recovery(name, cfg)
            self._trim_exit_history(name, cfg)
            return

        if status == "unhealthy":
            self._cancel_timer(f"recovery:{name}")
            self._schedule_health_verify(name, cfg)
            return

        if status == "health_restart":
            self._cancel_timer(f"health:{name}")
            self._cancel_timer(f"recovery:{name}")
            await self._create_or_update(
                name, "unhealthy", self._event_details(name, event), cfg
            )
            return

        if status == "stopped":
            reason = event.get("reason")
            if not reason:
                reason = "manual" if name in self.pm.manual_stop else "exited"
            if reason == "manual":
                self._cancel_timer(f"health:{name}")
                self._cancel_timer(f"recovery:{name}")
                self.exit_history.pop(name, None)
                await self._close_manual(name)
                return
            if reason in ("restart", "health_restart"):
                self._cancel_timer(f"recovery:{name}")
                self._add_open_event(name, f"process_{reason}", event)
                return
            self._cancel_timer(f"recovery:{name}")
            self.exit_history[name].append(time.time())
            self._trim_exit_history(name, cfg)
            loop_cfg = cfg.get("restart_loop") or {}
            kind = "crash"
            if len(self.exit_history[name]) >= int(loop_cfg.get("count", 3)):
                kind = "restart_loop"
            await self._create_or_update(
                name, kind, self._event_details(name, event), cfg
            )
            return

        if status == "restart_given_up":
            await self._create_or_update(
                name, "crash", self._event_details(name, event), cfg
            )

    def _trim_exit_history(self, name, cfg):
        window = int((cfg.get("restart_loop") or {}).get("window_sec", 600))
        history = self.exit_history.get(name)
        if not history:
            return
        cutoff = time.time() - window
        while history and history[0] < cutoff:
            history.popleft()

    def _event_details(self, name, event):
        state = (getattr(self.pm, "service_state", {}) or {}).get(name, {})
        status = event.get("status")
        started_at = event.get("started_at") or state.get("started_at")
        exit_code = event.get("exit_code", state.get("exit_code"))
        uptime = None
        if started_at:
            uptime = max(0, int((now_ms() - int(started_at)) / 1000))
        running = state.get("running")
        healthy = state.get("healthy")
        if status in ("stopped", "restart_given_up"):
            running = False
            healthy = False
        elif status in ("unhealthy", "health_restart"):
            running = True
        return {
            "trigger": status,
            "reason": event.get("reason"),
            "exit_code": exit_code,
            "started_at": started_at,
            "uptime_sec": uptime,
            "restart_count": event.get("restart_count",
                                       getattr(self.pm, "restart_counts", {}).get(name, 0)),
            "running": running,
            "healthy": healthy,
        }

    # ---------- timers ----------
    def _schedule(self, key, delay, factory):
        self._cancel_timer(key)

        async def _runner():
            try:
                await asyncio.sleep(max(0, delay))
                await factory()
            except asyncio.CancelledError:
                return
            except Exception as exc:
                self._log(f"定时任务 {key} 失败: {exc}")
            finally:
                task = asyncio.current_task()
                if self.timers.get(key) is task:
                    self.timers.pop(key, None)

        task = asyncio.create_task(_runner())
        self.timers[key] = task

    def _cancel_timer(self, key):
        task = self.timers.pop(key, None)
        if task is not None and not task.done():
            task.cancel()

    def _schedule_health_verify(self, name, cfg):
        async def check():
            try:
                snap = await asyncio.to_thread(self.pm.get_service_snapshot, name)
            except Exception:
                return
            if not snap or not snap.get("running"):
                return
            if snap.get("healthy") is not False:
                return
            since = snap.get("unhealthy_since")
            if since and time.time() - float(since) < float(cfg.get("unhealthy_confirm_sec", 15)):
                return
            self._put_event({"status": "_verified_unhealthy", "name": name,
                             "snapshot": self._snapshot_details(snap)})

        self._schedule(f"health:{name}", float(cfg.get("health_verify_sec", 20)), check)

    def _schedule_recovery(self, name, cfg):
        async def check():
            try:
                snap = await asyncio.to_thread(self.pm.get_service_snapshot, name)
            except Exception:
                return
            if not snap or not snap.get("running"):
                return
            if snap.get("healthy") is False:
                return
            self._put_event({"status": "_verified_recovered", "name": name})

        self._schedule(f"recovery:{name}", float(cfg.get("recovery_settle_sec", 60)), check)

    @staticmethod
    def _snapshot_details(snap):
        return {
            "running": snap.get("running"),
            "healthy": snap.get("healthy"),
            "pid": snap.get("pid"),
            "port": snap.get("port"),
            "started_at": snap.get("started_at"),
            "exit_code": snap.get("exit_code"),
            "unhealthy_since": snap.get("unhealthy_since"),
        }

    # ---------- incidents ----------
    async def _create_or_update(self, name, kind, details, cfg):
        open_inc = self.storage.find_open_incident(
            name, int(cfg.get("reopen_window_sec", 900))
        )
        if open_inc is None:
            log_text, _source = await asyncio.to_thread(
                read_log_tail, self.service.config, self.pm, name,
                int(cfg.get("log_max_bytes", 65536)),
            )
            excerpt = (log_text or "")[:int(cfg.get("analysis_log_bytes", 24576))]
            incident = self.storage.create_incident(
                name, kind, details=details, log_excerpt=excerpt,
                status="analyzing", summary="", analysis_status="queued",
            )
            self.storage.add_incident_event(incident["id"], "trigger",
                                            {"kind": kind, "details": details})
            self.storage.audit("incident_created", target=name,
                               detail={"incident_id": incident["id"], "kind": kind})
            self._publish(events.EV_INCIDENT_CREATED, incident)
            self._spawn_alert(incident["id"])
            self._enqueue_analysis(incident["id"], cfg)
            return incident

        if open_inc.get("status") in ("resolving", "resolved", "ignored"):
            return open_inc

        log_text, _source = await asyncio.to_thread(
            read_log_tail, self.service.config, self.pm, name,
            int(cfg.get("log_max_bytes", 65536)),
        )
        excerpt = (log_text or "")[:int(cfg.get("analysis_log_bytes", 24576))]
        new_kind = kind
        if open_inc.get("kind") != "restart_loop" and kind == "restart_loop":
            new_kind = "restart_loop"
        else:
            new_kind = open_inc.get("kind") or kind
        self.storage.update_incident(
            open_inc["id"],
            kind=new_kind,
            status="analyzing",
            details=details,
            log_excerpt=excerpt,
            analysis=None,
            analysis_status="queued",
            severity=None,
            summary="",
            recovered_at=None,
            occurrences=int(open_inc.get("occurrences") or 1) + 1,
        )
        self.storage.add_incident_event(open_inc["id"], "retrigger",
                                        {"kind": new_kind, "details": details})
        incident = self.storage.get_incident(open_inc["id"])
        self._publish(events.EV_INCIDENT_UPDATED, incident)
        self._spawn_alert(incident["id"])
        self._enqueue_analysis(incident["id"], cfg)
        return incident

    async def _close_manual(self, name):
        incident = self.storage.find_open_incident(name, 0)
        if not incident:
            return
        if incident.get("status") in TERMINAL_STATUSES:
            return
        self.storage.update_incident(
            incident["id"], status="resolved", decision="manual_stop",
            decided_at=now_ms(), decided_by="system",
            decision_note="用户手动停止服务",
        )
        self.storage.add_incident_event(incident["id"], "manual_stop", {})
        self._publish(events.EV_INCIDENT_UPDATED,
                      self.storage.get_incident(incident["id"]))

    def _add_open_event(self, name, kind, event):
        incident = self.storage.find_open_incident(name, 0)
        if not incident:
            return
        if incident.get("status") in TERMINAL_STATUSES:
            return
        self.storage.add_incident_event(incident["id"], kind,
                                        self._event_details(name, event))

    async def _handle_verified_unhealthy(self, event):
        name = event.get("name")
        details = event.get("snapshot") or {}
        details["trigger"] = "unhealthy"
        await self._create_or_update(name, "unhealthy", details, self.cfg())

    def _handle_verified_recovered(self, name):
        incident = self.storage.find_open_incident(name, 0)
        if not incident or incident.get("status") in TERMINAL_STATUSES:
            return
        self.storage.update_incident(
            incident["id"], status="recovered", recovered_at=now_ms()
        )
        self.storage.add_incident_event(incident["id"], "recovered", {})
        self._publish(events.EV_INCIDENT_UPDATED,
                      self.storage.get_incident(incident["id"]))

    # ---------- analysis ----------
    def _skip_analysis(self, incident_id, status="skipped"):
        incident = self.storage.get_incident(incident_id)
        if not incident:
            return
        updates = {"analysis_status": status}
        if incident.get("status") == "analyzing":
            updates["status"] = (
                "recovered" if incident.get("recovered_at") else "awaiting_decision"
            )
        self.storage.update_incident(incident_id, **updates)
        self._publish(events.EV_INCIDENT_UPDATED,
                      self.storage.get_incident(incident_id))

    def _enqueue_analysis(self, incident_id, cfg, force=False):
        if not cfg.get("enabled") or not (cfg.get("analysis") or {}).get("enabled", True):
            self._skip_analysis(incident_id)
            return
        if incident_id in self.analysis_pending and not force:
            return
        try:
            self.analysis_queue.put_nowait(incident_id)
            self.analysis_pending.add(incident_id)
        except (asyncio.QueueFull, AttributeError):
            self._skip_analysis(incident_id)

    async def _analysis_worker(self):
        while True:
            incident_id = await self.analysis_queue.get()
            try:
                await self._run_analysis(incident_id)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._log(f"分析失败 {incident_id}: {exc}")
                try:
                    incident = self.storage.get_incident(incident_id)
                    if not (incident and incident.get("status") in TERMINAL_STATUSES):
                        updates = {
                            "analysis_status": "failed",
                            "summary": f"AI 分析失败: {str(exc)[:200]}",
                        }
                        if incident and incident.get("status") == "analyzing":
                            updates["status"] = (
                                "recovered" if incident.get("recovered_at")
                                else "awaiting_decision"
                            )
                        self.storage.update_incident(incident_id, **updates)
                        self._publish(events.EV_INCIDENT_UPDATED,
                                      self.storage.get_incident(incident_id))
                except Exception:
                    pass
            finally:
                self.analysis_pending.discard(incident_id)
                self.analysis_queue.task_done()

    async def _run_analysis(self, incident_id):
        cfg = self.cfg()
        incident = self.storage.get_incident(incident_id)
        if not incident or incident.get("status") in TERMINAL_STATUSES:
            return
        if not cfg.get("enabled") or not (cfg.get("analysis") or {}).get("enabled", True):
            self._skip_analysis(incident_id)
            return

        analysis_cfg = dict(cfg.get("analysis") or {})
        analysis_cfg.setdefault("log_lines", cfg.get("analysis_log_lines", 200))
        result = await analyze_incident(
            self.service.config, self.pm, incident,
            incident.get("log_excerpt") or "", analysis_cfg,
        )

        # 手动停止/决策可能已经把事件改成终态
        incident = self.storage.get_incident(incident_id)
        if not incident or incident.get("status") in TERMINAL_STATUSES:
            return

        updates = {"analysis_status": result.get("status") or "failed"}
        if result.get("status") == "ok":
            analysis = result.get("analysis") or {}
            updates.update({
                "analysis": analysis,
                "severity": analysis.get("severity"),
                "summary": analysis.get("summary"),
            })
        else:
            updates["summary"] = result.get("error") or "AI 分析失败"
        if incident.get("status") == "analyzing":
            updates["status"] = "recovered" if incident.get("recovered_at") else "awaiting_decision"
        self.storage.update_incident(incident_id, **updates)
        self.storage.add_incident_event(
            incident_id, "analysis",
            {"status": result.get("status"), "error": result.get("error")},
        )
        incident = self.storage.get_incident(incident_id)
        self._publish(events.EV_INCIDENT_UPDATED, incident)

        if result.get("status") == "ok" and incident:
            email_cfg = cfg.get("email") or {}
            if email_cfg.get("enabled") and email_cfg.get("send_analysis_followup", True):
                self._spawn_analysis_email(incident_id, incident, result["analysis"], cfg)

    async def reanalyze(self, incident_id):
        incident = self.storage.get_incident(incident_id)
        if incident is None:
            raise ValueError("事件不存在")
        if incident.get("status") in TERMINAL_STATUSES:
            raise RuntimeError("事件已结束，不能重新分析")
        self.storage.update_incident(
            incident_id, status="analyzing", analysis_status="queued",
        )
        self.storage.add_incident_event(incident_id, "reanalyze", {})
        self._publish(events.EV_INCIDENT_UPDATED,
                      self.storage.get_incident(incident_id))
        self._enqueue_analysis(incident_id, self.cfg(), force=True)

    # ---------- email ----------
    def _spawn_alert(self, incident_id):
        task = asyncio.create_task(self._send_alert(incident_id))
        self.email_tasks.add(task)
        task.add_done_callback(self.email_tasks.discard)

    def _spawn_analysis_email(self, incident_id, incident, analysis, cfg):
        task = asyncio.create_task(
            self._send_analysis_email(incident_id, incident, analysis, cfg)
        )
        self.email_tasks.add(task)
        task.add_done_callback(self.email_tasks.discard)

    def _can_notify(self, cfg, service):
        email_cfg = cfg.get("email") or {}
        if not email_cfg.get("enabled"):
            return False
        now = now_ms()
        cooldown = int(cfg.get("cooldown_sec", 900)) * 1000
        last = self.storage.last_notified_at(service)
        if last and now - last < cooldown:
            return False
        limit = int(cfg.get("max_alerts_per_hour", 10))
        if limit > 0 and self.storage.count_notified_since(now - 3600 * 1000) >= limit:
            return False
        return True

    async def _send_alert(self, incident_id):
        cfg = self.cfg()
        incident = self.storage.get_incident(incident_id)
        if not incident:
            return
        if not cfg.get("enabled") or not (cfg.get("email") or {}).get("enabled"):
            return
        if not self._can_notify(cfg, incident.get("service")):
            return
        email_cfg = cfg.get("email") or {}
        body = format_alert_body(
            incident, incident.get("log_excerpt") or "",
            cfg.get("launcher_url") or "http://127.0.0.1:8804/",
            int(email_cfg.get("log_lines", 30)),
        )
        subject = f"服务异常：{incident.get('service')}"
        result = await send_notification(
            self.service.config, cfg, incident_id, "alert", subject, body
        )
        updates = {"updated_at": now_ms()}
        if result.get("sent"):
            updates["notified_at"] = now_ms()
            updates["notify_error"] = None
        elif result.get("dry_run"):
            updates["notified_at"] = now_ms()
            updates["notify_error"] = f"dry-run: {result.get('path') or ''}"[:500]
        else:
            updates["notify_error"] = (result.get("error") or "邮件未发送")[:500]
        self.storage.update_incident(incident_id, **updates)
        self._publish(events.EV_INCIDENT_UPDATED,
                      self.storage.get_incident(incident_id))

    async def _send_analysis_email(self, incident_id, incident, analysis, cfg):
        email_cfg = cfg.get("email") or {}
        body = format_analysis_body(
            incident, analysis, cfg.get("launcher_url") or "http://127.0.0.1:8804/"
        )
        subject = f"服务异常分析：{incident.get('service')}"
        result = await send_notification(
            self.service.config, cfg, incident_id, "analysis", subject, body
        )
        if result.get("sent"):
            self.storage.add_incident_event(incident_id, "analysis_email", {"sent": True})
        elif result.get("error") and not result.get("dry_run"):
            self.storage.update_incident(
                incident_id, notify_error=(result.get("error") or "")[:500]
            )
            self._publish(events.EV_INCIDENT_UPDATED,
                          self.storage.get_incident(incident_id))

    async def send_test_email(self):
        cfg = self.cfg()
        incident = {
            "id": "test-" + str(int(time.time())),
            "service": "AI 任务管理器",
            "kind": "test",
            "created_at": now_ms(),
            "details": {},
            "log_excerpt": "这是一封测试邮件。",
        }
        body = format_alert_body(
            incident, "这是一封来自 DragonServer AI 任务管理器的测试邮件。",
            cfg.get("launcher_url") or "http://127.0.0.1:8804/", 1,
        )
        return await send_notification(
            self.service.config, cfg, incident["id"], "test",
            "通知测试", body,
        )

    def status(self):
        cfg = self.cfg()
        return notification_status(cfg, cfg.get("email") or {})

    # ---------- decisions ----------
    async def decide(self, incident_id, action, username, note=None):
        if action not in ACTION_NAMES:
            raise ValueError("未知操作")
        incident = self.storage.get_incident(incident_id)
        if incident is None:
            raise ValueError("事件不存在")
        if incident.get("status") in TERMINAL_STATUSES:
            raise RuntimeError("事件已结束，不能重复处理")
        name = incident.get("service")
        if action in ("restart", "start", "stop") and name not in self.pm.programs:
            raise ValueError("服务已不存在")

        if not self.storage.begin_resolution(incident_id):
            raise RuntimeError("事件状态已变化，请刷新后重试")

        self.storage.add_incident_event(incident_id, "decision_started",
                                        {"action": action, "by": username})
        try:
            if action == "restart":
                ok = await asyncio.to_thread(
                    self.pm.restart_process_by_name, name, "restart"
                )
            elif action == "start":
                ok = await asyncio.to_thread(self.pm.start_process_by_name, name)
            elif action == "stop":
                ok = await asyncio.to_thread(
                    self.pm.stop_process_by_name, name, 3, "manual"
                )
            else:
                ok = True
            if not ok:
                raise RuntimeError("服务操作未成功")
        except Exception as exc:
            self.storage.update_incident(incident_id, status="awaiting_decision")
            self.storage.audit("incident_decision_failed", username,
                               target=name, detail={"incident_id": incident_id,
                                                    "action": action,
                                                    "error": str(exc)[:300]},
                               result="failed")
            self._publish(events.EV_INCIDENT_UPDATED,
                          self.storage.get_incident(incident_id))
            raise

        final_status = "ignored" if action == "ignore" else "resolved"
        self.storage.update_incident(
            incident_id, status=final_status, decision=action,
            decided_at=now_ms(), decided_by=username,
            decision_note=(note or "")[:1000] or None,
        )
        self.storage.add_incident_event(incident_id, "decision",
                                        {"action": action, "by": username})
        self.storage.audit("incident_decision", username, target=name,
                           detail={"incident_id": incident_id, "action": action,
                                   "note": (note or "")[:200]}, result="ok")
        self._publish(events.EV_INCIDENT_UPDATED,
                      self.storage.get_incident(incident_id))
        return self.storage.get_incident(incident_id)

    # ---------- publishing ----------
    def _publish(self, tag, incident):
        broker = self.service.broker
        if broker is None or not incident:
            return
        payload = {key: incident.get(key) for key in (
            "id", "service", "kind", "severity", "status", "summary",
            "analysis_status", "occurrences", "created_at", "updated_at",
            "recovered_at", "notified_at", "notify_error", "decision",
            "decided_at", "decided_by",
        )}
        try:
            broker.publish_admins(tag, payload)
        except Exception:
            pass

    # ---------- cleanup ----------
    async def _prune_loop(self):
        while True:
            await asyncio.sleep(86400)
            try:
                days = int(self.cfg().get("retention_days", 90))
                self.storage.prune_incidents(days)
            except Exception as exc:
                self._log(f"清理事件失败: {exc}")
