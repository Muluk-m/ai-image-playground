import { BOOT_READY_EVENT, BOOT_STAGE_EVENT, type BOOT_STAGES } from './constants'

let signaled = false
const starts: Partial<Record<(typeof BOOT_STAGES)[number], number>> = {}

/** 芽的闪屏一直盖到工作台或故障页画出来，再淡出。重复调用（含 StrictMode）只发一次。 */
export function signalBootReady(): void {
  if (signaled) return
  signaled = true
  document.dispatchEvent(new Event(BOOT_READY_EVENT))
}

/** Only finite phase names reach the independent startup report, never account or project data. */
export function signalBootStage(stage: (typeof BOOT_STAGES)[number]): void {
  starts[stage] ??= performance.now()
  if (signaled) return
  document.dispatchEvent(new CustomEvent(BOOT_STAGE_EVENT, { detail: stage }))
}

let workspaceMeasured = false
export function workspaceTimings() {
  if (workspaceMeasured || starts.workspace === undefined) return
  workspaceMeasured = true
  const now = performance.now()
  const elapsed = (start?: number, end?: number) =>
    start !== undefined && end !== undefined ? Math.round(end - start) : undefined
  return {
    duration_ms: Math.round(now),
    runtime_config_ms: elapsed(starts['runtime-config'], starts.modules),
    modules_ms: elapsed(starts.modules, starts.capabilities),
    capabilities_ms: elapsed(starts.capabilities, starts.account),
    account_ms: elapsed(starts.account, starts['account-data'] ?? starts.workspace),
    account_data_ms: elapsed(starts['account-data'], starts.workspace),
    workspace_ms: elapsed(starts.workspace, now),
  }
}
