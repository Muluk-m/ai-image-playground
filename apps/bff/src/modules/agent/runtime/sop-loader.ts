import type { AgentMode } from '@image-playground/shared'
import {
  ensureAgentSkills,
  imagePresetSkillContent,
  readAgentSkillFile,
  resolveAgentSkill,
} from '../../../lib/agent/skills'

export interface SkillSopBundle {
  readonly skillName: string
  readonly title: string
  readonly found: boolean
  readonly body: string
  readonly references: Readonly<Record<string, string>>
}

function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim()
}

/**
 * 从已注册的 Agent Skill 读取统一 SOP 正文与参考文档，供画布对话 Agent 与服务端自动化评审/流水线共享，
 * 避免两套 prompt 各自维护产生漂移。
 */
export async function loadSkillSopBundle(input: {
  readonly mode: AgentMode
  readonly skillName: string
  readonly referenceFiles?: readonly string[]
  readonly userId?: string | null
}): Promise<SkillSopBundle> {
  const name = input.skillName.trim()
  if (name) await ensureAgentSkills()
  const skill = name ? await resolveAgentSkill(input.mode, name, input.userId ?? null) : undefined
  if (!skill) {
    return {
      skillName: name,
      title: name,
      found: false,
      body: '',
      references: {},
    }
  }

  const references: Record<string, string> = {}
  for (const rawFile of input.referenceFiles ?? []) {
    const file = rawFile.trim()
    if (!file) continue
    const loaded = await readAgentSkillFile(input.mode, skill.name, file)
    if (loaded.kind === 'ok') {
      references[file] = stripFrontmatter(loaded.text)
    }
  }

  return {
    skillName: skill.name,
    title: skill.title,
    found: true,
    body: imagePresetSkillContent(skill.name, stripFrontmatter(skill.content)),
    references,
  }
}

/**
 * 将 Skill SOP 包拼装为系统提示词片段。
 * 优先按 `preferredReference` 选取对应的专项参考文档，缺席时回退到主 Skill 正文。
 */
export function buildSopSystemPrompt(input: {
  readonly header: string
  readonly bundle: SkillSopBundle
  readonly preferredReference?: string
}): string {
  const preferred = input.preferredReference?.trim()
  const refBody = preferred ? input.bundle.references[preferred] : undefined
  const sopBody = refBody || input.bundle.body
  if (!sopBody) return input.header.trim()
  return [input.header.trim(), sopBody].filter(Boolean).join('\n\n')
}
