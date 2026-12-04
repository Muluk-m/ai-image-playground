import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GUARD_FILES, generateCodeowners, globMatches, regexToGlobs, uncoveredFiles } from '../codeowners.mjs'

test('regexToGlobs expands alternations, prefixes and [^/]*', () => {
  assert.deepEqual(regexToGlobs(/^apps\/bff\/src\/lib\/(a|b-c)\.ts$/), [
    '/apps/bff/src/lib/a.ts',
    '/apps/bff/src/lib/b-c.ts',
  ])
  assert.deepEqual(regexToGlobs(/^apps\/bff\/src\/lib\/upstream(\.ts$|\/)/), [
    '/apps/bff/src/lib/upstream.ts',
    '/apps/bff/src/lib/upstream/',
  ])
  assert.deepEqual(regexToGlobs(/^x\/(y\/(p|q)\.ts|z\.ts)$/), ['/x/y/p.ts', '/x/y/q.ts', '/x/z.ts'])
  assert.deepEqual(regexToGlobs(/^a\/[^/]*(limit|budget)[^/]*\.ts$/), ['/a/*limit*.ts', '/a/*budget*.ts'])
  assert.deepEqual(regexToGlobs(/^a\/model[^/]*/), ['/a/model**'])
})

test('regexToGlobs rejects unsupported syntax instead of guessing', () => {
  assert.throws(() => regexToGlobs(/apps\/x\.ts$/), /必须以 \^/)
  assert.throws(() => regexToGlobs(/^apps\/.+\.ts$/), /不支持/)
  assert.throws(() => regexToGlobs(/^apps\/\w+\.ts$/), /不支持的转义/)
})

test('globMatches follows CODEOWNERS semantics for * and directories', () => {
  assert.ok(globMatches('/apps/bff/src/modules/billing/', 'apps/bff/src/modules/billing/x/y.ts'))
  assert.ok(globMatches('/apps/bff/src/lib/agent/*budget*.ts', 'apps/bff/src/lib/agent/outbound-budget.ts'))
  assert.ok(!globMatches('/apps/bff/src/lib/agent/*budget*.ts', 'apps/bff/src/lib/agent/sub/budget.ts'))
  assert.ok(!globMatches('/apps/bff/src/lib/upstream.ts', 'apps/bff/src/lib/upstream.tsx'))
})

test('generated CODEOWNERS covers billing, payment, login and generation paths', () => {
  const text = generateCodeowners()
  const files = [
    'apps/bff/src/modules/billing/payments.ts',
    'apps/bff/src/modules/execution/task-transitions.ts',
    'packages/db/drizzle-billing/0001_x.sql',
    'apps/bff/src/routes/auth.ts',
    'apps/web/src/lib/generationJob.ts',
    'apps/web/src/features/billing/PaymentPanel.tsx',
  ]
  assert.deepEqual(uncoveredFiles(files, text), [])
  for (const line of text.split('\n').filter((l) => l.startsWith('/'))) assert.match(line, / @Muluk-m$/)
  assert.deepEqual(uncoveredFiles(['apps/bff/src/modules/billing/payments.ts'], '# empty\n'), [
    'apps/bff/src/modules/billing/payments.ts',
  ])
})

test('guard files are always owned, independent of the generated lists', () => {
  const lines = generateCodeowners().split('\n')
  for (const file of [
    '/.github/CODEOWNERS',
    '/scripts/cost-impact.mjs',
    '/scripts/pr-rules.mjs',
    '/scripts/codeowners.mjs',
    '/scripts/check-agent-invariants.mjs',
    '/AGENTS.md',
  ]) {
    assert.ok(GUARD_FILES.includes(file), file)
    assert.equal(lines.filter((l) => l === `${file} @Muluk-m`).length, 1, file)
  }
})
