/**
 * hard-s28-base-l3-t19-seed43895720.replay（stage 27 Thicket / seed 43895720 / 满池 id=27）回归：
 *
 *   问题1（t589–698 发呆）：无 defend 目标时，位置型 GOAL_SHOOT 不被 `southStrikeThreat` 中止
 *     （`southDirectThreat` 在满血基地受 `southReturnUrgent` 距离比限制而漏门），且 `normalizeGoals`
 *     「有 SHOOT 删 HUNT」把 HUNT 候选删光 ⇒ 玩家在 `(6,10)` 站定 118 拍放任 `#13` 南下。
 *     用户口径 2026-12-27：**有 southStrikeThreat 时，立即中止 SHOOT**（无 defend 目标时回退到
 *     `rankTargets` 首选 HUNT——`southStrikeThreat` 所在 `south_lane` tier 高于其它非 defend 候选）。
 *
 *   问题2（路上多次转弯/横推）：冰面 `iceCorridor` 横向锁存期在 A* 首步已变纵向（down/up）后仍继续
 *     按旧横向锁存横推（t873–893 强推 right 21 拍），违反其自身 doc「只在 A* 路径首步本身为横向且受阻时启动……
 *     不抢垂直选位」契约 ⇒ 锁存期要求首步非纵向，否则立即释放锁存交回原 A*。
 *
 *   已消融否决（不在终稿）：① HUNT 赶路 crossWait 站定门（叠在 SHOOT+E1 上满池 1918→1917，beHit +59、击杀 −152）；
 *     ② 普通南下追车扩 travelTurnFireDir 原地停等 latch（满池 1912→1913 但 beHit 1180→1285、击杀 −61，把横推换成站定挨弹）。
 *
 * 全部使用纯手工固定 seed 布景（无 Math.random()、不依赖本地未跟踪录像文件）。
 */
import { describe, expect, it } from 'bun:test'
import { GRID, TICK_MS } from '../../src/constants'
import type { World } from '../../src/game/World'
import { RULES } from '../../src/config/rules'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { planGoals } from '../../src/ai/rule/goals/goal-planner'
import { PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import { southStrikeThreat } from '../../src/ai/rule/goals/south-lane'
import { defendThreats } from '../../src/ai/rule/goals/defend-threat'
import { GOAL_HUNT, GOAL_SHOOT } from '../../src/ai/rule/contracts/types'
import { GoalController } from '../../src/ai/rule/exec/controller'

function makeWorld(seed = 43895720, baseHp = 120): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.rules = { ...RULES.hard }
  w.difficultyKey = 'hard'
  w.loadStageData(
    {
      id: 1,
      name: 's28-t20 arena',
      tiles: Array.from({ length: GRID }, () => '.'.repeat(GRID)),
      enemies: ['basic'],
    } as never,
    0,
  )
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.bullets = []
  w.enemiesTotal = 20
  w.enemiesRemaining = 20
  w.baseMaxHp = 120
  w.baseHp = baseHp
  w.frame = 500
  return w
}

function makeSouthThreatScene(): {
  w: World
  e: ReturnType<typeof placeEnemy>
  prevShoot: ReturnType<typeof buildPrevShoot>
} {
  const w = makeWorld(43895720, 120)
  positionPlayer(w, 8, 8, 'up')
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  const e = placeEnemy(w, 3, 10, 'basic', 'down')
  e.spawnTimer = 0
  e.hp = 250
  e.vx = 0
  e.vy = 1
  e.moving = true
  e.lastFire = w.frame * TICK_MS
  e.nextFireInterval = 850
  return { w, e, prevShoot: buildPrevShoot(p.x, p.y, w.frame) }
}

function buildPrevShoot(px: number, py: number, frame: number) {
  const cell = Math.floor(px / 16) + 25 * Math.floor(py / 16)
  return [{ type: GOAL_SHOOT as number, targetKind: 1, slot: 0, cell, untilFrame: frame + 200 }]
}

describe('s28-t20 ① 有 southStrikeThreat 立即中止 SHOOT（用户 2026-12-27 口径）', () => {
  it('正处于位置型 SHOOT 时场上出现非 defend 的 southStrikeThreat ⇒ planGoals 立即删光 SHOOT 并给 HUNT', () => {
    const { w, e, prevShoot } = makeSouthThreatScene()
    expect(southStrikeThreat(w, e)).toBe(true)
    expect(defendThreats(w).length).toBe(0) // 前提：无 defend 目标
    const opts = {
      ...PANEL_GOAL_OPTIONS,
      shoot: true,
      shootStand: true,
      prev: prevShoot as never,
      shootPrev: prevShoot as never,
    } as never
    const goals = planGoals(w, opts).goals
    expect(goals.some((g) => g.type === GOAL_SHOOT)).toBe(false)
    // 无 defend 目标时 southStrikeThreat 为最高 hunt 优先级（本景单一主威胁 ⇒ HUNT 追它）
    const hunt = goals.find((g) => g.type === GOAL_HUNT)
    expect(hunt).toBeDefined()
    expect(hunt!.trackId).toBe(e.id)
  })

  it('控制器正在执行 SHOOT 时 southStrikeThreat 出现 ⇒ 下一次目标注入立即脱离 SHOOT（≤1 次规划）', () => {
    const { w, e } = makeSouthThreatScene()
    const ctl = new GoalController(w, { replanEvery: 30 })
    // 第 1 步：无 southStrikeThreat（e 朝上）⇒ 正常拿到 SHOOT 并注入执行器，确认确实在 SHOOT 状态
    e.dir = 'up'
    const basePlan = planGoals(w, {
      ...PANEL_GOAL_OPTIONS,
      shoot: true,
      shootStand: true,
    } as never).goals
    expect(basePlan.some((g) => g.type === GOAL_SHOOT)).toBe(true)
    ctl.setGoals(basePlan)
    expect(ctl.goals[ctl.goalIdx]?.type).toBe(GOAL_SHOOT)

    // 第 2 步：敌车转南下成为 southStrikeThreat（prev/shootPrev 传当前 SHOOT token 模拟保持态）⇒ 立即中止
    e.dir = 'down'
    e.vy = 1
    e.vx = 0
    expect(southStrikeThreat(w, e)).toBe(true)
    const cur = ctl.goals.slice()
    const next = planGoals(w, {
      ...PANEL_GOAL_OPTIONS,
      shoot: true,
      shootStand: true,
      prev: cur,
      shootPrev: cur,
    } as never).goals
    ctl.setGoals(next)
    expect(ctl.goals.some((g) => g.type === GOAL_SHOOT)).toBe(false)
    expect(ctl.goals[ctl.goalIdx]?.type).toBe(GOAL_HUNT)
  })

  it('正例：同一几何敌车不属 southStrikeThreat（朝上）⇒ 位置型 GOAL_SHOOT 照常生成/保持（不全局关 SHOOT）', () => {
    const { w, e, prevShoot } = makeSouthThreatScene()
    e.dir = 'up'
    e.vy = -1
    expect(southStrikeThreat(w, e)).toBe(false)
    const goals = planGoals(w, {
      ...PANEL_GOAL_OPTIONS,
      shoot: true,
      shootStand: true,
      prev: prevShoot as never,
      shootPrev: prevShoot as never,
    } as never).goals
    expect(goals.some((g) => g.type === GOAL_SHOOT)).toBe(true)
  })
})

describe('s28-t20 ② 冰面 iceCorridor 横向锁存：A* 首步变纵向即释放', () => {
  function makeIceCtl(pathDirs: Array<'up' | 'down' | 'left' | 'right'>) {
    const w = makeWorld(43895739, 120)
    for (let r = 16; r <= 23; r++) for (let c = 3; c <= 15; c++) w.tileMap.grid[r]![c] = 'ice'
    w.tileMap.rebuildBaseCache()
    positionPlayer(w, 6, 20, 'down')
    const p = w.player!
    p.spawnTimer = 0
    p.shieldTimer = 0
    p.speed = 1.05
    p.bulletSpeed = 4.2
    p.damage = 105
    p.hp = 263
    p.x = 96
    p.y = 320
    p.dir = 'down'
    p.prevMoveDir = 'down'
    p.lastTurnMs = w.frame * TICK_MS - 500
    p.lastFire = -1_000_000
    const e = placeEnemy(w, 3, 23, 'basic', 'right')
    e.x = 48
    e.y = 368
    e.hp = 250
    e.lastFire = w.frame * TICK_MS
    // 用 GOAL_NAVIGATE 空间目标绕开 tryDirectFire 非开火早退（该分支自身会清冰面锁存，非本测对象）
    const goalC = { col: 10, row: 22 } // goalX = 160 在玩家东侧 ⇒ dAlong = 64 > 8
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals([{ type: 5, targetKind: 1, slot: 0, cell: goalC.col + 25 * goalC.row }])
    ctl.stanceCell = goalC
    ctl.goalCell = goalC
    ctl.path = pathDirs
    // runPathLedger 不重规划条件：同格、path 非空、goalSeq/revision 同步、replanTimer > 0
    ctl.lastCell = { col: 6, row: 20 }
    ctl.plannedGoalSeq = ctl.goalSeq
    ctl.plannedRevision = w.tileMap.revision
    ctl.replanTimer = 25
    ctl.iceLaneCommitDir = 'right'
    ctl.iceLaneCommitUntil = w.frame + 60
    ctl.iceLaneCommitGoalSeq = ctl.goalSeq
    ctl.iceLaneCommitGoalIdx = ctl.goalIdx
    return { w, p, ctl, e }
  }

  it('锁存 right 期内 A* 路径首步已变 down ⇒ 锁存立即释放且本拍提交沿路径纵向 down', () => {
    const { w, ctl } = makeIceCtl(['down', 'down', 'right'])
    expect(w.isTankOnIce(w.player!)).toBe(true)
    const baseMove = ctl.drive(w.player!)
    expect(ctl.path[0]).toBe('down') // 夹具自证：进入后路径首步未被账本改掉
    expect(ctl.iceLaneCommitDir).toBeNull()
    expect(baseMove.dir).toBe('down')
  })

  it('正例：A* 首步仍为横向 right（横向换轴未完成）⇒ 横向锁存保持并沿横向推进', () => {
    const { w, ctl } = makeIceCtl(['right', 'right', 'down'])
    const baseMove = ctl.drive(w.player!)
    expect(ctl.iceLaneCommitDir).toBe('right')
    expect(baseMove.dir).toBe('right')
  })
})
