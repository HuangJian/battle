/**
 * rule-ai-hunt-defaults.test.ts — 历史 DECISIONS 条目（2026-12-12）的「当前代码行为」回归钉。
 *
 * 这些条目正文稍后会从 DECISIONS.md 删除，本文件是它们唯一的知识载体：
 *   · §2026-12-12-hunt-solo-tune-default：`huntSoloTune` 缺省开，单 HUNT 目标自动
 *     `crossWaitMax=80` + 命中面权重 8；多目标回落调用方取值。
 *   · §2026-12-12-hunt-pixel-align：连续 `noSolRun>=6` 无解且目标基本静止（|v|<=0.3）时，
 *     朝站位格做 1px 级对齐；可行性用像素级 `pixelStepBlocked`；上限 `ALIGN_MAX_TICKS=16`。
 *   · §2026-12-12-stance-score-missed-weights：「正面错开」候选必须带上调用方的
 *     `faceScale`/`distWeight`；`huntHoldCell` 已从缺省/选项中移除。
 *
 * 口径纪律：只断言**当前代码真实行为**（不抄历史读数）；确定性夹具，无 Math.random。
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import { World } from '../../src/game/World'
import type { InputFrame } from '../../src/replay/types'
import { GoalController, GOAL_HUNT, emptyStats } from '../../src/ai/rule'
import { DEFAULT_GOAL_CONTROLLER_OPTIONS } from '../../src/ai/rule/contracts/options'
import { ALIGN_MAX_TICKS } from '../../src/ai/rule/contracts/tuning'
import { soloHuntActive } from '../../src/ai/rule/exec/stance-selector'
import { crossWaitFor } from '../../src/ai/rule/exec/fire-control'
import { drive } from '../../src/ai/rule/exec/drive'
import { pickStance, stanceScore } from '../../src/ai/rule/predict/aim'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { centerCell, pixelStepBlocked, stepStatus, tankCell } from '../../src/ai/rule/core/grid'
import {
  StanceSelector,
  emptyStanceState,
  type StanceOptions,
  type StanceSelectorDeps,
} from '../../src/ai/rule/exec/stance-selector'
import { clearArena, makeEmptyStage, placeEnemy, seedWorld } from '../helpers'
import { cloneWorld } from '../../src/snapshot/WorldSerializer'
import { packFrames } from '../../src/replay/pack'
import { serializeReplayFile } from '../../src/replay/file'
import { STAGES } from '../../src/config/stages'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES } from '../../src/config/rules'

/** 空场（只留基地鹰），无生成队列：确定性地只看执行器自身行为。 */
function makeWorld(seed = 21): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.loadStageData(makeEmptyStage(), 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 1
  w.enemiesRemaining = 1
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return w
}

function huntToken(w: World, enemyId: number) {
  const e = w.allTanks.find((t) => t.id === enemyId)!
  const c = centerCell(e)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    cell: 0,
    matchKey: matchKeyOf(e.aiState?.level, !!e.bonus, c.col, c.row),
    trackId: e.id,
  }
}

// ────────────────────────────────────────────────────────────────────────────
// §2026-12-12-hunt-solo-tune-default
// ────────────────────────────────────────────────────────────────────────────

describe('huntSoloTune：缺省开 + 单目标门控', () => {
  it('DEFAULT_GOAL_CONTROLLER_OPTIONS.huntSoloTune 缺省为 true', () => {
    expect(DEFAULT_GOAL_CONTROLLER_OPTIONS.huntSoloTune).toBe(true)
  })

  it('soloHuntActive：只有一辆 HUNT ⇒ true；两辆 ⇒ false；显式关闭 ⇒ false', () => {
    const one = makeWorld(31)
    const e1 = placeEnemy(one, 6, 6, 'basic', 'down')
    const c1 = new GoalController(one, { huntSoloTune: true })
    c1.setGoals([huntToken(one, e1.id)])
    expect(soloHuntActive(c1)).toBe(true)

    const two = makeWorld(32)
    const a = placeEnemy(two, 6, 6, 'basic', 'down')
    const b = placeEnemy(two, 8, 8, 'basic', 'down')
    const c2 = new GoalController(two, { huntSoloTune: true })
    c2.setGoals([huntToken(two, a.id), huntToken(two, b.id)])
    expect(soloHuntActive(c2)).toBe(false)

    const off = makeWorld(33)
    const e3 = placeEnemy(off, 6, 6, 'basic', 'down')
    const c3 = new GoalController(off, { huntSoloTune: false })
    c3.setGoals([huntToken(off, e3.id)])
    expect(soloHuntActive(c3)).toBe(false)
  })
})

describe('huntSoloTune：单目标档把横穿等待抬到 80 拍', () => {
  /**
   * 玩家 (12,20) 朝上；敌车在上方横移穿线。几何使「应等拍数」落在 13..80 区间：
   * 调用方 `crossWaitMax=1` 时旧档（多目标）不等，solo 档仍等。
   */
  function crossing(solo: boolean): {
    w: World
    ctl: GoalController
    enemy: ReturnType<typeof placeEnemy>
  } {
    const w = makeWorld(41)
    const p = w.player!
    p.x = 12 * CELL
    p.y = 20 * CELL
    p.dir = 'up'
    p.bulletSpeed = 4
    const enemy = placeEnemy(w, 7, 10, 'basic', 'right')
    enemy.vx = 1
    enemy.vy = 0
    const ctl = new GoalController(w, { crossWaitMax: 1, huntSoloTune: solo })
    ctl.setGoals([huntToken(w, enemy.id)])
    return { w, ctl, enemy }
  }

  it('solo：crossWaitFor 允许 > crossWaitMax(1) 的等待（上限 80）', () => {
    const { w, ctl, enemy } = crossing(true)
    const d = crossWaitFor(ctl, w.player!, [enemy], 'up')
    expect(d).toBeGreaterThan(1)
    expect(d).toBeLessThanOrEqual(80)
  })

  it('多目标/旧臂：同样的几何回落调用方 crossWaitMax(=1) ⇒ 不等', () => {
    const { w, ctl, enemy } = crossing(false)
    expect(crossWaitFor(ctl, w.player!, [enemy], 'up')).toBe(0)
  })
})

describe('huntSoloTune：单目标档命中面权重 8（faceScaleFor）', () => {
  const OPTS: StanceOptions = {
    huntSafeStance: false,
    endgameFlank: false,
    safeEntry: false,
    defendStanceWalk: 12,
    huntNearStance: false,
    huntFaceWeight: 100,
    huntStanceMax: 0,
    huntStanceDist: 1,
    huntStanceLock: false,
    huntMultiCover: false,
    huntMultiCoverW: 0,
    huntBaseAhead: false,
    huntBaseAheadTicks: 30,
    huntBaseAheadCells: 12,
    huntStanceStick: false,
    huntBaseFallbackMaxGoals: 2,
    baseAlertOn: false,
    baseAlertStance: 8,
    huntWalkCap: 12,
    huntBlockBase: 0,
    huntInterceptWait: 0,
    baseSeal: false,
    baseSealCells: 4,
    baseFlatFace: 0,
    stanceHold: 0,
    stanceHoldRange: 0,
  }

  function selector(
    w: World,
    e: ReturnType<typeof placeEnemy>,
    solo: boolean,
    extra: Partial<StanceOptions> = {},
  ): StanceSelector {
    const deps: StanceSelectorDeps = {
      world: w,
      opts: { ...OPTS, ...extra },
      envDefHoldNow: false,
      goals: () => [{ type: GOAL_HUNT, targetKind: 2, cell: 0, trackId: e.id }],
      goalIdx: () => 0,
      goalCell: () => ({ col: (e.x / CELL) | 0, row: (e.y / CELL) | 0 }),
      trackedId: () => e.id,
      baseAlertUntil: () => -1,
      fenceActive: () => false,
      shielded: () => false,
      currentGoalDefend: () => false,
      inDefendPeriod: () => false,
      soloHuntActive: () => solo,
      stats: emptyStats(),
    }
    return new StanceSelector(deps)
  }

  it('solo 档返回 8；非 solo 用调用方 huntFaceWeight（缺省 100）', () => {
    const w = makeWorld(51)
    const e = placeEnemy(w, 6, 6, 'basic', 'down')
    // 白盒取私有方法：这里钉的是「solo ⇒ 8，否则调用方值」这一当前实现事实。
    type FaceScale = (
      p: NonNullable<World['player']>,
      e: NonNullable<ReturnType<typeof placeEnemy>>,
    ) => number
    const solo = selector(w, e, true) as unknown as { faceScaleFor: FaceScale }
    expect(solo.faceScaleFor(w.player!, e)).toBe(8)

    const multi = selector(w, e, false) as unknown as { faceScaleFor: FaceScale }
    expect(multi.faceScaleFor(w.player!, e)).toBe(100)

    const custom = selector(w, e, false, { huntFaceWeight: 50 }) as unknown as {
      faceScaleFor: FaceScale
    }
    expect(custom.faceScaleFor(w.player!, e)).toBe(50)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// §2026-12-12-hunt-pixel-align
// ────────────────────────────────────────────────────────────────────────────

describe('huntPixelAlign：1px 对齐分支', () => {
  const C0 = 10
  const R0 = 20

  /**
   * 玩家停在 x=C0*CELL+8（覆盖站位格 C0，但向上弹丸带只落在 C0+1 列）；
   * 敌车车身占 C0-1/C0 两列、在正上方静止。
   * => 当前像素位置四向都无射击解；朝左 1px 对齐后弹丸带覆盖 C0/C0+1 ⇒ 能打通。
   */
  function alignSetup(opts: { pixelAlign?: boolean; moving?: boolean; alignRun?: number } = {}) {
    const w = makeWorld(61)
    const p = w.player!
    p.x = C0 * CELL + 8
    p.y = R0 * CELL
    p.dir = 'up'
    p.speed = 1
    const enemy = placeEnemy(w, C0 - 1, 14, 'basic', 'up')
    enemy.vx = opts.moving ? 1 : 0
    enemy.vy = 0
    const ctl = new GoalController(w, { huntPixelAlign: opts.pixelAlign ?? true })
    ctl.setGoals([huntToken(w, enemy.id)])
    //  pre-existing 连续无解（tryDirectFire 每拍累加）；测试直接给定第 6 拍。
    ctl.noSolRun = 6
    ctl.alignRun = opts.alignRun ?? 0
    ctl.stanceCell = { col: C0, row: R0 }
    return { w, p, enemy, ctl }
  }

  it('noSolRun≥6 + 站位格已覆盖 + 目标静止 ⇒ 朝站位格 1px 对齐一步', () => {
    const { p, ctl } = alignSetup()
    drive(ctl, p)
    expect(ctl.stats.alignSteps).toBe(1)
    expect(ctl.alignRun).toBe(1)
    expect(ctl.moveDir).toBe('left')
  })

  it('huntPixelAlign:false ⇒ 不对齐（alignSteps/alignRun 不涨）', () => {
    const { p, ctl } = alignSetup({ pixelAlign: false })
    drive(ctl, p)
    expect(ctl.stats.alignSteps).toBe(0)
    expect(ctl.alignRun).toBe(0)
  })

  it('目标移动中（|v|>0.3）⇒ 不对齐（要追击，不钉住）', () => {
    const { p, ctl } = alignSetup({ moving: true })
    drive(ctl, p)
    expect(ctl.stats.alignSteps).toBe(0)
  })

  it('连续对齐到 ALIGN_MAX_TICKS 后停手并重置计数', () => {
    const { p, ctl } = alignSetup({ alignRun: ALIGN_MAX_TICKS })
    drive(ctl, p)
    expect(ctl.stats.alignSteps).toBe(0)
    expect(ctl.alignRun).toBe(0)
  })
})

describe('huntPixelAlign：像素级可行性（pixelStepBlocked）', () => {
  it('整格探测 hard 的贴边 1px 微调，pixelStepBlocked 仍判可行', () => {
    const w = makeWorld(71)
    const p = w.player!
    // x=8：整格左移 => nx=-8 越界（hard）；只挪 2px => 足迹仍在场内（free）。
    p.x = 8
    p.y = 8 * CELL
    p.dir = 'left'
    expect(stepStatus(w, p, 'left')).toBe('hard')
    expect(pixelStepBlocked(w, p, 'left')).toBe(false)
  })
})

// ────────────────────────────────────────────────────────────────────────────
// §2026-12-12-stance-score-missed-weights
// ────────────────────────────────────────────────────────────────────────────

describe('stanceScore：正面错开候选带调用方面重', () => {
  const PC = { col: 11, row: 5 }

  function setup(): {
    w: World
    p: NonNullable<World['player']>
    e: NonNullable<ReturnType<typeof placeEnemy>>
  } {
    const w = makeWorld(81)
    const p = w.player!
    p.x = PC.col * CELL
    p.y = PC.row * CELL
    p.dir = 'up'
    p.bulletSpeed = 4
    const e = placeEnemy(w, 10, 10, 'basic', 'up')
    e.vx = 0
    e.vy = 0
    return { w, p, e }
  }

  it('stanceScore = face*faceScale − distWeight*dist（错位格与背击格同式）', () => {
    const { w, p, e } = setup()
    const sOffset = stanceScore(w, p, e, 11, 6, 'down', 1, tankCell(p), false, 8, 50)
    const sBack = stanceScore(w, p, e, 10, 13, 'up', 3, tankCell(p), false, 8, 50)
    expect(sOffset).toBe(1 * 8 - 50 * 1)
    expect(sBack).toBe(3 * 8 - 50 * 9)
  })

  it('pickStance：小 faceScale/大 distWeight 时选正面错开格；默认值会选背击格', () => {
    const { w, p, e } = setup()
    // 当前实现：调用方权重一路传到「正面错开」候选 ⇒ (11,6) 以 −42 胜背击 −426。
    const tuned = pickStance(w, p, e, false, false, null, false, 8, 0, 50)
    expect(tuned.cell).toEqual({ col: 11, row: 6 })
    expect(tuned.face).toBe(1)
    // 若漏传（退回默认 100/1）：背击格 (10,13) 会以 291 分胜出 —— 旧 bug 的行为。
    const legacyDefaults = pickStance(w, p, e, false, false, null, false, 100, 0, 1)
    expect(legacyDefaults.cell).toEqual({ col: 10, row: 13 })
    expect(legacyDefaults.face).toBe(3)
  })
})

describe('huntHoldCell：缺省关（当前已从选项中移除）', () => {
  it('DEFAULT_GOAL_CONTROLLER_OPTIONS 不含 huntHoldCell（原地守线候选不参与）', () => {
    const opts = DEFAULT_GOAL_CONTROLLER_OPTIONS as Record<string, unknown>
    expect('huntHoldCell' in opts).toBe(false)
    expect(opts.huntHoldCell).toBeUndefined()
    expect(emptyStanceState().stanceCell).toBeNull()
  })
})

// ────────────────────────────────────────────────────────────────────────────
// §2026-12-12-label-taxonomy-v210（tools/nn/export-goal-labels-v2.ts）
//
// 工具的 NAVIGATE/HUNT 合并逻辑内嵌在未导出的 `runGame` 里，常规模块级单测够不到；
// 这里按 CLI 契约跑合成回放（确定性 seed + 固定帧），读 labels.ndjson / manifest.json。
// ────────────────────────────────────────────────────────────────────────────

type LabelRow = {
  game: number
  tick: number
  player: { col: number; row: number } | null
  labels: Array<{
    type: number
    typeName: string
    targetCol: number
    targetRow: number
    meta: Record<string, number | string | boolean>
  }>
}

const idleFrame = (): InputFrame => ({
  direction: null,
  firing: false,
  guard: false,
  frenzy: false,
})
const moveFrame = (d: 'up' | 'down' | 'left' | 'right'): InputFrame => ({
  direction: d,
  firing: false,
  guard: false,
  frenzy: false,
})
const moveFireFrame = (d: 'up' | 'down' | 'left' | 'right'): InputFrame => ({
  direction: d,
  firing: true,
  guard: false,
  frenzy: false,
})
const fireFrame = (): InputFrame => ({ direction: null, firing: true, guard: false, frenzy: false })

/** 纯净直线跑道：空地形 + 基地，无生成队列；可选角落敌车（远离弹道/基地威胁）。 */
function syntheticLabelReplay(frames: InputFrame[], withEnemy: boolean): string {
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
    for (const c of [BASE_POS.col, BASE_POS.col + 1]) world.tileMap.grid[r][c] = 'base'
  }
  world.tileMap.rebuildBaseCache()
  if (withEnemy) {
    const enemy = world.createTank('basic', 0, 0, 'left')
    enemy.spawnTimer = 0
    enemy.hp = 1000
    enemy.maxHp = 1000
    world.tanks.push(enemy)
  } else {
    world.tanks = []
  }
  world.spawnQueue = []
  world.enemiesRemaining = 20
  world.baseHp = 120
  world.lives = 99
  const p = world.player!
  p.x = 2 * CELL
  p.y = 2 * CELL
  p.dir = 'right'
  p.alive = true
  p.spawnTimer = 0
  p.shieldTimer = 0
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
      maxTicks: frames.length,
    },
    initialSnapshot: cloneWorld(world),
    frames: packFrames(frames),
    totalTicks: frames.length,
    metadata: {
      stage: 0,
      stageName: STAGES[0].name,
      difficulty: 'hard',
      lives: 99,
      playerLevel: 0,
      score: 0,
      killCount: 0,
      enemiesTotal: 20,
      playTimeMs: frames.length * (1000 / 60),
    },
  })
}

/** 跑标签产出器 CLI，返回逐拍标签与 manifest；用后清理临时目录。 */
function runLabelExporter<T>(
  text: string,
  fn: (rows: LabelRow[], manifest: Record<string, unknown>) => T,
): T {
  const dir = mkdtempSync(join('tmp', 'rule-ai-labels-'))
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
    const rows = readFileSync(join(out, 'labels.ndjson'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LabelRow)
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
    return fn(rows, manifest)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function navLabels(rows: LabelRow[]): Array<LabelRow['labels'][number]> {
  return rows.flatMap((r) => r.labels.filter((l) => l.typeName === 'NAVIGATE'))
}

describe('label-taxonomy：NAVIGATE 段级口径（v2.10 起）', () => {
  it('manifest 记录当前常量：NAV_MIN_TICKS=20 / NAV_MAX_IDLE_FRAC=0.3 / HUNT_MERGE_GAP=70', () => {
    const frames = Array.from({ length: 25 }, () => moveFrame('right'))
    runLabelExporter(syntheticLabelReplay(frames, false), (_rows, manifest) => {
      expect(manifest.constants).toMatchObject({
        NAV_MIN_TICKS: 20,
        NAV_MAX_IDLE_FRAC: 0.3,
        HUNT_MERGE_GAP: 70,
      })
    })
  })

  it('连续位移 20 拍且未位移占比 0 ⇒ 整段 NAVIGATE（目标 = 窗口终点格，horizon=20）', () => {
    const frames = Array.from({ length: 25 }, () => moveFrame('right'))
    runLabelExporter(syntheticLabelReplay(frames, false), (rows) => {
      const nav = navLabels(rows)
      expect(nav.length).toBe(20) // 只有最早可行的 20 拍窗口；余下 5 拍不足一个窗口
      for (const l of nav) {
        expect(l.meta.horizon).toBe(20)
        expect(l.meta.idleFrac).toBe(0)
      }
      // 窗口终点 tick19：起点 (2,2) 右移 19px ⇒ 中心格 (4,3)。
      expect({ col: nav[0]!.targetCol, row: nav[0]!.targetRow }).toEqual({ col: 4, row: 3 })
    })
  })

  it('边界：19 拍位移 ⇒ 不够长，不给 NAVIGATE', () => {
    const frames = Array.from({ length: 19 }, () => moveFrame('right'))
    runLabelExporter(syntheticLabelReplay(frames, false), (rows) => {
      expect(navLabels(rows).length).toBe(0)
    })
  })

  it('边界：未位移占比恰好 0.3 ⇒ 不给；0.25 ⇒ 给（严格小于 0.3）', () => {
    const atThreshold = [
      ...Array.from({ length: 14 }, () => moveFrame('right')),
      ...Array.from({ length: 6 }, () => idleFrame()),
    ]
    runLabelExporter(syntheticLabelReplay(atThreshold, false), (rows) => {
      expect(navLabels(rows).length).toBe(0)
    })
    const belowThreshold = [
      ...Array.from({ length: 15 }, () => moveFrame('right')),
      ...Array.from({ length: 5 }, () => idleFrame()),
    ]
    runLabelExporter(syntheticLabelReplay(belowThreshold, false), (rows) => {
      const nav = navLabels(rows)
      expect(nav.length).toBe(20)
      for (const l of nav) {
        expect(l.meta.idleFrac).toBe(0.25)
        expect(l.meta.horizon).toBe(20)
      }
      // 末 5 拍停在原地：窗口终点 tick19 的中心格 (3,3)。
      expect({ col: nav[0]!.targetCol, row: nav[0]!.targetRow }).toEqual({ col: 3, row: 3 })
    })
  })
})

describe('label-taxonomy：HUNT 跨段合并（v2.10 起）', () => {
  /**
   * A 段：0..104 右移、100..104 移动开火 ⇒ HUNT 覆盖 pre(26..99)+hold(→174)。
   * 间隔：105..214 无开火（满足「整段没开过火」；180..199 的左移不破坏该条件）。
   * B 段：215..219 静止开火（所在静止段 200..239 长 40 < SHOOT 的 60）⇒ HUNT 215..289。
   * 间隔 175..214 共 40 拍 ≤ HUNT_MERGE_GAP=70 ⇒ 应补成 merged:true,gap:40。
   */
  function twoHuntRuns(): InputFrame[] {
    const frames: InputFrame[] = []
    for (let i = 0; i < 100; i++) frames.push(moveFrame('right'))
    for (let i = 0; i < 5; i++) frames.push(moveFireFrame('right'))
    for (let i = 0; i < 75; i++) frames.push(idleFrame())
    for (let i = 0; i < 20; i++) frames.push(moveFrame('left'))
    for (let i = 0; i < 15; i++) frames.push(idleFrame())
    for (let i = 0; i < 5; i++) frames.push(fireFrame())
    for (let i = 0; i < 20; i++) frames.push(idleFrame())
    for (let i = 0; i < 20; i++) frames.push(moveFrame('right'))
    for (let i = 0; i < 120; i++) frames.push(idleFrame())
    return frames
  }

  function mergedLabels(rows: LabelRow[]): Array<LabelRow['labels'][number]> {
    return rows.flatMap((r) => r.labels.filter((l) => l.meta.merged === true))
  }

  it('无活敌 ⇒ 合并拍 fallback 到后一段目标格（live:0）', () => {
    runLabelExporter(syntheticLabelReplay(twoHuntRuns(), false), (rows) => {
      const merged = mergedLabels(rows)
      expect(merged.length).toBe(40) // gap = 215 - 174 - 1 = 40
      for (const l of merged) {
        expect(l.typeName).toBe('HUNT')
        expect(l.meta.gap).toBe(40)
        expect(l.meta.live).toBe(0)
      }
      // fallback 目标固定 = 后一段的目标格。
      const targets = new Set(merged.map((l) => `${l.targetCol},${l.targetRow}`))
      expect(targets.size).toBe(1)
    })
  })

  it('有活敌 ⇒ 合并拍取该拍实时最近活敌（live:1，目标随敌车移动）', () => {
    runLabelExporter(syntheticLabelReplay(twoHuntRuns(), true), (rows) => {
      const merged = mergedLabels(rows)
      expect(merged.length).toBe(40)
      for (const l of merged) {
        expect(l.meta.gap).toBe(40)
        expect(l.meta.live).toBe(1)
        expect(l.meta.matchKey).toBeGreaterThan(0)
      }
      // 敌车在动 ⇒ 合并目标（matchKey 里的中心格）不应全程固定。
      const keys = new Set(merged.map((l) => l.meta.matchKey))
      expect(keys.size).toBeGreaterThan(1)
    })
  })
})
