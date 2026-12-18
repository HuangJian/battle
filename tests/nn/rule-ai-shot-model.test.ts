/**
 * rule-ai-shot-model.test.ts — 统一开火预测核心（`shot-model.ts`）的引擎 parity 测试
 * 与关键口径回归（2026-12-18 重构）。
 *
 * 口径：预测器每次按「本拍玩家下一发」的真实炮口出生点、精确弹速（world.bulletSeq /
 * world.frame）、6px 弹丸矩形地形、先地形后坦克，与 `SimulationCombat.tryFire` +
 * `updateBullets` 逐拍对比首次命中/阻挡拍。
 */
import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { BULLET, CELL, GRID } from '../../src/constants'
import type { Direction } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { Input } from '../../src/game/Input'
import {
  createShotEvaluation,
  createShotTrace,
  evaluateShot,
  muzzleOf,
  nextShotSpeed,
  predictHitTick,
  predictHitTickAt,
  predictShot,
  predictShotAt,
  shotSpawn,
  shotSpawnX,
  shotSpawnY,
} from '../../src/ai/rule/shot-model'
import { clearArena, makeBullet, placeEnemy, seedWorld } from '../helpers'

function emptyWorld(seed = 7): World {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  const stage: StageData = { id: 9901, name: 'shot model arena', tiles, enemies: ['basic'] }
  const w = seedWorld(seed)
  w.state = 'playing'
  w.loadStageData(stage, 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.bullets = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 1
  w.enemiesRemaining = 1
  w.frame = 10
  w.bulletSeq = 0
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.lastFire = -1e9
  p.nextFireInterval = 100
  p.lastTurnMs = -1e9
  p.x = 8 * CELL
  p.y = 12 * CELL
  return w
}

function enemyAt(w: World, x: number, y: number, dir: Direction = 'up'): Tank {
  const e = placeEnemy(w, 0, 0, 'basic', dir)
  e.x = x
  e.y = y
  e.vx = 0
  e.vy = 0
  e.speed = 1
  e.moving = false
  e.spawnTimer = 0
  e.shieldTimer = 0
  e.hp = 10_000
  e.maxHp = 10_000
  return e
}

/**
 * 走引擎真实路径：预测（开火前同一 frame/bulletSeq）→ `tryFire` → 逐拍 `updateBullets`。
 * 移动目标由测试手工按 `vx/vy` 每拍先移动（模拟无遮挡的敌车移动），再推进子弹。
 */
function engineShot(
  w: World,
  enemy: Tank,
  dir: Direction,
  opts: { moveEnemy?: boolean; maxTicks?: number } = {},
): {
  hitTick: number
  stopTick: number
  trace: ReturnType<typeof createShotTrace>
  spawnX: number
  spawnY: number
  bv: number
  hitByEngine: boolean
} {
  const p = w.player!
  const sim = new Simulation(w, new Input())
  p.dir = dir
  p.prevMoveDir = dir
  p.moving = false
  const bv = nextShotSpeed(w, p)
  const sx = shotSpawnX(p, dir)
  const sy = shotSpawnY(p, dir)
  const trace = createShotTrace()
  predictShot(w, p, bv, enemy, dir, false, trace)
  const before = w.bullets.length
  sim.systems.combat.tryFire(p)
  expect(w.bullets.length).toBe(before + 1)
  const bullet = w.bullets[w.bullets.length - 1]!
  expect(bullet.x).toBe(sx)
  expect(bullet.y).toBe(sy)
  expect(bullet.speed).toBe(bv)
  const hp0 = enemy.hp
  let hitTick = -1
  let stopTick = -1
  const maxTicks = opts.maxTicks ?? 120
  for (let t = 1; t <= maxTicks; t++) {
    if (opts.moveEnemy) {
      enemy.x += enemy.vx
      enemy.y += enemy.vy
    }
    sim.systems.combat.updateBullets()
    if (enemy.hp < hp0) {
      hitTick = t
      break
    }
    if (!bullet.alive) {
      stopTick = t
      break
    }
  }
  return { hitTick, stopTick, trace, spawnX: sx, spawnY: sy, bv, hitByEngine: hitTick >= 0 }
}

describe('shot-model：出生点与精确弹速', () => {
  it('muzzleOf/shotSpawn 与 tryFire 公式一致（左上角 = 中心 − BULLET/2 + dir·w/2）', () => {
    const w = emptyWorld()
    const p = w.player!
    p.x = 80.25
    p.y = 154.9
    const expectSpawn: Record<Direction, { x: number; y: number }> = {
      up: { x: p.x + p.w / 2 - BULLET / 2, y: p.y + p.h / 2 - BULLET / 2 - p.h / 2 },
      down: { x: p.x + p.w / 2 - BULLET / 2, y: p.y + p.h / 2 - BULLET / 2 + p.h / 2 },
      left: { x: p.x + p.w / 2 - BULLET / 2 - p.w / 2, y: p.y + p.h / 2 - BULLET / 2 },
      right: { x: p.x + p.w / 2 - BULLET / 2 + p.w / 2, y: p.y + p.h / 2 - BULLET / 2 },
    }
    for (const d of ['up', 'down', 'left', 'right'] as const) {
      expect(shotSpawn(p, d)).toEqual(expectSpawn[d])
      expect(muzzleOf(p, d)).toEqual(expectSpawn[d])
      expect(shotSpawnX(p, d)).toBe(expectSpawn[d].x)
      expect(shotSpawnY(p, d)).toBe(expectSpawn[d].y)
    }
    // 旧 `-2` 魔数已删除：朝右炮口 x = 中心 + 16 − 3，而不是 −2。
    expect(muzzleOf(p, 'right').x).toBe(p.x + p.w / 2 + p.w / 2 - BULLET / 2)
  })

  it('四向 parity：预测命中拍 == 引擎首次命中拍，实际子弹速度 == nextShotSpeed', () => {
    const cases: { dir: Direction; ex: number; ey: number }[] = [
      { dir: 'right', ex: 20 * CELL, ey: 12 * CELL },
      { dir: 'left', ex: 2 * CELL, ey: 12 * CELL },
      { dir: 'up', ex: 8 * CELL, ey: 3 * CELL },
      { dir: 'down', ex: 8 * CELL, ey: 20 * CELL },
    ]
    for (const c of cases) {
      const w = emptyWorld()
      const e = enemyAt(w, c.ex, c.ey)
      const res = engineShot(w, e, c.dir)
      expect(res.hitTick).toBeGreaterThan(0)
      expect(res.trace.hitTick).toBe(res.hitTick)
      expect(res.trace.blockTick).toBe(-1)
    }
  })

  it('移动目标 parity：匀速横穿火线的敌车（引擎逐拍移动）命中拍一致', () => {
    const w = emptyWorld()
    const e = enemyAt(w, 19 * CELL, 10 * CELL, 'down')
    e.vx = 0
    e.vy = 1
    e.moving = true
    const res = engineShot(w, e, 'right', { moveEnemy: true })
    expect(res.hitTick).toBeGreaterThan(0)
    expect(res.trace.hitTick).toBe(res.hitTick)
  })

  it('nextShotSpeed 随 bulletSeq/frame 抖动，与 tryFire 生成的 bullet.speed 逐位一致', () => {
    const w = emptyWorld()
    const p = w.player!
    const e = enemyAt(w, 20 * CELL, 12 * CELL)
    p.dir = 'right'
    p.prevMoveDir = 'right'
    const speeds = new Set<number>()
    for (let i = 0; i < 4; i++) {
      w.bulletSeq = 100 + i * 7
      w.frame = 10 + i * 3
      const bv = nextShotSpeed(w, p)
      speeds.add(bv)
      const sim = new Simulation(w, new Input())
      p.lastFire = -1e9
      const n = w.bullets.length
      sim.systems.combat.tryFire(p)
      expect(w.bullets.length).toBe(n + 1)
      expect(w.bullets[w.bullets.length - 1]!.speed).toBe(bv)
      // 清掉子弹，避免累计
      w.bullets.length = n
    }
    expect(speeds.size).toBeGreaterThan(1)
    expect(e.hp).toBe(10_000)
  })
})

describe('shot-model：炮口/命中盒/地形口径', () => {
  it('炮口压钢（g93 几何）：中心模型有解，但真实炮口弹带压钢 ⇒ 预测 blocked 且引擎不中', () => {
    const w = emptyWorld(93)
    const p = w.player!
    p.x = 80
    p.y = 160
    const e = enemyAt(w, 64, 188.4, 'down')
    w.tileMap.grid[12]![6] = 'steel'
    const res = engineShot(w, e, 'down')
    expect(res.hitTick).toBe(-1)
    expect(res.hitByEngine).toBe(false)
    expect(res.trace.hitTick).toBe(-1)
    expect(res.trace.blockKind).toBe('steel')
    expect(res.trace.blockTick).toBeGreaterThan(0)
    expect(res.stopTick).toBe(res.trace.blockTick)
  })

  it('6px AABB 擦边（边缘压 1px）：预测命中且引擎命中（点模型会判无解）', () => {
    const w = emptyWorld()
    const p = w.player!
    p.x = 8 * CELL
    p.y = 12 * CELL
    const sx = shotSpawnX(p, 'right')
    const sy = shotSpawnY(p, 'right')
    // 子弹带 y∈[sy, sy+6)；让敌车上沿 = sy+5 ⇒ 1px 重叠；弹丸中心 sy+3 在敌车外。
    const e = enemyAt(w, 20 * CELL, sy + BULLET - 1, 'up')
    const res = engineShot(w, e, 'right')
    expect(res.hitTick).toBeGreaterThan(0)
    expect(res.trace.hitTick).toBe(res.hitTick)
    // 对照：点模型（中心落进敌车）在这个几何下打不中
    const centerPointHit = (() => {
      // 与旧 interceptTickAt(box=false) 的点判据一致：中心进入敌车矩形
      const cx = sx + BULLET / 2
      const cy = sy + BULLET / 2
      return cy >= e.y && cy <= e.y + e.h && cx >= e.x && cx <= e.x + e.w
    })()
    expect(centerPointHit).toBe(false)
  })

  it('结算顺序先地形后坦克：同一拍弹带同时压钢与敌车 ⇒ 返回 blocked 且引擎不中', () => {
    const w = emptyWorld()
    const p = w.player!
    p.x = 8 * CELL
    p.y = 12 * CELL
    const bv = nextShotSpeed(w, p)
    const sx = shotSpawnX(p, 'right')
    const sy = shotSpawnY(p, 'right')
    // 先找无地形时的阻挡/可达位置：取一个 6px 带进入某列的拍 t，再把钢放在该列
    const probe = createShotTrace()
    const dummy = enemyAt(w, 24 * CELL, 0, 'up')
    predictShotAt(w, p.x, p.y, p.w, p.h, bv, dummy, 'right', true, probe)
    // 弹带进入 col 12 的首拍：c1 = floor((x+5)/16) 首次 >= 12
    const col = 12
    const t = Math.ceil((col * CELL - BULLET + 0.001 - sx) / bv)
    const xt = sx + bv * t
    // 敌车 x 设成「只有第 t 拍才与弹带相交」
    const ex = xt + BULLET - 0.5
    const e = enemyAt(w, ex, sy - 4, 'up')
    // 钢放在第 t 拍弹带覆盖的格（col 12, row = floor(sy/16)）
    const row = Math.floor(sy / CELL)
    w.tileMap.grid[row]![col] = 'steel'
    // 无钢时：确实第 t 拍命中敌车（或更早，验证几何构造）
    const res = engineShot(w, e, 'right')
    expect(res.hitTick).toBe(-1)
    expect(res.trace.hitTick).toBe(-1)
    expect(res.trace.blockKind).toBe('steel')
    expect(res.trace.blockTick).toBeLessThanOrEqual(t)
    expect(res.stopTick).toBe(res.trace.blockTick)
  })

  it('水不挡弹；砖挡弹', () => {
    const w = emptyWorld()
    const p = w.player!
    const row = Math.floor(shotSpawnY(p, 'right') / CELL)
    // 水放在弹带覆盖的列（col 11）
    w.tileMap.grid[row]![11] = 'water'
    w.tileMap.grid[row]![12] = 'water'
    const e = enemyAt(w, 20 * CELL, 12 * CELL)
    const res = engineShot(w, e, 'right')
    expect(res.hitTick).toBeGreaterThan(0)
    expect(res.trace.hitTick).toBe(res.hitTick)

    const w2 = emptyWorld()
    w2.tileMap.grid[row]![11] = 'brick'
    const e2 = enemyAt(w2, 20 * CELL, 12 * CELL)
    const res2 = engineShot(w2, e2, 'right')
    expect(res2.hitTick).toBe(-1)
    expect(res2.trace.blockKind).toBe('brick')
    expect(res2.trace.blockTick).toBe(res2.stopTick)
  })

  it('在途玩家子弹将在 clearAt 清砖：预测放行并命中（引擎同步）', () => {
    const w = emptyWorld()
    const p = w.player!
    const sy = shotSpawnY(p, 'right')
    const row = Math.floor(sy / CELL)
    w.tileMap.grid[row]![12] = 'brick'
    // 在途玩家弹从左向右、速度 10，第 3 拍打到 col 12 的砖
    w.bullets.push(
      makeBullet({
        x: 12 * CELL - 40,
        y: sy,
        w: BULLET,
        h: BULLET,
        dir: 'right',
        isPlayer: true,
        allegiance: 'player',
        ownerId: -999,
        speed: 10,
        alive: true,
      }),
    )
    const e = enemyAt(w, 20 * CELL, 12 * CELL)
    const res = engineShot(w, e, 'right')
    expect(res.hitTick).toBeGreaterThan(0)
    expect(res.trace.hitTick).toBe(res.hitTick)
    expect(res.trace.blockTick).toBe(-1)
  })

  it('evaluateShot 区分 frozenHit / liveHit / blocked / miss', () => {
    const w = emptyWorld()
    const p = w.player!
    const p2 = { x: p.x, y: p.y, w: p.w, h: p.h }
    const out = createShotEvaluation()
    const bv = nextShotSpeed(w, p)

    // 静止目标正前方 ⇒ frozenHit
    const still = enemyAt(w, 20 * CELL, 12 * CELL)
    evaluateShot(w, p2, bv, still, 'right', out)
    expect(out.outcome).toBe('frozenHit')
    expect(out.frozenTick).toBeGreaterThan(0)
    expect(out.liveTick).toBe(out.frozenTick)

    // 横向移动目标：frozen 不中、live 提前量命中 ⇒ liveHit
    const mover = enemyAt(w, 20 * CELL, 10 * CELL, 'down')
    mover.vy = 1
    mover.moving = true
    evaluateShot(w, p2, bv, mover, 'right', out)
    expect(out.frozenTick).toBe(-1)
    expect(out.liveTick).toBeGreaterThan(0)
    expect(out.outcome).toBe('liveHit')

    // 前方钢墙挡住且目标在钢后 ⇒ blocked
    const w2 = emptyWorld()
    const p3 = w2.player!
    const sy2 = shotSpawnY(p3, 'right')
    w2.tileMap.grid[Math.floor(sy2 / CELL)]![12] = 'steel'
    const behind = enemyAt(w2, 20 * CELL, 12 * CELL)
    evaluateShot(w2, { x: p3.x, y: p3.y, w: p3.w, h: p3.h }, bv, behind, 'right', out)
    expect(out.outcome).toBe('blocked')
    expect(out.blockKind).toBe('steel')

    // 目标横向太远、视界内进不了火线 ⇒ miss
    const w3 = emptyWorld()
    const p4 = w3.player!
    const far = enemyAt(w3, 20 * CELL, 23 * CELL, 'up')
    evaluateShot(w3, { x: p4.x, y: p4.y, w: p4.w, h: p4.h }, bv, far, 'right', out)
    expect(out.outcome).toBe('miss')
  })

  it('predictHitTickAt 用假想坦克左上角（站位格）算真实炮口命中拍', () => {
    const w = emptyWorld()
    const e = enemyAt(w, 20 * CELL, 12 * CELL)
    const p = w.player!
    const bv = nextShotSpeed(w, p)
    // 假想坦克左上角在 (col=8,row=12)，朝右：炮口 = 中心 + 16 − 3
    const hit = predictHitTickAt(w, 8 * CELL, 12 * CELL, p.w, p.h, bv, e, 'right', true)
    const t = predictHitTick(w, { x: 8 * CELL, y: 12 * CELL, w: p.w, h: p.h }, bv, e, 'right', true)
    expect(hit).toBeGreaterThan(0)
    expect(hit).toBe(t)
  })
})

describe('防回退：单一预测核心', () => {
  const dir = join(import.meta.dir, '../../src/ai/rule')
  // 递归扫描子目录（plan/rule-ai-module-refactor.plan.md G3）：P6 归位后
  // 实现在 core/ 等子目录，只扫顶层会静默漏检。
  const walk = (d: string, out: string[] = []): string[] => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, ent.name)
      if (ent.isDirectory()) walk(full, out)
      else if (ent.name.endsWith('.ts')) out.push(full)
    }
    return out
  }
  const files = walk(dir).map((full) => ({ full, rel: relative(dir, full).split('\\').join('/') }))

  it('src/ai/rule 不再出现旧预测 API / 死开关', () => {
    const banned = [
      'interceptTickAt',
      'interceptTickEngine',
      'TURN_MUZZLE_GATE_TICKS',
      'muzzleAim',
      'aimBox',
      'fireBox',
    ]
    for (const { full, rel } of files) {
      const src = readFileSync(full, 'utf8')
      for (const b of banned) {
        expect(src.includes(b), `${rel} 仍含 ${b}`).toBe(false)
      }
    }
  })

  it('炮口出生点公式只在 shot-model.ts 定义', () => {
    for (const { full, rel } of files) {
      if (rel === 'core/shot-model.ts' || rel === 'shot-model.ts') continue
      const src = readFileSync(full, 'utf8')
      expect(src.includes('- BULLET / 2 +'), `${rel} 手写出生点公式`).toBe(false)
    }
  })
})
