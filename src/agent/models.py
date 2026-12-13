"""Agent 领域模型（轻量，主要用 dict 在存储层流转）。"""

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional


RISK_LOW = "low"
RISK_MEDIUM = "medium"
RISK_HIGH = "high"
RISK_CRITICAL = "critical"

DECISION_ALLOW_ONCE = "allow_once"
DECISION_ALLOW_ALWAYS = "allow_always"
DECISION_ALLOW_PROJECT = "allow_project"
DECISION_DENY = "deny"
# AskUserQuestion 专用：用户跳过回答，模型会收到“无偏好”的结果。
DECISION_SKIP = "skip"


@dataclass
class RiskAssessment:
    level: str = RISK_MEDIUM
    reason: str = ""
    auto_allow: bool = False
    deny: bool = False
    summary: str = ""
    category: str = ""


@dataclass
class ApprovalRequest:
    approval_id: str
    conversation_id: str
    tool_name: str
    input_data: Dict[str, Any]
    summary: str
    risk_level: str
    reason: str = ""


@dataclass
class ConversationInfo:
    id: str
    username: str
    title: str
    created_at: int
    updated_at: int
    cli_session_id: Optional[str] = None
    model: Optional[str] = None
    last_error: Optional[str] = None


@dataclass
class ToolCallInfo:
    conversation_id: str
    turn_id: str
    tool_use_id: str
    tool_name: str
    input_data: Dict[str, Any] = field(default_factory=dict)
    status: str = "running"
    risk_level: str = RISK_MEDIUM
    result: Optional[Any] = None
    error: Optional[str] = None
