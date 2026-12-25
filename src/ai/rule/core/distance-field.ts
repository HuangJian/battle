/**
 * distance-field.ts — 纯 tileMap BFS 可走距离场（plan/rule-ai-module-refactor.plan.md P3 D16）。
 *
 * 从 `aim.ts` 移出：`predict` 等下层需要它，若留在 `aim`（依赖 predict/shot-model 语义）会
 * 形成 `predict → nav/aim` 的层级倒置；这里只依赖 tileMap + 通行判定（core 层）。
 */
import type { TileMap } from '../../../game/TileMap'
import type { Cell } from '../../../utils/grid-search'
import { tankPassableMask } from '../../../utils/grid-search'
import { DIR_DX, DIR_DY } from '../../../utils/direction'
import { GRID } from '../../../constants'
import { AIM_DIRS } from '../contracts/tuning'

/** BFS 队列的复用缓冲（25×25 顶点格）。walkDistField 同步、不可重入，故可跨调用复用。 */
const WF_N = 25
const _wfQueue = new Int32Array(WF_N * WF_N)

/**
 * 结果 memo（纯函数键 = tileMap 身份 + 地形 revision + 起点 + 半径）。
 * 命中返回同一份只读数组；miss 必分配新数组写槽位（旧数组不被覆写）。
 * 测试/工具直接改写 grid 后须 bump revision 或调用 rebuildBaseCache（现会 bump）。
 */
const WF_CACHE_SIZE = 12
const _wfTm: Array<TileMap | null> = Array.from({ length: WF_CACHE_SIZE }, () => null)
const _wfRev = new Int32Array(WF_CACHE_SIZE)
const _wfCol = new Int32Array(WF_CACHE_SIZE)
const _wfRow = new Int32Array(WF_CACHE_SIZE)
const _wfLimit = new Int32Array(WF_CACHE_SIZE)
const _wfOut: Array<Int16Array | null> = Array.from({ length: WF_CACHE_SIZE }, () => null)
let _wfNext = 0

export function walkDistField(tileMap: TileMap, from: Cell, limit: number): Int16Array {
  const rev = tileMap.revision
  for (let ci = 0; ci < WF_CACHE_SIZE; ci++) {
    if (
      _wfTm[ci] === tileMap &&
      _wfRev[ci] === rev &&
      _wfCol[ci] === from.col &&
      _wfRow[ci] === from.row &&
      _wfLimit[ci] === limit
    )
      return _wfOut[ci]!
  }
  const n = WF_N
  const out = new Int16Array(n * n).fill(-1)
  const store = (): Int16Array => {
    const ci = _wfNext
    _wfNext = (_wfNext + 1) % WF_CACHE_SIZE
    _wfTm[ci] = tileMap
    _wfRev[ci] = rev
    _wfCol[ci] = from.col
    _wfRow[ci] = from.row
    _wfLimit[ci] = limit
    _wfOut[ci] = out
    return out
  }
  if (from.col < 0 || from.col >= n || from.row < 0 || from.row >= n) return store()
  const q = _wfQueue
  const mask = tankPassableMask(tileMap)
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
      if (nc < 0 || nc + 1 >= GRID || nr < 0 || nr + 1 >= GRID) continue
      const ni = nr * n + nc
      if (out[ni] >= 0) continue
      if (mask[nr * GRID + nc] === 0) continue
      out[ni] = d + 1
      q[tail++] = ni
    }
  }
  return store()
}
