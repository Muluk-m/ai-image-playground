import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  checkAgentDocLinks,
  checkClaudePointers,
  checkDockerignoreSkills,
  checkNoRetiredDirs,
  checkTestLocations,
  checkTestRunners,
  checkWebGenerationSingleEntry,
  checkWebOverlayInvariant,
} from '../check-agent-invariants.mjs'

test('checkTestLocations rejects tests outside src/__tests__ in apps/ and packages/', () => {
  assert.deepEqual(
    checkTestLocations([
      'apps/web/src/__tests__/a.test.ts',
      'packages/shared/src/__tests__/b.test.ts',
      'scripts/__tests__/c.test.mjs',
    ]),
    [],
  )
  const errs = checkTestLocations(['apps/web/src/lib/a.test.ts', 'packages/db/src/b.test.tsx'])
  assert.equal(errs.length, 2)
})

test('checkTestRunners rejects mixed or mismatched test runners', () => {
  const files = [
    'apps/web/src/__tests__/ok.test.ts',
    'apps/web/src/__tests__/bad-bun.test.ts',
    'apps/bff/src/__tests__/bad-vitest.test.ts',
    'apps/admin/src/__tests__/mixed.test.ts',
  ]
  const content = {
    'apps/web/src/__tests__/ok.test.ts': "import { expect } from 'vitest'\n",
    'apps/web/src/__tests__/bad-bun.test.ts': "import { test } from 'bun:test'\n",
    'apps/bff/src/__tests__/bad-vitest.test.ts': "import { describe } from 'vitest'\n",
    'apps/admin/src/__tests__/mixed.test.ts':
      "import { test } from 'bun:test'\nimport { vi } from 'vitest'\n",
  }
  const errs = checkTestRunners(files, (f) => content[f])
  assert.equal(errs.length, 3)
})

test('checkClaudePointers enforces @AGENTS.md and sibling AGENTS.md', () => {
  const errs = checkClaudePointers(
    ['CLAUDE.md', 'apps/web/CLAUDE.md'],
    (f) => (f === 'CLAUDE.md' ? '@AGENTS.md\n' : 'custom rules'),
    (p) => p === 'AGENTS.md',
  )
  assert.equal(errs.length, 2)
})

test('checkNoRetiredDirs flags openspec/', () => {
  assert.deepEqual(checkNoRetiredDirs(() => false), [])
  assert.equal(checkNoRetiredDirs((p) => p === 'openspec').length, 1)
})

test('checkWebGenerationSingleEntry blocks direct callImageApi imports outside generationJob', () => {
  const files = [
    'apps/web/src/lib/generationJob.ts',
    'apps/web/src/features/canvas/bad.tsx',
    'apps/web/src/components/commentOnly.tsx',
  ]
  const content = {
    'apps/web/src/lib/generationJob.ts': "import { callImageApi } from './api'\n",
    'apps/web/src/features/canvas/bad.tsx': "import { callImageApi } from '../../lib/api'\n",
    'apps/web/src/components/commentOnly.tsx': '// mentions callImageApi in comment\n',
  }
  const errs = checkWebGenerationSingleEntry(files, (f) => content[f])
  assert.equal(errs.length, 1)
  assert.match(errs[0], /bad\.tsx/)
})

test('checkWebOverlayInvariant blocks new fixed inset-0 and catches stale allowlist', () => {
  const content = {
    'apps/web/src/components/patterns/Overlay.tsx': 'className="fixed inset-0"',
    'apps/web/src/components/ui/sheet.tsx': 'className="fixed inset-0"',
    'apps/web/src/components/InputBar.tsx': 'className="fixed inset-0"',
    'apps/web/src/features/foo/Modal.tsx': 'className="fixed inset-0 z-50"',
  }
  const errs = checkWebOverlayInvariant(Object.keys(content), (f) => content[f])
  assert.equal(errs.length, 1)
  assert.match(errs[0], /Modal\.tsx/)

  const staleErrs = checkWebOverlayInvariant(
    ['apps/web/src/components/patterns/Overlay.tsx'],
    () => 'className="fixed inset-0"',
  )
  assert.equal(staleErrs.length, 2)
})

test('checkDockerignoreSkills requires !apps/bff/skills', () => {
  assert.deepEqual(checkDockerignoreSkills('*\n!apps/bff/skills\n'), [])
  assert.equal(checkDockerignoreSkills('*\n!apps/bff/src\n').length, 1)
})

test('checkAgentDocLinks validates relative markdown links and ignores URLs and fenced code', () => {
  const md = [
    'See [release](docs/agents/release.md#sec) and [web](https://example.com).',
    '```md',
    '[ignored](does/not/exist.md)',
    '```',
    'Broken: [missing](docs/missing.md)',
  ].join('\n')
  const errs = checkAgentDocLinks(
    ['AGENTS.md'],
    () => md,
    (p) => p === 'AGENTS.md' || p === 'docs/agents/release.md',
  )
  assert.equal(errs.length, 1)
  assert.match(errs[0], /docs\/missing\.md/)
})

test('checkActionPinning requires 40-char SHAs for third-party actions', async () => {
  const { checkActionPinning } = await import('../check-agent-invariants.mjs')
  const sha = 'a'.repeat(40)
  const files = {
    '.github/workflows/ok.yml': `steps:\n  - uses: actions/checkout@${sha} # v7\n  - uses: ./.github/actions/setup\n    uses: github/codeql-action/init@${sha}\n`,
    '.github/workflows/bad.yml': 'steps:\n  - uses: actions/checkout@v4\n      uses: "pnpm/action-setup@main"\n',
    '.github/actions/setup/action.yml': `runs:\n  steps:\n    - uses: actions/setup-node@${sha.slice(1)}\n`,
    'docs/x.yml': '- uses: actions/checkout@v4\n',
  }
  const errs = checkActionPinning(Object.keys(files), (f) => files[f])
  assert.equal(errs.length, 3)
  assert.match(errs[0], /bad\.yml:2/)
  assert.match(errs[2], /action\.yml:3/)
})

test('checkGuardrailDocs keeps guardrail docs and the exact 代码库归你 section', async () => {
  const { checkGuardrailDocs, GUARDRAIL_DOCS, ROOT_AGENTS_REQUIRED, CODEBASE_IS_YOURS } = await import(
    '../check-agent-invariants.mjs'
  )
  const good = `# AGENTS.md\n\n${CODEBASE_IS_YOURS}\n## 下一节\n\n正文 ${ROOT_AGENTS_REQUIRED.join(' ')}\n`
  const all = new Set([...GUARDRAIL_DOCS, 'AGENTS.md'])
  assert.deepEqual(checkGuardrailDocs((f) => all.has(f), () => good), [])
  const missing = new Set([...all].filter((f) => f !== 'docs/agents/prod-readonly.md'))
  assert.equal(checkGuardrailDocs((f) => missing.has(f), () => good).length, 1)
  const extra = good.replace("building on it.\n", "building on it.\n\n这是中文解释。\n")
  assert.match(checkGuardrailDocs((f) => all.has(f), () => extra).join(), /代码库归你/)
  const noConsent = good.replace('合并前须 Nain 同意', '直接合并')
  assert.match(checkGuardrailDocs((f) => all.has(f), () => noConsent).join(), /合并前须 Nain 同意/)
})

test('callImageApi entry check covers export-from and dynamic import()', async () => {
  const { checkWebGenerationSingleEntry } = await import('../check-agent-invariants.mjs')
  const files = {
    'apps/web/src/a.ts': "export { callImageApi } from './lib/api'\n",
    'apps/web/src/b.ts': "const { callImageApi } = await import('./lib/api')\n",
    'apps/web/src/c.ts': "const api = await import('./lib/api')\napi.callImageApi(x)\n",
    'apps/web/src/d.ts': '// callImageApi is only called from generationJob\nimport { x } from "./y"\n',
    'apps/web/src/lib/generationJob.ts': "import { callImageApi } from './api'\n",
  }
  const errs = checkWebGenerationSingleEntry(Object.keys(files), (f) => files[f])
  assert.deepEqual(errs.map((e) => e.split(':')[0].replace('[generation-entry] ', '')), [
    'apps/web/src/a.ts',
    'apps/web/src/b.ts',
    'apps/web/src/c.ts',
  ])
})

test('test location check also covers *.spec.* files', async () => {
  const { checkTestLocations } = await import('../check-agent-invariants.mjs')
  assert.equal(checkTestLocations(['apps/web/src/lib/a.spec.ts', 'packages/x/src/__tests__/b.spec.tsx']).length, 1)
})

test('docker:// actions pinned by sha256 digest are accepted', async () => {
  const { checkActionPinning } = await import('../check-agent-invariants.mjs')
  const digest = 'b'.repeat(64)
  const files = {
    '.github/workflows/d.yml': `steps:\n  - uses: docker://alpine@sha256:${digest}\n  - uses: docker://alpine:3.20\n`,
  }
  const errs = checkActionPinning(Object.keys(files), (f) => files[f])
  assert.equal(errs.length, 1)
  assert.match(errs[0], /d\.yml:3.*sha256/)
})
