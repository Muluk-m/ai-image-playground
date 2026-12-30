import type { AgentThinkingDepth, AgentTurnParams } from '@image-playground/shared'
import { config } from '../../config'
import { agentModelLimits } from './model-limits'
import profiles from './thinking.config.json'

for (const [depth, profile] of Object.entries(profiles)) {
  if (
    !['fast', 'medium', 'deep'].includes(depth) ||
    Object.keys(profile).some((key) => !['model', 'effort'].includes(key)) ||
    typeof profile.model !== 'string' ||
    !profile.model.trim() ||
    !['low', 'medium', 'high'].includes(profile.effort) ||
    !agentModelLimits(profile.model)
  ) {
    throw new Error('Invalid agent thinking profile configuration')
  }
}

/** 不额外调模型分类。只解析本轮档位，实际模型、备用路由和价格仍由运营配置决定。 */
export function turnThinkingDepth(
  params: AgentTurnParams | undefined,
  text: string,
  hasVisualInput: boolean,
  reviewing: boolean,
): AgentThinkingDepth | undefined {
  if (params?.thinkingDepth || !params?.autoThinking) return params?.thinkingDepth
  if (params.directImage) return 'fast'
  if (reviewing || params.productionMode) return 'deep'
  const ask = text.trim()
  if (
    /分镜|绘本|故事板|逐[帧格页镜]|多镜头|一致性|拆解|规划|批量|系列海报|\b(?:storyboards?|picture book|shot list|multi[- ]scene|consistency|plan a series)\b/iu.test(
      ask,
    ) ||
    /先[\s\S]{1,160}(?:再|然后)|\bfirst\b[\s\S]{1,160}\bthen\b/iu.test(ask)
  )
    return 'deep'
  if (hasVisualInput || params.video || ask.length > 60) return 'medium'
  return 'fast'
}

export function agentThinking(depth?: AgentThinkingDepth): {
  model: string
  effort: 'off' | 'low' | 'medium' | 'high'
  contextWindow: number
  maxTokens: number
} {
  if (!depth) {
    const known = agentModelLimits(config.agent.model)
    return {
      model: config.agent.model,
      effort: 'off',
      contextWindow: known?.contextWindow ?? config.agent.contextWindow,
      maxTokens: known?.maxTokens ?? config.agent.maxTokens,
    }
  }
  const profile = profiles[depth]
  return {
    model: profile.model,
    effort: profile.effort as 'low' | 'medium' | 'high',
    ...agentModelLimits(profile.model)!,
  }
}
