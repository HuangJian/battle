/**
 * goal-labels-v2-defend-candidates.test.ts — DECISIONS §2026-12-06-v2-target-defend-candidates
 * 的「当前代码行为」回归钉。
 *
 * 工具的候选/目标逻辑内嵌在未导出的 `runGame` 里，常规模块级单测够不到；这里按 CLI
 * 契约跑**合成回放**（确定性 seed + 固定帧），读 labels.ndjson：
 *   · SHOOT 命中弹 ⇒ target = 被命中敌人中心格；
 *   · SHOOT 打空 ⇒ target = 弹道行进中离任意敌人曼哈顿最近那一格；
 *   · DEFEND：敌—基地间有多个可站立格 ⇒ defendCandidates 含全部候选（按行优先编码、
 *     cap 64），主 label_cell = 首个拦截中点（fraction 0.5）。
 *
 * 口径纪律：只断言**当前代码真实行为**；确定性夹具，无 Math.random。
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { GRID } from '../../src/constants'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { World } from '../../src/game/World'
import type { Direction } from '../../src/constants'
import type { InputFrame } from '../../src/replay/types'
import { packFrames } from '../../src/replay/pack'
import { serializeReplayFile } from '../../src/replay/file'
import { cloneWorld } from '../../src/snapshot/WorldSerializer'
import { placeEnemy, positionPlayer } from '../helpers'

type LabelRow = {
  game: number
  tick: number
  player: { col: number; row: number } | null
  defendCandidates?: number[]
  labels: Array<{
    type: number
    typeName: string
    targetCol: number
    targetRow: number
    meta: Record<string, number | string | boolean>
  }>
}

const idleFire = (): InputFrame => ({
  direction: null,
  firing: true,
  guard: false,
  frenzy: false,
})
const idle = (): InputFrame => ({ direction: null, firing: false, guard: false, frenzy: false })

interface SynthOpts {
  player: { col: number; row: number; dir: Direction }
  /** 敌人左上角格（placeEnemy 约定）；缺省 = 无敌人。 */
  enemy?: { col: number; row: number; hp?: number }
  frames: InputFrame[]
}

/** 跑标签产出器 CLI，返回逐拍标签；用后清理临时目录。 */
function runLabelExporter(text: string): LabelRow[] {
  const dir = mkdtempSync(join('tmp', 'decisions-labels-'))
  try {
    const input = join(dir, 'in.ndjson')
    writeFileSync(input, text + '\n')
    const out = join(dir, 'out')
    const proc = Bun.spawnSync(['bun', 'tools/nn/export-goal-labels-v2.ts', input, '--out', out], {
      cwd: process.cwd(),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(proc.exitCode).toBe(0)
    return readFileSync(join(out, 'labels.ndjson'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LabelRow)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function buildReplay(opts: SynthOpts): string {
  // 空场 + 基地；初始快照用 cloneWorld 显式取（导出器从 initialSnapshot 恢复）。
  const world = new World()
  world.rng.reseed(1)
  world.difficultyKey = 'hard'
  world.difficulty = DIFFICULTIES['hard']
  world.rules = RULES['hard'] ?? RULES['classic']
  world.loadStageData(STAGES[0], 0)
  for (let r = 0; r < GRID; r++) {
    for (let c = 0; c < GRID; c++) world.tileMap.grid[r][c] = 'empty'
  }
  for (const r of [24, 25]) {
    for (const c of [12, 13]) world.tileMap.grid[r][c] = 'base'
  }
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 1
  world.enemiesRemaining = 20
  world.baseHp = 120
  world.lives = 99
  positionPlayer(world, opts.player.col, opts.player.row, opts.player.dir)
  if (opts.enemy) {
    const e = placeEnemy(world, opts.enemy.col, opts.enemy.row, 'basic', 'down')
    e.hp = opts.enemy.hp ?? 1000
    e.maxHp = opts.enemy.hp ?? 1000
    ;(e as unknown as { aiState: null }).aiState = null
  }
  return serializeReplayFile({
    source: 'sim',
    seed: 1,
    sim: {
      seed: 1,
      difficulty: 'hard',
      stageIndex: 0,
      stageName: STAGES[0].name,
      outcome: 'timeout',
      status: 'timeout',
      maxTicks: opts.frames.length,
    },
    initialSnapshot: cloneWorld(world),
    frames: packFrames(opts.frames),
    totalTicks: opts.frames.length,
    metadata: {
      stage: 0,
      stageName: STAGES[0].name,
      difficulty: 'hard',
      lives: 99,
      playerLevel: 0,
      score: 0,
      killCount: 0,
      enemiesTotal: 1,
      playTimeMs: opts.frames.length * (1000 / 60),
    },
  })
}

describe('§2026-12-06-v2-target-defend-candidates：SHOOT/HUNT 子弹视角目标', () => {
  it('命中弹 ⇒ SHOOT target = 被命中敌人中心格，meta.hitEnemy=true', () => {
    // 玩家 (5,12) 朝右站定开火；敌车中心格 (15,13) 正在弹道上。
    const rows = runLabelExporter(
      buildReplay({
        player: { col: 5, row: 12, dir: 'right' },
        enemy: { col: 14, row: 12, hp: 1000 },
        frames: Array.from({ length: 130 }, idleFire),
      }),
    )
    const shoot = rows.flatMap((r) => r.labels).filter((l) => l.typeName === 'SHOOT')
    expect(shoot.length).toBeGreaterThan(0)
    for (const l of shoot) {
      expect({ col: l.targetCol, row: l.targetRow }).toEqual({ col: 15, row: 13 })
      expect(l.meta.hitEnemy).toBe(true)
    }
  })

  it('打空 ⇒ SHOOT target = 弹道离敌人最近的路径格，meta.hitEnemy=false', () => {
    // 玩家 (5,12) 朝上开火，弹道沿 col 6；敌车中心格 (15,5) 不在弹道上。
    const rows = runLabelExporter(
      buildReplay({
        player: { col: 5, row: 12, dir: 'up' },
        enemy: { col: 14, row: 4, hp: 1000 },
        frames: Array.from({ length: 130 }, idleFire),
      }),
    )
    const shoot = rows.flatMap((r) => r.labels).filter((l) => l.typeName === 'SHOOT')
    expect(shoot.length).toBeGreaterThan(0)
    for (const l of shoot) {
      expect({ col: l.targetCol, row: l.targetRow }).toEqual({ col: 6, row: 5 })
      expect(l.meta.hitEnemy).toBe(false)
    }
  })
})

describe('§2026-12-06-v2-target-defend-candidates：DEFEND 多候选', () => {
  it('敌—基地间多个可站立格 ⇒ 候选含全部 interception 格、cap 64、label=首个拦截中点', () => {
    // 敌车中心格 (12,18)，正对基地列 (12,24)：中间可站立格 = (12,19..23)。
    const rows = runLabelExporter(
      buildReplay({
        player: { col: 2, row: 2, dir: 'up' },
        enemy: { col: 11, row: 17, hp: 1000 },
        frames: Array.from({ length: 5 }, idle),
      }),
    )
    expect(rows.length).toBe(5)
    const expected = [19, 20, 21, 22, 23].map((r) => r * GRID + 12)
    for (const row of rows) {
      expect(row.defendCandidates).toEqual(expected)
      expect(row.defendCandidates!.length).toBeLessThanOrEqual(64)
      const def = row.labels.find((l) => l.typeName === 'DEFEND')
      expect(def).toBeDefined()
      // 主 label_cell = 首个威胁的拦截中点（fraction 0.5 ⇒ (12,21)）。
      expect({ col: def!.targetCol, row: def!.targetRow }).toEqual({ col: 12, row: 21 })
    }
  })
})
