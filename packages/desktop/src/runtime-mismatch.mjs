export const DESKTOP_RUNTIME_MISMATCH_CODE = 'E_DESKTOP_RUNTIME_MISMATCH'

export function isDesktopRuntimeMismatchError(error) {
  return Boolean(error && typeof error === 'object' && error.code === DESKTOP_RUNTIME_MISMATCH_CODE)
}

export function runtimeMismatchCopy(locale) {
  if (typeof locale === 'string' && locale.toLowerCase().startsWith('zh')) {
    return {
      title: '旧版后台服务仍在运行',
      message: '检测到之前版本的 Agnes Harness 后台服务仍在运行。',
      detail:
        '如果当前没有正在执行的后台任务，可以停止旧服务并继续启动新版本。如果仍有任务在运行，请先取消，等任务结束后再重开应用。',
      confirmButton: '停止旧服务并继续',
      cancelButton: '取消',
      stopFailed: (reason) =>
        reason
          ? `无法停止旧版后台服务（${reason}）。请等待后台任务结束后手工停止旧服务，再重新打开 Agnes Harness。`
          : '无法停止旧版后台服务。请等待后台任务结束后手工停止旧服务，再重新打开 Agnes Harness。',
    }
  }
  return {
    title: 'Previous Background Service Is Running',
    message: 'A background service from a previous Agnes Harness installation is still running.',
    detail:
      'If no background tasks are running, stop the previous service to launch this version. Otherwise cancel and reopen the app after those tasks finish.',
    confirmButton: 'Stop Previous Service & Continue',
    cancelButton: 'Cancel',
    stopFailed: (reason) =>
      reason
        ? `Could not stop the previous background service (${reason}). Wait for running tasks to finish, stop the previous service manually, and reopen Agnes Harness.`
        : 'Could not stop the previous background service. Wait for running tasks to finish, stop the previous service manually, and reopen Agnes Harness.',
  }
}

export async function recoverDesktopRuntimeMismatch({
  locale,
  showMessageBox,
  stopDaemon,
  startWorkbench,
  dismissFeedback,
  onConfirm,
  isInterrupted,
}) {
  dismissFeedback?.()
  if (isInterrupted?.()) return { kind: 'cancelled' }

  const copy = runtimeMismatchCopy(locale)
  const choice = await showMessageBox({
    type: 'warning',
    title: copy.title,
    message: copy.message,
    detail: copy.detail,
    buttons: [copy.confirmButton, copy.cancelButton],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  })
  if (isInterrupted?.() || choice?.response !== 0) {
    return { kind: 'cancelled' }
  }

  onConfirm?.()

  let stopOutcome
  try {
    stopOutcome = await stopDaemon()
  } catch (cause) {
    if (isInterrupted?.()) return { kind: 'cancelled' }
    const reason = cause instanceof Error && cause.message ? cause.message : String(cause)
    return { kind: 'failed', error: new Error(copy.stopFailed(reason), { cause }) }
  }
  if (isInterrupted?.()) return { kind: 'cancelled' }
  if (!stopOutcome?.ok) {
    const reason =
      typeof stopOutcome?.reason === 'string' && stopOutcome.reason.length > 0
        ? stopOutcome.reason
        : undefined
    return { kind: 'failed', error: new Error(copy.stopFailed(reason)) }
  }

  let restarted
  try {
    restarted = startWorkbench()
  } catch (error) {
    if (isInterrupted?.()) return { kind: 'cancelled' }
    return { kind: 'failed', error: error instanceof Error ? error : new Error(String(error)) }
  }

  try {
    const readyResult = await restarted.ready
    if (isInterrupted?.()) {
      await restarted.stop?.()
      return { kind: 'cancelled' }
    }
    return { kind: 'restarted', workbench: restarted, readyResult }
  } catch (error) {
    if (isInterrupted?.()) {
      await restarted.stop?.()
      return { kind: 'cancelled' }
    }
    return { kind: 'failed', error: error instanceof Error ? error : new Error(String(error)) }
  }
}
