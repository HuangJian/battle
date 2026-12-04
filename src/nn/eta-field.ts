/**
 * eta-field.ts — 从基地出发的「到达时间场」（2026-12-04，提前回防的判据输入）。
 *
 * 单位 = 拍：空地/树/冰 1 拍/格，砖 5 拍/格（打穿一格砖的近似：4 发 × 冷却），
 * 钢 = 不可通行（敌人打不穿）。从 `BASE_POS` 起 Dijkstra，产出每个格的 ETA。
 *
 * 用途（只读，不写 World、不消费 RNG）：
 *   lead = min(敌人 ETA) − 玩家 ETA
 *   lead ≤ 阈值 ⇒ 「敌人比我们更早到基地」，必须现在回防（而不是等 baseUnderThreat）。
 *
 * 为什么不用 `isBaseUnderThreat()`：那个量在「基地已经被压」时才为真，此时 83% 的
 * 窗口玩家还在 9 格以外（`tmp/hard0/window-zones.txt`），回防要 ~144 拍，触发即晚。
 */
import { BASE_POS, CELL, GRID } from '../constants'
import type { World } from '../game/World'

/** 不可达（被钢封死 / 越界）。 */
export const ETA_UNREACHABLE = 255

/** 砖的单格穿越代价（拍）。4 发 × ~18 拍冷却 ≈ 72，但敌人常绕行 ⇒ 取保守小值。 */
export const ETA_BRICK_COST = 5

const N = GRID

/** 从基地出发的 ETA 场（`Uint8Array(GRID*GRID)`，下标 = row*GRID+col）。 */
export function buildEtaField(world: World): Uint8Array {
  const d = new Uint8Array(N * N).fill(ETA_UNREACHABLE)
  const done = new Uint8Array(N * N)
  // 简单二叉堆：节点数 ≤ 676，每 30 拍一次，热路径可忽略。
  const heapCost: number[] = []
  const heapIdx: number[] = []
  const push = (cost: number, idx: number): void => {
    heapCost.push(cost)
    heapIdx.push(idx)
    let i = heapCost.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (heapCost[p]! <= heapCost[i]!) break
      const tc = heapCost[p]!
      heapCost[p] = heapCost[i]!
      heapCost[i] = tc
      const ti = heapIdx[p]!
      heapIdx[p] = heapIdx[i]!
      heapIdx[i] = ti
      i = p
    }
  }
  const pop = (): [number, number] => {
    const c = heapCost[0]!
    const idx = heapIdx[0]!
    const lastC = heapCost.pop()!
    const lastI = heapIdx.pop()!
    if (heapCost.length > 0) {
      heapCost[0] = lastC
      heapIdx[0] = lastI
      let i = 0
      for (;;) {
        const l = i * 2 + 1
        const r = l + 1
        let m = i
        if (l < heapCost.length && heapCost[l]! < heapCost[m]!) m = l
        if (r < heapCost.length && heapCost[r]! < heapCost[m]!) m = r
        if (m === i) break
        const tc = heapCost[m]!
        heapCost[m] = heapCost[i]!
        heapCost[i] = tc
        const ti = heapIdx[m]!
        heapIdx[m] = heapIdx[i]!
        heapIdx[i] = ti
        i = m
      }
    }
    return [c, idx]
  }

  const start = BASE_POS.row * N + BASE_POS.col
  d[start] = 0
  push(0, start)
  while (heapCost.length > 0) {
    const [cost, cur] = pop()
    if (done[cur]) continue
    done[cur] = 1
    if (cost > d[cur]!) continue
    const c = cur % N
    const r = (cur - c) / N
    for (let dir = 0; dir < 4; dir++) {
      const nc = c + (dir === 0 ? 0 : dir === 1 ? 0 : dir === 2 ? -1 : 1)
      const nr = r + (dir === 0 ? -1 : dir === 1 ? 1 : 0)
      if (nc < 0 || nr < 0 || nc >= N || nr >= N) continue
      const idx = nr * N + nc
      if (done[idx]) continue
      const tile = world.tileMap.get(nc, nr)
      if (tile === 'steel') continue
      const nd = cost + (tile === 'brick' ? ETA_BRICK_COST : 1)
      if (nd < d[idx]!) {
        d[idx] = Math.min(ETA_UNREACHABLE - 1, nd)
        push(nd, idx)
      }
    }
  }
  return d
}

/** 像素坐标 → 场下标；越界返回 -1。 */
export function etaCellIndex(x: number, y: number): number {
  const c = Math.floor(x / CELL)
  const r = Math.floor(y / CELL)
  if (c < 0 || r < 0 || c >= N || r >= N) return -1
  return r * N + c
}

/** 某坦克位置上的 ETA（不可达返回 ETA_UNREACHABLE）。 */
export function etaAt(
  field: Uint8Array,
  tank: { x: number; y: number } | null | undefined,
): number {
  if (!tank) return ETA_UNREACHABLE
  const idx = etaCellIndex(tank.x, tank.y)
  return idx >= 0 ? field[idx]! : ETA_UNREACHABLE
}

/**
 * `lead = min(敌人 ETA) − 玩家 ETA`。
 * 无敌 ⇒ +∞（不需要回防）；玩家不可达 ⇒ −∞（视作必须回防）。
 */
export function etaLead(world: World, field: Uint8Array): number {
  const playerEta = etaAt(field, world.player)
  let enemyEta = ETA_UNREACHABLE
  for (const t of world.tanks) {
    if (!t.alive || t.isPlayer) continue
    const e = etaAt(field, t)
    if (e < enemyEta) enemyEta = e
  }
  if (enemyEta === ETA_UNREACHABLE) return Number.POSITIVE_INFINITY
  if (playerEta === ETA_UNREACHABLE) return Number.NEGATIVE_INFINITY
  return enemyEta - playerEta
}
