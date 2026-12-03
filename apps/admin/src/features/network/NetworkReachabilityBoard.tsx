import {
  REACHABILITY_CARRIER_LABEL,
  REACHABILITY_CARRIERS,
  REACHABILITY_THRESHOLDS,
  type ReachabilityCarrierResult,
  type ReachabilityCheck,
  type ReachabilityOverview,
  type ReachabilityTargetResult,
  type ReachabilityVerdict,
} from '@image-playground/shared'
import { type FormEvent, useEffect, useState } from 'react'

import { FuzzyTime } from '@/components/FuzzyTime'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import { adminTime } from '@/lib/format'
import {
  parseAddressList,
  reachabilityErrorText,
  useReachabilityActions,
} from '@/lib/network-reachability'
import { cn } from '@/lib/utils'

const VERDICT: Record<ReachabilityVerdict, { label: string; tone: string }> = {
  ok: { label: '可达', tone: 'text-success' },
  partial: { label: '部分可达', tone: 'text-warning' },
  down: { label: '不可达', tone: 'text-danger' },
  unknown: { label: '未测到', tone: 'text-muted-foreground' },
}

function VerdictCell({ result }: { result: ReachabilityCarrierResult | undefined }) {
  if (!result) return <span className="text-xs text-muted-foreground">—</span>
  const verdict = VERDICT[result.verdict]
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-sm', verdict.tone)}>
      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />
      <span className="font-medium">{verdict.label}</span>
      {result.total > 0 ? (
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {result.reachable}/{result.total}
        </span>
      ) : null}
    </span>
  )
}

function carrierOf(result: ReachabilityTargetResult, carrier: string) {
  return result.carriers.find((entry) => entry.carrier === carrier)
}

function ResultTable({ results }: { results: ReachabilityTargetResult[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>目标</TableHead>
          {REACHABILITY_CARRIERS.map((carrier) => (
            <TableHead key={carrier}>{REACHABILITY_CARRIER_LABEL[carrier]}</TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {results.map((result) => (
          <TableRow key={`${result.target.kind}:${result.target.id}`}>
            <TableCell>
              <div className="font-mono text-xs">{result.target.id}</div>
              {result.target.kind === 'ipv6' ? (
                <div className="text-xs text-muted-foreground">IPv6 · {result.target.host}</div>
              ) : null}
            </TableCell>
            {REACHABILITY_CARRIERS.map((carrier) => (
              <TableCell key={carrier}>
                <VerdictCell result={carrierOf(result, carrier)} />
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

/** 没通过的那几格的节点明细：哪个城市、哪张网、报了什么。 */
function FailedProbes({ results }: { results: ReachabilityTargetResult[] }) {
  const rows = results.flatMap((result) =>
    result.carriers
      .filter((carrier) => carrier.verdict !== 'ok')
      .flatMap((carrier) =>
        carrier.error
          ? [
              {
                key: `${result.target.id}:${carrier.carrier}`,
                where: `${REACHABILITY_CARRIER_LABEL[carrier.carrier]} · ${result.target.id}`,
                probe: '整组未测到',
                error: carrier.error,
              },
            ]
          : carrier.probes
              .filter((probe) => !probe.reachable)
              .map((probe, index) => ({
                key: `${result.target.id}:${carrier.carrier}:${index}`,
                where: `${REACHABILITY_CARRIER_LABEL[carrier.carrier]} · ${result.target.id}`,
                probe: `${probe.city} · AS${probe.asn ?? '?'}`,
                error: probe.error ?? '—',
              })),
      ),
  )
  if (rows.length === 0) return null
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">未通过的节点</h3>
      <ul className="space-y-1 text-sm">
        {rows.map((row) => (
          <li key={row.key} className="flex flex-wrap gap-x-3 gap-y-0.5">
            <span>{row.where}</span>
            <span className="text-muted-foreground">{row.probe}</span>
            <span className="font-mono text-xs text-danger">{row.error}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function AlertsSent({ check }: { check: ReachabilityCheck }) {
  if (!check.alerts || check.alerts.length === 0) return null
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">
        这次发出的告警
        {check.alert_delivery === 'failed' ? (
          <span className="ml-2 text-xs font-normal text-danger">未送达，下次检查重发</span>
        ) : null}
      </h3>
      <ul className="space-y-2">
        {check.alerts.map((alert) => (
          <li
            key={`${alert.rule}:${alert.kind}`}
            className={cn(
              'whitespace-pre-wrap rounded-md border px-3 py-2 text-sm',
              alert.kind === 'firing' ? 'border-danger/40' : 'border-success/40',
            )}
          >
            {alert.text}
          </li>
        ))}
      </ul>
    </div>
  )
}

function checkStatus(check: ReachabilityCheck): { label: string; tone: string } {
  if (check.status === 'running') return { label: '进行中', tone: 'text-info' }
  if (check.status === 'failed') return { label: '失败', tone: 'text-danger' }
  const cells = (check.results ?? []).flatMap((result) => result.carriers)
  if (cells.length === 0) return { label: '未测到', tone: 'text-muted-foreground' }
  if (cells.some((cell) => cell.verdict === 'down' || cell.verdict === 'partial'))
    return { label: '有异常', tone: 'text-warning' }
  if (cells.some((cell) => cell.verdict === 'unknown'))
    return { label: '部分未测到', tone: 'text-muted-foreground' }
  return { label: '全部可达', tone: 'text-success' }
}

/** 每家运营商一个数：多少个目标可达 / 测到的目标数。 */
function carrierSummary(check: ReachabilityCheck, carrier: string): string {
  const cells = (check.results ?? []).flatMap((result) =>
    result.carriers.filter((entry) => entry.carrier === carrier),
  )
  const measured = cells.filter((cell) => cell.verdict !== 'unknown')
  if (measured.length === 0) return '—'
  return `${measured.filter((cell) => cell.verdict === 'ok').length}/${measured.length}`
}

function History({ checks }: { checks: ReachabilityCheck[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>时间</TableHead>
          <TableHead>触发</TableHead>
          <TableHead>结果</TableHead>
          {REACHABILITY_CARRIERS.map((carrier) => (
            <TableHead key={carrier} className="text-right">
              {REACHABILITY_CARRIER_LABEL[carrier]}
            </TableHead>
          ))}
          <TableHead className="text-right">告警</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {checks.map((check) => {
          const status = checkStatus(check)
          return (
            <TableRow key={check.id}>
              <TableCell>
                <FuzzyTime ts={check.started_at} />
              </TableCell>
              <TableCell className="text-sm">
                {check.trigger === 'schedule' ? '定时' : '手动'}
                {check.operator_id ? (
                  <span className="ml-1 text-xs text-muted-foreground">{check.operator_id}</span>
                ) : null}
              </TableCell>
              <TableCell>
                <span className={cn('text-sm font-medium', status.tone)}>{status.label}</span>
                {check.error ? (
                  <div className="max-w-md break-words font-mono text-xs text-muted-foreground">
                    {check.error}
                  </div>
                ) : null}
              </TableCell>
              {REACHABILITY_CARRIERS.map((carrier) => (
                <TableCell key={carrier} className="text-right font-mono text-xs tabular-nums">
                  {carrierSummary(check, carrier)}
                </TableCell>
              ))}
              <TableCell className="text-right font-mono text-xs tabular-nums">
                {check.alerts?.length ?? 0}
              </TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}

function SettingsForm({ overview }: { overview: ReachabilityOverview }) {
  const { save } = useReachabilityActions()
  const { settings } = overview
  const settingsKey = `${settings.enabled}|${settings.ipv6_host ?? ''}|${settings.ipv6_addresses.join(',')}`
  const [enabled, setEnabled] = useState(settings.enabled)
  const [addresses, setAddresses] = useState(settings.ipv6_addresses.join('\n'))
  const [host, setHost] = useState(settings.ipv6_host ?? '')
  // 只有服务端保存过的设置真的变了才同步表单，定时轮询不覆盖正在输入的内容。
  useEffect(() => {
    setEnabled(settings.enabled)
    setAddresses(settings.ipv6_addresses.join('\n'))
    setHost(settings.ipv6_host ?? '')
  }, [settingsKey])
  const submit = (event: FormEvent) => {
    event.preventDefault()
    save.mutate({
      enabled,
      ipv6_addresses: parseAddressList(addresses),
      ipv6_host: host.trim() || null,
    })
  }
  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor="reachability-enabled" className="text-sm">
          每天北京时间 {REACHABILITY_THRESHOLDS.SCHEDULE_HOUR_CST}:00 自动检查
        </Label>
        <Switch id="reachability-enabled" checked={enabled} onCheckedChange={setEnabled} />
      </div>
      <div className="space-y-2">
        <Label htmlFor="reachability-ipv6">观察的 IPv6 地址</Label>
        <Textarea
          id="reachability-ipv6"
          value={addresses}
          onChange={(event) => setAddresses(event.target.value)}
          rows={4}
          spellCheck={false}
          placeholder="2606:4700:3030::6815:1001"
          className="font-mono text-xs"
        />
      </div>
      <div className="space-y-2">
        <Label htmlFor="reachability-host">访问 IPv6 地址时的主机名</Label>
        <Input
          id="reachability-host"
          value={host}
          onChange={(event) => setHost(event.target.value)}
          spellCheck={false}
          placeholder="默认用第一个 API 域名"
          className="font-mono text-xs"
        />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="default" disabled={save.isPending}>
          {save.isPending ? '保存中…' : '保存'}
        </Button>
        {save.isError ? (
          <span role="alert" className="text-sm text-danger">
            {reachabilityErrorText(save.error)}
          </span>
        ) : null}
        {settings.updated_at ? (
          <span className="text-xs text-muted-foreground">
            {settings.operator_id} 于 {adminTime(settings.updated_at)} 修改
          </span>
        ) : null}
      </div>
    </form>
  )
}

export function NetworkReachabilityBoard({ overview }: { overview: ReachabilityOverview }) {
  const latest = overview.latest
  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <div className="min-w-0 space-y-5">
        <Card>
          <CardHeader className="flex-row items-center justify-between gap-3 border-b px-5 py-4">
            <CardTitle className="text-base">最新结果</CardTitle>
            {latest ? (
              <span className="text-xs text-muted-foreground">
                {latest.trigger === 'schedule' ? '定时' : '手动'} ·{' '}
                <FuzzyTime ts={latest.finished_at ?? latest.started_at} />
              </span>
            ) : null}
          </CardHeader>
          <CardContent className="space-y-5 p-5">
            {!latest ? (
              <p className="text-sm text-muted-foreground">还没有检查记录</p>
            ) : latest.status === 'failed' ? (
              <p className="break-words font-mono text-sm text-danger">{latest.error}</p>
            ) : (
              <>
                <ResultTable results={latest.results ?? []} />
                <FailedProbes results={latest.results ?? []} />
                <AlertsSent check={latest} />
              </>
            )}
          </CardContent>
        </Card>
        {overview.history.length > 0 ? (
          <Card>
            <CardHeader className="border-b px-5 py-4">
              <CardTitle className="text-base">历史</CardTitle>
            </CardHeader>
            <CardContent className="p-5">
              <History checks={overview.history} />
            </CardContent>
          </Card>
        ) : null}
      </div>
      <Card className="h-fit">
        <CardHeader className="border-b px-5 py-4">
          <CardTitle className="text-base">设置</CardTitle>
        </CardHeader>
        <CardContent className="p-5">
          <SettingsForm overview={overview} />
        </CardContent>
      </Card>
    </div>
  )
}
