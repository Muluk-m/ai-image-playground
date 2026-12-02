import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import type { TaskDetail } from '../../../contracts'
import { TaskDetailView } from '../../components/TaskDetailView'
import { TooltipProvider } from '../../components/ui/tooltip'
import { adminTime } from '../../lib/format'

const { taskQuery } = vi.hoisted(() => ({ taskQuery: vi.fn() }))
vi.mock('../../lib/queries', () => ({ useTask: taskQuery }))
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  Link: ({
    to,
    search,
    children,
  }: {
    to: string
    search: Record<string, string | number>
    children: ReactNode
  }) => (
    <a
      href={`${to}?${new URLSearchParams(Object.entries(search).map(([key, value]) => [key, String(value)]))}`}
    >
      {children}
    </a>
  ),
}))

it('shows analysis findings, coverage and independent credits instead of an image result', () => {
  const task: TaskDetail = {
    id: 'analysis-result',
    kind: 'analysis',
    source: 'chat',
    provider: 'openai-compat',
    model: 'vision-model',
    status: 'completed',
    submitted_at: 1000,
    started_at: 1000,
    completed_at: 2000,
    error_type: null,
    upstream_status: null,
    gpt_route: null,
    gpt_key_fingerprint: null,
    prompt: '比较颜色',
    upstream_invocation_count: 1,
    attempt_count: 1,
    request_payload: { prompt: '比较颜色' },
    result_meta: { images: [] },
    error_message: null,
    upstream_body: null,
    device_id: null,
    user_id: null,
    next_retry_at: null,
    analysis: {
      pricing: {
        unit: 'kilo_token',
        quantity: 1,
        unitMultiplier: 1,
        pricingVersion: 'v1',
        quotedAt: 1000,
        validUntil: null,
        model: 'vision-model',
        baseUnitCredits: 6,
        outputPriceRatio: 5,
        cachedInputPriceRatio: 0.1,
        inputEstimateTokens: 100,
        outputReserveTokens: 1000,
        exemption: 'none',
      },
      reservedCredits: 31,
      actualCredits: 1,
      findings: [{ imageId: 'image-1', text: '颜色均匀' }],
      coverage: {
        requiredImageIds: ['image-1'],
        reviewedImageIds: ['image-1'],
        missingImageIds: [],
      },
      evidence: [],
      usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 80 },
      upstreamRequestId: 'request-42',
      localRejection: null,
    },
  }
  taskQuery.mockReturnValue({ isPending: false, isError: false, data: task })
  render(
    <TooltipProvider>
      <TaskDetailView taskId={task.id} />
    </TooltipProvider>,
  )
  expect(screen.getByRole('heading', { name: '图片分析结果' })).toBeInTheDocument()
  expect(screen.getByText('颜色均匀')).toBeInTheDocument()
  expect(screen.getByText('已检查 1 / 1 张')).toBeInTheDocument()
  expect(screen.getByText('实扣 1 积分')).toBeInTheDocument()
  expect(screen.getByText('输入 100 · 缓存 80 · 输出 20 tokens')).toBeInTheDocument()
  expect(screen.queryByText('无输出图')).not.toBeInTheDocument()
  expect(screen.queryByRole('link', { name: '在提示词页查看' })).not.toBeInTheDocument()
})

it('shows the final direct route and only its key fingerprint', () => {
  const task: TaskDetail = {
    id: 'direct-result',
    source: 'chat',
    kind: 'queue',
    provider: 'openai-compat',
    model: 'gpt-image-2.5-flare',
    status: 'completed',
    submitted_at: 1000,
    started_at: 1000,
    completed_at: 2000,
    error_type: null,
    upstream_status: null,
    gpt_route: 'direct',
    gpt_key_fingerprint: 'abcd1234...wxyz',
    prompt: '杯子',
    upstream_invocation_count: 1,
    attempt_count: 1,
    request_payload: { prompt: '杯子' },
    result_meta: { images: [] },
    error_message: null,
    upstream_body: null,
    device_id: null,
    user_id: null,
    next_retry_at: null,
  }
  taskQuery.mockReturnValue({ isPending: false, isError: false, data: task })
  render(
    <TooltipProvider>
      <TaskDetailView taskId={task.id} />
    </TooltipProvider>,
  )
  expect(screen.getByText('OpenAI 直连 · abcd1234...wxyz')).toBeInTheDocument()
})

it.each([
  'chat',
  'manual',
  'cli',
] as const)('shows %s source and links only Chat generation tasks to their original prompt date', (source) => {
  const createdAt = Date.now() - 40 * 86400_000
  const task: TaskDetail = {
    id: 'queue-result',
    source,
    kind: 'queue',
    provider: 'openai-compat',
    model: 'image',
    status: 'completed',
    submitted_at: Date.now() - 1000,
    prompt_created_at: createdAt,
    started_at: null,
    completed_at: null,
    error_type: null,
    upstream_status: null,
    gpt_route: null,
    gpt_key_fingerprint: null,
    prompt: '杯子',
    upstream_invocation_count: 1,
    attempt_count: 1,
    request_payload: { prompt: '杯子' },
    result_meta: { images: [] },
    error_message: null,
    upstream_body: null,
    device_id: null,
    user_id: null,
    next_retry_at: null,
  }
  taskQuery.mockReturnValue({ isPending: false, isError: false, data: task })
  render(
    <TooltipProvider>
      <TaskDetailView taskId={task.id} />
    </TooltipProvider>,
  )
  expect(
    screen.getByText(source === 'chat' ? 'Chat' : source === 'cli' ? 'CLI' : '手动'),
  ).toBeInTheDocument()
  const link = screen.queryByRole('link', { name: '在提示词页查看' })
  if (source !== 'chat') {
    expect(link).not.toBeInTheDocument()
    return
  }
  const url = new URL(link!.getAttribute('href')!, 'http://localhost')
  expect(url.pathname).toBe('/prompts')
  expect(url.searchParams.get('taskId')).toBe(task.id)
  expect(Number(url.searchParams.get('from'))).toBeLessThan(createdAt)
  expect(Number(url.searchParams.get('to'))).toBeGreaterThan(createdAt)
  expect(
    Number(url.searchParams.get('to')) - Number(url.searchParams.get('from')),
  ).toBeLessThanOrEqual(31 * 86400_000)
})

it('shows started and completed times in Beijing time with a zone label', () => {
  const startedAt = Date.UTC(2026, 10, 17, 10, 8, 7)
  const task: TaskDetail = {
    id: 'timed-result',
    source: 'chat',
    kind: 'queue',
    provider: 'openai-compat',
    model: 'image',
    status: 'completed',
    submitted_at: startedAt,
    started_at: startedAt,
    completed_at: startedAt + 1000,
    error_type: null,
    upstream_status: null,
    gpt_route: null,
    gpt_key_fingerprint: null,
    prompt: '杯子',
    upstream_invocation_count: 1,
    attempt_count: 1,
    request_payload: { prompt: '杯子' },
    result_meta: { images: [] },
    error_message: null,
    upstream_body: null,
    device_id: null,
    user_id: null,
    next_retry_at: null,
  }
  taskQuery.mockReturnValue({ isPending: false, isError: false, data: task })
  render(
    <TooltipProvider>
      <TaskDetailView taskId={task.id} />
    </TooltipProvider>,
  )
  expect(screen.getByText(adminTime(startedAt))).toBeInTheDocument()
  expect(screen.getByText(adminTime(startedAt + 1000))).toBeInTheDocument()
  expect(screen.getAllByText(/北京时间/)).not.toHaveLength(0)
})

it.each([
  { n: undefined, shown: '1' },
  { n: 6, shown: '6' },
])('always shows image count $shown when request_payload.n is $n', ({ n, shown }) => {
  const task: TaskDetail = {
    id: 'count-result',
    source: 'chat',
    kind: 'queue',
    provider: 'openai-compat',
    model: 'image',
    status: 'completed',
    submitted_at: 1000,
    started_at: 1000,
    completed_at: 2000,
    error_type: null,
    upstream_status: null,
    gpt_route: null,
    gpt_key_fingerprint: null,
    prompt: '杯子',
    upstream_invocation_count: 1,
    attempt_count: 1,
    request_payload: n === undefined ? { prompt: '杯子' } : { prompt: '杯子', n },
    result_meta: { images: [] },
    error_message: null,
    upstream_body: null,
    device_id: null,
    user_id: null,
    next_retry_at: null,
  }
  taskQuery.mockReturnValue({ isPending: false, isError: false, data: task })
  render(
    <TooltipProvider>
      <TaskDetailView taskId={task.id} />
    </TooltipProvider>,
  )
  const label = screen.getByText('n')
  expect(label.nextElementSibling).toHaveTextContent(shown)
})

function outputTask(images: Array<{ index: number; mime: string }>): TaskDetail {
  return {
    id: 'media-task',
    source: 'chat',
    kind: 'queue',
    provider: 'openai-compat',
    model: 'grok-imagine-video-1.5-lite',
    status: 'completed',
    submitted_at: 1000,
    started_at: 1000,
    completed_at: 2000,
    error_type: null,
    upstream_status: null,
    gpt_route: null,
    gpt_key_fingerprint: null,
    prompt: '海浪',
    upstream_invocation_count: 1,
    attempt_count: 1,
    request_payload: { prompt: '海浪' },
    result_meta: { images },
    error_message: null,
    upstream_body: null,
    device_id: null,
    user_id: null,
    next_retry_at: null,
  }
}

it('renders video results with a playable <video> instead of a broken <img>', () => {
  const task = outputTask([{ index: 0, mime: 'video/mp4' }])
  taskQuery.mockReturnValue({ isPending: false, isError: false, data: task })
  const { container } = render(
    <TooltipProvider>
      <TaskDetailView taskId={task.id} />
    </TooltipProvider>,
  )
  const video = container.querySelector('video')
  expect(video).not.toBeNull()
  expect(video?.getAttribute('src')).toContain('/api/tasks/media-task/image?idx=0')
  expect(video?.hasAttribute('controls')).toBe(true)
  expect(screen.queryByAltText('输出图 1')).not.toBeInTheDocument()
})

it.each(['image/gif', 'image/svg+xml', 'image/png'])('keeps %s results as <img>', (mime) => {
  const task = outputTask([{ index: 0, mime }])
  taskQuery.mockReturnValue({ isPending: false, isError: false, data: task })
  const { container } = render(
    <TooltipProvider>
      <TaskDetailView taskId={task.id} />
    </TooltipProvider>,
  )
  expect(screen.getByAltText('输出图 1').getAttribute('src')).toContain(
    '/api/tasks/media-task/image?idx=0',
  )
  expect(container.querySelector('video')).toBeNull()
})

it('renders each result by its own mime when a task mixes video and images', () => {
  const task = outputTask([
    { index: 0, mime: 'image/png' },
    { index: 1, mime: 'video/mp4' },
  ])
  taskQuery.mockReturnValue({ isPending: false, isError: false, data: task })
  const { container } = render(
    <TooltipProvider>
      <TaskDetailView taskId={task.id} />
    </TooltipProvider>,
  )
  expect(screen.getAllByRole('img')).toHaveLength(1)
  expect(container.querySelectorAll('video')).toHaveLength(1)
})
