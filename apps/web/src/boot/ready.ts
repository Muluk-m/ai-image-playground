import { BOOT_READY_EVENT, BOOT_STAGE_EVENT, type BOOT_STAGES } from './constants'

let signaled = false
const stageStartedAt = new Map<(typeof BOOT_STAGES)[number], number>()

/** 芽的闪屏一直盖到工作台或故障页画出来，再淡出。重复调用（含 StrictMode）只发一次。 */
export function signalBootReady(): void {
  if (signaled) return
  signaled = true
  document.dispatchEvent(new Event(BOOT_READY_EVENT))
}

/** Only finite phase names reach the independent startup report, never account or project data. */
export function signalBootStage(stage: (typeof BOOT_STAGES)[number]): void {
  if (signaled) return
  if (!stageStartedAt.has(stage)) stageStartedAt.set(stage, Math.round(performance.now()))
  document.dispatchEvent(new CustomEvent(BOOT_STAGE_EVENT, { detail: stage }))
}

/** 闪屏还没退过才有值：先停在登录页或故障页的那次启动，耗时里混着用户操作，不算。 */
export function takeBootTimings(): Record<string, number> | null {
  if (signaled) return null
  return Object.fromEntries(
    [...stageStartedAt].map(([stage, at]) => [`${stage.replaceAll('-', '_')}_ms`, at]),
  )
}
