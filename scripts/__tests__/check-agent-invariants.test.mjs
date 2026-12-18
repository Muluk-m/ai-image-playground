import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  checkAgentDocLinks,
  checkClaudePointers,
  checkDockerignoreSkills,
  checkNoRetiredDirs,
  checkRootAgentsBudget,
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

test('checkRootAgentsBudget rejects bloated root AGENTS.md', () => {
  assert.deepEqual(
    checkRootAgentsBudget(
      () => true,
      () => '# AGENTS.md\nShort.\n',
    ),
    [],
  )
  const errs = checkRootAgentsBudget(
    () => true,
    () => 'x'.repeat(2049),
  )
  assert.equal(errs.length, 1)
  assert.match(errs[0], /doc-budget/)
})
