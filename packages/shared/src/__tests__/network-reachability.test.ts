import { describe, expect, it } from 'bun:test'
import {
  EMPTY_REACHABILITY_ALERT_STATE,
  nextReachabilitySchedule,
  REACHABILITY_CARRIER_LOCATIONS,
  REACHABILITY_CARRIERS,
  REACHABILITY_THRESHOLDS,
  type ReachabilityCarrierResult,
  type ReachabilityTarget,
  type ReachabilityTargetResult,
  reachabilityScheduleReached,
  reachabilityScheduleSlot,
  reachabilityVerdict,
  stepReachabilityAlerts,
} from '../network-reachability'

const SITE: ReachabilityTarget = {
  kind: 'site',
  id: 'api.muvloom.online',
  host: 'api.muvloom.online',
  path: '/health',
}
const IPV6: ReachabilityTarget = {
  kind: 'ipv6',
  id: '2606:4700:3030::6815:1001',
  host: 'api.muvloom.online',
  path: '/health',
}

function carrier(
  name: 'telecom' | 'unicom' | 'mobile',
  reachable: number,
  total: number,
  error = 'read ECONNRESET',
): ReachabilityCarrierResult {
  return {
    carrier: name,
    reachable,
    total,
    verdict: reachabilityVerdict(reachable, total),
    error: null,
    probes: Array.from({ length: total }, (_, index) => ({
      city: `City${index}`,
      asn: 1000 + index,
      network: 'Net',
      reachable: index < reachable,
      status_code: index < reachable ? 200 : null,
      address: '104.21.16.1',
      total_ms: 200,
      error: index < reachable ? null : error,
    })),
  }
}

describe('reachabilityVerdict', () => {
  it('returns unknown when fewer than MIN_PROBES respond', () => {
    expect(reachabilityVerdict(0, 0)).toBe('unknown')
    expect(reachabilityVerdict(1, 1)).toBe('unknown')
  })

  it('classifies ok, partial, and down by ratio thresholds', () => {
    expect(reachabilityVerdict(4, 5)).toBe('ok')
    expect(reachabilityVerdict(5, 5)).toBe('ok')
    expect(reachabilityVerdict(3, 5)).toBe('partial')
    expect(reachabilityVerdict(2, 4)).toBe('partial')
    expect(reachabilityVerdict(2, 5)).toBe('down')
    expect(reachabilityVerdict(0, 4)).toBe('down')
  })
})

describe('schedule slot and next schedule (CST 10:00)', () => {
  const CST_0959 = Date.parse('2026-12-03T01:59:00Z')
  const CST_1000 = Date.parse('2026-12-03T02:00:00Z')
  const CST_1030 = Date.parse('2026-12-03T02:30:00Z')
  const NEXT_CST_1000 = Date.parse('2026-12-04T02:00:00Z')

  it('computes CST date slot across UTC midnight', () => {
    expect(reachabilityScheduleSlot(Date.parse('2026-12-02T16:00:00Z'))).toBe('2026-12-03')
    expect(reachabilityScheduleSlot(Date.parse('2026-12-02T15:59:59Z'))).toBe('2026-12-02')
  })

  it('checks whether CST 10:00 has been reached', () => {
    expect(reachabilityScheduleReached(CST_0959)).toBe(false)
    expect(reachabilityScheduleReached(CST_1000)).toBe(true)
    expect(reachabilityScheduleReached(CST_1030)).toBe(true)
  })

  it('computes next scheduled run time', () => {
    expect(nextReachabilitySchedule(CST_0959, null)).toBe(CST_1000)
    expect(nextReachabilitySchedule(CST_1030, null)).toBe(CST_1030)
    expect(nextReachabilitySchedule(CST_1030, '2026-12-02')).toBe(CST_1030)
    expect(nextReachabilitySchedule(CST_1030, '2026-12-03')).toBe(NEXT_CST_1000)
  })
})

describe('stepReachabilityAlerts', () => {
  const T0 = Date.parse('2026-12-03T02:00:00Z')

  it('fires on site down, suppresses within reminder window, reminds after, and resolves on ok', () => {
    const down: ReachabilityTargetResult[] = [
      { target: SITE, carriers: [carrier('telecom', 5, 5), carrier('mobile', 0, 5)] },
    ]
    const step1 = stepReachabilityAlerts(down, EMPTY_REACHABILITY_ALERT_STATE, T0)
    expect(step1.messages).toHaveLength(1)
    expect(step1.messages[0]?.rule).toBe('reachability')
    expect(step1.messages[0]?.kind).toBe('firing')
    expect(step1.messages[0]?.text).toContain('移动 · api.muvloom.online：0/5 个节点可达')
    expect(step1.messages[0]?.text).toContain('read ECONNRESET')

    // Within reminder interval: stays firing, emits no duplicate message.
    const step2 = stepReachabilityAlerts(down, step1.state, T0 + 2 * 3600_000)
    expect(step2.messages).toHaveLength(0)
    expect(step2.state.sites['api.muvloom.online|mobile']?.firing).toBe(true)

    // Partial does not resolve an active alert, and reminds once interval elapses.
    const partial: ReachabilityTargetResult[] = [
      { target: SITE, carriers: [carrier('telecom', 5, 5), carrier('mobile', 3, 5)] },
    ]
    const step3 = stepReachabilityAlerts(
      partial,
      step2.state,
      T0 + REACHABILITY_THRESHOLDS.REMIND_AFTER_MS,
    )
    expect(step3.messages).toHaveLength(1)
    expect(step3.messages[0]?.kind).toBe('firing')

    // Unknown preserves state without firing or resolving.
    const unknown: ReachabilityTargetResult[] = [
      { target: SITE, carriers: [carrier('telecom', 5, 5), carrier('mobile', 0, 1)] },
    ]
    const step4 = stepReachabilityAlerts(unknown, step3.state, T0 + 25 * 3600_000)
    expect(step4.messages).toHaveLength(0)
    expect(step4.state.sites['api.muvloom.online|mobile']?.firing).toBe(true)

    // Recovery to ok emits resolved and clears firing state.
    const ok: ReachabilityTargetResult[] = [
      { target: SITE, carriers: [carrier('telecom', 5, 5), carrier('mobile', 5, 5)] },
    ]
    const step5 = stepReachabilityAlerts(ok, step4.state, T0 + 26 * 3600_000)
    expect(step5.messages).toHaveLength(1)
    expect(step5.messages[0]?.kind).toBe('resolved')
    expect(step5.messages[0]?.text).toContain('已恢复')
    expect(step5.state.sites).toEqual({})
  })

  it('does not fire for initial partial site state', () => {
    const partial: ReachabilityTargetResult[] = [
      { target: SITE, carriers: [carrier('mobile', 3, 5)] },
    ]
    const step = stepReachabilityAlerts(partial, null, T0)
    expect(step.messages).toHaveLength(0)
    expect(step.state.sites).toEqual({})
  })

  it('stays silent on first-seen blocked IPv6, notifies on unblock, and alerts if re-blocked', () => {
    const blocked: ReachabilityTargetResult[] = [
      {
        target: IPV6,
        carriers: [carrier('telecom', 5, 5), carrier('unicom', 5, 5), carrier('mobile', 0, 5)],
      },
    ]
    // First observation: telecom & unicom become reachable (notify), mobile is blocked (no alert).
    const step1 = stepReachabilityAlerts(blocked, null, T0)
    expect(step1.messages).toHaveLength(1)
    expect(step1.messages[0]?.rule).toBe('reachability-ipv6')
    expect(step1.messages[0]?.kind).toBe('resolved')
    expect(step1.messages[0]?.text).not.toContain('三家运营商全部可达')
    expect(step1.state.ipv6[`${IPV6.id}|mobile`]).toBe('blocked')

    // Second observation with same blocked state: no repeated notification.
    const step2 = stepReachabilityAlerts(blocked, step1.state, T0 + 86_400_000)
    expect(step2.messages).toHaveLength(0)

    // Mobile unblocks -> all three carriers reachable!
    const allOpen: ReachabilityTargetResult[] = [
      {
        target: IPV6,
        carriers: [carrier('telecom', 5, 5), carrier('unicom', 5, 5), carrier('mobile', 5, 5)],
      },
    ]
    const step3 = stepReachabilityAlerts(allOpen, step2.state, T0 + 2 * 86_400_000)
    expect(step3.messages).toHaveLength(1)
    expect(step3.messages[0]?.rule).toBe('reachability-ipv6')
    expect(step3.messages[0]?.kind).toBe('resolved')
    expect(step3.messages[0]?.text).toContain('移动')
    expect(step3.messages[0]?.text).toContain('三家运营商全部可达')

    // Mobile gets blocked again after having been reachable -> firing alert.
    const step4 = stepReachabilityAlerts(blocked, step3.state, T0 + 3 * 86_400_000)
    expect(step4.messages).toHaveLength(1)
    expect(step4.messages[0]?.rule).toBe('reachability-ipv6')
    expect(step4.messages[0]?.kind).toBe('firing')
    expect(step4.messages[0]?.text).toContain('又不可达了')
  })

  it('does not claim all carriers are reachable when one carrier is unknown or partial', () => {
    const missingMobile: ReachabilityTargetResult[] = [
      {
        target: IPV6,
        carriers: [carrier('telecom', 4, 4), carrier('unicom', 4, 4), carrier('mobile', 0, 0)],
      },
    ]
    const step1 = stepReachabilityAlerts(missingMobile, null, T0)
    expect(step1.messages).toHaveLength(1)
    expect(step1.messages[0]?.detail?.all_reachable).toBe(false)
    expect(step1.messages[0]?.text).not.toContain('三家运营商全部可达')

    const partialMobile: ReachabilityTargetResult[] = [
      {
        target: IPV6,
        carriers: [carrier('telecom', 4, 4), carrier('unicom', 4, 4), carrier('mobile', 2, 4)],
      },
    ]
    const step2 = stepReachabilityAlerts(partialMobile, null, T0)
    expect(step2.messages).toHaveLength(1)
    expect(step2.messages[0]?.detail?.all_reachable).toBe(false)
    expect(step2.messages[0]?.text).not.toContain('三家运营商全部可达')

    // Regression: prior telecom=reachable, current telecom=unknown + mobile recovers -> must NOT claim all_reachable.
    const priorReached = {
      sites: {},
      ipv6: {
        [`${IPV6.id}|telecom`]: 'reachable' as const,
        [`${IPV6.id}|unicom`]: 'reachable' as const,
        [`${IPV6.id}|mobile`]: 'blocked' as const,
      },
    }
    const telecomUnknownMobileOk: ReachabilityTargetResult[] = [
      {
        target: IPV6,
        carriers: [carrier('telecom', 0, 0), carrier('unicom', 4, 4), carrier('mobile', 4, 4)],
      },
    ]
    const step3 = stepReachabilityAlerts(telecomUnknownMobileOk, priorReached, T0 + 86_400_000)
    expect(step3.messages).toHaveLength(1)
    expect(step3.messages[0]?.detail?.all_reachable).toBe(false)
    expect(step3.messages[0]?.text).not.toContain('三家运营商全部可达')
  })

  it('constrains every carrier location entry to mainland China (country: CN)', () => {
    for (const carrierName of REACHABILITY_CARRIERS) {
      expect(REACHABILITY_CARRIER_LOCATIONS[carrierName].length).toBeGreaterThan(0)
      for (const loc of REACHABILITY_CARRIER_LOCATIONS[carrierName]) {
        expect(loc.country).toBe('CN')
      }
    }
  })
})
