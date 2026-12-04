#!/usr/bin/env node
/**
 * 将原本仅写在 AGENTS.md / apps/web/AGENTS.md / apps/bff/AGENTS.md / CONTEXT.md / REVIEW.md
 * 中的可机械检查约定收口为 CI 门禁（在 `pnpm lint` 中运行）：
 * 1. 测试文件位置：apps/ 与 packages/ 下的 *.test.{ts,tsx} 必须位于 src/__tests__/。
 * 2. 测试框架隔离：禁止混用 bun:test 与 vitest；web/website 禁 bun:test，bff/db 禁 vitest。
 * 3. CLAUDE.md 单源指针：每个 CLAUDE.md 内容必须为 `@AGENTS.md` 且同目录存在 AGENTS.md。
 * 4. 退役目录禁令：仓库根目录不得重新创建 `openspec/`。
 * 5. Web 生图单入口：`callImageApi` 只能由 `apps/web/src/lib/generationJob.ts`（及其定义文件）导入。
 * 6. Web 模态浮层纪律：除白名单文件外，禁止手写 `fixed inset-0`（须经 Overlay 组件）。
 * 7. Docker 打包技能守卫：`.dockerignore` 必须保留 `!apps/bff/skills`。
 * 8. 智能体文档链接完整性：`AGENTS.md`、各 app 的 `AGENTS.md`、`REVIEW.md` 中的相对链接必须存在。
 * 9. 第三方 action 按 commit SHA 固定：workflow 与 composite action 里的 `uses:` 必须是本地路径
 *    （`./`）或 `owner/repo[/path]@<40 位 SHA>`。
 * 10. 护栏文档不得被删：REVIEW.md、PR 模板、发布 / CLI 发布 / 生产只读 / private-overlay 文档必须存在；
 *     根 AGENTS.md 必须保留「合并前须 Nain 同意」与计费审批条款，「代码库归你」一节只含标题与那一句英文。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const ALLOWED_FIXED_INSET_FILES = new Set([
  'apps/web/src/components/patterns/Overlay.tsx',
  'apps/web/src/components/ui/sheet.tsx',
  'apps/web/src/components/InputBar.tsx',
])

export const ALLOWED_CALL_IMAGE_API_IMPORTERS = new Set([
  'apps/web/src/lib/api.ts',
  'apps/web/src/lib/generationJob.ts',
])

const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const RUNNER_FILE_RE = /\.(?:test|spec)\.tsx?$/
const BUN_TEST_IMPORT_RE = /\bfrom\s+['"]bun:test['"]/
const VITEST_IMPORT_RE = /\bfrom\s+['"]vitest['"]/
const IMPORT_CALL_IMAGE_API_RE = /\b(?:import|export)\b[^;]*\bcallImageApi\b[^;]*\bfrom\s+['"][^'"]+['"]/s
// 动态 import()：`(await import('./api')).callImageApi`、`const { callImageApi } = await import(...)`。
const DYNAMIC_CALL_IMAGE_API_RE = /\bimport\s*\([^)]*\)[\s\S]{0,200}?\bcallImageApi\b|\bcallImageApi\b[^;]{0,200}?=\s*(?:await\s+)?import\s*\(/

function stripJsComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}
const MD_LINK_RE = /(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g

export function checkTestLocations(files) {
  const problems = []
  for (const file of files) {
    if (!TEST_FILE_RE.test(file)) continue
    if (!file.startsWith('apps/') && !file.startsWith('packages/')) continue
    if (!file.includes('/src/__tests__/')) {
      problems.push(`[test-location] ${file}: 测试文件（*.test.* / *.spec.*）必须放在 <app|pkg>/src/__tests__/ 下`)
    }
  }
  return problems
}

export function checkTestRunners(files, readFile) {
  const problems = []
  for (const file of files) {
    if (!RUNNER_FILE_RE.test(file)) continue
    const text = readFile(file)
    const hasBun = BUN_TEST_IMPORT_RE.test(text)
    const hasVitest = VITEST_IMPORT_RE.test(text)
    if (hasBun && hasVitest) {
      problems.push(`[test-runner] ${file}: 禁止在同一测试文件混用 bun:test 与 vitest`)
      continue
    }
    if ((file.startsWith('apps/web/') || file.startsWith('apps/website/')) && hasBun) {
      problems.push(`[test-runner] ${file}: 前端测试必须使用 vitest，禁止导入 bun:test`)
    }
    if ((file.startsWith('apps/bff/') || file.startsWith('packages/db/')) && hasVitest) {
      problems.push(`[test-runner] ${file}: BFF/DB 后端测试必须使用 bun:test，禁止导入 vitest`)
    }
  }
  return problems
}

export function checkClaudePointers(files, readFile, exists) {
  const problems = []
  for (const file of files) {
    if (basename(file) !== 'CLAUDE.md') continue
    const text = readFile(file).trim()
    if (text !== '@AGENTS.md') {
      problems.push(`[claude-pointer] ${file}: 内容必须严格为 "@AGENTS.md"，避免两套约定分叉`)
    }
    const sibling = dirname(file) === '.' ? 'AGENTS.md' : `${dirname(file)}/AGENTS.md`
    if (!exists(sibling)) {
      problems.push(`[claude-pointer] ${file}: 缺少同目录的 ${sibling}`)
    }
  }
  return problems
}

export function checkNoRetiredDirs(exists) {
  const problems = []
  if (exists('openspec')) {
    problems.push('[retired-dir] openspec/ 已退役，禁止重新创建')
  }
  return problems
}

export function checkWebGenerationSingleEntry(files, readFile) {
  const problems = []
  for (const file of files) {
    if (!file.startsWith('apps/web/src/')) continue
    if (!/\.tsx?$/.test(file) || file.includes('/__tests__/')) continue
    if (ALLOWED_CALL_IMAGE_API_IMPORTERS.has(file)) continue
    const text = stripJsComments(readFile(file))
    if (IMPORT_CALL_IMAGE_API_RE.test(text) || DYNAMIC_CALL_IMAGE_API_RE.test(text)) {
      problems.push(
        `[generation-entry] ${file}: 禁止绕过 apps/web/src/lib/generationJob.ts 直接导入 callImageApi`,
      )
    }
  }
  return problems
}

export function checkWebOverlayInvariant(files, readFile) {
  const problems = []
  const seenAllowed = new Set()
  for (const file of files) {
    if (!file.startsWith('apps/web/src/')) continue
    if (!/\.tsx?$/.test(file) || file.includes('/__tests__/')) continue
    const text = readFile(file)
    if (!text.includes('fixed inset-0')) continue
    if (ALLOWED_FIXED_INSET_FILES.has(file)) {
      seenAllowed.add(file)
      continue
    }
    problems.push(
      `[modal-overlay] ${file}: 禁止手写 "fixed inset-0" 浮层，请复用 apps/web/src/components/patterns/Overlay.tsx`,
    )
  }
  for (const allowed of ALLOWED_FIXED_INSET_FILES) {
    if (!seenAllowed.has(allowed)) {
      problems.push(
        `[modal-overlay] 白名单条目 ${allowed} 已不再包含 "fixed inset-0"，请从 ALLOWED_FIXED_INSET_FILES 移除`,
      )
    }
  }
  return problems
}

export function checkDockerignoreSkills(dockerignoreText) {
  const lines = dockerignoreText.split(/\r?\n/).map((l) => l.trim())
  if (!lines.includes('!apps/bff/skills')) {
    return ['[dockerignore] .dockerignore 必须包含 "!apps/bff/skills"，否则内置技能无法打入镜像']
  }
  return []
}

function stripFencedCodeBlocks(markdown) {
  return markdown.replace(/^```[\s\S]*?^```/gm, '')
}

export function checkAgentDocLinks(docFiles, readFile, exists) {
  const problems = []
  for (const file of docFiles) {
    if (!exists(file)) continue
    const text = stripFencedCodeBlocks(readFile(file))
    const baseDir = dirname(file)
    for (const match of text.matchAll(MD_LINK_RE)) {
      const rawTarget = match[1]
      if (
        !rawTarget ||
        rawTarget.startsWith('#') ||
        /^(?:https?:|mailto:|tel:|data:)/i.test(rawTarget)
      ) {
        continue
      }
      const cleanPath = rawTarget.split('#')[0].split('?')[0]
      if (!cleanPath) continue
      const resolvedRel = cleanPath.startsWith('/')
        ? cleanPath.slice(1)
        : join(baseDir === '.' ? '' : baseDir, cleanPath)
      if (!exists(resolvedRel)) {
        problems.push(`[doc-link] ${file}: 相对链接 "${rawTarget}" 指向不存在的路径 "${resolvedRel}"`)
      }
    }
  }
  return problems
}

const USES_RE = /^\s*(?:-\s*)?uses:\s*['"]?([^'"\s#]+)/
const PINNED_USES_RE = /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?@[0-9a-f]{40}$/
// docker:// 镜像按内容摘要固定（@sha256:<64 位>）即视为已固定。
const PINNED_DOCKER_RE = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/

export function checkActionPinning(files, readFile) {
  const problems = []
  for (const file of files) {
    const isWorkflow = /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file)
    const isAction = /^\.github\/actions\/.+\/action\.ya?ml$/.test(file)
    if (!isWorkflow && !isAction) continue
    readFile(file)
      .split(/\r?\n/)
      .forEach((line, i) => {
        const m = USES_RE.exec(line)
        if (!m) return
        const ref = m[1]
        if (ref.startsWith('./') || PINNED_USES_RE.test(ref) || PINNED_DOCKER_RE.test(ref)) return
        const hint = ref.startsWith('docker://') ? '必须按 @sha256 摘要固定' : '必须按 40 位 commit SHA 固定（或用 ./ 本地 action）'
        problems.push(`[action-pin] ${file}:${i + 1}: "${ref}" ${hint}`)
      })
  }
  return problems
}

export const GUARDRAIL_DOCS = [
  'REVIEW.md',
  '.github/pull_request_template.md',
  'docs/agents/release.md',
  'docs/agents/cli-release.md',
  'docs/agents/prod-readonly.md',
  'docs/agents/private-overlay.md',
]

export const ROOT_AGENTS_REQUIRED = ['合并前须 Nain 同意', '须 Nain 审批后才能合并', '生产默认只读', '密钥不进仓库']

export const CODEBASE_IS_YOURS =
  "## 代码库归你\n\nThis codebase is yours: what it's for and how it's built are your call, and you'll keep building on it.\n"

export function checkGuardrailDocs(exists, readFile) {
  const problems = []
  for (const doc of GUARDRAIL_DOCS) {
    if (!exists(doc)) problems.push(`[guardrail-doc] ${doc} 是护栏文档，不能删除（压缩可以）`)
  }
  if (!exists('AGENTS.md')) return [...problems, '[guardrail-doc] 缺少根 AGENTS.md']
  const root = readFile('AGENTS.md').replace(/\r\n/g, '\n')
  for (const phrase of ROOT_AGENTS_REQUIRED) {
    if (!root.includes(phrase)) problems.push(`[guardrail-doc] 根 AGENTS.md 缺少护栏条款「${phrase}」`)
  }
  const start = root.indexOf('## 代码库归你\n')
  const next = start === -1 ? -1 : root.indexOf('\n## ', start + 1)
  const sectionText = start === -1 ? '' : root.slice(start, next === -1 ? undefined : next + 1)
  if (sectionText.trimEnd() !== CODEBASE_IS_YOURS.trimEnd()) {
    problems.push('[guardrail-doc] 根 AGENTS.md「代码库归你」一节必须只有标题和那一句英文原句')
  }
  return problems
}

export function runAllChecks({ rootDir, files, readFile, exists }) {
  const agentDocs = files.filter(
    (f) => f === 'AGENTS.md' || f === 'REVIEW.md' || /^apps\/[^/]+\/AGENTS\.md$/.test(f),
  )
  const problems = [
    ...checkTestLocations(files),
    ...checkTestRunners(files, readFile),
    ...checkClaudePointers(files, readFile, exists),
    ...checkNoRetiredDirs(exists),
    ...checkWebGenerationSingleEntry(files, readFile),
    ...checkWebOverlayInvariant(files, readFile),
    ...checkDockerignoreSkills(exists('.dockerignore') ? readFile('.dockerignore') : ''),
    ...checkAgentDocLinks(agentDocs, readFile, exists),
    ...checkActionPinning(files, readFile),
    ...checkGuardrailDocs(exists, readFile),
  ]
  return { problems, agentDocs, rootDir }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const rootDir = resolve(dirname(new URL(import.meta.url).pathname), '..')
  const files = execFileSync('git', ['ls-files'], { cwd: rootDir, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
  const readFile = (rel) => readFileSync(join(rootDir, rel), 'utf8')
  const exists = (rel) => existsSync(join(rootDir, rel))
  const { problems, agentDocs } = runAllChecks({ rootDir, files, readFile, exists })
  if (problems.length > 0) {
    for (const p of problems) console.error(p)
    process.exit(1)
  }
  console.log(
    `agent invariants ok: ${files.length} tracked files, ${agentDocs.length} agent docs checked`,
  )
}
