/**
 * hard-s34-base-l3-t50-seed43895748.replay（stage 33 Battlement / seed 43895748 / 满池 id=1013）回归：
 *
 * 问题（tick 2517）：地图西侧敌车（录像 UI 显示 #369、纯净录制 id 为 #354、fast 45HP，沿 x=0 的 col 0–1
 * 全空列一路南下）未被识别为 `southStrikeThreat`。旧 `downLaneFiringThreat` 从底行往基地扫时遇到
 * `col 11` 的钢环墙（`'steel'`）第一行就 return false，而它一路直达底行 `y=384` 后水平向右开炮，
 * 引擎弹丸跨格碰撞能越过 1 格钢环墙直接伤到基地（与后续同通道南下快车联手拆掉基地）。
 *
 * 用户口径 2026-12-27：增加 `southStrikeThreat` 判断条件——
 *   敌车南下可顺利抵达底行  and  其底行落点与基地/环墙间 ≤ 两堵墙  and
 *   ( 敌车纵坐标 ≥ 地图高度/2  or  敌车纵坐标 ≥ player 纵坐标 × 2 )
 *
 * 纯手工固定 seed 布景（无 Math.random()、不读本地录像文件），只 import 基线已有导出符号。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { World } from '../../src/game/World'
import { isPassable } from '../../src/utils/grid-search'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { southStrikeThreat } from '../../src/ai/rule/goals/south-lane'
import { downLaneFiringThreat } from '../../src/ai/rule/goals/defend-threat'

function makeT2517Scene(): {
  w: World
  p: NonNullable<World['player']>
  e: ReturnType<typeof placeEnemy>
} {
  const w = seedWorld(43895748)
  w.state = 'playing'
  w.loadStageData(
    {
      id: 1,
      name: 's34-t50 arena',
      tiles: Array.from({ length: GRID }, () => '.'.repeat(GRID)),
      enemies: ['fast'],
    } as never,
    0,
  )
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.bullets = []
  w.baseHp = 120
  w.baseMaxHp = 120
  w.frame = 2517
  // 还原 t2517 底行关键地形：左环墙 col11 为 steel、右环墙 col14 为 steel、基地 col12/13，
  // 落点(col 0–1)与左环墙(col11)之间的 row24 只有 col4 一格 brick（1 块墙）
  for (const c of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    w.tileMap.grid[24]![c] = 'empty'
    w.tileMap.grid[25]![c] = 'empty'
  }
  w.tileMap.grid[24]![4] = 'brick'
  w.tileMap.grid[24]![11] = 'steel'
  w.tileMap.grid[25]![11] = 'steel'
  w.tileMap.grid[24]![12] = 'base'
  w.tileMap.grid[24]![13] = 'base'
  w.tileMap.grid[24]![14] = 'steel'
  w.tileMap.grid[25]![14] = 'steel'
  w.tileMap.rebuildBaseCache()

  positionPlayer(w, 11, 4, 'left') // 玩家在北端 x=176, y=64（同录像 (191,64) 北端位置）
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  const e = placeEnemy(w, 0, 10, 'fast', 'down') // x=0, y=160 → 精确调到录像像素
  e.x = 0
  e.y = 172.8
  e.dir = 'down'
  e.vx = 0
  e.vy = 1.2
  e.speed = 1.2
  e.hp = 45
  e.spawnTimer = 0
  e.lastFire = w.frame * (1000 / 60)
  e.nextFireInterval = 805
  return { w, p, e }
}

describe('s34-t50 southStrikeThreat 补充判据（用户 2026-12-27 三条件公式）', () => {
  it('正例（录像 t2517 同几何）：西线纵队直达底行 + 距环墙间仅 1 块砖 + y≥2*player.y ⇒ 识别为 southStrikeThreat', () => {
    const { w, p, e } = makeT2517Scene()
    // 夹具自证：旧 downLaneFiringThreat 因底行钢环墙判 false（基线上 st 为 false），新三条件全部满足
    expect(downLaneFiringThreat(w, e)).toBe(false)
    expect(e.dir).toBe('down')
    expect(e.y >= (GRID * CELL) / 2).toBe(false) // y=172.8 < 208，靠的是 y >= 2*player.y 支
    expect(e.y >= 2 * p.y).toBe(true) // 172.8 >= 128
    expect(southStrikeThreat(w, e)).toBe(true)
  })

  it('条件①（可顺利抵达底行）门控：纵队下方横放砖/钢墙使 2×2 通道不通 ⇒ 不识别', () => {
    const { w, e } = makeT2517Scene()
    expect(isPassable(w.tileMap, 0, 17, false)).toBe(true) // 未加砖前通道通（先证基准）
    w.tileMap.grid[17]![0] = 'brick' // 车体 2×2 覆盖 col0/1，堵其中 col0 即挡
    w.tileMap.rebuildBaseCache()
    expect(isPassable(w.tileMap, 0, 17, false)).toBe(false)
    expect(southStrikeThreat(w, e)).toBe(false)
  })

  it('条件②（≤两堵墙）边界精确：落点与环墙之间 2 块砖 ⇒ 识别；放到 3 块砖 ⇒ 不识别', () => {
    const { w, e } = makeT2517Scene()
    // 当前已有 col4 一块砖；再加 col2 一块 → 恰 2 块 ⇒ 仍 ≤2 识别
    w.tileMap.grid[24]![2] = 'brick'
    w.tileMap.rebuildBaseCache()
    expect(southStrikeThreat(w, e)).toBe(true)
    // 再加 col6 一块 → 3 块 > 2 ⇒ 拒绝
    w.tileMap.grid[24]![6] = 'brick'
    w.tileMap.rebuildBaseCache()
    expect(southStrikeThreat(w, e)).toBe(false)
  })

  it('条件③（纵坐标 OR）两支各自独立生效：单靠 y≥H/2 支也识别；两支均不满足则不识别', () => {
    const { w, p, e } = makeT2517Scene()
    // 把玩家移到南边深处使 2*player.y > e.y，同时 e.y 置到 H/2（208）⇒ 只满足 y>=H/2 支
    positionPlayer(w, 11, 16, 'up') // player.y = 256 ⇒ 2*player.y = 512
    e.y = (GRID * CELL) / 2 // 208，row13 往下至 row24 仍全 empty
    expect(e.y >= 2 * p.y).toBe(false)
    expect(e.y >= (GRID * CELL) / 2).toBe(true)
    expect(southStrikeThreat(w, e)).toBe(true)

    // 两支均不满足：e.y 退回 172.8（<208 且 < 2*player.y=512）⇒ 不识别
    e.y = 172.8
    expect(southStrikeThreat(w, e)).toBe(false)
  })

  it('非南下方向保护：同几何敌车朝右横移（dir=right）⇒ 不被补充判据误判为南下威胁', () => {
    const { w, e } = makeT2517Scene()
    e.dir = 'right'
    e.vx = 1.2
    e.vy = 0
    expect(southStrikeThreat(w, e)).toBe(false)
  })

  it('旧主分支不破坏：基地走廊内一路直达基地的朝下敌车仍照常识别（基线契约回归）', () => {
    const w = makeT2517Scene().w
    const e2 = placeEnemy(w, BASE_POS.col, 10, 'basic', 'down') // 中心列在走廊内且下方直达 base
    e2.vy = 1
    expect(downLaneFiringThreat(w, e2)).toBe(true)
    expect(southStrikeThreat(w, e2)).toBe(true)
  })
})
