/** Android 上传任务系统通知：进度、取消按钮与完成/失败结果。桥不可用时静默跳过。 */

export function notifyAndroidUploadProgress(
  requestId: string,
  fileName: string,
  percent: number,
  cancellable = true,
): void {
  try {
    window.DragonAndroid?.showUploadNotification?.(
      requestId,
      fileName,
      Math.max(0, Math.min(100, Math.round(percent))),
      cancellable,
    )
  } catch {
    /* 通知失败不影响上传 */
  }
}

export function notifyAndroidUploadCancel(requestId: string): void {
  try {
    window.DragonAndroid?.cancelUploadNotification?.(requestId)
  } catch {
    /* 通知失败不影响上传 */
  }
}

export function notifyAndroidUploadFinished(
  requestId: string,
  fileName: string,
  ok: boolean,
  detail: string,
  openPath: string,
): void {
  try {
    window.DragonAndroid?.finishUploadNotification?.(
      requestId,
      fileName,
      ok,
      detail,
      openPath,
    )
  } catch {
    /* 通知失败不影响上传 */
  }
}
