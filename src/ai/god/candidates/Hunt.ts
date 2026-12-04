// candidates/Hunt.ts — the hunt candidate body.
// Extracted verbatim from think.ts (plan/refactor.trae.md §3.4):
// the M1 evaluate() closure became this named function; behavior
// is byte-identical (per-tick determinism gate).
import { type Direction, BASE_POS, CELL, GRID } from '../../../constants'
import { ALL_DIRS } from '../../../utils/direction'
import { type Cell } from '../../../utils/grid-search'
import { type GodAIInput, recordBranch } from '../../GodAIInput'
import { travelFireDetourDir } from '../ActionCandidates'
import { type Candidate, type DecisionContext, ACTION_WEIGHTS } from '../DecisionCore'
import { survivalPressure } from '../EnemyModel'
import { scanAheadImpl, shouldFireBreakThroughImpl } from '../FireControl'
import {
  iceGlideAdjust,
  pursuitTailDirImpl,
  pursuitTailTargetCell,
  PURSUIT_TAIL_HOLD,
} from '../Navigator'
import { carveFireAheadImpl, carvePathInfoCached, findCarveEscapeImpl } from '../PathCarve'
import { enemyCanBreachRing, enemyCanShootBase } from '../SmartThreatModel'
import {
  bulletLaneClearImpl,
  findCloseEnemyImpl,
  playerFasterThanImpl,
  safePerpDodgeImpl,
} from '../ThreatAssessor'
import { MAP_CENTER, isDualCentralBreachHoldP1 } from '../candidates/shared'

import { manhattan } from '../../../utils/helpers'

import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { findPathThreatImpl } from '../ThreatAssessor'

function tryTravelFireDetour(
  self: GodAIInput,
  ctx: DecisionContext,
  pc: { col: number; row: number },
): boolean {
  const { w, p, onCooldown } = ctx
  // §217 (open-test round 2): travel-phase fire-line detour — an aligned,
  // ray-clear, off-cooldown killable target (csb/cbr/base band) one turn
  // away beats continuing the nav plan: turn + fire this tick (cost: one
  // turn window, killSlack > 13 guarantees the kill wins the deadline).
  // Inside HUNT → dodge/interceptBase/aggro/pickup all evaluate above and
  // preempt it; pure geometry (no RNG perturbation), S30s27-safe (corridor
  // + fireRayBlocked). Mode 0 = OFF (byte-identical).
  if (self.params.fireLineDetourMode > 0 && !onCooldown) {
    const detourList = self._enemies.length > 0 ? self._enemies : w.tanks
    const detourDir = travelFireDetourDir(
      w,
      p,
      pc,
      detourList,
      self._lastSelectTargetId,
      (t) => {
        if (enemyCanShootBase(self, t) || enemyCanBreachRing(self, t)) return true
        // Scalar center-cell math (§14.1 — no per-tick object allocation in
        // the M5 callback; same center-floor semantics as tankCenterCell).
        const tcCol = Math.floor((t.x + t.w / 2) / CELL)
        const tcRow = Math.floor((t.y + t.h / 2) / CELL)
        return tcRow >= BASE_POS.row - 4 && Math.abs(tcCol - BASE_POS.col) <= 6
      },
      self.params.fireLineDetourMinSlack,
    )
    if (detourDir) {
      self._moveDir = detourDir
      self._fire = self.rng.next() >= self.params.aimError
      recordBranch(self, 'navigate')
      return true
    }
  }
  return false
}

/**
 * §162 carve-dig START + active-session step (§3.7 extraction; body verbatim).
 * Returns true when HUNT commits this tick; false = fall through to normal HUNT.
 */
function runCarveDig(
  self: GodAIInput,
  ctx: DecisionContext,
  pc: { col: number; row: number },
): boolean {
  const { p, pcx, pcy, onCooldown } = ctx
  // §162: carve-dig START — the player is pixel-blocked (endFrame stuck
  // detector: moved < carveDigBlockThreshold px for carveDigBlockTicks
  // ticks, i.e. wall-blocked / sealed-pocket oscillation). The cell-level
  // navStuck counter can NOT detect this: playerCell() is the tank CENTER
  // and a pocket bounce of 128↔136px flips it 8↔9, resetting the counter
  // every few ticks. Runs whenever HUNT evaluates; only starts when a
  // NON-corridor carve-safe dig path to an escape target exists.
  const digStartStuck =
    self.params.navBreakStuck > 0 &&
    !self._carveDigActive &&
    self._digBlockTicks >= self.params.carveDigBlockTicks
  if (digStartStuck) {
    const escape = findCarveEscapeImpl(self, pc)
    if (escape) {
      const info = carvePathInfoCached(self, pc, escape)
      if (info.path && info.path.length > 0 && !info.corridor) {
        self._carveDigActive = true
        self._carveDigTicks = 0
        self._carveDigTarget = escape
        self._moveDir = info.path[0]
        self._fire = !onCooldown && carveFireAheadImpl(self, pcx, pcy, info.path[0])
        recordBranch(self, 'navigate')
        return true
      }
    }
  }
  // §162: active carve-dig session — persist across navStuck resets (a
  // fresh cell clears _navStuckTicks, which would otherwise kill a
  // multi-cell dig). Follow the exact-ring-safe carve path toward the
  // escape target until the pocket is exited (corridor opens / path
  // empties) or the session times out.
  if (self._carveDigActive && self.params.navBreakStuck > 0) {
    self._carveDigTicks++
    const target = self._carveDigTarget
    const info = target ? carvePathInfoCached(self, pc, target) : null
    const dig = info && info.path
    const done =
      !dig ||
      dig.length === 0 ||
      (info !== null && info.corridor) ||
      self._carveDigTicks > self.params.carveDigMaxTicks
    if (done) {
      // Dig complete (smooth route now open) / unreachable / timed out —
      // fall through to normal HUNT.
      self._carveDigActive = false
      self._carveDigTicks = 0
      self._carveDigTarget = null
      // §182: Reset pixel-stuck counter to prevent immediate carve-dig
      // re-start, giving the §182 face-enemy fallback a 90-tick window.
      self._digBlockTicks = 0
    } else {
      const d = dig[0]
      self._moveDir = d
      if (self.canMoveDir(p, d)) {
        self._fire = !onCooldown && self.shouldFireInDir(pcx, pcy, d)
      } else if (carveFireAheadImpl(self, pcx, pcy, d)) {
        // Wall ahead is carve-safe (exact ring R5/R6 re-verified) — fire
        // to break it. Bypasses shouldFireBreakThrough's wide-box gate.
        self._fire = !onCooldown
      } else {
        // Path step became unbreakable (terrain changed) — abandon the
        // dig and fall through to normal HUNT.
        self._carveDigActive = false
        self._carveDigTicks = 0
        self._carveDigTarget = null
        self._moveDir = null
        // §182: Reset pixel-stuck counter to prevent immediate carve-dig
        // re-start, giving the §182 face-enemy fallback a 90-tick window.
        self._digBlockTicks = 0
      }
      if (self._carveDigActive) {
        recordBranch(self, 'navigate')
        return true
      }
    }
  }
  return false
}

/**
 * §168 nav-stuck zone update + escape-suppression window + §161 carve-yield
 * (§3.7 extraction; body verbatim). Returns the navStuck verdict for this tick.
 */
function updateNavStuckState(
  self: GodAIInput,
  w: World,
  pc: { col: number; row: number },
): boolean {
  // §168: navStuckZone — exact-cell comparison is defeated by sub-pixel
  // jitter: playerCell() is the tank CENTER and a 1px bounce across a
  // cell boundary flips it (e.g. S34 s8: y 87.02↔88.10 → center (4,5)↔
  // (4,6) every ~6 ticks), resetting the counter before it can ever
  // reach navStuckTicks. The ±1 zone check is the §152 aggNavStuckTicks
  // pattern — jitter stays inside the zone, real movement leaves it.
  // §3.4: cell/ticks live in the shared _navStuckTrack shape, but the KILL
  // BASELINE deliberately stays aliased to Engage's _campTrack.killsAtStart —
  // a pre-existing cross-candidate coupling whose decoupling changes escape
  // timing (caught by the determinism gate). Hence the inline form instead of
  // updateStuckTrack, which owns its own baseline in its fresh-cell branch.
  const zone168 = self.params.navStuckZone > 0
  const st = self._navStuckTrack
  if (
    st.cell &&
    (zone168
      ? Math.abs(st.cell.col - pc.col) <= 1 && Math.abs(st.cell.row - pc.row) <= 1
      : st.cell.col === pc.col && st.cell.row === pc.row)
  ) {
    st.ticks++
  } else {
    st.cell = { col: pc.col, row: pc.row }
    st.ticks = 1
  }

  // Reset stuck timer when a kill happens (player is making progress).
  if (st.ticks > 1 && w.killCount !== self._campTrack.killsAtStart) {
    st.ticks = 1
    self._campTrack.killsAtStart = w.killCount
  }

  let navStuck = st.ticks > self.params.navStuckTicks
  // §168: escape suppression window — triggering the escape once is not
  // enough: leaving the zone resets the counter, and the still-oscillating
  // target selection pulls the player straight back into the same spot
  // (S34 s8: escaped 3 cells up at t748, back in the pin by t800). After
  // a trigger, keep escaping for navStuckSuppressTicks HUNT evaluations
  // (the §152 window pattern) so the player actually clears the region.
  if (
    navStuck &&
    self.params.navStuckZone > 0 &&
    self.params.navStuckSuppressTicks > 0 &&
    st.suppress <= 0
  ) {
    st.suppress = self.params.navStuckSuppressTicks
    st.cell = null
    st.ticks = 0
  } else if (st.suppress > 0) {
    st.suppress--
    navStuck = true
  }

  // §161: When CARVE_PATH is enabled and the player is in the carve zone
  // (lower half), defer to CARVE_PATH — the center escape would pull the
  // player out of the pocket before CARVE_PATH can engage.
  if (navStuck && self.params.carvePathMode > 0 && pc.row >= self.params.carveLowerRow) {
    navStuck = false
    self._navStuckTrack.suppress = 0
  }
  return navStuck
}

/**
 * §190 pixel-stuck direct-move fallback (§3.7 extraction; body verbatim).
 */
function tryPixelStuckDirectMove(
  self: GodAIInput,
  ctx: DecisionContext,
  pc: { col: number; row: number },
): boolean {
  const { p, pcx, pcy, onCooldown } = ctx
  // §190: pixel-stuck fallback — when the player has been pixel-stuck for
  // >= pixelStuckDirectMoveTicks and no carve-dig is active, bypass A*
  // pathfinding and use directMove. With replanInterval=1 (default on hard),
  // A* recomputes every tick and target movement invalidates the replan
  // cache — the first step oscillates between directions, and the turn
  // cooldown creates a back-and-forth with zero net progress. directMove
  // picks a stable direction based on the target's relative position,
  // breaking the oscillation cycle.
  // Root cause: S35@seed10 (30.6s stuck at (1,25)), S2@seed13 (28s),
  // S17@seed12 (30.9s), S31@seed9 (11.6s).
  // GATED OFF BY DEFAULT (pixelStuckDirectMoveTicks: 0) since 2026-08-13:
  // paired A/B on --difficulty hard proved it is net-negative (suite
  // 0.5308 ON → 0.5363 OFF, p=0.0185) and failed to help its own target
  // seeds. Set the param > 0 to re-enable; threshold should sit above the
  // nav-stuck escape (180 ticks = 3s) and below the 10s alert threshold.
  if (
    self.params.pixelStuckDirectMoveTicks > 0 &&
    !self._carveDigActive &&
    self._digBlockTicks >= self.params.pixelStuckDirectMoveTicks
  ) {
    self._moveDir = self.directMove(pc)
    if (!self._moveDir) {
      // directMove failed — try any passable direction to get moving.
      for (let di = 0; di < ALL_DIRS.length; di++) {
        if (self.canMoveDir(p, ALL_DIRS[di])) {
          self._moveDir = ALL_DIRS[di]
          break
        }
      }
    }
    // Break-through fire if the chosen direction is blocked by terrain.
    if (self._moveDir && !self.canMoveDir(p, self._moveDir)) {
      const bs = scanAheadImpl(self, pcx, pcy, self._moveDir)
      const lvl = p.level ?? 0
      if (shouldFireBreakThroughImpl(bs, lvl, self.params.steelFireGate)) {
        self._fire = !onCooldown
      }
    } else {
      self._fire = !onCooldown && self.shouldFireInDir(pcx, pcy, self._moveDir ?? p.dir)
    }
    recordBranch(self, 'navigate')
    return true
  }
  return false
}

/**
 * Nav-target selection for HUNT (§3.7 extraction; body verbatim): nav-stuck
 * center/defense escape (P3.1/§179), M3 survival retreat, else selectTarget.
 */
/**
 * 追尾入车道（`huntLaneAlignMode=1`，2026-12-04）。
 *
 * 病灶：A* 走走廊（`Navigator` §177 注释原文：*"A* routes AROUND walls through
 * corridors, so P2 never ends up on an enemy's row/column on open ground"*），
 * 于是长距离追击永远差一个斜角。实测 700 局：玩家与最近敌同轴率 **20.1%**，
 * 首个威胁敌追踪 975 拍里同轴累计只有 **90 拍（9.2%）**——射程全图也没用，方向不对。
 *
 * 修法：把导航目标从「敌人所在格」换成「**预测**同轴的中间点」。
 *
 * **预测而不是现状**（2026-12-04 第二版）：
 *   · 朝 up/down 的敌车，**列**在运动中是稳定的（它只会沿该列前后走）⇒ 去对齐列；
 *   · 朝 left/right 的敌车，**行**稳定 ⇒ 去对齐行；
 *   · 但前方被挡（钢/水/基地/边界）时它必须转轴 ⇒ 转向后它沿**当前所在的行/列**走，
 *     所以这时要反过来对齐「当前那条横/竖线」。
 *
 * 障碍距离就是转向概率的量化：`blocked ≤ laneAlignBlockCells`（默认 2 格）视作
 * 「多半要转」，直接按转向后的轴对齐；更远则按直行对齐（相当于 P(转) < 0.5 的分界）。
 *
 * 三条护栏（都不改已被实测确定的有益行为）：
 *   · 已同轴 ⇒ 原样返回；
 *   · **不设距离门槛**：近战同样先入轴再打（2026-12-04 用户裁定；此前
 *     `navDist ≤ 5` 回退给 directMove，实测同轴率只动 0.5pp）；
 *   · 投影格是钢/水 ⇒ 原样返回（不可通行，A* 会失败）；砖可以打穿，放行。
 */
function laneAlignTarget(self: GodAIInput, pc: Cell, tgt: Cell): Cell {
  const tk = targetTankFor(self, tgt)
  if (!tk) {
    // 拿不到目标车 ⇒ 无法预测，退回「选更近的轴」的静态投影。
    if (pc.col === tgt.col || pc.row === tgt.row) return tgt
    return pickAxisCell(
      self,
      pc,
      tgt,
      Math.abs(pc.col - tgt.col) <= Math.abs(pc.row - tgt.row) ? 'col' : 'row',
    )
  }
  // **预测**同轴：用朝向 + 速度求「相遇格」，不是敌人当前所在格。
  const ep = interceptCell(self, pc, tk)
  // 预测点上已经同轴 ⇒ 玩家只要沿当前轴推进就会撞上它，不必换目标。
  if (pc.col === ep.col || pc.row === ep.row) return tgt
  const prefer = laneAlignAxis(self, tk)
  return pickAxisCell(self, pc, ep, prefer)
}

/** `selectTarget` 的目标车（位置必须与 `tgt` 一致，否则说明目标被别的逻辑改写）。 */
function targetTankFor(self: GodAIInput, tgt: Cell): Tank | null {
  const id = self._lastSelectTargetId
  if (id < 0) return null
  const tanks = self.world.tanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (t.id !== id || !t.alive) continue
    // 必须与 `tankCellImpl` 同式（Math.round，不是中心格）——2026-12-04 踩过：
    // 用中心格校验永不匹配，整个预测分支静默退化成「选更近的轴」。
    const c = Math.round(t.x / CELL)
    const r = Math.round(t.y / CELL)
    return c === tgt.col && r === tgt.row ? t : null
  }
  return null
}

/** 把对齐轴落成一个具体的投影格（不可通行则退回原目标）。 */
function pickAxisCell(self: GodAIInput, pc: Cell, ep: Cell, prefer: 'col' | 'row'): Cell {
  const cand: Cell = prefer === 'col' ? { col: ep.col, row: pc.row } : { col: pc.col, row: ep.row }
  const tile = self.world.tileMap.get(cand.col, cand.row)
  if (tile === 'steel' || tile === 'water') return ep
  return cand
}

/** 敌方坦克按 `dir` 与 `speed` 走 `ticks` 拍后的格；`blocked` = 被硬阻挡提前停下。 */
function predictEnemyCell(
  self: GodAIInput,
  tk: Tank,
  ticks: number,
): { col: number; row: number; blocked: boolean } {
  const dx = tk.dir === 'left' ? -1 : tk.dir === 'right' ? 1 : 0
  const dy = tk.dir === 'up' ? -1 : tk.dir === 'down' ? 1 : 0
  let col = Math.round(tk.x / CELL)
  let row = Math.round(tk.y / CELL)
  if (dx === 0 && dy === 0) return { col, row, blocked: false }
  const step = Math.max(1, tk.speed) // px/拍（FireControl.ts:506 同口径：距离/speed = 拍）
  let fx = tk.x
  let fy = tk.y
  for (let i = 0; i < ticks; i++) {
    const nx = fx + dx * step
    const ny = fy + dy * step
    const nc = Math.round(nx / CELL)
    const nr = Math.round(ny / CELL)
    if (nc < 0 || nr < 0 || nc >= GRID || nr >= GRID) return { col, row, blocked: true }
    const tile = self.world.tileMap.get(nc, nr)
    if (tile === 'steel' || tile === 'water' || tile === 'base') return { col, row, blocked: true }
    fx = nx
    fy = ny
    col = nc
    row = nr
  }
  return { col, row, blocked: false }
}

/**
 * 相遇格：迭代求 `t ≈ 玩家到敌(t) 的距离`，收敛后返回敌人在 t 拍后的位置。
 *
 * 这是「用速度预测」的核心——静态投影（用敌人**当前**格）在长距离追击里必然过时，
 * 玩家走 10–30 拍过去敌人早转向了（实测追踪时长被拉长 20%）。
 */
function interceptCell(self: GodAIInput, pc: Cell, tk: Tank): Cell {
  let t = manhattan(pc.col, pc.row, Math.round(tk.x / CELL), Math.round(tk.y / CELL))
  let ep = predictEnemyCell(self, tk, t)
  for (let i = 0; i < 3; i++) {
    const nt = manhattan(pc.col, pc.row, ep.col, ep.row)
    if (nt === t) break
    t = nt
    ep = predictEnemyCell(self, tk, t)
  }
  return { col: ep.col, row: ep.row }
}

/**
 * 该对齐哪一个轴（用**预测格** `ep` 与目标车朝向）。
 */
function laneAlignAxis(self: GodAIInput, tk: Tank): 'col' | 'row' {
  const horizontal = tk.dir === 'left' || tk.dir === 'right'
  const ahead = predictEnemyCell(self, tk, self.params.laneAlignBlockCells)
  if (ahead.blocked) {
    // 到预测点之前就被挡 ⇒ 它必须转轴 ⇒ 转向后沿「当前这条行/列」运动。
    // 朝 up/down 被挡 ⇒ 转横向 ⇒ 行稳定 ⇒ 对齐行。
    return horizontal ? 'col' : 'row'
  }
  // 前方通畅 ⇒ 它保持朝向 ⇒ 运动轴不变。朝 up/down ⇒ 列稳定。
  return horizontal ? 'row' : 'col'
}

function selectHuntNavTarget(
  self: GodAIInput,
  w: World,
  pc: { col: number; row: number },
  navStuck: boolean,
): Cell | null {
  let navTarget: Cell | null
  // P3.1: When nav-stuck triggers, only go to center if the player is
  // NOT already at/near center (target == current cell → deadlock, the S9
  // root cause). When already at center, chase the nearest enemy directly.
  const distToCenter = manhattan(pc.col, pc.row, MAP_CENTER.col, MAP_CENTER.row)
  const stuckAtCenter = distToCenter <= 2
  // M3 (survivalRiskWeight, P0-3 命数盲 fix): on the last lives (survival
  // pressure active), the HUNT candidate retreats to the defense position
  // instead of deep-hunting — the AI stops chasing far enemies it cannot
  // afford to die for. The defense position is the default defensive hold
  // (getDefaultDefensePosition: base column, defenseRowOffset above base).
  // Gated: only when the risk weight is > 0 AND the player is far from the
  // base (close to base, normal hunt/defense interplay is fine). 0 at
  // default ⇒ byte-identical to pre-M3.
  const survivalRetreat =
    self.params.survivalRiskWeight > 0 &&
    survivalPressure(self) > 0 &&
    manhattan(pc.col, pc.row, BASE_POS.col, BASE_POS.row) > self.params.baseRaceRangeCells
  if (navStuck && !stuckAtCenter) {
    // §179 (autopsy seed6 失误 B/C): when baseHp is critically low, the
    // navStuck escape must go to the DEFENSE POSITION, not map center.
    // The autopsy showed both tanks stuck at (18,6)/(21,6) for 18 seconds
    // while the base dropped 48→12→0 — the center escape pulled them to
    // (12,12) but target jitter sent them right back to the top-right.
    // Escaping to base defense breaks the oscillation cycle.
    if (
      self.params.emergencyBaseHpFrac > 0 &&
      self.hasBase &&
      w.spectateDual &&
      w.baseHp <= self.params.emergencyBaseHpFrac * w.baseMaxHp
    ) {
      navTarget = self.getDefaultDefensePosition()
    } else {
      navTarget = MAP_CENTER
    }
  } else if (survivalRetreat && self.hasBase) {
    navTarget = self.getDefaultDefensePosition()
  } else {
    const raw = self.selectTarget(pc)
    navTarget = raw && self.params.huntLaneAlignMode > 0 ? laneAlignTarget(self, pc, raw) : raw
  }
  return navTarget
}

/**
 * HUNT 不可达降级（2026-12-04，`huntDegradeMode > 0`）：
 * A*（followPath）与 directMove 都返回 null 时——
 *   ① 换「排除上一次选中目标后的最近敌」再试 navigate/directMove；
 *   ② 仍失败则任选一个可走方向（避免整窗零请求）。
 * 判据来源：`tmp/hard0/idle-attrib.txt` —— 76.3% 的 ≥30 拍零位移段 `_moveDir === null`，
 * 且 `navigate` 分支占卡住拍的 78%。`huntDegradeMode=0` ⇒ 逐字节不变（God 默认链）。
 */
function huntDegradeDir(
  self: GodAIInput,
  p: Tank,
  pc: { col: number; row: number },
): Direction | null {
  // ① 贴脸（目标与玩家同格）优先：朝目标所在格的方向挤出去，而不是换目标。
  //    这是 200 局打标的头号形态（`close:ok` 63% + 逐拍抖动，`Navigator.ts:535`
  //    在 target==player 时返回 null）。
  const tanks0 = self.world.tanks
  let touch: Tank | null = null
  for (let i = 0; i < tanks0.length; i++) {
    const t = tanks0[i]!
    if (!t.alive || t.isPlayer || t.spawnTimer > 0) continue
    const tc = self.tankCell(t)
    if (tc.col === pc.col && tc.row === pc.row) {
      touch = t
      break
    }
  }
  if (touch) {
    // 同格 ⇒ 方向由像素差决定；完全重叠时朝上一拍朝向的反方向挤开。
    const pdx = touch.x - p.x
    const pdy = touch.y - p.y
    const prefA: Direction | null =
      Math.abs(pdy) >= Math.abs(pdx) && pdy !== 0
        ? pdy > 0
          ? 'down'
          : 'up'
        : pdx !== 0
          ? pdx > 0
            ? 'right'
            : 'left'
          : null
    const prefB: Direction | null =
      prefA === 'up' || prefA === 'down'
        ? pdx > 0
          ? 'right'
          : pdx < 0
            ? 'left'
            : null
        : pdy > 0
          ? 'down'
          : pdy < 0
            ? 'up'
            : null
    if (prefA && self.canMoveDir(p, prefA)) return prefA
    if (prefB && self.canMoveDir(p, prefB)) return prefB
    for (const d of ALL_DIRS) if (self.canMoveDir(p, d)) return d
    return null
  }
  const skipId = self._lastSelectTargetId
  let best: Tank | null = null
  let bestD = Number.POSITIVE_INFINITY
  const tanks = self.world.tanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.isPlayer || t.spawnTimer > 0 || t.id === skipId) continue
    const tc = self.tankCell(t)
    const d = manhattan(pc.col, pc.row, tc.col, tc.row)
    if (d < bestD) {
      bestD = d
      best = t
    }
  }
  if (best) {
    const tc = self.tankCell(best)
    const dir = self.navigateTowards(tc) ?? self.directMove(tc)
    if (dir) return dir
  }
  for (const d of ALL_DIRS) {
    if (self.canMoveDir(p, d)) return d
  }
  return null
}

/**
 * Movement-selection chain for HUNT (§3.7 extraction; body verbatim): stuck
 * escapes, direct-move ranges, §177/§181 dual-breach variants, long-range A*.
 * Writes self._moveDir only.
 */
function pickHuntMoveDir(
  self: GodAIInput,
  ctx: DecisionContext,
  pc: { col: number; row: number },
  navTarget: Cell | null,
  navDist: number,
  navStuck: boolean,
): void {
  const { p } = ctx
  // 2026-12-04 诊断：逐赋值点打标（params.huntMoveTag > 0 时才写，纯读不影响决策）。
  let tag = 'unknown'
  // P3.1: recompute (same formula as selectHuntNavTarget — cheap, pure).
  const stuckAtCenter = manhattan(pc.col, pc.row, MAP_CENTER.col, MAP_CENTER.row) <= 2
  if (navStuck && !stuckAtCenter) {
    tag = 'stuck-noncenter'
    // P2.2: Stuck too long — break the loop. Try A* to center first, then
    // fall back to any passable direction (not directMove, which would
    // re-select the enemy target and re-enter the stuck loop).
    self._moveDir = self.navigateTowards(navTarget!)
    if (!self._moveDir) {
      // A* failed (walled off) — try directions toward center first,
      // then any passable direction.
      const dx = navTarget!.col - pc.col
      const dy = navTarget!.row - pc.row
      // §233 (perf): the 2-element pref array was allocated per call (rare
      // navStuck path) — two locals, same order, byte-identical (AGENTS §14.1).
      let prefA: Direction | null
      let prefB: Direction | null
      if (Math.abs(dy) > Math.abs(dx)) {
        prefA = dy > 0 ? 'down' : 'up'
        prefB = dx > 0 ? 'right' : 'left'
      } else {
        prefA = dx > 0 ? 'right' : 'left'
        prefB = dy > 0 ? 'down' : 'up'
      }
      let moved = false
      if (prefA !== null && self.canMoveDir(p, prefA)) {
        self._moveDir = prefA
        moved = true
      } else if (prefB !== null && self.canMoveDir(p, prefB)) {
        self._moveDir = prefB
        moved = true
      }
      if (!moved) {
        // All preferred directions blocked — try any open direction.
        for (const d of ALL_DIRS) {
          if (self.canMoveDir(p, d)) {
            self._moveDir = d
            break
          }
        }
      }
      // §162: still fully walled in — try BREAKABLE directions (sealed spawn
      // pockets never get broken by the passable-only fallback; the break-
      // through fire below clears the wall once _moveDir faces it).
      if (!self._moveDir && self.params.navBreakStuck > 0) {
        for (const d of ALL_DIRS) {
          if (self.canMoveOrBreak(p, d)) {
            self._moveDir = d
            break
          }
        }
      }
    }
  } else if (navStuck && stuckAtCenter) {
    tag = 'stuck-center'
    // P3.1: Stuck at/near center — chase nearest enemy directly instead
    // of re-targeting center. directMove breaks through brick walls.
    self._moveDir = self.directMove(pc)
    if (!self._moveDir) {
      // directMove also failed — try any passable direction to get moving.
      for (const d of ALL_DIRS) {
        if (self.canMoveDir(p, d)) {
          self._moveDir = d
          break
        }
      }
    }
  } else if (navDist <= 5) {
    tag = 'close'
    // Close range — directMove (responsive, tracks moving enemies).
    self._moveDir = self.directMove(pc)
    // 2026-12-04 实测否决：曾有「close 分支也接降级（贴脸挤开/换目标）」，诊断上把
    // `close:null` 段从 125 降到 13，但 700 局 458 → **442（−2.29pp）**：
    // 贴脸时站着开火/等射门 > 挤开换目标。保持 null，不回填。
  } else if (
    // §177: Dual central breach — P2 navigates with directMove at ALL
    // ranges. A* routes AROUND walls through corridors, so P2 never ends
    // up on an enemy's row/column on open ground and the fire logic never
    // gets a clear shot (measured: P2 fire rate 0% for a full run, 0
    // kills). directMove closes the row gap first and breaks thin brick,
    // which is exactly the alignment shouldFireInDir needs. Gated by
    // dualStrategyActive (spectateDual || coop) && centralBreachRisk && isPlayer2 &&
    // dualCentralBreachP2DirectMove — single-player and P1 keep the A*
    // long-range branch (byte-identical).
    self.dualStrategyActive &&
    self.isPlayer2() &&
    self.params.dualCentralBreachP2DirectMove > 0
  ) {
    tag = 'dual-p2'
    self._moveDir = self.directMove(pc)
    if (!self._moveDir) {
      tag = 'dual-p2-null'
      // directMove found nothing (fully walled in / already on target) —
      // fall back to A*, the mirror of the default long-range order.
      self._moveDir = self.followPath()
    }
  } else if (
    // §181 (autopsy seed115): Dual central breach — P1 navigates with
    // directMove at ALL ranges, same rationale as P2 (§177). A* routes
    // around base-protection bricks, but the route changes as the player
    // moves, causing left↔right oscillation at spawn (P1 ping-pongs
    // 128↔136px for the entire game while enemies destroy the base).
    // directMove goes straight up toward the anchor, breaking thin
    // brick on the way. Gated by spectateDual && centralBreachRisk &&
    // !isPlayer2 && dualCentralBreachP1DirectMove — single-player and
    // P2 keep the A* long-range branch (byte-identical).
    self.world.spectateDual &&
    self._centralBreachRisk &&
    !self.isPlayer2() &&
    self.params.dualCentralBreachP1DirectMove > 0
  ) {
    tag = 'dual-p1'
    self._moveDir = self.directMove(pc)
    if (!self._moveDir) {
      tag = 'dual-p1-null'
      self._moveDir = self.followPath()
    }
  } else {
    // Long range — A* pathfinding (finds corridors in mazes).
    tag = 'long'
    self._moveDir = self.followPath()
    if (!self._moveDir) {
      tag = 'long-direct'
      // A* failed or path exhausted — fall back to direct movement.
      self._moveDir = self.directMove(pc)
      // 2026-12-04 降级：两者都失败 ⇒ 换目标再试 / 任选可走方向。
      if (!self._moveDir && self.params.huntDegradeMode > 0) {
        tag = 'long-degrade'
        self._moveDir = huntDegradeDir(self, p, pc)
      }
    }
  }
  // 2026-12-04 诊断：本拍归因（分支 + 结果）。关闭时零开销、不写字段。
  if (self.params.huntMoveTag > 0) self._moveDirTag = `${tag}:${self._moveDir ? 'ok' : 'null'}`
}
/**
 * §182 face-enemy fallback when physically immobile (§3.7 extraction).
 */
function tryFaceEnemyFallback(
  self: GodAIInput,
  ctx: DecisionContext,
  pc: { col: number; row: number },
): boolean {
  const { p, pcx, pcy, onCooldown } = ctx
  // §182: When the player has been physically immobile for >= carveDigBlockTicks
  // (1.5s default) AND either (a) all movement options failed (_moveDir is
  // null) or (b) the movement direction is blocked by an enemy (not terrain),
  // turn to face the nearest enemy and fire at it. Without this, the player
  // faces a fixed direction and fires uselessly while adjacent enemies remain
  // untouched (S2@seed120: 150s stuck at defense position (9,25), gameover).
  // The _digBlockTicks gate ensures this only triggers on TRUE immobility,
  // not brief navigation pauses.
  if (
    self._enemies.length > 0 &&
    self.params.navBreakStuck > 0 &&
    self._digBlockTicks >= self.params.carveDigBlockTicks &&
    (!self._moveDir ||
      (!self.canMoveDir(p, self._moveDir) && !self.canMoveOrBreak(p, self._moveDir)))
  ) {
    let bestDir: Direction | null = null
    let bestDist = Infinity
    for (let ei = 0; ei < self._enemies.length; ei++) {
      const t = self._enemies[ei]
      const tc = self.tankCell(t)
      const dx = tc.col - pc.col
      const dy = tc.row - pc.row
      const d = Math.abs(dx) + Math.abs(dy)
      if (d < bestDist) {
        bestDist = d
        if (Math.abs(dy) >= Math.abs(dx)) {
          bestDir = dy > 0 ? 'down' : 'up'
        } else {
          bestDir = dx > 0 ? 'right' : 'left'
        }
      }
    }
    if (bestDir) {
      self._moveDir = bestDir
      self._fire = !onCooldown && self.shouldFireInDir(pcx, pcy, bestDir, false)
      recordBranch(self, 'navigate')
      return true
    }
  }
  return false
}

/**
 * §85 close-combat exposure reaction + §165 duel/dodge (§3.7 extraction;
 * body verbatim). Returns true when HUNT is committed to this branch.
 */
function applyCloseCombatExposure(self: GodAIInput, ctx: DecisionContext): boolean {
  const { p, pcx, pcy, onCooldown, shielded } = ctx
  // §85: Close-range enemy exposure check — don't turn your back on a
  // close enemy. If an enemy is within closeCombatDangerRange cells,
  // aligned with the player (same row/col), has no wall between them,
  // and the player's moveDir is NOT toward that enemy, cancel the move
  // and face the enemy to fire instead. This prevents the "turn and walk
  // away from a close enemy, get shot in the back" death pattern.
  if (!shielded && self.params.closeCombatDangerCheck > 0 && self._moveDir) {
    const dangerDir = self.closeCombatExposure(
      pcx,
      pcy,
      self._moveDir,
      self.params.closeCombatDangerRange,
    )
    if (dangerDir) {
      // §153-W2/§165: fire-rate-aware close combat. When the aligned close
      // enemy fires FASTER than the player, a stand-and-duel is a losing
      // trade; dodge perpendicular to a safe position instead.
      // §165 round 2: the multi-enemy count (2+ aligned = outgunned) was
      // A/B tested and found HARMFUL (-2.0pp) — the player MUST engage and
      // kill enemies to win; retreating from 2v1 gives enemies free rein
      // to approach the base. The DODGE candidate (weight 1000) handles
      // dodging specific bullets. Keep 1v1 fire-rate comparison only.
      if (self.params.closeCombatDuel > 0) {
        const enemyTank = findCloseEnemyImpl(
          self,
          pcx,
          pcy,
          dangerDir,
          self.params.closeCombatDangerRange,
        )
        const playerFaster = enemyTank ? playerFasterThanImpl(p, enemyTank) : true
        if (!playerFaster) {
          const dodgeDir = safePerpDodgeImpl(self, pcx, pcy, dangerDir)
          if (dodgeDir) {
            self._moveDir = dodgeDir
            self._fire = !onCooldown && self.shouldFireInDir(pcx, pcy, dodgeDir)
            recordBranch(self, 'navigate')
            return true
          }
        }
      }
      // Cancel the move — face the enemy and fire.
      self._moveDir = p.dir === dangerDir ? null : dangerDir
      self._fire = !onCooldown && self.shouldFireInDir(pcx, pcy, dangerDir)
      recordBranch(self, 'navigate')
      return true
    }
  }
  return false
}

export function evalHunt(self: GodAIInput, ctx: DecisionContext): boolean {
  const { w, p, pcx, pcy, onCooldown, shielded } = ctx
  void shielded
  // Far from target (>5 cells): A* pathfinding routes around walls via
  // corridors — essential for maze stages. A* finds the corridor, not the
  // direct path through walls.
  //
  // Close to target (≤5 cells): directMove chases the moving enemy
  // directly, adjusting every tick.
  //
  // P0.3: Navigate stuck escape — if the player has been at the same cell
  // in the navigate branch for too long (pursuit loop with a faster enemy),
  // override the target to the map center.
  //
  // §3.7: each mechanism below moved verbatim into a named function above;
  // this body is the orchestrator. Side effects stayed inside each fn.
  const pc = self.playerCell()
  if (tryTravelFireDetour(self, ctx, pc)) return true
  if (runCarveDig(self, ctx, pc)) return true
  const navStuck = updateNavStuckState(self, w, pc)
  if (tryPixelStuckDirectMove(self, ctx, pc)) return true

  const navTarget = selectHuntNavTarget(self, w, pc, navStuck)
  const navDist = navTarget ? manhattan(navTarget.col, navTarget.row, pc.col, pc.row) : Infinity
  pickHuntMoveDir(self, ctx, pc, navTarget, navDist, navStuck)

  // §302: pursuit-tail lane merge — HUNT chase only. Overrides the movement
  // direction when the tail geometry applies (default OFF = byte-identical).
  // The fire chain below stays shared, and both safety nets that follow
  // (§182 face-enemy fallback, §85 close-combat exposure) still run on top of
  // the overridden direction, so the merge can never park the player with its
  // back to a close enemy. `allowBreak` is limited to the close-range
  // directMove regime: at long range A* owns the corridor route, and a brick
  // detour there would dig the player out of it.
  if (!navStuck && !self._carveDigActive && self.params.pursuitTailMode > 0) {
    // am=4: key the tail on the LOCKED combat target when it diverges from
    // the nav chain's pick (§170 sway) — see Navigator.pursuitTailTargetCell.
    const tailTarget = pursuitTailTargetCell(self, navTarget)
    const tailAllowBreak =
      tailTarget !== null && tailTarget !== navTarget
        ? manhattan(tailTarget.col, tailTarget.row, pc.col, pc.row) <= 5
        : navDist <= 5
    const tailDir = pursuitTailDirImpl(self, p, pc, tailTarget, tailAllowBreak)
    if (tailDir === PURSUIT_TAIL_HOLD) {
      // §302 yield-then-tail: the target is level with / closing on the
      // player — cut nothing, release the throttle and let it sweep past
      // this row, then merge behind it (user directive 2026-08-29).
      // `_moveDir = null` is the chain's established hold value (§182
      // face-enemy fallback, §153 wait-for-bullet); the fire chain below
      // falls back to `p.dir`, and the §182/§85 nets still run on top.
      if (self._moveDir !== null) {
        self._pursuitTailChanged++
        self._pursuitTailLastPrev = self._moveDir
      }
      self._moveDir = null
      self._pursuitTailOverrides++
      self._pursuitTailHolds++
    } else if (tailDir) {
      // §302 diag: how often the override actually CHANGES the direction the
      // normal HUNT chain had already picked. A merge command that happens to
      // equal directMove's own pick is a no-op on screen — counting those as
      // "merge scenes" is what produced review clips with no visible lane
      // change (2026-08-29). Only `changed` ticks are real merge behaviour.
      const prev = self._moveDir
      if (prev !== tailDir) {
        self._pursuitTailChanged++
        self._pursuitTailLastPrev = prev
      }
      self._moveDir = tailDir
      self._pursuitTailOverrides++
    }
  }

  if (tryFaceEnemyFallback(self, ctx, pc)) return true
  if (applyCloseCombatExposure(self, ctx)) return true

  // M5/§165: 站位提前规避 — check the immediate next cell (1 cell ahead)
  // for a bullet that will arrive at the same time as the player. If a
  // threat is found, swap to a safe perpendicular direction. 1-cell
  // lookahead is precise (the bullet and player are both at the same
  // cell next tick); 3-cell lookahead was noisy (too many false positives).
  if (self.params.pathThreatAvoidance > 0 && self._moveDir) {
    const pathBullet = findPathThreatImpl(self, pcx, pcy, self._moveDir, p.speed)
    if (pathBullet) {
      const safeDir = self.findSafeMoveDir(pcx, pcy, self._moveDir, p.speed)
      if (safeDir) {
        self._moveDir = safeDir
      }
    }
  }
  // §145: 冰上滑行控制 — 转弯/反向前先松键（null），滑行以 0.05 自然衰减，
  // 不倒退不过冲（冰上反向 = 真倒车 → 倒过头 → 格边界抖动 → 方向振荡，
  // S24 seed 23 t4506-4511 实测）。旋钮默认 0 → byte-identical。
  if (self.params.iceGlideControl > 0) {
    self._moveDir = iceGlideAdjust(
      self._moveDir,
      w.isTankOnIce(p),
      p.vx,
      p.vy,
      self.params.iceGlideMinSpeed,
    )
  }
  // §153-W1: wait-for-bullet — if the player's NEXT move would collide with
  // an enemy bullet (the predictive next-body check in bulletLaneClearImpl,
  // which includes the off-axis grid snap that drove the body into the
  // bullet's lane at hard S12 seed 3214953618 tick 1599), HOLD this tick
  // instead of driving/snapping into its path. §154: the original expanded-
  // body version held for perpendicular / passed bullets too and was net-
  // negative on hard (18 losing seeds) — the predictive check is exact.
  // §154 round 2: skip the hold while the turn is cooldown-deferred — the
  // player cannot snap into the lane this tick anyway (SimulationCombat
  // halts it), so the freeze is free; the check re-evaluates next tick and
  // releases exactly when the cooldown expires (S9-5's 5-tick freeze at
  // 480-484 was mostly this involuntary halt — the S12-1 over-wait family).
  // Bullets are ~4-6 px/tick, so any real hold clears in 1-3 ticks.
  if (self.params.bulletLaneWait > 0 && self._moveDir) {
    const turnCd = w.rules?.turnCooldownMs ?? 0
    const turnDeferred =
      turnCd > 0 &&
      p.dir !== self._moveDir &&
      w.frame * (1000 / 60) - (p.lastTurnMs ?? -9999) < turnCd
    if (!turnDeferred && !bulletLaneClearImpl(self, p, self._moveDir)) {
      self._moveDir = null
    }
  }
  // Fire control: when blocked by a breakable wall (verified by
  // canMoveOrBreak in directMove), fire immediately to break through.
  // Don't check shouldFireInDir here — it might fire at enemy bullets
  // (T5) instead of the wall, leaving the player stuck. When moving
  // freely, fire only at enemies (not walls) to save the bullet cap.
  // §179 (autopsy seed6 失误 A): when P1 is in the dual central breach hold
  // and the move direction is DOWN, skip break-through fire — P1 must not
  // carve through the base's central shield. Fall through to shouldFireInDir
  // (else branch), which still fires at enemies in the line of fire.
  const p1HoldNoDownFire = isDualCentralBreachHoldP1(self) && self._moveDir === 'down'
  if (self._moveDir && !self.canMoveDir(p, self._moveDir) && !p1HoldNoDownFire) {
    // §70/§74: break-through fire — never fire through base brick/steel
    // (§70) or at steel the player can't pierce (§74). Both guards live
    // in shouldFireBreakThroughImpl, which also drops the old `bs.enemy ||
    // ...` short-circuit that fired through the base wall on dual-offset
    // scans (DECISIONS §75 / commit 54600f9 — 4 S32 player suicides).
    const bs = scanAheadImpl(self, pcx, pcy, self._moveDir)
    const lvl = p.level ?? 0
    if (shouldFireBreakThroughImpl(bs, lvl, self.params.steelFireGate)) {
      self._fire = !onCooldown
    }
  } else {
    // §6.3-C: Dual central breach — P1 dig-while-moving. P1 fires at
    // brick walls while navigating toward the guard anchor, breaking
    // through corridors without waiting for the navStuck detector.
    // allowWallFire=true → shouldFireInDir fires at breakable walls
    // (T6/T11 guards still prevent firing at base brick/steel). Gated
    // by spectateDual && centralBreachRisk && !isPlayer2 — P2 and
    // single-player keep allowWallFire=false (byte-identical).
    const p1DigFire =
      self.world.spectateDual &&
      self._centralBreachRisk &&
      !self.isPlayer2() &&
      self.params.dualCentralBreachP1DigFire > 0
    // §179 (autopsy seed6 失误 A): P1 at the anchor (12,12) must NOT fire
    // DOWN at base-column bricks — that carved a 14-brick tunnel through
    // the base's central shield (rows 13-19, cols 12+13). P1's job is to
    // snipe UP the spawn lane, not dig toward the base. shouldFireInDir
    // still fires at enemies in the line of fire (enemy check runs before
    // the wall-fire check), so this only suppresses wall-fire, not combat.
    const fireDir = self._moveDir ?? p.dir
    const p1DigFireDir = p1DigFire && fireDir !== 'down'
    self._fire = !onCooldown && self.shouldFireInDir(pcx, pcy, fireDir, p1DigFireDir)
  }
  recordBranch(self, 'navigate')
  return true
}

/** hunt(200) — T2b: navigate towards the target (distance-adaptive). */

export const HUNT: Candidate = {
  id: 'hunt',
  weight: ACTION_WEIGHTS.hunt,
  evaluate: evalHunt,
}
