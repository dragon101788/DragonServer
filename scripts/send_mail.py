"""通过 DragonServer 已配置的 SMTP 通道发送一封邮件。

适用于计划任务（如提醒、告警、定时通知）。邮件配置读取 config/task_manager.py
中的 email 段，与监管告警共用同一个发件通道。

用法:
    python scripts/send_mail.py --subject "起床啦" --body "早上好，该起床了！"
    python scripts/send_mail.py --subject=提醒 --body=内容

也可以通过环境变量 DRAGON_MAIL_SUBJECT / DRAGON_MAIL_BODY 提供内容。
"""

import argparse
import asyncio
import os
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from src.agent.notify import send_notification  # noqa: E402
from src.supervisor.config import SupervisorConfig  # noqa: E402


class _ConfigShim:
    """send_notification 只需要 resolve() 来定位 .eml 存放目录。"""

    def __init__(self, supervisor_config):
        self._config = supervisor_config

    def resolve(self, path):
        return self._config.resolve(path)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="发送一封 DragonServer 邮件")
    parser.add_argument(
        "--subject",
        default=os.environ.get("DRAGON_MAIL_SUBJECT") or "DragonServer 提醒",
        help="邮件主题",
    )
    parser.add_argument(
        "--body",
        default=os.environ.get("DRAGON_MAIL_BODY") or "",
        help="邮件正文（默认与主题相同）",
    )
    parser.add_argument("--tag", default="mail", help="日志/落盘标记")
    parser.add_argument("--timeout", type=int, default=30, help="发送超时秒数")
    args = parser.parse_args(argv)

    subject = str(args.subject or "").strip() or "DragonServer 提醒"
    body = str(args.body or "").strip() or subject

    supervisor_config = SupervisorConfig()
    cfg = supervisor_config.cfg()
    email_cfg = cfg.get("email") or {}
    if not email_cfg.get("enabled"):
        print("[mail] 邮件通知未启用（config/task_manager.py 的 email.enabled=false）")
        return 2

    incident_id = f"task-mail-{int(time.time())}"
    result = asyncio.run(
        send_notification(
            _ConfigShim(supervisor_config),
            cfg,
            incident_id,
            args.tag,
            subject,
            body,
            timeout_sec=max(5, int(args.timeout or 30)),
        )
    )
    if result.get("error"):
        print(f"[mail] 发送失败: {result['error']}")
        return 1
    if result.get("dry_run"):
        print(f"[mail] dry-run 已写入: {result.get('path')}")
        return 0
    print(f"[mail] 已发送: {subject}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
