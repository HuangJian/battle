/**
 * distance-field.ts — 纯 tileMap BFS 可走距离场（plan/rule-ai-module-refactor.plan.md P3 D16）。
 *
 * 从 `aim.ts` 移出：`predict` 等下层需要它，若留在 `aim`（依赖 predict/shot-model 语义）会
 * 形成 `predict → nav/aim` 的层级倒置；这里只依赖 tileMap + 通行判定（core 层）。
 */
import type { TileMap } from '../../../game/TileMap'
import type { Cell } from '../../../utils/grid-search'
import { DIR_DX, DIR_DY } from '../../../utils/direction'
import { isPassable } from '../../../utils/grid-search'
import { AIM_DIRS } from '../contracts/tuning'

/** BFS 队列的复用缓冲（25×25 顶点格）。walkDistField 同步、不可重入，故可跨调用复用。 */
const WF_N = 25
const _wfQueue = new Int32Array(WF_N * WF_N)

/**
 * 可走距离场（4 邻域 BFS，`isPassable` 同口径：砖/钢/水/基地挡）—— 站位可达性用。
 *
 * 为什么不用曼哈顿：`pickStance` 的候选环绕着敌人，基地/环墙会把「曼哈顿 3 格」变成
 * 「实际 15 格绕行」。`hunt-g97/g171/g33` 的 exec 都在「曼哈顿近、实际要绕基地一圈」的
 * 站位上磨到基地被拆。返回 `-1` = 超出 `limit` 或不可达。
 */
export function walkDistField(tileMap: TileMap, from: Cell, limit: number): Int16Array {
  const n = WF_N
  const out = new Int16Array(n * n).fill(-1)
  if (from.col < 0 || from.col >= n || from.row < 0 || from.row >= n) return out
  // 复用 Int32Array 队列取代 `number[]` + `push`：省掉每次调用 625 容量级别的
  // 数组扩容/回收，也省掉 `DIR_VECTORS` 的字符串键查表（AIM_DIRS 顺序与
  // DIR_DX/DIR_DY 同为 up/down/left/right，直接按下标取）。
  const q = _wfQueue
  let head = 0
  let tail = 0
  const start = from.row * n + from.col
  q[tail++] = start
  out[start] = 0
  for (; head < tail; head++) {
    const idx = q[head]!
    const d = out[idx]!
    if (d >= limit) continue
    const c = idx % n
    const r = (idx / n) | 0
    for (let k = 0; k < AIM_DIRS.length; k++) {
      const nc = c + DIR_DX[k]!
      const nr = r + DIR_DY[k]!
      if (nc < 0 || nr < 0 || nc >= n || nr >= n) continue
      const ni = nr * n + nc
      if (out[ni] >= 0) continue
      if (!isPassable(tileMap, nc, nr, false)) continue
      out[ni] = d + 1
      q[tail++] = ni
    }
  }
  return out
}
