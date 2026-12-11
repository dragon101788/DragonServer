"""审批代理：把 Claude Code 的权限请求转成 UI 审批卡片。"""

import asyncio

from claude_agent_sdk import PermissionResultAllow, PermissionResultDeny

from . import events
from .models import (
    DECISION_ALLOW_ALWAYS, DECISION_ALLOW_ONCE, DECISION_ALLOW_PROJECT, DECISION_DENY,
    RISK_LOW, RISK_MEDIUM,
)


class ApprovalBroker:
    def __init__(self, service):
        self.service = service
        self.config = service.config
        self.broker = service.broker
        self.risk = service.risk
        self.pending = {}  # approval_id -> future

    def _storage(self, conversation_id):
        return self.service.storage_for_conversation(conversation_id)

    async def can_use_tool(self, conversation_id, tool_name, input_data, context=None,
                           admin=False):
        storage = self._storage(conversation_id)
        assessment = (self.risk.assess_admin(tool_name, input_data)
                      if admin else self.risk.assess(tool_name, input_data))
        tool_use_id = getattr(context, "tool_use_id", None) if context else None
        conversation = storage.get_conversation(conversation_id) or {}
        mode = str(conversation.get("permission_mode") or "standard").lower()
        if mode not in ("standard", "auto", "bypass"):
            mode = "standard"

        if assessment.deny:
            storage.audit(
                action="tool_denied", conversation_id=conversation_id,
                target=tool_name, risk_level=assessment.level,
                detail={"input": input_data, "reason": assessment.reason,
                        "mode": mode},
                result="denied",
            )
            return PermissionResultDeny(message=f"操作被安全策略拒绝：{assessment.reason}")

        if mode == "bypass":
            storage.audit(
                action="tool_bypass_allowed", conversation_id=conversation_id,
                target=tool_name, risk_level=assessment.level,
                detail={"input": input_data, "category": assessment.category,
                        "mode": mode},
                result="allowed",
            )
            return PermissionResultAllow()

        if mode == "auto" and assessment.level in (RISK_LOW, RISK_MEDIUM):
            storage.audit(
                action="tool_auto_allowed", conversation_id=conversation_id,
                target=tool_name, risk_level=assessment.level,
                detail={"input": input_data, "category": assessment.category,
                        "mode": mode},
                result="allowed",
            )
            return PermissionResultAllow()

        matcher = self.risk.matcher_for(tool_name, input_data)
        if assessment.auto_allow:
            storage.audit(
                action="tool_auto_allowed", conversation_id=conversation_id,
                target=tool_name, risk_level=assessment.level,
                detail={"input": input_data, "category": assessment.category,
                        "mode": mode},
                result="allowed",
            )
            return PermissionResultAllow()

        if assessment.category == "project_dev" and storage.match_grant(
                conversation_id, tool_name, assessment.category):
            storage.audit(
                action="tool_grant_allowed", conversation_id=conversation_id,
                target=tool_name, risk_level=assessment.level,
                detail={"input": input_data, "category": assessment.category},
                result="allowed",
            )
            return PermissionResultAllow()

        if storage.match_rule(conversation_id, tool_name, matcher) == "allow":
            return PermissionResultAllow()

        grant_sec = self.config.bash_project_grant_sec
        can_grant_project = assessment.category == "project_dev" and grant_sec > 0

        approval_id = storage.add_approval(
            conversation_id=conversation_id,
            tool_call_id=tool_use_id,
            tool_name=tool_name,
            input_data=input_data,
            summary=assessment.summary,
            risk_level=assessment.level,
        )
        future = asyncio.get_running_loop().create_future()
        self.pending[approval_id] = future

        self.broker.publish(conversation_id, events.EV_APPROVAL_REQUEST, {
            "approval_id": approval_id,
            "tool_use_id": tool_use_id,
            "tool_name": tool_name,
            "input": input_data,
            "summary": assessment.summary,
            "risk_level": assessment.level,
            "reason": assessment.reason,
            "can_always_allow": assessment.level in ("low", "medium"),
            "bash_category": assessment.category,
            "can_grant_project": can_grant_project,
            "grant_minutes": max(1, grant_sec // 60) if grant_sec else 0,
            "mode": mode,
            "expires_at": events.now_ms() + self.config.approval_timeout_sec * 1000,
        })

        try:
            decision, username, note = await asyncio.wait_for(
                future, timeout=self.config.approval_timeout_sec
            )
        except asyncio.TimeoutError:
            storage.resolve_approval(approval_id, "expired", note="timeout")
            self.pending.pop(approval_id, None)
            self.broker.publish(conversation_id, events.EV_APPROVAL_RESOLVED, {
                "approval_id": approval_id, "status": "expired",
            })
            return PermissionResultDeny(message="审批超时，操作已取消")

        self.pending.pop(approval_id, None)
        if decision == DECISION_ALLOW_ALWAYS:
            storage.add_rule(conversation_id, tool_name, matcher, "allow")

        if decision == DECISION_ALLOW_PROJECT:
            if assessment.category == "project_dev" and self.config.bash_project_grant_sec > 0:
                storage.add_grant(
                    conversation_id, tool_name, assessment.category,
                    self.config.bash_project_grant_sec,
                )
            else:
                decision = DECISION_ALLOW_ONCE

        if decision in (DECISION_ALLOW_ONCE, DECISION_ALLOW_ALWAYS, DECISION_ALLOW_PROJECT):
            storage.resolve_approval(approval_id, "allowed", username, note)
            storage.audit(
                action="tool_allowed", username=username, conversation_id=conversation_id,
                target=tool_name, risk_level=assessment.level,
                detail={"input": input_data, "decision": decision}, result="allowed",
            )
            self.broker.publish(conversation_id, events.EV_APPROVAL_RESOLVED, {
                "approval_id": approval_id, "status": "allowed",
                "decided_by": username, "note": note, "decision": decision,
            })
            return PermissionResultAllow()

        storage.resolve_approval(approval_id, "denied", username, note)
        storage.audit(
            action="tool_denied", username=username, conversation_id=conversation_id,
            target=tool_name, risk_level=assessment.level,
            detail={"input": input_data, "decision": decision, "note": note}, result="denied",
        )
        self.broker.publish(conversation_id, events.EV_APPROVAL_RESOLVED, {
            "approval_id": approval_id, "status": "denied",
            "decided_by": username, "note": note,
        })
        return PermissionResultDeny(message=note or "用户拒绝了该操作")

    def resolve(self, approval_id, decision, username, note=None):
        future = self.pending.get(approval_id)
        if future is None or future.done():
            return False
        if decision not in (DECISION_ALLOW_ONCE, DECISION_ALLOW_ALWAYS,
                            DECISION_ALLOW_PROJECT, DECISION_DENY):
            return False
        # 只能审批自己会话里的请求，防止跨用户审批
        storage = self.service.storage_for(username)
        approval = storage.get_approval(approval_id)
        if approval is None:
            return False
        conversation = storage.get_conversation(
            approval.get("conversation_id"), username
        )
        if conversation is None:
            return False
        future.set_result((decision, username, note))
        return True

    def deny_all(self, conversation_id):
        storage = self._storage(conversation_id)
        for approval in storage.get_pending_approvals(conversation_id):
            approval_id = approval["id"]
            future = self.pending.get(approval_id)
            storage.resolve_approval(approval_id, "denied", note="conversation canceled")
            if future and not future.done():
                future.set_result((DECISION_DENY, "system", "会话已取消"))
            self.pending.pop(approval_id, None)
            self.broker.publish(conversation_id, events.EV_APPROVAL_RESOLVED, {
                "approval_id": approval_id, "status": "denied", "decided_by": "system",
                "note": "会话已取消",
            })
