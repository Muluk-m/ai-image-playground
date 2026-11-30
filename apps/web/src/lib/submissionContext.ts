import { getAppStorePort } from './appStorePort'
import { accountScope } from './authScope'

export interface SubmissionContextWatch {
  isCurrent: () => boolean
  dispose: () => void
}

/**
 * A submission belongs to the account, page and composer target it started in. Leaving any of
 * them is final: coming back later does not revive the old request.
 */
export function watchSubmissionContext(
  sourcePath?: string,
  onLeave?: () => void,
): SubmissionContextWatch {
  const storePort = getAppStorePort()
  const sameAccount = accountScope()
  const start = storePort.getState()
  let left = false
  const matches = () =>
    sameAccount() &&
    (!sourcePath || window.location.pathname === sourcePath) &&
    storePort.getState().appMode === start.appMode &&
    storePort.getState().createTarget === start.createTarget
  const check = () => {
    if (left || matches()) return
    left = true
    onLeave?.()
  }
  const unsubscribe = storePort.subscribe(check)
  // 只有绑定了页面路径才需要盯地址栏；其余条件都在 store 里，订阅已经覆盖。
  if (sourcePath) window.addEventListener('popstate', check)
  return {
    isCurrent: () => !left && matches(),
    dispose: () => {
      unsubscribe()
      if (sourcePath) window.removeEventListener('popstate', check)
    },
  }
}
