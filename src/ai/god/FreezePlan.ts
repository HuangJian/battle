/**
 * FreezePlan.ts — 冰冻窗口的目标选择与站位（2026-12-04）。
 *
 * 冰冻是全局的（`world.freezeTimer > 0` 时所有敌车静止），是**唯一可以自由
 * 挑目标、且目标不会跑**的窗口。评价这个窗口只有两个指标：**杀掉几个**、
 * **有没有先处理威胁基地的那辆**。
 *
 * ## 三个必须写下来的前提（都踩过，别再凭直觉推）
 *
 * 1. **hard/chaos 是 `fireModel === 'cooldown'`**（纯时间门）⇒ 子弹在飞也能开
 *    下一发，**射速与距离无关**。所以「停在远处对射」不会掉射速。经典模式的
 *    `bulletCap`（一发在飞 ⇒ 飞行时间≈冷却 ⇒ 腰斩）**不能**拿来推 hard 的结论。
 * 2. **子弹沿 `tank.dir` 出膛，而玩家 `dir` 只跟随移动请求**
 *    （`SimulationCombat::applyTurnCooldown` 读 `prevMoveDir`）⇒ 停下来的车没有
 *    任何东西能让它转向；而且转身被 200ms 冷却拒绝时玩家侧那一枪**直接不打**
 *    （`SimulationCombat.ts:310`，P′-4c P4）。⇒ **停在射击位 = 朝向锁死 + 掉枪**。
 *    这一条是 1400 局里 −1.4pp 的主因，见 `shouldPressIn`。
 * 3. **砖对玩家的真实代价 ≈ 72 拍/格**（4 发 × 冷却，且打砖时人不能动），
 *    而 `ETA_BRICK_COST = 5` 是给「敌人到基地」用的保守下界。用 5 算玩家路程
 *    会把「挖穿 4 块砖」估成 20 拍 ⇒ 系统性偏好要凿墙的位（g=88：同行 12 格、
 *    中间 11 砖，1171 拍窗口一杀未取）。⇒ 玩家路程用 `ETA_BRICK_DIG_COST`。
 *
 * ## 排序（用户 2026-12-04 口径）
 *
 *   ① 有敌人（即将）威胁基地 ⇒ 只在威胁者里挑；否则全体参与
 *      （门限 `freezeThreatEta`；60 在本作地图上 ≈ 全图，等于没有门 ⇒ 实测
 *      灵敏度为零，缺省取 20）。
 *   ② 「最快能打中」= 玩家走到**对齐格**的通行代价（Dijkstra；空地 1、砖 72，
 *      钢/水/基地不可通行），不是到敌人的距离，不是曼哈顿。
 *   ③ 选位算「杀掉第一个之后人在哪」——目标函数是**两跳总代价**
 *      （走到 A 的位 + 从该位到 B 的位），站位天然朝 B 偏。
 *   ④ 打 A 的同时找 B；**目标已能打中时不停**，继续压上去保持朝向（前提 2）。
 *   ⑤ A 的剩余 hp ≤ 单发伤害（`shotsToKill === 1`）时，**那一发打出去就转向 B**，
 *      不等命中/击杀（判据 `tank.lastFire`，比 hp 变化早一整个飞行期）。
 *
 * ## 稳定性纪律
 *
 * v1 每拍重算 ⇒ 「对齐格」随玩家位置漂移 ⇒ 导航目标反复改 ⇒ 玩家在目标附近
 * 来回摆（1400 局 −2.50pp / p=0.0006）。v2 起用 `FreezePlanState` **提交**结果，
 * 只在解冻 / 续期 / 目标死亡或掉血时重算。
 *
 * ## 读数（1400 局配对，A = 旧逻辑 932/1400 = 66.57%）
 *
 *   v1 每拍重算 −2.50pp · v2 提交态 −2.21pp · v3 射线砖可行性 −1.79pp
 *   v4 提前交接 −1.43pp · v9 真实凿墙代价 −1.36pp · **v11 能打中就不停 −0.64pp**
 *   模式 2（只在有基地威胁时接管，`freezeThreatEta=20`）5600 局 **+0.20pp / p=0.39**
 *
 * ⇒ **缺省 `freezePlanMode: 2`**（2026-12-04 用户拍板）：只在真有基地威胁时接管，
 * 语义上就是口径 ①。模式 1（无条件接管）在 1400 局上是 −0.64pp，不采用。
 * 这不是「读数显著为正」的翻转（5600 局 +0.20pp / p=0.39），而是「不比旧逻辑差
 * + 威胁优先这条语义正确」；出现更强的负读数立即改回 0。
 *
 * 纯函数式读取（不写 World、不消费 RNG）⇒ 逐字节可复现；`freezePlanMode=0`
 * 时调用方不进来，旧路径完全不受影响。
 */
import { CELL, GRID } from '../../constants'
import { shotsToKill } from './constants'
import {
  ETA_BRICK_DIG_COST,
  ETA_UNREACHABLE,
  buildCostField,
  buildEtaField,
  etaAt,
} from '../cost-field'
import type { Tank } from '../../types'
import type { Cell } from '../../utils/grid-search'
import type { GodAIInput } from '../GodAIInput'
import type { World } from '../../game/World'

const N = GRID
const FRAME_MS = 1000 / 60
/** 第一跳最多评估几个对齐位（按玩家代价升序）。每题都要建一张代价场。 */
const MAX_FIRST_CELLS = 3
/** 无威胁时参与排序的敌人上限（按到玩家 Chebyshev 升序）。 */
const MAX_POOL = 6

/** 提交态的击杀计划（挂在 `GodAIInput._fzPlan`）。 */
export interface FreezePlanState {
  /** 计划生成时的 `freezeTimer`（ms）。之后变大 ⇒ 新一次冰冻续期 ⇒ 重算。 */
  timerAt: number
  /** 当前击杀目标 id。 */
  targetId: number
  /** 生成计划时该目标的 hp。变了（中了一枪）⇒ 重算漂移站位。 */
  hpAt: number
  /** 当前导航目标 = 该目标的**对齐射击位**（不是敌人格）。 */
  cell: Cell
  /** 该射击位上射线的途经砖数（0 = 直接能打中）。诊断用。 */
  rayBrick: number
  /** 下一目标 id（无 = -1）。 */
  nextId: number
  /** 下一目标的对齐位（无 = null）。 */
  nextCell: Cell | null
  /** `nextCell` 的射线途经砖数。诊断用。 */
  nextRayBrick: number
  /**
   * 当前目标剩余 hp ≤ 单发伤害 ⇒ **下一发即杀**。此时不需要站着等子弹命中：
   * `lastFireAt` 一变（那一枪已经打出去了）就立刻转去 `nextCell`。
   */
  lethal: boolean
  /** 计划生成时玩家的 `tank.lastFire`（ms）。用来识别「那一枪已打出」。 */
  lastFireAt: number
}

/** 一个「对齐射击位」候选。 */
interface AlignPick {
  col: number
  row: number
  /** 玩家走到该格的通行代价（拍当量；砖 5）。 */
  travel: number
  /** 该格到敌人之间要打穿的砖数。 */
  rayBrick: number
  /** `travel + rayBrick × ETA_BRICK_COST`。 */
  cost: number
}

/**
 * (fc,fr) → (tc,tr) 的直线射界（只可能是同列或同行）。
 * 返回沿途（不含两端）砖数与是否被钢/水/基地硬挡。
 */
function rayInfo(
  w: World,
  fc: number,
  fr: number,
  tc: number,
  tr: number,
): { brick: number; hard: boolean } {
  let brick = 0
  if (fc === tc && fr !== tr) {
    const step = tr > fr ? 1 : -1
    for (let r = fr + step; r !== tr; r += step) {
      const t = w.tileMap.get(fc, r)
      if (t === 'brick') brick++
      else if (t === 'steel' || t === 'water' || t === 'base') return { brick, hard: true }
    }
  } else if (fr === tr && fc !== tc) {
    const step = tc > fc ? 1 : -1
    for (let c = fc + step; c !== tc; c += step) {
      const t = w.tileMap.get(c, fr)
      if (t === 'brick') brick++
      else if (t === 'steel' || t === 'water' || t === 'base') return { brick, hard: true }
    }
  } else {
    return { brick: 0, hard: true }
  }
  return { brick, hard: false }
}

/** 占位格（活着的敌车）；玩家自己的格不算阻挡（允许原地开火）。 */
function buildOccupancy(w: World): Uint8Array {
  const occ = new Uint8Array(N * N)
  const all = w.allTanks
  for (let i = 0; i < all.length; i++) {
    const t = all[i]!
    if (!t.alive || t.spawnTimer > 0 || t.isPlayer) continue
    const c = Math.round(t.x / CELL)
    const r = Math.round(t.y / CELL)
    if (c < 0 || r < 0 || c >= N || r >= N) continue
    occ[r * N + c] = 1
  }
  return occ
}

/** 坦克所在格（与 `tankCellImpl` 同式：`Math.round`，不是中心格 floor）。 */
function cellOf(t: Tank): { col: number; row: number } {
  return { col: Math.round(t.x / CELL), row: Math.round(t.y / CELL) }
}

/**
 * 敌人 (ec,er) 的全部可用对齐射击位（按 `cost` 升序）。
 * `field` 必须是**出发位置**的代价场。
 *
 * `rayMax` 是「能打中」的硬判据：射线上挡着超过这个数量的砖，等于要先挖一条
 * 走廊，那**不是**「最快能打中」。g=88 现场就是这条缺失——玩家 (10,8)、目标
 * (22,9)、选中的对齐格 (10,9) 同行相距 12 格、中间 11 块砖；旧打分只把这 11 块
 * 砖折成 `11 × 5 = 55` 拍（仅够子弹飞行），比任何绕路都便宜，于是窗口里挑了
 * 一个根本打不着的位，1171 拍一杀未取。上限内的砖另按「一发子弹 = 一个冷却」
 * 计价（见 `computePlan`）。
 */
function alignPicks(
  w: World,
  field: Uint8Array,
  occ: Uint8Array,
  ec: number,
  er: number,
  rayMax: number,
  rayCost: number,
  out: AlignPick[],
): void {
  out.length = 0
  const consider = (c: number, r: number): void => {
    if (c < 0 || r < 0 || c >= N || r >= N) return
    if (c === ec && r === er) return
    const idx = r * N + c
    if (occ[idx]) return
    const travel = field[idx]!
    if (travel >= ETA_UNREACHABLE) return
    const ray = rayInfo(w, c, r, ec, er)
    if (ray.hard) return
    if (ray.brick > rayMax) return
    out.push({ col: c, row: r, travel, rayBrick: ray.brick, cost: travel + ray.brick * rayCost })
  }
  for (let r = 0; r < N; r++) consider(ec, r)
  for (let c = 0; c < N; c++) consider(c, er)
  out.sort((a, b) => a.cost - b.cost || a.row - b.row || a.col - b.col)
}

/** 单一最省对齐位（供第二/三跳使用）。 */
function bestAlign(
  w: World,
  field: Uint8Array,
  occ: Uint8Array,
  ec: number,
  er: number,
  rayMax: number,
  rayCost: number,
  scratch: AlignPick[],
): AlignPick | null {
  alignPicks(w, field, occ, ec, er, rayMax, rayCost, scratch)
  return scratch.length > 0 ? scratch[0]! : null
}

/** 单发冷却帧数。 */
function shotFrames(self: GodAIInput, w: World): number {
  const p = self.controlledTank(w)
  return Math.max(3, Math.ceil(((p ? p.nextFireInterval : 0) || 0) / FRAME_MS))
}

/**
 * 打死 `t` 需要的帧数（发数口径与 `shotsToKill` 同源）。
 *
 * 曾经把弹道飞行并进来（`shots × max(冷却, 飞行)`），理由是「站在 12 格开外
 * 每发多飞 12 拍、DPS 腰斩」——物理上成立，**读数上无贡献**：1400 局配对
 * 加飞行项 −1.50pp vs 不加 −1.43pp（差 0.07pp，全池 SE 级别）。故不保留：
 * 「什么时候能打死」由 `shotsToKill` 决定，站位远近由通行代价与窗口利用率决定。
 */
function killFrames(self: GodAIInput, w: World, t: Tank): number {
  const shots = shotsToKill(t.hp ?? 1, w.rules.referenceDamage)
  return shots * shotFrames(self, w)
}

/** 玩家的 `lastFire` 时间戳（ms）；拿不到 = 0。 */
function playerLastFire(self: GodAIInput, w: World): number {
  const p = self.controlledTank(w)
  return p ? p.lastFire : 0
}

/** 代价场缓存（一次规划内复用）；超限退回玩家场，比曼哈顿准得多。 */
class FieldCache {
  private readonly m = new Map<number, Uint8Array>()
  readonly first: Uint8Array
  constructor(
    private readonly w: World,
    pc: number,
    pr: number,
  ) {
    this.first = buildCostField(w, pc, pr, true, ETA_BRICK_DIG_COST)
    this.m.set(pr * N + pc, this.first)
  }
  get(c: number, r: number): Uint8Array {
    const key = r * N + c
    const hit = this.m.get(key)
    if (hit) return hit
    if (this.m.size >= 12) return this.first
    const f = buildCostField(this.w, c, r, true, ETA_BRICK_DIG_COST)
    this.m.set(key, f)
    return f
  }
}

/**
 * 计算一份计划（只在失效时调用）。
 *
 * 目标函数：在候选首目标 A 与它的前 `MAX_FIRST_CELLS` 个对齐位之间，
 * 取 `a.cost + b.cost`（走到 A 的位 + 从该位到 B 的位）最小的组合，
 * 其中 B 是「从 a 出发最省代价的其他敌人」。这样站位天然朝下一个目标偏，
 * 冷却期就是移动时间（口径 ③④）。
 */
function computePlan(
  self: GodAIInput,
  w: World,
  playerCell: Cell,
  enemies: Tank[],
  freezeFrames: number,
): FreezePlanState | null {
  if (enemies.length === 0) return null
  const occ = buildOccupancy(w)
  const cache = new FieldCache(w, playerCell.col, playerCell.row)
  const F0 = cache.first

  // ① 威胁过滤
  let pool = enemies
  if (self.hasBase && self.params.freezeThreatEta > 0) {
    const baseField = buildEtaField(w)
    const threats: Tank[] = []
    for (let i = 0; i < enemies.length; i++) {
      if (etaAt(baseField, enemies[i]!) <= self.params.freezeThreatEta) threats.push(enemies[i]!)
    }
    if (threats.length > 0) pool = threats
  }
  if (pool === enemies && pool.length > MAX_POOL) {
    const sorted = pool
      .map((e) => {
        const ec = cellOf(e)
        return {
          e,
          d: Math.max(Math.abs(ec.col - playerCell.col), Math.abs(ec.row - playerCell.row)),
        }
      })
      .sort((a, b) => a.d - b.d)
    pool = sorted.slice(0, MAX_POOL).map((x) => x.e)
  }

  const depth = Math.max(1, self.params.freezePlanDepth)
  const rayMax = Math.max(0, self.params.freezePlanRayMax)
  const kShot = shotFrames(self, w)
  const cellsA: AlignPick[] = []
  const scratch: AlignPick[] = []
  let bestScore = -1
  let bestTotal = Infinity
  let bestA: Tank | null = null
  let bestCell: AlignPick | null = null
  let bestB: Tank | null = null
  let bestBCell: AlignPick | null = null

  for (let ai = 0; ai < pool.length; ai++) {
    const A = pool[ai]!
    const ac = cellOf(A)
    alignPicks(w, F0, occ, ac.col, ac.row, rayMax, kShot, cellsA)
    if (cellsA.length === 0) continue
    const nFirst = Math.min(MAX_FIRST_CELLS, cellsA.length)
    for (let ci = 0; ci < nFirst; ci++) {
      const a = cellsA[ci]!
      // 注意：射线上的砖已由 `alignPicks` 按 `kShot`/砖折进 `a.cost`（一块砖吃
      // 一发子弹），这里**不能**再叠加一次。
      const kA = killFrames(self, w, A)
      // 从 a 出发找最优第二目标
      const Fa = cache.get(a.col, a.row)
      let bBest: Tank | null = null
      let bCell: AlignPick | null = null
      let bTime = Infinity
      for (let bi = 0; bi < enemies.length; bi++) {
        const B = enemies[bi]!
        if (B === A) continue
        const bc = cellOf(B)
        const pick = bestAlign(w, Fa, occ, bc.col, bc.row, rayMax, kShot, scratch)
        if (!pick) continue
        const tB = pick.cost
        if (tB < bTime) {
          bTime = tB
          bCell = pick
          bBest = B
        }
      }
      // 第三跳只看存在性（深度 ≥3 时才算），用于「窗口能杀几个」
      let cCost = Infinity
      if (depth >= 3 && bBest && bCell) {
        const Fb = cache.get(bCell.col, bCell.row)
        for (let ci2 = 0; ci2 < enemies.length; ci2++) {
          const C = enemies[ci2]!
          if (C === A || C === bBest) continue
          const cc = cellOf(C)
          const pick = bestAlign(w, Fb, occ, cc.col, cc.row, rayMax, kShot, scratch)
          if (!pick) continue
          const tot = pick.cost + killFrames(self, w, C)
          if (tot < cCost) cCost = tot
        }
      }
      // 本窗口能杀几个
      let t = a.cost + kA
      let kills = t <= freezeFrames ? 1 : 0
      if (kills === 1 && bBest && bCell) {
        t += bTime + killFrames(self, w, bBest)
        if (t <= freezeFrames) {
          kills = 2
          if (cCost !== Infinity && t + cCost <= freezeFrames) kills = 3
        }
      }
      // 同「能杀几个」时，取**两跳位移总代价**最小的方案（走到 A 的位 + 从该位到
      // B 的位）：站位因此天然朝下一目标偏（口径③④）。注意这里**不含**击杀帧数
      // ——试过把 `kA`/`bkB` 折进来（= 同时偏好残血目标），1400 局 −1.50pp，
      // 与本式 −1.43pp 同级，不引入。
      const total = a.cost + (bCell ? bTime : 0)
      if (kills > bestScore || (kills === bestScore && total < bestTotal)) {
        bestScore = kills
        bestTotal = total
        bestA = A
        bestCell = a
        bestB = bBest
        bestBCell = bCell
      }
    }
  }
  if (!bestA || !bestCell) return null
  return {
    timerAt: w.freezeTimer,
    targetId: bestA.id,
    hpAt: bestA.hp ?? 0,
    cell: { col: bestCell.col, row: bestCell.row },
    rayBrick: bestCell.rayBrick,
    nextId: bestB ? bestB.id : -1,
    nextCell: bestBCell ? { col: bestBCell.col, row: bestBCell.row } : null,
    nextRayBrick: bestBCell ? bestBCell.rayBrick : 0,
    lethal: shotsToKill(bestA.hp ?? 1, w.rules.referenceDamage) === 1,
    lastFireAt: playerLastFire(self, w),
  }
}

/**
 * 冰冻窗口的导航目标。返回**对齐射击位**（不是敌人格）：让玩家停在打得到
 * 的位置，而不是走进敌人。
 *
 * 全部候选都无对齐位（射界被硬挡 / 不可达）⇒ 返回 null，调用方回退旧逻辑。
 */
export function freezePlanTarget(
  self: GodAIInput,
  w: World,
  playerCell: Cell,
  enemies: Tank[],
): Cell | null {
  if (enemies.length === 0) return null
  const freezeFrames = Math.floor(w.freezeTimer / FRAME_MS)
  if (freezeFrames <= 0) return null
  // 模式 2（威胁门控）：只在「真有敌人逼近基地」时接管，其余窗口完全回退旧逻辑。
  // 理由：窗口内的击杀数已经和旧逻辑持平（105.3 vs 105.6 /千冻结采样），能带来
  // 增益的只剩口径 ① 本身；无威胁时接管 = 白冒一层风险。
  if (self.params.freezePlanMode === 2 && !hasBaseThreat(self, w, enemies)) return null

  const prev = self._fzPlan
  let target: Tank | null = null
  let needReplan = true
  // `freezeTimer` 逐帧递减、只在**拾取新冰冻**时变大 ⇒ `timer ≤ 计划时值` 就是
  // 同一个窗口。反过来写会让「每拍都判定窗口变了」，退化成 v1 的每拍重算。
  if (prev && w.freezeTimer <= prev.timerAt) {
    // 目标还活着、且 hp 没变（没中枪）⇒ 沿用已提交的站位，避免每拍漂移。
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i]!
      if (e.id === prev.targetId && (e.hp ?? 0) === prev.hpAt) {
        target = e
        needReplan = false
        break
      }
    }
    // 提前交接：目标已经「一发即杀」，而那一发**已经打在它身上** ⇒ 不必站着等
    // 命中/击杀，立刻把下一个目标提升为当前目标并直接开走（口径 ④ 的最后一段）。
    //
    // 实测备注：曾要求「这一枪确实打 A」（与 A 同轴 + 射界无硬挡无砖）才交接，
    // 理由是 g=76 里 t=2879 交接掉 hp40 的 id2、到 t=3601 它还活着 —— 但加这个门
    // 反而更差（1400 局 −1.71pp vs 松判据 −1.36pp）：执行器本来就朝
    // `_lastSelectTargetId` 开火，过严的门只是把「开火即走」拖成「站到对齐才走」。
    if (target && !needReplan && prev.lethal && prev.nextId >= 0 && prev.nextCell) {
      const lastFire = playerLastFire(self, w)
      if (lastFire !== prev.lastFireAt) {
        let nb: Tank | null = null
        for (let i = 0; i < enemies.length; i++) {
          if (enemies[i]!.id === prev.nextId) {
            nb = enemies[i]!
            break
          }
        }
        if (nb) {
          // A 的死亡不再触发重算（它已经在路上），B 中枪 / 续期 / 解冻照常触发。
          self._fzPlan = {
            timerAt: prev.timerAt,
            targetId: nb.id,
            hpAt: nb.hp ?? 0,
            cell: prev.nextCell,
            rayBrick: prev.nextRayBrick,
            nextId: -1,
            nextCell: null,
            nextRayBrick: 0,
            lethal: shotsToKill(nb.hp ?? 1, w.rules.referenceDamage) === 1,
            lastFireAt: lastFire,
          }
          self._lastSelectTargetId = nb.id
          if (process.env.FZ_DEBUG === '1') {
            console.error(
              `[fz] t=${w.frame} HANDOFF a=${prev.targetId}(hp${prev.hpAt}≤一发)` +
                ` → b=${nb.id}@(${prev.nextCell.col},${prev.nextCell.row})` +
                ` p=(${playerCell.col},${playerCell.row})`,
            )
          }
          return prev.nextCell
        }
      }
    }
  }

  if (needReplan) {
    const plan = computePlan(self, w, playerCell, enemies, freezeFrames)
    if (!plan) {
      self._fzPlan = null
      if (process.env.FZ_DEBUG === '1') {
        console.error(`[fz] t=${w.frame} REPLAN-null p=(${playerCell.col},${playerCell.row})`)
      }
      return null
    }
    self._fzPlan = plan
    if (process.env.FZ_DEBUG === '1') {
      let tc = { col: -1, row: -1 }
      for (let i = 0; i < enemies.length; i++) {
        if (enemies[i]!.id === plan.targetId) tc = cellOf(enemies[i]!)
      }
      const all = enemies
        .map((e) => {
          const c = cellOf(e)
          return `id${e.id}@(${c.col},${c.row})hp${e.hp}`
        })
        .join(' ')
      console.error(
        `[fz] t=${w.frame} REPLAN p=(${playerCell.col},${playerCell.row})` +
          ` tgt=${plan.targetId}@(${tc.col},${tc.row}) cell=(${plan.cell.col},${plan.cell.row})` +
          ` rb=${plan.rayBrick}` +
          ` eta=${self.params.freezeThreatEta},${self.params.freezePlanRayMax},${self.params.freezePlanDepth}` +
          ` next=${plan.nextId}@(${plan.nextCell ? plan.nextCell.col + ',' + plan.nextCell.row : '-'})` +
          ` timer=${Math.round(w.freezeTimer)} | ${all}`,
      )
    }
    self._lastSelectTargetId = plan.targetId
    if (shouldPressIn(w, playerCell, plan.targetId, enemies)) {
      const ac = cellOf(findById(enemies, plan.targetId)!)
      if (process.env.FZ_DEBUG === '1') {
        console.error(`[fz] t=${w.frame} PRESSIN -> (${ac.col},${ac.row})`)
      }
      return { col: ac.col, row: ac.row }
    }
    return plan.cell
  }

  self._lastSelectTargetId = target!.id
  if (shouldPressIn(w, playerCell, target!.id, enemies)) {
    const ac = cellOf(target!)
    if (process.env.FZ_DEBUG === '1') {
      console.error(`[fz] t=${w.frame} PRESSIN -> (${ac.col},${ac.row})`)
    }
    return { col: ac.col, row: ac.row }
  }
  return prev!.cell
}

/** 是否存在「逼近基地」的敌人（`freezeThreatEta` 口径；0 = 关闭 ⇒ 恒 true）。 */
function hasBaseThreat(self: GodAIInput, w: World, enemies: Tank[]): boolean {
  if (!self.hasBase) return false
  const eta = self.params.freezeThreatEta
  if (eta <= 0) return true
  const field = buildEtaField(w)
  for (let i = 0; i < enemies.length; i++) if (etaAt(field, enemies[i]!) <= eta) return true
  return false
}

/** 找 id 对应的敌人（找不到 = null）。 */
function findById(list: Tank[], id: number): Tank | null {
  for (let i = 0; i < list.length; i++) if (list[i]!.id === id) return list[i]!
  return null
}

/**
 * 「已经能打中就别停」—— 返回 true 时应把导航目标换成**敌人格**（压上去）。
 *
 * 为什么必须这样（hard 口径，2026-12-04 用户纠正）：
 *   · hard 是 `fireModel==='cooldown'`，纯时间门，子弹在飞也能开下一发 ⇒ 射速
 *     与距离无关，所以「停在远方对射」不会损失射速。
 *   · 但子弹沿 `tank.dir` 出去，而玩家的 `dir` **只跟随移动请求**（
 *     `SimulationCombat` 的 `applyTurnCooldown` 读 `prevMoveDir`）：停下的车没有任何
 *     东西能让它转向。更要命的是转身被 200ms 冷却拒绝时，玩家侧那一枪**直接不打**
 *     （`SimulationCombat.ts:310`，P′-4c P4）。
 *   ⇒ 停在射击位 = 朝向锁死 + 一半的枪被转身冷却吃掉。实测 40 局冰冻窗口内：
 *     旧逻辑「压上去」命中 278 + 凿砖 97，本模块「停下对射」命中 242 + 凿砖 77
 *     （每采样 −11%），窗口内击杀 111 vs 99。
 *
 * 判据：与目标同轴、射界无硬挡且无砖（= 现在这一枪就打在它身上）。此时继续朝它
 * 压过去不会破坏对齐（同轴直线），却能让 `dir` 一直指着它。
 */
function shouldPressIn(w: World, playerCell: Cell, targetId: number, enemies: Tank[]): boolean {
  const t = findById(enemies, targetId)
  if (!t) return false
  const tc = cellOf(t)
  if (tc.col === playerCell.col && tc.row === playerCell.row) return true
  const ray = rayInfo(w, playerCell.col, playerCell.row, tc.col, tc.row)
  return !ray.hard && ray.brick === 0
}
