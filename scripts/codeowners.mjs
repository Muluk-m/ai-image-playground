#!/usr/bin/env node
// 从 scripts/cost-impact.mjs 的 COST_PATHS 与 scripts/pr-rules.mjs 的 CRITICAL_FLOWS 生成 .github/CODEOWNERS，
// 让「计费、支付、登录、生成路径改动须 Nain 审批」有机制承载，而不是只写在 AGENTS.md 里。
//
//   node scripts/codeowners.mjs           校验 .github/CODEOWNERS 与两份清单一致（在 `pnpm lint` 里）
//   node scripts/codeowners.mjs --write   重新生成 .github/CODEOWNERS
//
// 清单是正则，CODEOWNERS 是 glob：这里只支持清单里实际用到的正则子集（字面量、`\/` `\.` 转义、
// 嵌套 `(a|b)` 分组、`[^/]*`、行首 `^` 与 `$`）。遇到别的写法直接报错，提醒同时扩展本脚本。
// 校验除了逐字比对生成结果，还会对每个已跟踪文件核对：命中任一清单正则的，CODEOWNERS 也必须覆盖。
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { COST_PATHS } from './cost-impact.mjs'
import { CRITICAL_FLOWS } from './pr-rules.mjs'

export const OWNER = '@Muluk-m'
export const CODEOWNERS_PATH = '.github/CODEOWNERS'

/** 守护文件本身：固定写入，不从清单生成，避免改清单或改脚本绕过审批。 */
export const GUARD_FILES = [
  '/.github/CODEOWNERS',
  '/scripts/cost-impact.mjs',
  '/scripts/pr-rules.mjs',
  '/scripts/codeowners.mjs',
  '/scripts/check-agent-invariants.mjs',
  '/AGENTS.md',
]

/** 把正则源码展开成 glob 列表。返回的每项以 `/` 开头（仓库根锚定）。 */
export function regexToGlobs(re) {
  const src = re.source
  if (!src.startsWith('^')) throw new Error(`codeowners: ${src} 必须以 ^ 锚定仓库根`)
  let i = 1
  // 解析一个序列，直到遇到 `|` 或 `)` 或结尾；返回可选分支列表（每项是字符串，`$` 记为 \0）。
  function parseSeq() {
    let outs = ['']
    while (i < src.length && src[i] !== '|' && src[i] !== ')') {
      const c = src[i]
      let alts
      if (c === '\\') {
        const n = src[i + 1]
        if (!/[/.\-_]/.test(n)) throw new Error(`codeowners: 不支持的转义 \\${n}（${src}）`)
        alts = [n]
        i += 2
      } else if (c === '(') {
        i++
        if (src.startsWith('?:', i)) i += 2
        alts = parseAlt()
        if (src[i] !== ')') throw new Error(`codeowners: 括号不匹配（${src}）`)
        i++
      } else if (src.startsWith('[^/]*', i)) {
        alts = ['*']
        i += 5
      } else if (c === '$') {
        alts = ['\0']
        i++
      } else if (/[A-Za-z0-9_\-/]/.test(c)) {
        alts = [c]
        i++
      } else {
        throw new Error(`codeowners: 不支持的正则写法 "${c}"（${src}）`)
      }
      if (/[?*+{]/.test(src[i] ?? '')) throw new Error(`codeowners: 不支持量词（${src}）`)
      outs = outs.flatMap((o) => (o.endsWith('\0') ? [o] : alts.map((a) => o + a)))
    }
    return outs
  }
  function parseAlt() {
    const outs = [...parseSeq()]
    while (src[i] === '|') {
      i++
      outs.push(...parseSeq())
    }
    return outs
  }
  const outs = parseAlt()
  if (i !== src.length) throw new Error(`codeowners: 无法解析 ${src}`)
  return outs.map((o) => {
    if (o.endsWith('\0')) return `/${o.slice(0, -1)}`
    // 未以 $ 结尾的是前缀：目录前缀写成 `dir/`，否则补 `*`。
    return o.endsWith('/') ? `/${o}` : `/${o}*`
  })
}

export function sourcePatterns() {
  return [
    ...COST_PATHS.map((re) => ['成本影响（scripts/cost-impact.mjs COST_PATHS）', re]),
    ...Object.entries(CRITICAL_FLOWS).flatMap(([name, list]) =>
      list.map((re) => [`关键流程「${name}」（scripts/pr-rules.mjs CRITICAL_FLOWS）`, re]),
    ),
  ]
}

export function generateCodeowners() {
  const seen = new Set()
  const groups = new Map()
  for (const [group, re] of sourcePatterns()) {
    for (const glob of regexToGlobs(re)) {
      if (seen.has(glob) || GUARD_FILES.includes(glob)) continue
      seen.add(glob)
      if (!groups.has(group)) groups.set(group, [])
      groups.get(group).push(glob)
    }
  }
  const lines = [
    '# 由 scripts/codeowners.mjs 从 COST_PATHS 与 CRITICAL_FLOWS 生成，不要手改；',
    '# 改清单后运行 `node scripts/codeowners.mjs --write`，`pnpm lint` 会校验两者一致。',
    '# 计费、支付、登录与生成路径的改动须 Nain 审批（见 AGENTS.md「计费、支付与密钥」）。',
  ]
  lines.push('', '# 守护文件（固定写入）')
  for (const glob of GUARD_FILES) {
    seen.add(glob)
    lines.push(`${glob} ${OWNER}`)
  }
  for (const [group, globs] of groups) {
    lines.push('', `# ${group}`)
    for (const glob of globs) lines.push(`${glob} ${OWNER}`)
  }
  return `${lines.join('\n')}\n`
}

/** CODEOWNERS glob 的最小匹配实现：`*` 不跨 `/`，`dir/` 匹配目录下所有文件。 */
export function globMatches(glob, file) {
  const path = `/${file}`
  if (glob.endsWith('/')) return path.startsWith(glob)
  const re = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`)
  return re.test(path)
}

export function uncoveredFiles(files, codeownersText) {
  const globs = codeownersText
    .split('\n')
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split(/\s+/)[0])
  const patterns = sourcePatterns().map(([, re]) => re)
  return files.filter((f) => patterns.some((re) => re.test(f)) && !globs.some((g) => globMatches(g, f)))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const rootDir = resolve(dirname(new URL(import.meta.url).pathname), '..')
  const target = join(rootDir, CODEOWNERS_PATH)
  const expected = generateCodeowners()
  if (process.argv.includes('--write')) {
    writeFileSync(target, expected)
    console.log(`wrote ${CODEOWNERS_PATH}`)
    process.exit(0)
  }
  let actual = ''
  try {
    actual = readFileSync(target, 'utf8')
  } catch {}
  const problems = []
  if (actual !== expected) {
    problems.push(`${CODEOWNERS_PATH} 与 COST_PATHS / CRITICAL_FLOWS 不一致：运行 node scripts/codeowners.mjs --write`)
  }
  const files = execFileSync('git', ['ls-files'], { cwd: rootDir, encoding: 'utf8' }).split('\n').filter(Boolean)
  for (const f of uncoveredFiles(files, actual)) problems.push(`${f} 命中计费/关键流程清单，但 CODEOWNERS 没覆盖`)
  if (problems.length) {
    for (const p of problems) console.error(`[codeowners] ${p}`)
    process.exit(1)
  }
  console.log(`codeowners ok: ${expected.split('\n').filter((l) => l.startsWith('/')).length} patterns`)
}
