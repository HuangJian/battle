import { describe, it, expect } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, posix } from 'node:path'

/**
 * rule-ai-module-boundaries.test.ts — Rule AI 模块边界哨兵（plan/rule-ai-module-refactor.plan.md P0）。
 *
 * 只钉「结构性禁令」：
 *   · 目标分层 import 方向（contracts → core → predict → nav/survival → goals → exec）
 *   · dodge-l0 白名单（只 import ../perception）
 *   · findPath 唯一调用点（nav/navigation.ts）
 *   · process.env 唯一读取点（contracts/options.ts）
 *   · canonical 序唯一定义（contracts/goal-set.ts）
 *   · moveDir 写入只在 exec/controller.ts / survival/survival.ts
 *   · Math.random() 零
 *
 * 违规 allowlist 在 P0 带当前基线；R6：只减不增，P6 = 0。每阶段更新 ALLOWLIST
 * 与 ALLOWLIST_COUNT 并在计划里记一行。
 */

const ALLOWLIST_COUNT = 5

/** 当前基线违规（file:rule 形式）。只减不增（P0 11 → P1 5 → P3 1 → P6 0）。 */
const ALLOWLIST: readonly string[] = [
  'findPath:auto-goal.ts',
  'findPath:controller.ts',
  'findPath:freeze.ts',
  'findPath:pathing.ts',
  'moveDir:controller.ts',
]

const RULE_DIR = join(import.meta.dir, '..', '..', 'src', 'ai', 'rule')

function walk(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) walk(full, out)
    else if (ent.name.endsWith('.ts')) out.push(full)
  }
  return out
}

/** 相对 `src/ai/rule` 的 posix 路径（如 `goals/goal-planner.ts` / `controller.ts`）。 */
function relOf(full: string): string {
  return relative(RULE_DIR, full).split('\\').join(posix.sep)
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

type Layer = 'contracts' | 'core' | 'predict' | 'nav' | 'survival' | 'goals' | 'exec'

const LAYER_ALLOWED: Record<Layer, ReadonlySet<Layer>> = {
  contracts: new Set<Layer>(['contracts']),
  core: new Set<Layer>(['contracts', 'core']),
  predict: new Set<Layer>(['contracts', 'core', 'predict']),
  nav: new Set<Layer>(['contracts', 'core', 'predict', 'nav']),
  survival: new Set<Layer>(['contracts', 'core', 'predict', 'survival']),
  goals: new Set<Layer>(['contracts', 'core', 'predict', 'nav', 'goals']),
  exec: new Set<Layer>(['contracts', 'core', 'predict', 'nav', 'survival', 'goals', 'exec']),
}

function layerOf(rel: string): Layer | null {
  const slash = rel.indexOf('/')
  if (slash < 0) return null // 根文件（兼容门面/旧实现）
  const head = rel.slice(0, slash)
  return head in LAYER_ALLOWED ? (head as Layer) : null
}

/** 从某个源文件里抽出所有相对 import/export-from 的目标（归一化为 rule 内相对路径）。 */
function relativeImportsOf(rel: string, src: string): string[] {
  const noComments = stripComments(src)
  const out: string[] = []
  const re = /(?:from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(noComments))) {
    const spec = m[1]!
    const fromDir = posix.dirname(rel)
    const joined = posix.normalize(posix.join(fromDir, spec))
    // 只关心 rule 目录内的相对引用（../perception / ../../constants 等外部引用跳过）
    if (joined.startsWith('..') || posix.isAbsolute(joined)) continue
    out.push(joined)
  }
  return out
}

const files = walk(RULE_DIR)
const rels = files.map(relOf)
const sources = new Map<string, string>()
for (let i = 0; i < files.length; i++) sources.set(rels[i]!, readFileSync(files[i]!, 'utf8'))

describe('rule-ai 模块边界（P0 哨兵）', () => {
  it('allowlist 条数与声明一致（R6：只减不增，P6 = 0）', () => {
    expect(ALLOWLIST.length).toBe(ALLOWLIST_COUNT)
    expect(new Set(ALLOWLIST).size).toBe(ALLOWLIST.length)
  })

  it('目标分层 import 方向：下层不得 import 上层（含 goals ↛ exec / nav ↛ survival）', () => {
    const violations: string[] = []
    for (const rel of rels) {
      const fromLayer = layerOf(rel)
      if (!fromLayer) continue
      const allowed = LAYER_ALLOWED[fromLayer]
      for (const target of relativeImportsOf(rel, sources.get(rel)!)) {
        const toLayer = layerOf(target)
        if (!toLayer) continue
        if (
          fromLayer === 'survival' &&
          rel === 'survival/dodge-proposal.ts' &&
          target === 'dodge-l0'
        ) {
          continue
        }
        if (!allowed.has(toLayer))
          violations.push(`${rel} -> ${target} (${fromLayer} ↛ ${toLayer})`)
      }
    }
    expect(violations).toEqual([])
  })

  it('dodge-l0 白名单：只 import ../perception，不含 God/threat/controller', () => {
    const rel = 'dodge-l0.ts'
    expect(rels.includes(rel)).toBe(true)
    const raw = sources.get(rel)!
    const code = stripComments(raw)
    expect(code).not.toMatch(
      /GodAIInput|ThreatAssessor|think\(|_lastBranch|_enemies|_threatCache|_scanCache/,
    )
    // 只准 import rule 外层的 perception 基元（同现有 dodge-l0.test.ts 口径）；
    // 其他相对 import（constants / game/World 等）不在 rule 模块边界内。
    const aiImports = [...code.matchAll(/from '(\.\.\/(?!\.)[^']+)'/g)].map((m) => m[1])
    expect(aiImports).toEqual(['../perception'])
  })

  it('findPath 唯一调用点（nav/navigation.ts）+ allowlist', () => {
    const offenders: string[] = []
    for (const rel of rels) {
      if (rel === 'nav/navigation.ts') continue
      const code = stripComments(sources.get(rel)!)
      if (/\bfindPath\s*\(/.test(code) || /import\s*{[^}]*\bfindPath\b/.test(code)) {
        offenders.push(`findPath:${rel}`)
      }
    }
    const ruleOffenders = offenders.filter((x) => x !== 'findPath:nav/navigation.ts')
    const allowed = ALLOWLIST.filter((x) => x.startsWith('findPath:'))
    expect(ruleOffenders).toEqual(allowed)
  })

  it('process.env 唯一读取点（contracts/options.ts）+ allowlist', () => {
    const offenders: string[] = []
    for (const rel of rels) {
      if (rel === 'contracts/options.ts') continue
      const code = stripComments(sources.get(rel)!)
      if (/\bprocess\.env\b/.test(code)) offenders.push(`process.env:${rel}`)
    }
    const allowed = ALLOWLIST.filter((x) => x.startsWith('process.env:'))
    expect(offenders).toEqual(allowed)
  })

  it('canonical 序唯一定义（contracts/goal-set.ts）+ allowlist', () => {
    const offenders: string[] = []
    for (const rel of rels) {
      if (rel === 'contracts/goal-set.ts') continue
      const code = stripComments(sources.get(rel)!)
      const definesOrder =
        /export\s+const\s+CANONICAL_ORDER\b/.test(code) &&
        /CANONICAL_ORDER\s*(?::[^=]+)?=\s*\[/.test(code)
      const definesRank =
        /(?:export\s+)?function\s+canonicalRank\s*\(/.test(code) ||
        /const\s+CANONICAL_RANK\b/.test(code)
      const definesRankOf = /function\s+rankOf\s*\(/.test(code)
      if (definesOrder || definesRank || definesRankOf) offenders.push(`canonical:${rel}`)
    }
    const allowed = ALLOWLIST.filter((x) => x.startsWith('canonical:'))
    expect(offenders).toEqual(allowed)
  })

  it('CANONICAL_ORDER 与 canonicalRank 数值一致', async () => {
    const { CANONICAL_ORDER } = await import('../../src/ai/rule/types')
    const { canonicalRank } = await import('../../src/ai/rule/goal-set')
    const types = [...CANONICAL_ORDER]
    const sorted = [...types].sort((a, b) => canonicalRank(a as never) - canonicalRank(b as never))
    expect(types).toEqual(sorted)
    expect(types).toEqual([1, 3, 7, 8, 2, 4, 5, 6])
  })

  it('moveDir 写入只在 exec/controller.ts / survival/survival.ts + allowlist', () => {
    const offenders: string[] = []
    for (const rel of rels) {
      if (rel === 'exec/controller.ts' || rel === 'survival/survival.ts') continue
      const code = stripComments(sources.get(rel)!)
      if (/(^|[^=!<>])\.?moveDir\s*=(?!=)/.test(code)) offenders.push(`moveDir:${rel}`)
    }
    const allowed = ALLOWLIST.filter((x) => x.startsWith('moveDir:'))
    expect(offenders).toEqual(allowed)
  })

  it('Math.random() 零', () => {
    const offenders: string[] = []
    for (const rel of rels) {
      const code = stripComments(sources.get(rel)!)
      if (/Math\.random\s*\(/.test(code)) offenders.push(rel)
    }
    expect(offenders).toEqual([])
  })

  it('根门面与兼容路径存在且导出关键符号', async () => {
    for (const f of [
      'index.ts',
      'auto-goal.ts',
      'freeze.ts',
      'controller.ts',
      'pathing.ts',
      'types.ts',
      'goal-set.ts',
      'goal-shoot.ts',
    ]) {
      expect(existsSync(join(RULE_DIR, f)), `${f} 存在`).toBe(true)
    }
    const index = (await import('../../src/ai/rule/index')) as Record<string, unknown>
    for (const name of [
      'CANONICAL_ORDER',
      'GOAL_DEFEND',
      'GOAL_HUNT',
      'GoalController',
      'planFreezeGoals',
      'GoalDispatcher',
      'freezePhaseOf',
      'emptyStats',
    ]) {
      expect(index[name] !== undefined, `index.${name}`).toBe(true)
    }
    const pathing = (await import('../../src/ai/rule/pathing')) as Record<string, unknown>
    for (const name of [
      'chooseAim',
      'matchEntity',
      'cellOf',
      'pickEntityAtSlot',
      'nearestEnemy',
      'driftBudget',
    ]) {
      expect(typeof pathing[name], `pathing.${name}`).toBe('function')
    }
    const autoGoal = (await import('../../src/ai/rule/auto-goal')) as Record<string, unknown>
    for (const name of ['inferGoals', 'baseThreatTank', 'mergeBaseThreat']) {
      expect(autoGoal[name] !== undefined, `auto-goal.${name}`).toBe(true)
    }
    const goalSet = (await import('../../src/ai/rule/goal-set')) as Record<string, unknown>
    for (const name of [
      'canonicalRank',
      'compareGoalTokens',
      'GOAL_SLOTS',
      'GOAL_TYPE',
      'matchKeyOf',
    ]) {
      expect(goalSet[name] !== undefined, `goal-set.${name}`).toBe(true)
    }
  })
})

describe('rule-ai 源码扫描测试递归化（G3）', () => {
  it('rule-ai-shot-model 与 goal-controller 的扫描面覆盖子目录', () => {
    const shotModel = readFileSync(join(import.meta.dir, 'rule-ai-shot-model.test.ts'), 'utf8')
    expect(shotModel).not.toMatch(/readdirSync\(dir\)\.filter/)
    const goalController = readFileSync(join(import.meta.dir, 'goal-controller.test.ts'), 'utf8')
    expect(goalController).not.toMatch(
      /join\(import\.meta\.dir, '\.\.', '\.\.', 'src', 'ai', 'rule', 'controller\.ts'\)/,
    )
  })
})
