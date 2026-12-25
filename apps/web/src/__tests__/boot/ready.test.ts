// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { BOOT_STAGE_EVENT } from '../../boot/constants'
import { signalBootReady, signalBootStage, workspaceTimings } from '../../boot/ready'

it('measures recovery after a problem screen without restarting the splash', () => {
  const stage = vi.fn()
  document.addEventListener(BOOT_STAGE_EVENT, stage)
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
  try {
    signalBootStage('capabilities')
    signalBootReady()
    expect(workspaceTimings()).toBeUndefined()
    clock.mockReturnValue(350)
    signalBootStage('account')
    clock.mockReturnValue(400)
    signalBootStage('workspace')
    clock.mockReturnValue(600)
    expect(workspaceTimings()).toMatchObject({
      duration_ms: 600,
      capabilities_ms: 250,
      account_ms: 50,
      workspace_ms: 200,
    })
    expect(workspaceTimings()).toBeUndefined()
    expect(stage).toHaveBeenCalledTimes(1)
  } finally {
    document.removeEventListener(BOOT_STAGE_EVENT, stage)
    clock.mockRestore()
  }
})
