"""审批代理：把 Claude Code 的权限请求转成 UI 审批卡片。"""

import asyncio

from claude_agent_sdk import PermissionResultAllow, PermissionResultDeny

from . import events
from .models import (
    DECISION_ALLOW_ALWAYS, DECISION_ALLOW_ONCE, DECISION_ALLOW_PROJECT, DECISION_DENY,
    DECISION_SKIP, RISK_LOW, RISK_MEDIUM,
)


QUESTION_TOOL = "AskUserQuestion"
QUESTION_NO_ANSWER = "[No preference]"
PLAN_TOOL = "ExitPlanMode"
# 这些工具只影响对话展示或进入只读规划，不需要审批。
AUTO_INTERNAL_TOOLS = {"ToolSearch", "EnterPlanMode", "TodoWrite"}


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
        if tool_name in AUTO_INTERNAL_TOOLS:
            storage.audit(
                action="tool_auto_allowed", conversation_id=conversation_id,
                target=tool_name, risk_level=RISK_LOW,
                detail={"category": "internal"}, result="allowed",
            )
            return PermissionResultAllow()

        assessment = (self.risk.assess_admin(tool_name, input_data)
                      if admin else self.risk.assess(tool_name, input_data))
        tool_use_id = getattr(context, "tool_use_id", None) if context else None
        conversation = storage.get_conversation(conversation_id) or {}
        mode = str(conversation.get("permission_mode") or "").strip().lower()
        if mode not in ("standard", "auto", "bypass"):
            # 会话没有显式模式：跟随用户在设置页里配置的默认权限。
            mode = self.config.user_default_permission(conversation.get("username"))
        if mode not in ("standard", "auto", "bypass"):
            mode = "standard"

        # AskUserQuestion 不是真正的工具操作，而是向用户提问；它必须始终经过
        # 交互确认，不能因为 bypass/auto 模式或免审批规则被直接跳过。
        is_question = tool_name == QUESTION_TOOL
        questions = []
        if is_question and isinstance(input_data, dict):
            raw_questions = input_data.get("questions")
            if isinstance(raw_questions, list):
                questions = [item for item in raw_questions if isinstance(item, dict)]

        # ExitPlanMode 是计划模式的收尾：计划必须经用户确认，超时也不能自动放行。
        is_plan = tool_name == PLAN_TOOL
        plan_text = ""
        if is_plan and isinstance(input_data, dict):
            plan_text = str(input_data.get("plan") or input_data.get("plan_text") or "").strip()

        if assessment.deny:
            storage.audit(
                action="tool_denied", conversation_id=conversation_id,
                target=tool_name, risk_level=assessment.level,
                detail={"input": input_data, "reason": assessment.reason,
                        "mode": mode},
                result="denied",
            )
            return PermissionResultDeny(message=f"操作被安全策略拒绝：{assessment.reason}")

        matcher = None
        if not (is_question or is_plan):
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
        can_grant_project = (not (is_question or is_plan)
                             and assessment.category == "project_dev" and grant_sec > 0)
        risk_level = RISK_LOW if (is_question or is_plan) else assessment.level
        summary = assessment.summary
        if is_question:
            first_question = questions[0].get("question") if questions else ""
            summary = str(first_question or "需要你回答一个问题")
        elif is_plan:
            summary = "计划已就绪，确认后开始执行"
            if not plan_text:
                session = self.service.sessions.get(conversation_id)
                if session is not None:
                    try:
                        plan_doc = await session.get_plan()
                    except Exception:
                        plan_doc = None
                    if plan_doc and plan_doc.get("content"):
                        plan_text = str(plan_doc["content"]).strip()

        stored_input = input_data
        if is_plan and plan_text:
            # 计划正文要随审批记录一起保存，刷新页面后仍能展示。
            stored_input = dict(input_data or {})
            stored_input["plan"] = plan_text

        approval_id = storage.add_approval(
            conversation_id=conversation_id,
            tool_call_id=tool_use_id,
            tool_name=tool_name,
            input_data=stored_input,
            summary=summary,
            risk_level=risk_level,
        )
        future = asyncio.get_running_loop().create_future()
        self.pending[approval_id] = future

        timeout_sec = (
            self.config.question_timeout_sec if is_question
            else self.config.approval_timeout_sec
        )
        payload = {
            "approval_id": approval_id,
            "tool_use_id": tool_use_id,
            "tool_name": tool_name,
            "input": stored_input,
            "summary": summary,
            "risk_level": risk_level,
            "reason": assessment.reason,
            "can_always_allow": (
                not (is_question or is_plan) and assessment.level in ("low", "medium")
            ),
            "bash_category": "" if (is_question or is_plan) else assessment.category,
            "can_grant_project": can_grant_project,
            "grant_minutes": max(1, grant_sec // 60) if grant_sec else 0,
            "mode": mode,
            "kind": "question" if is_question else ("plan" if is_plan else "approval"),
        }
        if timeout_sec > 0:
            payload["expires_at"] = events.now_ms() + timeout_sec * 1000
        if is_question:
            payload["questions"] = questions
        if is_plan:
            payload["plan"] = plan_text
            payload["plan_mode"] = True
        self.broker.publish(conversation_id, events.EV_APPROVAL_REQUEST, payload)

        try:
            if timeout_sec > 0:
                decision, username, note, answers, annotations = await asyncio.wait_for(
                    future, timeout=timeout_sec
                )
            else:
                # 0 表示不自动超时：一直等用户回答，或由取消/停止会话结束等待。
                decision, username, note, answers, annotations = await future
        except asyncio.TimeoutError:
            storage.resolve_approval(
                approval_id, "expired", note="timeout", decision="timeout"
            )
            self.pending.pop(approval_id, None)
            self.broker.publish(conversation_id, events.EV_APPROVAL_RESOLVED, {
                "approval_id": approval_id, "status": "expired", "decision": "timeout",
            })
            if is_question:
                # 超时不是拒绝：告诉模型问题没有收到回答，让它自行决定下一步。
                return PermissionResultAllow(
                    updated_input=self._question_updated_input(input_data, questions)
                )
            if is_plan:
                return PermissionResultDeny(message="计划确认超时，请稍后重试或继续完善计划")
            return PermissionResultDeny(message="审批超时，操作已取消")

        self.pending.pop(approval_id, None)

        if is_plan:
            if decision in (DECISION_ALLOW_ONCE, DECISION_ALLOW_ALWAYS,
                            DECISION_ALLOW_PROJECT):
                storage.resolve_approval(
                    approval_id, "allowed", username, note, decision=decision
                )
                self.service.clear_plan_mode(conversation_id)
                storage.audit(
                    action="plan_approved", username=username,
                    conversation_id=conversation_id, target=tool_name,
                    risk_level=risk_level,
                    detail={"plan": plan_text[:4000], "decision": decision},
                    result="allowed",
                )
                self.broker.publish(conversation_id, events.EV_APPROVAL_RESOLVED, {
                    "approval_id": approval_id, "status": "allowed",
                    "decided_by": username, "note": note, "decision": decision,
                })
                # CLI 要求审批结果里带回计划正文，否则不会退出计划模式。
                if plan_text:
                    return PermissionResultAllow(updated_input=stored_input)
                return PermissionResultAllow()
            storage.resolve_approval(
                approval_id, "denied", username, note, decision=decision
            )
            storage.audit(
                action="plan_rejected", username=username,
                conversation_id=conversation_id, target=tool_name,
                risk_level=risk_level,
                detail={"plan": plan_text[:4000], "decision": decision, "note": note},
                result="denied",
            )
            self.broker.publish(conversation_id, events.EV_APPROVAL_RESOLVED, {
                "approval_id": approval_id, "status": "denied",
                "decided_by": username, "note": note, "decision": decision,
            })
            return PermissionResultDeny(
                message=note or "用户未批准该计划，请继续完善计划后再提交"
            )

        if is_question:
            if decision == DECISION_SKIP:
                storage.resolve_approval(
                    approval_id, "skipped", username, note, decision=decision
                )
                storage.audit(
                    action="question_skipped", username=username,
                    conversation_id=conversation_id, target=tool_name,
                    risk_level=risk_level,
                    detail={"input": input_data, "decision": decision},
                    result="skipped",
                )
                self.broker.publish(conversation_id, events.EV_APPROVAL_RESOLVED, {
                    "approval_id": approval_id, "status": "skipped",
                    "decided_by": username, "note": note, "decision": decision,
                })
                return PermissionResultAllow(
                    updated_input=self._question_updated_input(input_data, questions)
                )
            if decision in (DECISION_ALLOW_ONCE, DECISION_ALLOW_ALWAYS,
                            DECISION_ALLOW_PROJECT):
                storage.resolve_approval(
                    approval_id, "allowed", username, note,
                    decision=decision, answers=answers,
                )
                storage.audit(
                    action="question_answered", username=username,
                    conversation_id=conversation_id, target=tool_name,
                    risk_level=risk_level,
                    detail={"input": input_data, "answers": answers},
                    result="allowed",
                )
                self.broker.publish(conversation_id, events.EV_APPROVAL_RESOLVED, {
                    "approval_id": approval_id, "status": "allowed",
                    "decided_by": username, "note": note, "decision": decision,
                    "answers": answers or {},
                })
                return PermissionResultAllow(
                    updated_input=self._question_updated_input(
                        input_data, questions, answers, annotations
                    )
                )
            storage.resolve_approval(
                approval_id, "denied", username, note, decision=decision
            )
            storage.audit(
                action="question_denied", username=username,
                conversation_id=conversation_id, target=tool_name,
                risk_level=risk_level,
                detail={"input": input_data, "decision": decision, "note": note},
                result="denied",
            )
            self.broker.publish(conversation_id, events.EV_APPROVAL_RESOLVED, {
                "approval_id": approval_id, "status": "denied",
                "decided_by": username, "note": note, "decision": decision,
            })
            return PermissionResultDeny(message=note or "用户拒绝了该操作")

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
            storage.resolve_approval(
                approval_id, "allowed", username, note, decision=decision
            )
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

        storage.resolve_approval(
            approval_id, "denied", username, note, decision=decision
        )
        storage.audit(
            action="tool_denied", username=username, conversation_id=conversation_id,
            target=tool_name, risk_level=assessment.level,
            detail={"input": input_data, "decision": decision, "note": note}, result="denied",
        )
        self.broker.publish(conversation_id, events.EV_APPROVAL_RESOLVED, {
            "approval_id": approval_id, "status": "denied",
            "decided_by": username, "note": note, "decision": decision,
        })
        return PermissionResultDeny(message=note or "用户拒绝了该操作")

    @staticmethod
    def _question_updated_input(input_data, questions, answers=None, annotations=None):
        """把界面上的选择拼成 CLI 认可的 updatedInput（answers 以问题文本为键）。"""
        updated = dict(input_data or {})
        collected = {}
        if isinstance(answers, dict):
            for item in questions:
                key = str(item.get("question") or "")
                if not key or key not in answers:
                    continue
                value = answers[key]
                if item.get("multiSelect") is True:
                    if isinstance(value, list):
                        values = [str(v).strip()[:2000] for v in value if str(v).strip()]
                    elif isinstance(value, str) and value.strip():
                        values = [value.strip()[:2000]]
                    else:
                        values = []
                    limit = max(1, len(item.get("options") or []) + 1)
                    collected[key] = values[:limit] or [QUESTION_NO_ANSWER]
                else:
                    text = str(value).strip()[:2000] if value is not None else ""
                    collected[key] = text or QUESTION_NO_ANSWER
        for item in questions:
            key = str(item.get("question") or "")
            if key and key not in collected:
                collected[key] = QUESTION_NO_ANSWER
        updated["answers"] = collected
        if isinstance(annotations, dict) and annotations:
            updated["annotations"] = annotations
        return updated

    def resolve(self, approval_id, decision, username, note=None,
                answers=None, annotations=None):
        future = self.pending.get(approval_id)
        if future is None or future.done():
            return False
        if decision not in (DECISION_ALLOW_ONCE, DECISION_ALLOW_ALWAYS,
                            DECISION_ALLOW_PROJECT, DECISION_DENY, DECISION_SKIP):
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
        future.set_result((decision, username, note, answers, annotations))
        return True

    def deny_all(self, conversation_id):
        storage = self._storage(conversation_id)
        for approval in storage.get_pending_approvals(conversation_id):
            approval_id = approval["id"]
            future = self.pending.get(approval_id)
            storage.resolve_approval(
                approval_id, "denied", note="conversation canceled", decision="deny"
            )
            if future and not future.done():
                future.set_result((DECISION_DENY, "system", "会话已取消", None, None))
            self.pending.pop(approval_id, None)
            self.broker.publish(conversation_id, events.EV_APPROVAL_RESOLVED, {
                "approval_id": approval_id, "status": "denied", "decided_by": "system",
                "note": "会话已取消", "decision": "deny",
            })
