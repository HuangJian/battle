/**
 * hard-s28-base-l1-t89-seed43895721.replay（stage 27 Thicket / 满池 id=62）两问题回归：
 *
 * ① t1799：玩家 `(142.91,368)` 与钢环墙（col11 起点 x=176）横向相平，北侧在飞弹 B274
 *    （x=173，弹带 [173,179] 宽 6px）左缘伸进 col10 仅 3px。引擎地形判定用 `w-1=5`（底缘未达 y=368 时
 *    不算压钢），而坦克 AABB 用完整高度 `y+6`，导致子弹底缘 368.97 先擦到玩家顶边 368；
 *    `evadeDir` 的 `axisBlocked` 只查弹心单点 `(176,·)`（落在钢格 col11 内）误判“会被钢墙挡住”而返回 null，
 *    玩家站定挨打（t1825 掉 100hp）。实测向东侧左移或南下一行 `(144,384)` 均能零伤避开。
 *
 * ② t2653–2699：玩家贴 `#412`（fast）弹带右缘（车体 x=112..144 与弹带 [109,115] 重叠 3px）在冰面上
 *    以 vy≈-1.07 北上。t2655 `baseMove.dir=null` 使规则 4 `duelAlignDir` 误判站定并左对齐转向，
 *    随后冰面 `forceMove('up')` 覆盖对齐；敌车开火后热炮口袋因 `hot=0` 关闭，在飞弹距离 ~225px
 *    又超出 `evadeDir` 的 192px 上限，玩家顶线滑行至 t2699 被擦中。实测持续向东（right）逃入口袋可零伤避开。
 *
 * 手工固定夹具（不读本地录像文件），只 import 基线已有导出符号，保证未改源码上可复现红。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { TerrainType } from '../../src/types'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, makeBullet, placeEnemy, seedWorld } from '../helpers'
import { GOAL_HUNT } from '../../src/ai/rule'
import { pixelMoveBlocked } from '../../src/ai/rule/core/grid'
import { turnWillCommit } from '../../src/utils/turn-gate'
import { evadeDir } from '../../src/ai/rule/predict/threat'
import { evadeProposal } from '../../src/ai/rule/survival/evade'
import {
  emptySurvivalState,
  type BaseMove,
  type MoveProposal,
  type SurvivalContext,
} from '../../src/ai/rule/survival/proposal'

const TILE_CHAR: Record<string, TerrainType> = {
  '.': 'empty',
  b: 'brick',
  s: 'steel',
  w: 'water',
  f: 'forest',
  i: 'ice',
  E: 'base',
}

const T1795_TILES: readonly string[] = [
  '.....................ss...',
  '.....................ss...',
  '....................ss....',
  '............ss......ss....',
  '............ff.....bb.....',
  '............ff.....bb.....',
  '..........ffffff...bb.....',
  '........ssffffffssbbb.....',
  '........ffffiiffffbbb.....',
  '........ffffiiffff........',
  '......ffffiiiiiiffff......',
  '....ssffffiiiiiiffff......',
  '....ffffiiiiiiiiiiffff....',
  '....ffffiiiiiiiiiiffffbb..',
  '..ffffiiiiiiiiiiiiiiffff..',
  'ssffffiiiiiiiiiiiiiiffffss',
  'ffffiiiiiiiiiiiiiiiiiiffff',
  'ffffiiiiiiiiiiiiiiiiiiffff',
  '..ffiiiiiiiiiiiiiiiiiiff..',
  '..ffiiiiiiiiiiiiiiiiiiff..',
  '..ffiiiiiiiiiiiiiiiiiiff..',
  '..ffiiiiiiiiiiiiiiiiiiff..',
  '..ffiiiiii......iiiiiiff..',
  '..ffiiiiii.ssss.iiiiiiff..',
  '..ffiiii...sEEs...iiiiff..',
  '..ffiiii...sEEs...iiiiff..',
]

const T2655_TILES: readonly string[] = [
  '.....................ss...',
  '.....................ss...',
  '....................ss....',
  '............ss......ss....',
  '............ff.....bb.....',
  '............ff............',
  '..........ffffff..........',
  '........ssffffffssbbb.....',
  '........ffffiiffffbbb.....',
  '........ffffiiffff........',
  '......ffffiiiiiiffff......',
  '....ssffffiiiiiiffff......',
  '....ffffiiiiiiiiiiffff....',
  '....ffffiiiiiiiiiiffff....',
  '..ffffiiiiiiiiiiiiiiffff..',
  'ssffffiiiiiiiiiiiiiiffffss',
  'ffffiiiiiiiiiiiiiiiiiiffff',
  'ffffiiiiiiiiiiiiiiiiiiffff',
  '..ffiiiiiiiiiiiiiiiiiiff..',
  '..ffiiiiiiiiiiiiiiiiiiff..',
  '..ffiiiiiiiiiiiiiiiiiiff..',
  '..ffiiiiiiiiiiiiiiiiiiff..',
  '..ffiiiiii......iiiiiiff..',
  '..ffiiiiii.bbbb.iiiiiiff..',
  '..ffiiii...bEEb...iiiiff..',
  '..ffiiii...bEEb...iiiiff..',
]

function buildArena(rows: readonly string[], frame: number, seed: number): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.difficultyKey = 'hard'
  w.loadStageData(
    {
      id: 1,
      name: 's28-t89 arena',
      tiles: rows.map((r) => r.replace(/[sif]/g, '.')),
      enemies: ['basic'],
    },
    0,
  )
  clearArena(w)
  for (let r = 0; r < GRID; r++) {
    for (let c = 0; c < GRID; c++) w.tileMap.grid[r]![c] = TILE_CHAR[rows[r]![c]!]!
  }
  w.tileMap.rebuildBaseCache()
  w.spawnQueue = []
  w.tanks = []
  w.bullets = []
  w.powerUps = []
  w.enemiesTotal = 20
  w.enemiesRemaining = 17
  w.baseHp = 120
  w.baseMaxHp = 120
  w.frame = frame
  return w
}

function makeConfig(): SurvivalContext['config'] {
  return {
    baseIntercept: false,
    baseSeal: false,
    baseSealCells: 6,
    baseSealRing: 0,
    baseSealNear: 0,
    baseSealMaxRun: 0,
    huntEvade: true,
    huntEvadeClearance: 32,
    huntEvadeMinTicks: 8,
    huntEvadeMuzzle: true,
    huntEvadeMuzzleReady: 6,
    huntEvadeMuzzleCd: 45,
    huntEvadeMuzzleMode: 'any',
    huntEvadeMuzzleMinDist: 0,
    huntEvadeMuzzleCells: 8,
    huntEvadeMuzzleHold: 4,
    huntIceCommit: true,
    dodge: false,
    baseFlatFace: 0,
  } as SurvivalContext['config']
}

function makeCtx(over: Partial<SurvivalContext> = {}): SurvivalContext {
  return {
    firing: false,
    opfireFired: false,
    turnFireDir: null,
    carveCell: null,
    goalCell: { col: 6, row: 8 },
    stanceCell: { col: 6, row: 8 },
    goalType: GOAL_HUNT,
    goalTargetKind: 2,
    standingAtGoal: false,
    baseFallbackActive: false,
    fenceActive: false,
    defendPeriod: false,
    landingDuel: false,
    config: makeConfig(),
    state: emptySurvivalState(),
    ...over,
  }
}

function runEvade(world: World, baseMove: BaseMove, ctx: SurvivalContext): MoveProposal {
  const out: MoveProposal = {
    source: 'evade',
    triggered: false,
    dir: null,
    priority: 20,
    gate: 'force',
    holdTicks: 13,
    replan: false,
    cancelFire: false,
  }
  evadeProposal(out, world, world.player!, baseMove, ctx)
  return out
}

function makeP1CornerScene() {
  const w = buildArena(T1795_TILES, 1795, 43895721)
  const p = w.player!
  Object.assign(p, {
    x: 142.91397048310841,
    y: 368,
    dir: 'left',
    prevMoveDir: 'left',
    vx: 0,
    vy: 0,
    moving: false,
    speed: 1.0860295168915763,
    hp: 163,
    maxHp: 263,
    lastTurnMs: 29900,
    lastFire: 29900,
    nextFireInterval: 786.157,
    bulletSpeed: 4.2,
    damage: 105,
    spawnTimer: 0,
    shieldTimer: 0,
  })
  const shooter = placeEnemy(w, 10, 4, 'basic', 'down')
  shooter.x = 160
  shooter.y = 67.87
  shooter.spawnTimer = 0
  w.bullets.push(
    makeBullet({
      id: 274,
      x: 173,
      y: 236.905,
      dir: 'down',
      speed: 4.066753,
      power: 1,
      damage: 100,
      ownerId: shooter.id,
      ownerKind: 'basic',
    }),
  )
  return { w, p, shooter }
}

describe('s28-t89 ①：贴钢环墙顶角的 3px 侧悬弹带不可被弹心点判为“撞钢安全”', () => {
  it('原地确会被该弹击中（引擎对账非 vacuous），而 evadeDir/evadeProposal 给出安全闪避', () => {
    const { w, p } = makeP1CornerScene()
    // 引擎独立对账：若玩家原地不动，该弹在撞上钢格前先擦中车体顶边，扣 100hp 且钢格还在。
    const idleInput = {
      getMoveDirection: () => null,
      isFiring: () => false,
      isHolding: () => false,
      isFireBeforeTurn: () => false,
      usesHoldFire3: () => false,
      wasItemPressed: () => false,
      endFrame: () => {},
      reset: () => {},
    }
    const idle = new Simulation(w, idleInput)
    for (let i = 0; i < 40; i++) idle.tick()
    expect(p.hp).toBe(63)
    expect(w.tileMap.grid[23]![11]).toBe('steel')

    const fresh = makeP1CornerScene()
    const dir = evadeDir(fresh.w, fresh.p, {
      clearancePx: 32,
      minTicks: 8,
      canStep: (d) =>
        !pixelMoveBlocked(fresh.w, fresh.p, d, 2) && turnWillCommit(fresh.w, fresh.p, d),
      noInward: true,
    })
    expect(dir === 'left' || dir === 'down').toBe(true)

    const ctx = makeCtx({ standingAtGoal: true, defendPeriod: true, goalCell: { col: 9, row: 23 } })
    const out = runEvade(fresh.w, { dir: null, moveSrc: 'drive' }, ctx)
    expect(out.triggered).toBe(true)
    expect(out.dir === 'left' || out.dir === 'down').toBe(true)
  })

  it('正例对照：弹带完全落在钢列内、下一行（y=384）在钢墙后方时，evadeDir 不触发闪避', () => {
    const { w, p } = makeP1CornerScene()
    // 弹移到钢列内 x=178（[178,184] ⊂ col11 [176,192]），玩家放在钢顶下一行 y=384：子弹先撞钢停止。
    w.bullets[0]!.x = 178
    p.x = 144
    p.y = 384
    const dir = evadeDir(w, p, { clearancePx: 32, minTicks: 8, canStep: () => true })
    expect(dir).toBeNull()
  })
})

describe('s28-t89 ②：冰面 HUNT 贴 3px 弹带且热炮将发时，东口袋逃生优先于左对齐', () => {
  function makeP2IceLaneScene() {
    const w = buildArena(T2655_TILES, 2655, 43895721)
    const p = w.player!
    Object.assign(p, {
      x: 112,
      y: 303.6367877244337,
      dir: 'up',
      prevMoveDir: 'up',
      vx: 0,
      vy: -1.0690360441212032,
      moving: true,
      speed: 1.0690360669477377,
      hp: 263,
      maxHp: 263,
      lastTurnMs: 41900,
      lastFire: 40066.66666666667,
      nextFireInterval: 821.015,
      bulletSpeed: 4.2,
      damage: 105,
      spawnTimer: 0,
      shieldTimer: 0,
    })
    const e = placeEnemy(w, 6, 3, 'fast', 'down')
    Object.assign(e, {
      x: 96,
      y: 49.2,
      dir: 'down',
      vx: 0,
      vy: 1.2,
      speed: 1.2,
      hp: 150,
      maxHp: 150,
      damage: 72,
      bulletSpeed: 4.2,
      nextFireInterval: 825,
      lastFire: 0, // 冷却已就绪（热炮口）
      spawnTimer: 0,
    })
    return { w, p, e }
  }

  it('精确 t2655 仲裁现场：不向左对齐拧冷却，选择东侧 0 覆盖口袋并锁存到脱离', () => {
    const { w } = makeP2IceLaneScene()
    const ctx = makeCtx({
      firing: true,
      standingAtGoal: false,
      defendPeriod: false,
      goalCell: { col: 6, row: 8 },
      stanceCell: { col: 6, row: 8 },
    })
    const out = runEvade(w, { dir: null, moveSrc: 'drive' }, ctx)
    expect(out.triggered).toBe(true)
    expect(out.dir).toBe('right')
    expect(ctx.state.muzzleEvadeDir).toBe('right')
    expect(out.clearHeld).toBe(true)
    expect(ctx.state.muzzleSafeUntil).toBeGreaterThan(w.frame)
  })

  it('正例对照①：同一几何但玩家不在冰面（普通地面）时，保留原规则 4 左对齐契约', () => {
    const { w } = makeP2IceLaneScene()
    // 玩家中心格（floor((112+16)/16)=8, floor((303.64+16)/16)=19）改为普通地面
    expect(w.tileMap.grid[19]![8]).toBe('ice')
    w.tileMap.set(8, 19, 'empty')
    expect(w.isTankOnIce(w.player!)).toBe(false)
    const ctx = makeCtx({ firing: true, standingAtGoal: false })
    const out = runEvade(w, { dir: null, moveSrc: 'drive' }, ctx)
    expect(out.triggered).toBe(true)
    expect(out.dir).toBe('left')
  })

  it('精确 t2661 敌弹已出膛（hot=0、弹距 >12 格超出 evadeDir 但 <60 拍命中）：仍横向逃入口袋', () => {
    const { w, p, e } = makeP2IceLaneScene()
    w.frame = 2661
    Object.assign(p, {
      x: 112,
      y: 297.5095099552197,
      dir: 'left',
      prevMoveDir: 'left',
      vx: 0,
      vy: -0.7465477404783598,
      moving: true,
      lastTurnMs: 44250,
    })
    e.x = 96
    e.y = 58.8
    e.lastFire = 44266.66666666667
    e.nextFireInterval = 793.03
    w.bullets.push(
      makeBullet({
        x: 109,
        y: 105.2963940554299,
        dir: 'down',
        speed: 4.1160656759049745,
        power: 1,
        damage: 72,
        ownerId: e.id,
        ownerKind: 'fast',
      }),
    )
    const ctx = makeCtx({ firing: false, standingAtGoal: false, defendPeriod: false })
    const out = runEvade(w, { dir: 'up', moveSrc: 'force' }, ctx)
    expect(out.triggered).toBe(true)
    expect(out.dir === 'left' || out.dir === 'right').toBe(true)
    expect(ctx.state.muzzleEvadeDir).toBe(out.dir)

    // 正例对照：同一站位但没有这枚在飞弹、敌车又处于长冷却（非热炮口）⇒ 不触发横向口袋。
    const clean = makeP2IceLaneScene()
    clean.w.frame = 2661
    clean.e.lastFire = 44266.66666666667
    clean.e.nextFireInterval = 793.03
    const ctx2 = makeCtx({ firing: false, standingAtGoal: false, defendPeriod: false })
    const out2 = runEvade(clean.w, { dir: 'up', moveSrc: 'force' }, ctx2)
    expect(out2.triggered).toBe(false)
  })

  it('正例对照②：玩家车体已离开该弹带（x=128 零覆盖）时，不触发本窄门横向口袋强制', () => {
    const { w } = makeP2IceLaneScene()
    w.player!.x = 128
    w.player!.vx = 0
    w.player!.vy = 0
    w.player!.moving = false
    const ctx = makeCtx({ firing: true, standingAtGoal: true })
    const out = runEvade(w, { dir: null, moveSrc: 'drive' }, ctx)
    expect(ctx.state.muzzleEvadeDir).toBeNull()
    expect(out.dir === 'right' && out.triggered).toBe(false)
  })
})
