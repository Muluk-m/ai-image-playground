import { Elysia } from 'elysia'
import { agentConversationRoutes } from './agent/conversations'
import { agentJobRoutes } from './agent/jobs'
import { agentSkillsAndRegionRoutes } from './agent/skills-and-region'
import { agentTurnRoutes } from './agent/turns'
import { agentBatchRoutes } from './agent-batches'

/** 智能体 HTTP 路由组合根，按子资源拆分为独立 Elysia 插件。 */
export const agentRoutes = new Elysia()
  .use(agentBatchRoutes)
  .use(agentConversationRoutes)
  .use(agentJobRoutes)
  .use(agentTurnRoutes)
  .use(agentSkillsAndRegionRoutes)
