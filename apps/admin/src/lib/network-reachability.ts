import type { ReachabilityOverview, ReachabilitySettings } from '@image-playground/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { apiClient } from './api-client'

export const REACHABILITY_KEY = ['ops', 'reachability'] as const

/** 检查在跑时每 3 秒刷新看结果，平时一分钟一次。 */
export function useReachability() {
  return useQuery({
    queryKey: REACHABILITY_KEY,
    queryFn: () => apiClient.get<ReachabilityOverview>('/api/ops/reachability'),
    refetchInterval: (query) => (query.state.data?.running ? 3_000 : 60_000),
  })
}

export interface ReachabilitySettingsInput {
  enabled: boolean
  ipv6_addresses: string[]
  ipv6_host: string | null
}

export function useReachabilityActions() {
  const queryClient = useQueryClient()
  const refresh = () => queryClient.invalidateQueries({ queryKey: REACHABILITY_KEY })
  return {
    run: useMutation({
      mutationFn: () => apiClient.post<{ id: string }>('/api/ops/reachability/run'),
      onSettled: refresh,
    }),
    save: useMutation({
      mutationFn: (input: ReachabilitySettingsInput) =>
        apiClient.put<ReachabilitySettings>('/api/ops/reachability/settings', input),
      onSettled: refresh,
    }),
  }
}

/** 文本框里每行一个地址；逗号、空白分隔也认。 */
export function parseAddressList(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ]
}

const SETTINGS_ERRORS: Record<string, string> = {
  invalid_ipv6_address: '有地址不是合法的 IPv6 地址',
  too_many_ipv6_addresses: '观察的 IPv6 地址最多 8 个',
  invalid_host: '主机名格式不对',
  reachability_check_running: '已有检查在进行',
}

export function reachabilityErrorText(error: unknown): string {
  const code =
    error && typeof error === 'object' && 'body' in error
      ? (error as { body?: { error?: unknown } }).body?.error
      : undefined
  if (typeof code === 'string' && SETTINGS_ERRORS[code]) return SETTINGS_ERRORS[code]
  return error instanceof Error ? error.message : '操作失败'
}
