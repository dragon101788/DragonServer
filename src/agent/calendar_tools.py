"""暴露给 AI 的个人日历 / 待办工具（MCP，按当前登录用户隔离）。"""

import json
from datetime import datetime

from claude_agent_sdk import create_sdk_mcp_server, tool

from .agenda import parse_ts

CALENDAR_MCP_TOOLS = [
    "mcp__calendar__calendar_list",
    "mcp__calendar__calendar_create",
    "mcp__calendar__calendar_update",
    "mcp__calendar__calendar_delete",
    "mcp__calendar__calendar_snooze",
    "mcp__calendar__calendar_journal_list",
    "mcp__calendar__calendar_journal_save",
    "mcp__calendar__calendar_journal_delete",
]


def _text(payload, limit=8192):
    if not isinstance(payload, str):
        payload = json.dumps(payload, ensure_ascii=False, default=str)
    return {"content": [{"type": "text", "text": payload[:limit]}]}


def _fmt(ms):
    if not ms:
        return None
    return datetime.fromtimestamp(int(ms) / 1000).strftime("%Y-%m-%d %H:%M")


def _describe(item):
    """把存储条目转成便于模型理解的字段（时间用本地日期时间文本）。"""
    return {
        "id": item.get("id"),
        "kind": item.get("kind"),
        "title": item.get("title"),
        "notes": item.get("notes") or "",
        "location": item.get("location") or "",
        "all_day": bool(item.get("all_day")),
        "status": item.get("status"),
        "start_time": _fmt(item.get("start_at")),
        "end_time": _fmt(item.get("end_at")),
        "remind_time": _fmt(item.get("remind_at")),
        "repeat_interval_min": item.get("repeat_interval_min") or 0,
        "repeat_rule": item.get("repeat_rule") or "",
        "repeat_until_time": _fmt(item.get("repeat_until")),
        "start_at_ms": item.get("start_at"),
        "end_at_ms": item.get("end_at"),
        "remind_at_ms": item.get("remind_at"),
        "repeat_until_ms": item.get("repeat_until"),
        "remind_offset_min": (
            round(int(item["remind_offset_ms"]) / 60000)
            if item.get("remind_offset_ms") is not None else None
        ),
    }


def _parse_optional_ts(args, key):
    raw = args.get(key)
    if raw is None or raw == "":
        return None
    return parse_ts(raw)


def _describe_journal(journal):
    return {
        "date": journal.get("date"),
        "title": journal.get("title") or "",
        "content": journal.get("content") or "",
        "mood": journal.get("mood") or "",
        "updated_time": _fmt(journal.get("updated_at")),
    }


def build_calendar_mcp(service, username):
    agenda = service.agenda
    limit = service.config.max_tool_output

    @tool(
        "calendar_list",
        "列出当前用户的日历日程与待办（支持按类型、关键词、时间范围筛选）。返回时间均为本地时间文本。",
        {
            "type": "object",
            "properties": {
                "kind": {"type": "string", "enum": ["event", "todo"],
                         "description": "可选：只看日程(event)或待办(todo)"},
                "query": {"type": "string", "description": "可选：按标题/备注/地点关键词筛选"},
                "from": {"type": "string", "description": "可选：起始时间（如 2026-12-20 或 2026-12-20 09:00）"},
                "to": {"type": "string", "description": "可选：结束时间"},
                "include_done": {"type": "boolean", "description": "是否包含已完成待办，默认 true"},
            },
        },
    )
    async def calendar_list(args):
        try:
            items = agenda.list_items(username)
            kind = str(args.get("kind") or "").strip()
            if kind:
                items = [item for item in items if item.get("kind") == kind]
            if not args.get("include_done", True):
                items = [
                    item for item in items
                    if not (item.get("kind") == "todo" and item.get("status") == "done")
                ]
            query = str(args.get("query") or "").strip().lower()
            if query:
                items = [
                    item for item in items
                    if query in " ".join([
                        str(item.get("title") or ""),
                        str(item.get("notes") or ""),
                        str(item.get("location") or ""),
                    ]).lower()
                ]
            from_ms = _parse_optional_ts(args, "from")
            to_ms = _parse_optional_ts(args, "to")
            if from_ms is not None or to_ms is not None:
                def _in_range(item):
                    start = item.get("start_at")
                    if start is None:
                        return from_ms is None and to_ms is None
                    if to_ms is not None and start > to_ms and not (
                        item.get("repeat_rule") or item.get("repeat_interval_min")
                    ):
                        return False
                    if from_ms is not None and start < from_ms:
                        has_tail = bool(
                            item.get("repeat_rule") or item.get("repeat_interval_min")
                        )
                        if not has_tail:
                            end = item.get("end_at") or start
                            if end < from_ms:
                                return False
                    return True
                items = [item for item in items if _in_range(item)]
            return _text({"items": [_describe(item) for item in items]}, limit)
        except Exception as exc:
            return _text({"error": str(exc)})

    def _build_body(args, for_update=False):
        body = {}
        if "kind" in args and args.get("kind") not in (None, ""):
            body["kind"] = str(args["kind"]).strip()
        if "title" in args and args.get("title") is not None:
            body["title"] = str(args["title"])
        for key in ("notes", "location"):
            if key in args and args.get(key) is not None:
                body[key] = str(args[key])
        if "all_day" in args and args.get("all_day") is not None:
            body["all_day"] = bool(args["all_day"])
        if "start_at" in args:
            body["start_at"] = _parse_optional_ts(args, "start_at")
        if "end_at" in args:
            body["end_at"] = _parse_optional_ts(args, "end_at")
        if "remind_at" in args:
            body["remind_at"] = _parse_optional_ts(args, "remind_at")
        if "repeat_interval_min" in args:
            raw = args.get("repeat_interval_min")
            body["repeat_interval_min"] = 0 if raw in (None, "") else int(raw)
        if "repeat_rule" in args:
            body["repeat_rule"] = str(args.get("repeat_rule") or "").strip().lower()
        if "repeat_until" in args:
            body["repeat_until"] = _parse_optional_ts(args, "repeat_until")
        if "status" in args and args.get("status") is not None:
            body["status"] = str(args["status"]).strip()
        if "done" in args and args.get("done") is not None:
            body["status"] = "done" if bool(args["done"]) else "open"
        return body

    @tool(
        "calendar_create",
        "为当前用户新建日程或待办。时间可传本地时间文本（如 2026-12-20 09:00）或毫秒时间戳。"
        "可用 remind_before_min 表示提前多少分钟提醒（0 为准时）；待办可用 repeat_interval_min 每隔 N 分钟重复提醒直到完成；"
        "日程可用 repeat_rule=daily/weekly/monthly 表示重复日程。",
        {
            "type": "object",
            "properties": {
                "kind": {"type": "string", "enum": ["event", "todo"], "description": "event=日程，todo=待办"},
                "title": {"type": "string", "description": "标题"},
                "start_at": {"type": "string", "description": "开始时间（待办为截止时间）"},
                "end_at": {"type": "string", "description": "结束时间（可选）"},
                "all_day": {"type": "boolean", "description": "是否全天（日程）"},
                "notes": {"type": "string", "description": "备注（可选）"},
                "location": {"type": "string", "description": "地点（可选）"},
                "remind_at": {"type": "string", "description": "提醒时间（可选，绝对时间）"},
                "remind_before_min": {"type": "integer", "description": "提前多少分钟提醒（相对 start_at）"},
                "repeat_interval_min": {"type": "integer", "description": "待办重复提醒间隔（分钟）"},
                "repeat_rule": {"type": "string", "enum": ["daily", "weekly", "monthly"],
                                "description": "日程重复规则"},
                "repeat_until": {"type": "string", "description": "重复截止日期（可选）"},
            },
            "required": ["kind", "title"],
        },
    )
    async def calendar_create(args):
        try:
            body = _build_body(args)
            start_ms = body.get("start_at")
            if body.get("remind_at") is None and args.get("remind_before_min") is not None:
                if start_ms is None:
                    raise ValueError("使用 remind_before_min 时必须提供 start_at")
                minutes = int(args["remind_before_min"])
                body["remind_at"] = start_ms - minutes * 60_000
            item = agenda.create_item(username, body)
            return _text({"ok": True, "item": _describe(item)}, limit)
        except Exception as exc:
            return _text({"error": str(exc)})

    @tool(
        "calendar_update",
        "修改当前用户的日程或待办（只传需要修改的字段）。可改标题、时间、备注、地点、提醒、"
        "repeat_interval_min、repeat_rule、status（open/done）或 done=true 标记完成。",
        {
            "type": "object",
            "properties": {
                "id": {"type": "integer", "description": "条目 id"},
                "kind": {"type": "string", "enum": ["event", "todo"]},
                "title": {"type": "string"},
                "start_at": {"type": "string"},
                "end_at": {"type": "string"},
                "all_day": {"type": "boolean"},
                "notes": {"type": "string"},
                "location": {"type": "string"},
                "remind_at": {"type": "string"},
                "remind_before_min": {"type": "integer"},
                "repeat_interval_min": {"type": "integer"},
                "repeat_rule": {"type": "string", "enum": ["", "daily", "weekly", "monthly"]},
                "repeat_until": {"type": "string"},
                "status": {"type": "string", "enum": ["open", "done"]},
                "done": {"type": "boolean"},
            },
            "required": ["id"],
        },
    )
    async def calendar_update(args):
        try:
            item_id = int(args.get("id"))
            existing = agenda.storage.get_item(username, item_id)
            if existing is None:
                raise LookupError("日程不存在")
            body = _build_body(args, for_update=True)
            if "remind_before_min" in args and args.get("remind_before_min") is not None:
                start_ms = body.get("start_at")
                if start_ms is None:
                    start_ms = existing.get("start_at")
                if start_ms is None:
                    raise ValueError("该条目没有开始时间，无法按提前分钟设置提醒")
                minutes = int(args["remind_before_min"])
                body["remind_at"] = start_ms - minutes * 60_000
            item = agenda.update_item(username, item_id, body)
            return _text({"ok": True, "item": _describe(item)}, limit)
        except LookupError as exc:
            return _text({"error": str(exc)})
        except Exception as exc:
            return _text({"error": str(exc)})

    @tool(
        "calendar_delete",
        "删除当前用户的一条日程或待办。",
        {
            "type": "object",
            "properties": {"id": {"type": "integer", "description": "条目 id"}},
            "required": ["id"],
        },
    )
    async def calendar_delete(args):
        try:
            agenda.delete_item(username, int(args.get("id")))
            return _text({"ok": True})
        except Exception as exc:
            return _text({"error": str(exc)})

    @tool(
        "calendar_snooze",
        "把事情的下一次提醒推迟若干分钟（稍后提醒）。例如 minutes=10 或 60。",
        {
            "type": "object",
            "properties": {
                "id": {"type": "integer", "description": "条目 id"},
                "minutes": {"type": "integer", "description": "推迟分钟数"},
            },
            "required": ["id", "minutes"],
        },
    )
    async def calendar_snooze(args):
        try:
            item = agenda.snooze_item(username, int(args.get("id")), args.get("minutes"))
            return _text({"ok": True, "item": _describe(item)}, limit)
        except Exception as exc:
            return _text({"error": str(exc)})

    @tool(
        "calendar_journal_list",
        "列出当前用户的日历日志（每天一篇日记）。可按日期范围（YYYY-MM-DD）或关键词筛选。",
        {
            "type": "object",
            "properties": {
                "from": {"type": "string", "description": "可选：起始日期 YYYY-MM-DD"},
                "to": {"type": "string", "description": "可选：结束日期 YYYY-MM-DD"},
                "query": {"type": "string", "description": "可选：按日期/标题/正文/心情关键词筛选"},
            },
        },
    )
    async def calendar_journal_list(args):
        try:
            journals = agenda.list_journals(
                username,
                query=args.get("query"),
                from_date=args.get("from"),
                to_date=args.get("to"),
            )
            return _text({"journals": [_describe_journal(j) for j in journals]}, limit)
        except Exception as exc:
            return _text({"error": str(exc)})

    @tool(
        "calendar_journal_save",
        "新建或更新当前用户某一天的日志（日记）。date 为 YYYY-MM-DD；标题、正文、心情至少填一项。",
        {
            "type": "object",
            "properties": {
                "date": {"type": "string", "description": "日记日期 YYYY-MM-DD"},
                "title": {"type": "string", "description": "标题（可选）"},
                "content": {"type": "string", "description": "正文内容"},
                "mood": {"type": "string", "description": "心情（可选，如 happy/calm/excited/sad/angry/tired）"},
            },
            "required": ["date"],
        },
    )
    async def calendar_journal_save(args):
        try:
            body = {}
            for key in ("title", "content", "mood"):
                if key in args and args.get(key) is not None:
                    body[key] = str(args[key])
            journal = agenda.save_journal(username, str(args.get("date") or ""), body)
            return _text({"ok": True, "journal": _describe_journal(journal)}, limit)
        except Exception as exc:
            return _text({"error": str(exc)})

    @tool(
        "calendar_journal_delete",
        "删除当前用户某一天的日志。",
        {
            "type": "object",
            "properties": {
                "date": {"type": "string", "description": "日记日期 YYYY-MM-DD"},
            },
            "required": ["date"],
        },
    )
    async def calendar_journal_delete(args):
        try:
            agenda.delete_journal(username, str(args.get("date") or ""))
            return _text({"ok": True})
        except Exception as exc:
            return _text({"error": str(exc)})

    tools = [
        calendar_list, calendar_create, calendar_update, calendar_delete, calendar_snooze,
        calendar_journal_list, calendar_journal_save, calendar_journal_delete,
    ]
    return create_sdk_mcp_server(name="calendar", version="1.0.0", tools=tools)
