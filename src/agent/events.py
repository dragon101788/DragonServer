"""Agent 事件 tag 与脱敏工具。"""

import re
import time

# server -> client
EV_HELLO = "agent_hello"
EV_CONVERSATIONS = "agent_conversations"
EV_CONVERSATION_CREATED = "agent_conversation_created"
EV_CONVERSATION_UPDATED = "agent_conversation_updated"
EV_CONVERSATION_DELETED = "agent_conversation_deleted"
EV_HISTORY = "agent_history"
EV_TURN_STARTED = "agent_turn_started"
EV_BLOCK_START = "agent_block_start"
EV_DELTA = "agent_delta"
EV_BLOCK_STOP = "agent_block_stop"
EV_MESSAGE = "agent_message"
EV_TOOL_USE = "agent_tool_use"
EV_TOOL_RESULT = "agent_tool_result"
EV_TASK_STARTED = "agent_task_started"
EV_TASK_PROGRESS = "agent_task_progress"
EV_TASK_UPDATED = "agent_task_updated"
EV_APPROVAL_REQUEST = "agent_approval_request"
EV_APPROVAL_RESOLVED = "agent_approval_resolved"
EV_USAGE = "agent_usage"
EV_CONTEXT_USAGE = "agent_context_usage"
EV_TURN_COMPLETE = "agent_turn_complete"
EV_ERROR = "agent_error"
EV_STATUS = "agent_status"
EV_SNAPSHOT = "agent_snapshot"
EV_SERVICE_LIST = "service_list"
EV_SERVICE_UPDATED = "service_updated"
EV_SERVICE_LOG = "service_log"
EV_WORKSPACE_PROGRESS = "workspace_progress"
EV_WORKSPACE_HOSTED = "workspace_hosted"
EV_INCIDENT_CREATED = "agent_incident_created"
EV_INCIDENT_UPDATED = "agent_incident_updated"
EV_CLIENT_TOOL_CALL = "agent_client_tool_call"
# 通用消息中心的线程/消息事件（新消息、问题已回答、已读游标更新等）
EV_MSG_EVENT = "msg_event"
# 日历 / 待办跨端同步事件（created / updated / deleted）
EV_CAL_EVENT = "cal_event"
# 日历日志跨端同步事件（created / updated / deleted）
EV_CAL_JOURNAL = "cal_journal"

# client -> server
CMD_SUBSCRIBE = "agent_subscribe"
CMD_UNSUBSCRIBE = "agent_unsubscribe"
CMD_SEND = "agent_send"
CMD_CANCEL = "agent_cancel"
CMD_NEW_CONVERSATION = "agent_new_conversation"
CMD_LOAD_HISTORY = "agent_load_history"
CMD_RENAME = "agent_rename_conversation"
CMD_DELETE = "agent_delete_conversation"
CMD_APPROVAL_RESPONSE = "agent_approval_response"
CMD_STOP_TASK = "agent_stop_task"
CMD_SERVICE_ACTION = "service_action"
CMD_SERVICE_LIST = "service_list_request"
CMD_SERVICE_SUBSCRIBE_LOGS = "service_subscribe_logs"
CMD_SERVICE_UNSUBSCRIBE_LOGS = "service_unsubscribe_logs"
CMD_CLIENT_TOOL_RESULT = "agent_client_tool_result"
CMD_PRESENCE = "agent_presence"
CMD_PING = "agent_ping"

_SECRET_PATTERNS = [
    (re.compile(r"sk-ant-[A-Za-z0-9_\-]+"), "sk-ant-***"),
    (re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._\-]+"), r"\1***"),
    (re.compile(r"(?i)\b(authorization)\b(\s*[:=]\s*).*"), r"\1\2***"),
    (re.compile(
        r"(?i)\b(api[_-]?key|auth[_-]?token|access[_-]?token|secret|password|passwd|pwd|cookie|session)\b"
        r"(\s*[:=]\s*)(\"[^\"]*\"|'[^']*'|[^\s,;]+)"
    ), r"\1\2***"),
    (re.compile(r"(?i)([?&](?:token|key|secret|password)=)[^&\s]+"), r"\1***"),
]


def redact(text):
    if not isinstance(text, str):
        return text
    for pattern, replacement in _SECRET_PATTERNS:
        text = pattern.sub(replacement, text)
    return text


def redact_obj(value):
    if isinstance(value, dict):
        result = {}
        for key, item in value.items():
            sensitive_key = re.search(
                r"(?i)(api[_-]?key|auth[_-]?token|access[_-]?token|secret|password|authorization|cookie|session)",
                str(key),
            )
            if sensitive_key and isinstance(item, str):
                result[key] = "***"
            else:
                result[key] = redact_obj(item)
        return result
    if isinstance(value, list):
        return [redact_obj(v) for v in value]
    if isinstance(value, str):
        return redact(value)
    return value


def now_ms():
    return int(time.time() * 1000)
