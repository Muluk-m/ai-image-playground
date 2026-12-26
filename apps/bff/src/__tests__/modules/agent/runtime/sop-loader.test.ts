import { describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'

// 只读磁盘上的内置技能目录，不连数据库。
process.env.DATABASE_URL = 'postgres://unused/sop-loader'
process.env.LOG_LEVEL = 'silent'
process.env.OPERATOR_CONFIG_FILE = resolve(
  import.meta.dir,
  '../../../agent-video-operator-config.json',
)

const { agentSkills, ensureAgentSkills, imagePresetSkillContent } = await import(
  '../../../../lib/agent/skills'
)
const { IMAGE_PRESETS, imagePreset } = await import('@image-playground/shared')
const { buildSopSystemPrompt, loadSkillSopBundle } = await import(
  '../../../../modules/agent/runtime/sop-loader'
)

describe('sop-loader', () => {
  it('loads a shipped skill body without frontmatter as a reusable SOP bundle', async () => {
    await ensureAgentSkills()
    const shipped = agentSkills('image')[0]
    expect(shipped).toBeDefined()

    const bundle = await loadSkillSopBundle({
      mode: 'image',
      skillName: shipped!.name,
    })

    expect(bundle.found).toBe(true)
    expect(bundle.skillName).toBe(shipped!.name)
    expect(bundle.title).toBe(shipped!.title)
    expect(bundle.body.length).toBeGreaterThan(0)
    expect(bundle.body.startsWith('---')).toBe(false)
  })

  it('appends the same image preset constraints the canvas agent uses', async () => {
    await ensureAgentSkills()
    const preset = IMAGE_PRESETS[0]!
    const skill = agentSkills('image').find((one) => one.name === preset.skillName)
    expect(skill).toBeDefined()

    const bundle = await loadSkillSopBundle({
      mode: 'image',
      skillName: preset.skillName,
    })

    expect(bundle.found).toBe(true)
    expect(bundle.body).toContain('## 默认出图约束')
    expect(bundle.body).toContain(preset.instruction)
    const stripped = skill!.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim()
    expect(bundle.body).toBe(imagePresetSkillContent(skill!.name, stripped))
    expect(imagePreset(preset.skillName)?.instruction).toBe(preset.instruction)
  })

  it('returns found=false cleanly for unknown skills without throwing', async () => {
    await ensureAgentSkills()
    const bundle = await loadSkillSopBundle({
      mode: 'image',
      skillName: 'nonexistent-skill-xyz',
      referenceFiles: ['references/missing.md'],
    })

    expect(bundle.found).toBe(false)
    expect(bundle.body).toBe('')
    expect(bundle.references).toEqual({})
  })

  it('prefers preferredReference when present and falls back to main skill body', () => {
    const bundle = {
      skillName: 'demo',
      title: 'Demo',
      found: true,
      body: 'MAIN SOP',
      references: { 'references/review.md': 'REVIEW SOP' },
    }

    expect(
      buildSopSystemPrompt({
        header: 'HEADER',
        bundle,
        preferredReference: 'references/review.md',
      }),
    ).toBe('HEADER\n\nREVIEW SOP')

    expect(
      buildSopSystemPrompt({
        header: 'HEADER',
        bundle,
        preferredReference: 'references/missing.md',
      }),
    ).toBe('HEADER\n\nMAIN SOP')
  })
})
