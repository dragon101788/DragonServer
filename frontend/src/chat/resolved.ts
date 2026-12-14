import type { Approval } from './types'

/** 审批/提问/计划是否已经处理完（历史记录和即时事件都会带 status）。 */
export function isResolved(approval: Approval): boolean {
  return Boolean(approval.status && approval.status !== 'pending')
}

/** 只读卡片上的状态文案（中文 key，交给 i18n.t 翻译）。 */
export function resolutionLabel(status: string | undefined, question = false): string {
  if (question) {
    switch (status) {
      case 'allowed':
        return '已回答'
      case 'skipped':
        return '已跳过'
      case 'denied':
        return '已拒绝'
      case 'expired':
        return '已超时'
      default:
        return '已完成'
    }
  }
  switch (status) {
    case 'allowed':
      return '已批准'
    case 'denied':
      return '已拒绝'
    case 'skipped':
      return '已跳过'
    case 'expired':
      return '已超时'
    default:
      return '已完成'
  }
}
