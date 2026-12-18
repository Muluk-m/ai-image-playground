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
 * 9. 根目录 `AGENTS.md` 字节上限棘轮（≤ 2048 B）：防止已被消融实验证伪的冗余文本再度回流。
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

const TEST_FILE_RE = /\.test\.tsx?$/
const BUN_TEST_IMPORT_RE = /\bfrom\s+['"]bun:test['"]/
const VITEST_IMPORT_RE = /\bfrom\s+['"]vitest['"]/
const IMPORT_CALL_IMAGE_API_RE = /\bimport\b[^;]*\bcallImageApi\b[^;]*\bfrom\s+['"][^'"]+['"]/s
const MD_LINK_RE = /(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g

export function checkTestLocations(files) {
  const problems = []
  for (const file of files) {
    if (!TEST_FILE_RE.test(file)) continue
    if (!file.startsWith('apps/') && !file.startsWith('packages/')) continue
    if (!file.includes('/src/__tests__/')) {
      problems.push(`[test-location] ${file}: 测试文件必须放在 <app|pkg>/src/__tests__/ 下`)
    }
  }
  return problems
}

export function checkTestRunners(files, readFile) {
  const problems = []
  for (const file of files) {
    if (!TEST_FILE_RE.test(file)) continue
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
    const text = readFile(file)
    if (IMPORT_CALL_IMAGE_API_RE.test(text)) {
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

export const MAX_ROOT_AGENTS_BYTES = 2048

export function checkRootAgentsBudget(exists, readFile) {
  if (!exists('AGENTS.md')) return []
  const bytes = Buffer.byteLength(readFile('AGENTS.md'), 'utf8')
  if (bytes > MAX_ROOT_AGENTS_BYTES) {
    return [
      `[doc-budget] AGENTS.md 为 ${bytes} 字节，超过上限 ${MAX_ROOT_AGENTS_BYTES} 字节；请优先将规则转化为检查/测试而非堆砌说明文字`,
    ]
  }
  return []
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
    ...checkRootAgentsBudget(exists, readFile),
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
