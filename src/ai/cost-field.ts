/**
 * cost-field.ts — 通行代价场（Dijkstra，单位≈拍）；运行时可 import，`src/nn` 只做再导出。
 *
 * 位置纪律：本模块**必须**在 `src/ai/` 下 —— `tests/nn-import-boundary.test.ts`
 * 禁止 `src/` 的任何运行时模块 import `src/nn/`（NN 层会进游戏包）。
 * `src/nn/eta-field.ts` 现在是本文件的兼容再导出。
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

/**
 * **玩家**要打穿一格砖的真实代价（拍）：4 发 × 冷却，且打砖期间人不能动。
 *
 * 为什么必须和 `ETA_BRICK_COST` 分开：5 拍是给「敌人到基地」用的保守下界
 * （敌人会绕行，砖只是减速），而玩家的通行代价要拿去**比较**「走到 A 的位」
 * 与「走到 B 的位」——用 5 拍/砖会把「挖穿 4 块砖」估成 20 拍（真实 ~290 拍），
 * 于是规划器系统性偏好**要凿墙的位**。冰冻规划实测：1400 局用 5 拍/砖时
 * −1.43pp，换成真实凿墙代价后见 `reports/freeze-plan-ab-20261204.md`。
 */
export const ETA_BRICK_DIG_COST = 72

const N = GRID

/**
 * 通用「从任意源点出发的通行代价场」（Dijkstra，单位≈拍）。
 *
 * 与 `buildEtaField` 的唯一差别是**源点**与**不可通行集合**：
 *   · `buildEtaField` 的语义被 `buildCostField` 原样复刻（源 = 基地，只有钢
 *     不可通行），所以旧调用逐字节不变；
 *   · 冰冻期任务分配要用「玩家自己要走多远」，源点必须是玩家格，且水/基地
 *     对坦克是真阻挡（`TileMap.blocksTank`）——旧场把它们当可通行，那是给
 *     「敌人到基地」用的近似，不能拿来算玩家路程。
 *
 * @param fromCol/fromRow 源格
 * @param waterBlocked true ⇒ 水不可通行（玩家口径）；false ⇒ 只有钢不可通行
 *        （敌人 ETA 口径，保持历史行为）
 * @param brickCost 砖的单格代价（拍）。缺省 `ETA_BRICK_COST` = 5（历史语义）；
 *        玩家路程用 `ETA_BRICK_DIG_COST`（真实凿墙代价）
 */
export function buildCostField(
  world: World,
  fromCol: number,
  fromRow: number,
  waterBlocked: boolean,
  brickCost = ETA_BRICK_COST,
): Uint8Array {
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
  // 堆顶结果写回闭包局部变量而不是返回 `[cost, idx]` 元组：Dijkstra 每场要弹上
  // 千次，元组分配是纯开销（profile 里 `pop` 自耗时曾占 God AI ~10%）。语义不变。
  let topCost = 0
  let topIdx = -1
  const pop = (): void => {
    topCost = heapCost[0]!
    topIdx = heapIdx[0]!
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
  }

  const start = fromRow * N + fromCol
  if (start < 0 || start >= N * N) return d
  d[start] = 0
  push(0, start)
  while (heapCost.length > 0) {
    pop()
    const cost = topCost
    const cur = topIdx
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
      // 内联 `TileMap.get`（已做 0..N-1 边界检查，越界分支不可达）。
      const tile = world.tileMap.grid[nr]![nc]!
      if (tile === 'steel') continue
      if (waterBlocked && (tile === 'water' || tile === 'base')) continue
      const nd = cost + (tile === 'brick' ? brickCost : 1)
      if (nd < d[idx]!) {
        d[idx] = Math.min(ETA_UNREACHABLE - 1, nd)
        push(nd, idx)
      }
    }
  }
  return d
}

/** 从基地出发的 ETA 场（`Uint8Array(GRID*GRID)`，下标 = row*GRID+col）。 */
export function buildEtaField(world: World): Uint8Array {
  // 历史语义必须原样保留：源 = 基地，只有钢不可通行（水/基地按 1 拍算）。
  return buildCostField(world, BASE_POS.col, BASE_POS.row, false)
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
