import { Icon, type IconName } from '../../../components/ui/icon'
import type { AgentState } from '../store/types'

const MARK: Record<AgentState['thinkingDepth'], IconName> = {
  auto: 'wand',
  fast: 'gaugeLow',
  medium: 'gaugeMid',
  deep: 'gaugeHigh',
}

export function ThinkingDepthMark({ depth }: { depth: AgentState['thinkingDepth'] }) {
  return (
    <span data-thinking-depth={depth} className="inline-flex shrink-0">
      <Icon name={MARK[depth]} />
    </span>
  )
}
