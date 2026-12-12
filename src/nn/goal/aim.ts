/**
 * aim.ts — 开火几何：弹道拦截模拟、命中面评分、HUNT 站位候选、开火冷却判定。
 *
 * 全部是纯函数（只读 `world.tileMap` / `world.frame` 与坦克矩形），不做决策、不改状态；
 * 「该不该开火」「站定还是接近」仍由 controller 裁决。
 */
import { BULLET, CELL, TICK_MS } from '../../constants'
import type { Direction } from '../../constants'
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import type { Cell } from '../../utils/pathfind'
import { isPassable } from '../../utils/grid-search'
import { DIR_VECTORS } from '../../utils/direction'
import {
  AIM_DIRS,
  AIM_HORIZON_TICKS,
  AIM_PREDICT_MAX_TICKS,
  AIM_SUBSTEPS,
  FROZEN_SAFE_PX,
  LEAD_MIN_PROB,
  OPPOSITE,
} from './tuning'
import { tankCell } from './grid'
import { leadProbability } from './lead'
import { inEnemyLane, THREAT_STEP_LANE_CELLS } from './threat'
import { baseInLine } from './grid'

/** HUNT 站位「被敌方枪口射线覆盖」的罚分（A/B，见 `huntSafeStance`）。 */
export const STANCE_THREAT_PENALTY = 30

/**
 * 封路站位的基础加分（`baseSeal`，2026-12-11）：基地裸奔时，「站到敌车→基地的弹道上」
 * 应该压过「绕到敌人背后打」（face=3 只有 +300），因为基地被打穿是终局。
 * 候选格本身的距离惩罚照常参与评分，所以近的封路格优先。
 */
export const SEAL_STANCE_BONUS = 420

/**
 * 从 (px,py) 以弹速 bv 朝 dir 发射，敌人按当前 vx/vy 匀速外推；返回命中时刻（tick），
 * 无解/先撞墙 = -1。子步长 0.5 tick，避免高速子弹穿透 2×2 敌身。
 *
 * `frozen = true` 把敌人当静止目标（只验证「这一枪当下是否打得到」），用于区分
 * 「当面必中」与「靠预测才中」——后者受敌人转向/撞墙影响极大。
 */
export function interceptTickAt(
  world: World,
  px: number,
  py: number,
  bv: number,
  enemy: Tank,
  dir: Direction,
  frozen = false,
  delay = 0,
): number {
  if (!(bv > 0)) return -1
  const dvx = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dvy = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  // delay：敌人先按当前速度走 delay 拍，再作为「开火时刻」的起始位置。
  // 横穿时机模型用它在不推进 World 的情况下验证「等到第 d 拍再打」是否真有解。
  const ex0 = enemy.x + enemy.vx * delay
  const ey0 = enemy.y + enemy.vy * delay
  const evx = frozen ? 0 : enemy.vx
  const evy = frozen ? 0 : enemy.vy
  // 在途玩家子弹的「拆砖时刻」：这些砖会在未来某一拍被清掉，火线随之打开。
  // 只读 world.bullets（`lead.ts` 的预判口径），不模拟 AI。
  const clears = world.bullets.filter((b) => b.isPlayer && b.alive)
  const clearAt = (col: number, row: number): number => {
    let best = -1
    for (const b of clears) {
      const vx = b.dir === 'left' ? -1 : b.dir === 'right' ? 1 : 0
      const vy = b.dir === 'up' ? -1 : b.dir === 'down' ? 1 : 0
      let x = b.x
      let y = b.y
      for (let k = 1; k <= AIM_HORIZON_TICKS; k++) {
        x += vx * b.speed
        y += vy * b.speed
        if (x < 0 || x >= 26 * CELL || y < 0 || y >= 26 * CELL) break
        const tile = world.tileMap.grid[Math.floor(y / CELL)]![Math.floor(x / CELL)]!
        if (tile === 'brick') {
          if (
            Math.floor(x / CELL) === col &&
            Math.floor(y / CELL) === row &&
            (best < 0 || k < best)
          )
            best = k
          break
        }
        if (tile !== 'empty') break
      }
    }
    return best
  }
  const dt = 1 / AIM_SUBSTEPS
  let x = px
  let y = py
  for (let k = 1; k <= AIM_HORIZON_TICKS * AIM_SUBSTEPS; k++) {
    const t = k * dt
    x += dvx * bv * dt
    y += dvy * bv * dt
    const ex = ex0 + evx * t
    const ey = ey0 + evy * t
    if (x >= ex && x <= ex + enemy.w && y >= ey && y <= ey + enemy.h) return t
    if (x < 0 || x >= 26 * CELL || y < 0 || y >= 26 * CELL) return -1
    // ⚠ 弹丸是 **4px 的矩形**（`SimulationCombat.tryFire` 从炮口出生），不是一条格心射线：
    // 它常跨在两格边界上（muzzle x = 坦克中心 − 2 = 16k+14 ⇒ 覆盖 [14,18)）。只查 `floor(x/CELL)`
    // 那一格会把「相邻那格是钢/砖」判成通路 —— 实测 g68-t3852：执行器对着钢墙连打 19 发、
    // 命中 0、原地站满 900 拍（人类同一段 6 发 6 中）。这里按弹丸矩形覆盖的格判定。
    const c0 = Math.floor((x - BULLET / 2) / CELL)
    const c1 = Math.floor((x + BULLET / 2 - 0.001) / CELL)
    const r0 = Math.floor((y - BULLET / 2) / CELL)
    const r1 = Math.floor((y + BULLET / 2 - 0.001) / CELL)
    let blockedAt = -1
    for (let rr = r0; rr <= r1; rr++) {
      for (let cc = c0; cc <= c1; cc++) {
        if (rr < 0 || rr >= 26 || cc < 0 || cc >= 26) return -1
        const tile = world.tileMap.grid[rr]![cc]!
        if (tile === 'steel' || tile === 'water' || tile === 'base') return -1
        if (tile === 'brick') {
          const at = clearAt(cc, rr)
          // 任一格砖还在飞来的子弹清掉之前就撞上 ⇒ 这一枪不成立。
          if (at < 0 || t < at) return -1
          if (blockedAt < 0 || at < blockedAt) blockedAt = at
        }
      }
    }
    void blockedAt
  }
  return -1
}

/** 命中面：背击 3 > 侧击 2 > 正面错开半格 1 > 正面对齐 0。 */
export function hitFaceScore(player: Tank, enemy: Tank, dir: Direction): number {
  const eDir = enemyFacing(enemy)
  if (dir === eDir) return 3 // 子弹追着敌人背后打
  if (dir === OPPOSITE[eDir]) {
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const ecx = enemy.x + enemy.w / 2
    const ecy = enemy.y + enemy.h / 2
    const perp = eDir === 'up' || eDir === 'down' ? Math.abs(pcx - ecx) : Math.abs(pcy - ecy)
    return perp >= CELL / 2 ? 1 : 0
  }
  return 2 // 侧击
}

/**
 * 单发命中解（2026-12-10）：把 `tryDirectFire` 的选解口径抽成纯函数，供转向开火 /
 * 顺路开火复用。返回 `null` = 这一方向对这辆敌人没有可打的解。
 *
 * 口径与 `controller.tryDirectFire` 完全一致：
 *   · 「当面命中」（冻结解）只有在敌人位移 ≤ `FROZEN_SAFE_PX` 时才安全 ⇒ prob 1；
 *   · 匀速外推解 ≤ `AIM_PREDICT_MAX_TICKS` ⇒ prob 1，更长用 `leadProbability`（低于
 *     `LEAD_MIN_PROB` 直接判无解）；
 *   · 只有冻结解、没有匀速解 ⇒ 保守 prob 0.3（敌人会走出命中框）。
 */
export function shotSolution(
  world: World,
  px: number,
  py: number,
  bv: number,
  enemy: Tank,
  dir: Direction,
): { tick: number; prob: number; straight: boolean } | null {
  if (!(bv > 0)) return null
  const frozen = interceptTickAt(world, px, py, bv, enemy, dir, true)
  const live = interceptTickAt(world, px, py, bv, enemy, dir, false)
  const speed = Math.hypot(enemy.vx, enemy.vy)
  if (frozen >= 0 && speed * frozen <= FROZEN_SAFE_PX) {
    return { tick: frozen, prob: 1, straight: true }
  }
  if (live >= 0) {
    const prob = live <= AIM_PREDICT_MAX_TICKS ? 1 : leadProbability(world, enemy, live)
    if (live > AIM_PREDICT_MAX_TICKS && prob < LEAD_MIN_PROB) return null
    return { tick: live, prob, straight: false }
  }
  if (frozen >= 0) return { tick: frozen, prob: 0.3, straight: false }
  return null
}

/** 敌人当前朝向（优先用实际速度，静止时用 dir）。 */
export function enemyFacing(enemy: Tank): Direction {
  if (enemy.vx > 0.01) return 'right'
  if (enemy.vx < -0.01) return 'left'
  if (enemy.vy > 0.01) return 'down'
  if (enemy.vy < -0.01) return 'up'
  return enemy.dir
}

/** 位移向量 → 主轴方向（零向量返回 'up'，与旧行为一致）。 */
export function vecToDir(dx: number, dy: number): Direction {
  if (dx > 0) return 'right'
  if (dx < 0) return 'left'
  if (dy > 0) return 'down'
  return 'up'
}

/** 玩家这一拍能不能开火（与引擎 fire cooldown 同口径）。 */
export function fireReady(world: World, player: Tank): boolean {
  const iv = player.nextFireInterval ?? 0
  if (!(iv > 0)) return false
  return world.frame * TICK_MS - (player.lastFire ?? -9999) >= iv
}

/**
 * HUNT 站位候选：围绕敌人枚举「背后 / 两侧 / 正面错开 1 格 / 正面对齐」，
 * 用拦截解验证能打中，再按 背击>侧击>正面错开>正面对齐、距离近优先 选一个。
 *
 * 只算候选（不做缓存）：缓存（`stanceCell/stanceTick/...`）住在 controller，因为它决定
 * 「敌人格/朝向没变就复用 10 拍」这条时序规则。找不到任何可打中的站位 ⇒ `cell: null`。
 */
export function pickStance(
  world: World,
  player: Tank,
  enemy: Tank,
  avoidThreat = false,
  near = false,
  seal: readonly Cell[] | null = null,
  flatFace = false,
): { cell: Cell | null; face: number } {
  // `near`（A/B，huntNearStance）：放宽到 1..5 —— 限时击杀要「尽快有射线」，
  // 贴脸格同样致命（命中面不差、距离惩罚小）。缺省 3..5 保持旧行为。
  const MIN_DIST = near ? 1 : 3
  const ec = (enemy.x / CELL) | 0
  const er = (enemy.y / CELL) | 0
  const eDir = enemyFacing(enemy)

  const pc = tankCell(player)
  // `flatFace`（基地吃紧时）：把「命中面」权重清零 —— 只按距离选，不绕到背后。
  // 依据：g69-69-t3082 人类在敌车正列 5 格外直接开火（1 发击杀），执行器绕背后，
  // 基地在 61 拍被拆（`tools/sim/human-replay/defend-gap.ts --trace`）。
  const FW = flatFace ? 0 : 1
  const forward = DIR_VECTORS[eDir]
  const fx = forward.dx
  const fy = forward.dy
  const rx = -fy
  const ry = fx
  let bestCol = -1
  let bestRow = -1
  let bestScore = -Infinity
  let bestFace = 0

  // 背击 / 正面对齐：沿敌朝向轴，距离 3..5（`near` 时 1..5）。
  for (let dist = MIN_DIST; dist <= 5; dist++) {
    const back = stanceScore(
      world,
      player,
      enemy,
      ec - fx * dist,
      er - fy * dist,
      eDir,
      3 * FW,
      pc,
      avoidThreat,
    )
    if (back > bestScore) {
      bestScore = back
      bestFace = 3
      bestCol = ec - fx * dist
      bestRow = er - fy * dist
    }
    const front = stanceScore(
      world,
      player,
      enemy,
      ec + fx * dist,
      er + fy * dist,
      OPPOSITE[eDir],
      0,
      pc,
      avoidThreat,
    )
    if (front > bestScore) {
      bestScore = front
      bestFace = 0
      bestCol = ec + fx * dist
      bestRow = er + fy * dist
    }
  }
  // 侧击：垂直轴两侧，距离 3..4（`near` 时 1..4）。
  for (let dist = MIN_DIST; dist <= 4; dist++) {
    const left = stanceScore(
      world,
      player,
      enemy,
      ec - rx * dist,
      er - ry * dist,
      vecToDir(rx, ry),
      2 * FW,
      pc,
      avoidThreat,
    )
    if (left > bestScore) {
      bestScore = left
      bestFace = 2
      bestCol = ec - rx * dist
      bestRow = er - ry * dist
    }
    const right = stanceScore(
      world,
      player,
      enemy,
      ec + rx * dist,
      er + ry * dist,
      vecToDir(-rx, -ry),
      2 * FW,
      pc,
      avoidThreat,
    )
    if (right > bestScore) {
      bestScore = right
      bestFace = 2
      bestCol = ec + rx * dist
      bestRow = er + ry * dist
    }
  }
  // 正面错开 1 格（半身位），距离 3..4（`near` 时 1..4）。
  for (let dist = MIN_DIST; dist <= 4; dist++) {
    for (const offset of [-1, 1]) {
      const col = ec + fx * dist + rx * offset
      const row = er + fy * dist + ry * offset
      const s = stanceScore(world, player, enemy, col, row, OPPOSITE[eDir], 1 * FW, pc, avoidThreat)
      if (s > bestScore) {
        bestScore = s
        bestFace = 1
        bestCol = col
        bestRow = row
      }
    }
  }

  // 封路候选（`seal.ts::sealPlate`）：2×2 足迹盖住敌车→基地弹道的格，加分后参与同一轮择优。
  // 只在基地裸奔（中途没有环墙砖）时由调用方给出；基地还能挡一发时不该拿车身去换。
  if (seal && seal.length) {
    const ecx = enemy.x + enemy.w / 2
    const ecy = enemy.y + enemy.h / 2
    for (let i = 0; i < seal.length; i++) {
      const c = seal[i]!
      const dxs = ecx - (c.col * CELL + CELL)
      const dys = ecy - (c.row * CELL + CELL)
      const shotDir: Direction =
        Math.abs(dxs) > Math.abs(dys) ? (dxs > 0 ? 'right' : 'left') : dys > 0 ? 'down' : 'up'
      const s2 = stanceScore(world, player, enemy, c.col, c.row, shotDir, 0, pc, avoidThreat)
      if (s2 === -Infinity) continue
      const boosted = s2 + SEAL_STANCE_BONUS
      if (boosted > bestScore) {
        bestScore = boosted
        bestFace = 0
        bestCol = c.col
        bestRow = c.row
      }
    }
  }

  const cell = bestCol >= 0 ? { col: bestCol, row: bestRow } : null
  return { cell, face: cell ? bestFace : 0 }
}

/** 候选站位评分：不可站/打不中 ⇒ -Infinity；否则 命中面*100 - 到玩家距离。 */
export function stanceScore(
  world: World,
  player: Tank,
  enemy: Tank,
  col: number,
  row: number,
  shotDir: Direction,
  face: number,
  pc: Cell,
  avoidThreat = false,
): number {
  if (col < 0 || col >= 25 || row < 0 || row >= 25) return -Infinity
  if (!isPassable(world.tileMap, col, row, false)) return -Infinity
  const t = interceptTickAt(
    world,
    col * CELL + CELL,
    row * CELL + CELL,
    player.bulletSpeed,
    enemy,
    shotDir,
  )
  if (t < 0) return -Infinity
  let score = face * 100 - (Math.abs(col - pc.col) + Math.abs(row - pc.row))
  // HUNT 站位避暴露（A/B）：候选格被敌方枪口射线覆盖就扣分。
  if (avoidThreat && inEnemyLane(world, { col, row }, THREAT_STEP_LANE_CELLS))
    score -= STANCE_THREAT_PENALTY
  return score
}

/** 供 controller 遍历四向拦截解时复用（顺序固定 up/down/left/right）。 */
export function aimDirs(): readonly Direction[] {
  return AIM_DIRS
}

/**
 * 是否存在任一朝向的直接射击解（当面必中或提前量皆可）。
 * 用于「被敌车贴身挡住」时判断：有解 ⇒ 不该盲目顶射当前朝向（hunt1-g111：
 * 正确解在上方，执行器却一直朝右空放 5 枪），应原地待命交给 `tryDirectFire`。
 */
export function hasShotSolution(world: World, player: Tank, target: Tank): boolean {
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  for (const dir of AIM_DIRS) {
    if (baseInLine(world, player, dir)) continue
    if (
      interceptTickAt(world, pcx, pcy, player.bulletSpeed, target, dir, true) >= 0 ||
      interceptTickAt(world, pcx, pcy, player.bulletSpeed, target, dir, false) >= 0
    )
      return true
  }
  return false
}
