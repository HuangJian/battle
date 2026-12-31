/**
 * goal-defend.ts — 守位（DEFEND 目标格）的三种口径（从 `auto-goal.ts` 拆出，2026-12-12）。
 *
 *   · `defendCellLos`   —— 缺省：守位必须**能从那里打到威胁**（整局 trace：`DEFEND@4,22` 对
 *      `#767@11,25`，守位在基地另一侧，到了也打不到，基地照样挨一发）。
 *   · `defendCoverCell` —— 历史 `defendCover` 实验臂（选项已退役，函数保留未接入）。
 *   · `defendCell`      —— 旧口径兜底：优先封「威胁→基地」的裸奔弹道，否则取威胁同侧、基地上方 2–4 行。
 *
 * 纯函数、只读 `World`、零 RNG。
 */
import { BASE_POS, CELL, DIR_VECTORS, GRID } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { isPassable } from '../../../utils/grid-search'
import { walkDistField } from '../core/distance-field'
import { cellCanHit, dBaseOf } from '../core/goal-geom'
import { threatAt, THREAT_BULLET_PENALTY } from '../predict/threat'
import { centerCell, tankCell } from '../core/grid'
import { bottomRowLaneThreat, downLaneFiringThreat } from '../predict/south-strike'
import { isRingCell, laneAhead, ringBricksLeft, sealPlate, sealsLaneAt } from '../core/seal'
import { resolveRuleEnv } from '../contracts/options'

/**
 * 基地带（用户口径 2026-12-16）：底行横车/南下前驱出现时，HUNT/PICKUP 不得把玩家拉出这条带。
 * 坐标是**坦克足迹左上角**（中心格口径 col6–18 / row18–25）。
 */
export const LEASH_COL_MIN = 5
export const LEASH_COL_MAX = 17
export const LEASH_ROW_MIN = 17
export const LEASH_ROW_MAX = 24

function footprintTouchesRing(col: number, row: number): boolean {
  for (let dr = 0; dr <= 1; dr++) {
    for (let dc = 0; dc <= 1; dc++) if (isRingCell(col + dc, row + dr)) return true
  }
  return false
}

/**
 * 底行横车/南下前驱的**专属拦截位**（用户口径 2026-12-16）：
 *   ① 若威胁是底行横车（或终将到底行横向打基地的南下前驱），在「威胁 → 环墙/基地」之间选
 *      2×2 足迹盖住**真实弹丸行**（贴底时即 row24+25）的格，BFS 25×25 可达；
 *   ② 无封路格时退化为基地带内的同排可开火格（能打到威胁优先），否则选带内最近可达格
 *      （保证 leash 生效时玩家留在/回到基地带，不回落通用追车）。
 * 返回坦克左上角坐标；带内没有可达格 ⇒ null。
 */
export function bottomRowInterceptCell(
  world: World,
  player: Tank,
  threat: Tank,
  maxWalk = 12,
  preferBase = false,
): { col: number; row: number } | null {
  const tm = world.tileMap
  const pc = tankCell(player)
  const eCell = tankCell(threat)
  const ec = centerCell(threat)
  const walk = walkDistField(tm, pc, maxWalk)
  const usable = (col: number, row: number, field: Int16Array): boolean => {
    if (col < 0 || row < 0 || col + 1 >= GRID || row + 1 >= GRID) return false
    // 不与威胁的 2×2 足迹重叠。
    if (Math.abs(col - eCell.col) <= 1 && Math.abs(row - eCell.row) <= 1) return false
    if (footprintTouchesRing(col, row)) return false
    if (!isPassable(tm, col, row, false)) return false
    return field[row * 25 + col]! >= 0
  }
  // ① 封路拦截格：底行横车（含最近 100 拍横过）或南下直射前驱。
  const horizontal = bottomRowLaneThreat(tm, threat, world.frame)
  if (horizontal || downLaneFiringThreat(world, threat)) {
    let coverRow = BASE_POS.row
    if (horizontal) {
      // 与 `bottomRowLaneThreat` 同口径的弹丸行（车心 - 2px）。
      const laneRow = Math.floor((threat.y + threat.h / 2 - 2) / CELL)
      coverRow = Math.max(0, Math.min(GRID - 2, laneRow))
    }
    // 所有 Rule AI 坦克在底行上方且被移动中的底行横车威胁：选一个「敌车先过去、再够时间
    // 干净落位」的底行格（离自己列最近者），不追着移动车换格。
    // s34-base-l3-t84 t4893：guard 在 x=128,y=312.7，armor 沿底行右行经过其下方；
    // 旧逻辑追「威胁-基地之间」的移动候选 → 在 y=351.5 顶着车身反复侧移，从未进底行。
    // 现在：提前对齐目标列，在敌车经过时原地等/对枪，车过去后直下进入底行同一弹丸行
    // （对枪或挡枪）。arrival 安全要求「敌车至少提前一个车长清格」，避免卡着车尾/车头
    // 被 lookahead 挡在底行上方。静止敌车保留旧选位（威胁与基地之间的封路格）。
    if (horizontal && pc.row < coverRow && coverRow * CELL - player.y <= 5 * CELL) {
      let evx = threat.vx
      let evy = threat.vy
      if (Math.hypot(evx, evy) < 0.05 && threat.moving) {
        const ev = DIR_VECTORS[threat.dir]
        evx = ev.dx * threat.speed
        evy = ev.dy * threat.speed
      }
      const moving = Math.hypot(evx, evy) >= 0.05
      const side0 = ec.col < BASE_POS.col ? -1 : ec.col > BASE_POS.col + 1 ? 1 : 0
      if (moving && side0 !== 0 && Math.abs(evy) <= 0.3) {
        // 候选固定在威胁所在一侧、环墙之外（不随敌车前进把已选目标列挤掉，也不选基地另一侧）。
        const lo = side0 < 0 ? 0 : BASE_POS.col + 3
        const hi = side0 < 0 ? BASE_POS.col - 3 : GRID - 2
        const pcol = Math.floor(player.x / CELL)
        const marginTicks = CELL / Math.max(0.5, player.speed)
        const blockedAt = (col: number, ticks: number): boolean => {
          const ex = threat.x + evx * ticks
          const ey = threat.y + evy * ticks
          const px = col * CELL
          const py = coverRow * CELL
          return (
            ex < px + player.w && ex + threat.w > px && ey < py + player.h && ey + threat.h > py
          )
        }
        let safe: { col: number; row: number } | null = null
        let safeD = Infinity
        let near: { col: number; row: number } | null = null
        let nearD = Infinity
        const holdColumn = evx !== 0 && pcol >= lo && pcol <= hi && player.damage >= threat.hp
        for (let col = lo; col <= hi; col++) {
          if (col < 0 || col + 1 >= GRID) continue
          // 一炮可杀的移动底行横车：绕到玩家后方尾随列（逆敌车行进方向退到 col 后侧）会让 A* 首步
          // 横向背离正南迎击走廊，在冰面触发横向换轴锁存把车头拧离射界、放任敌车连续轰基地
          // （s28-t16 t897 玩家 x=96 被追退到 col5→4→3 西逃至 x=57）。一炮可杀时只需守正南/迎击列
          // 等它驶入射界击杀；`near` 不查 blockedAt，安全格全被占时自然落回正南同列 col=pcol。
          if (holdColumn && ((evx > 0 && col < pcol) || (evx < 0 && col > pcol))) continue
          if (footprintTouchesRing(col, coverRow)) continue
          if (!isPassable(tm, col, coverRow, false)) continue
          const wd = walk[coverRow * 25 + col]!
          if (wd < 0) continue
          const d = Math.abs(col - pcol)
          if (d < nearD) {
            nearD = d
            near = { col, row: coverRow }
          }
          const eta = (wd * CELL) / Math.max(0.5, player.speed)
          if (blockedAt(col, eta) || blockedAt(col, Math.max(0, eta - marginTicks))) continue
          if (d < safeD) {
            safeD = d
            safe = { col, row: coverRow }
          }
        }
        if (safe) return safe
        if (near) return near
      }
    }
    // 哪一侧以「威胁相对基地的位置」为准，不看它当前朝哪：底行右行车仍会回头打基地
    // （g19 k=1320：688 在基地右侧朝右，旧的 v.dx 判据得出 side=-1，候选区间为空）。
    const side = ec.col < BASE_POS.col ? -1 : ec.col > BASE_POS.col + 1 ? 1 : 0
    if (side !== 0) {
      // 威胁在左（-1）：候选在威胁右侧、环墙左墙(col 11)之外；在右（1）：环墙右墙(col 14)之外、威胁左侧。
      const lo = side < 0 ? eCell.col + 2 : BASE_POS.col + 3
      const hi = side < 0 ? BASE_POS.col - 3 : eCell.col - 2
      let best: { col: number; row: number } | null = null
      let bestScore = Infinity
      for (let col = lo; col <= hi; col++) {
        if (!usable(col, coverRow, walk)) continue
        const wd = walk[coverRow * 25 + col]!
        const dBase = Math.abs(col + 1 - BASE_POS.col) + Math.abs(coverRow + 1 - BASE_POS.row)
        // 用户口径 2026-12-19（g5）：底行封路优先靠近基地的位/路线（仅回防封路开启；缺省旧口径）。
        const score = preferBase ? wd + 2 * dBase : wd + 0.5 * dBase
        if (score < bestScore) {
          bestScore = score
          best = { col, row: coverRow }
        }
      }
      if (best) return best
      // ①b 环墙缺口：标准候选收窄到环墙外；环墙该侧已空且没有标准格时（g17 西侧
      // col11,row24/25 已空），允许 footprint 贴空环墙格的封路位（col10,row24）。
      const lo2 = side < 0 ? eCell.col + 2 : BASE_POS.col + 2
      const hi2 = side < 0 ? BASE_POS.col - 2 : eCell.col - 2
      let bestOpen: { col: number; row: number } | null = null
      let bestOpenScore = Infinity
      for (let col = lo2; col <= hi2; col++) {
        const row = coverRow
        if (col < 0 || col + 1 >= GRID || row + 1 >= GRID) continue
        if (Math.abs(col - eCell.col) <= 1 && Math.abs(row - eCell.row) <= 1) continue
        if (!isPassable(tm, col, row, false)) continue
        const wd = walk[row * 25 + col]!
        if (wd < 0) continue
        const dBase = Math.abs(col + 1 - BASE_POS.col) + Math.abs(row + 1 - BASE_POS.row)
        const score = preferBase ? wd + 2 * dBase : wd + 0.5 * dBase
        if (score < bestOpenScore) {
          bestOpenScore = score
          bestOpen = { col, row }
        }
      }
      if (bestOpen) return bestOpen
      // ①c 底行保底：敌车已压到基地旁、前侧没有标准封路格时，不放弃底行退到
      // 基地带上方（那样会悬在敌车上方 1 格，既不进底行也不对齐弹道）。改选
      // 最近可达的底行格（靠基地一侧），先进入/留在同一弹丸行，再对枪或挡枪
      // （s34-base-l3-t84 t4893）。
      if (horizontal) {
        let tail: { col: number; row: number } | null = null
        let tailScore = Infinity
        // 只在本侧（同 side 口径、环墙外）找保底格；跨到基地另一侧会被环墙挡住火线。
        const tailLo = side < 0 ? 0 : BASE_POS.col + 3
        const tailHi = side < 0 ? BASE_POS.col - 3 : GRID - 2
        for (let col = tailLo; col <= tailHi; col++) {
          if (!usable(col, coverRow, walk)) continue
          const wd = walk[coverRow * 25 + col]!
          const dBase = Math.abs(col + 1 - BASE_POS.col) + Math.abs(coverRow + 1 - BASE_POS.row)
          const score = preferBase ? wd + 2 * dBase : wd + 0.5 * dBase
          if (score < tailScore) {
            tailScore = score
            tail = { col, row: coverRow }
          }
        }
        if (tail) return tail
      }
    }
  }
  // ② 退化：基地带内可开火格（能打到威胁优先），否则带内最近可达格（留在/回到基地带）。
  const pickInBand = (field: Int16Array): { col: number; row: number } | null => {
    let best: { col: number; row: number } | null = null
    let bestScore = Infinity
    for (let row = LEASH_ROW_MIN; row <= LEASH_ROW_MAX; row++) {
      for (let col = LEASH_COL_MIN; col <= LEASH_COL_MAX; col++) {
        if (!usable(col, row, field)) continue
        const wd = field[row * 25 + col]!
        const hit = cellCanHit(world, player, col, row, threat) ? 0 : 1000
        const dBase = Math.abs(col + 1 - BASE_POS.col) + Math.abs(row + 1 - BASE_POS.row)
        const score = hit + wd + 0.5 * dBase
        if (score < bestScore) {
          bestScore = score
          best = { col, row }
        }
      }
    }
    return best
  }
  const near = pickInBand(walk)
  if (near) return near
  return pickInBand(walkDistField(tm, pc, 24))
}

/**
 * 守位（`defendLos` 臂）：在基地上方 2–5 行、威胁列 ±2 / 基地列 ±1 的可站格里，挑
 * **静态能打到威胁**、离玩家最近（曼哈顿）、列尽量对齐威胁的那一格。找不到 ⇒ null。
 */
export function defendCellLos(
  world: World,
  player: Tank,
  threat: Tank,
): { col: number; row: number } | null {
  const pc = centerCell(player)
  const tc = centerCell(threat)
  const cols: number[] = [BASE_POS.col]
  for (let dc = 1; dc <= 2; dc++) {
    cols.push(tc.col - dc, tc.col + dc)
    cols.push(BASE_POS.col - dc, BASE_POS.col + dc)
  }
  let best: { col: number; row: number } | null = null
  let bestScore = Infinity
  for (let row = BASE_POS.row - 2; row >= BASE_POS.row - 5; row--) {
    if (row < 1) continue
    for (const col of cols) {
      if (col < 1 || col > 23) continue
      if (!isPassable(world.tileMap, col, row, false)) continue
      if (!cellCanHit(world, player, col, row, threat)) continue
      const score = Math.abs(col - pc.col) + Math.abs(row - pc.row) + 2 * Math.abs(col - tc.col)
      if (score < bestScore) {
        bestScore = score
        best = { col, row }
      }
    }
  }
  return best
}

/**
 * 守位覆盖多威胁（历史 `defendCover` 臂，选项已退役）：在基地带（上方 2–6 行）里找一格，**能打到的压家车最多**；
 * 平局取离玩家近、再取离基地近。候选列 = 主威胁列 ±2 / 其它压家车列 ±1 / 基地列 ±1。
 * 一辆也打不到 ⇒ null（退回 `defendCellLos` / `defendCell`）。
 */
export function defendCoverCell(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  huntRadius: number,
  main: Tank,
): { col: number; row: number } | null {
  const cols: number[] = [BASE_POS.col - 1, BASE_POS.col, BASE_POS.col + 1]
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (dBaseOf(t) > huntRadius) continue
    const c = centerCell(t)
    const span = t === main ? 2 : 1
    for (let dc = -span; dc <= span; dc++) cols.push(c.col + dc)
  }
  const pc = centerCell(player)
  let best: { col: number; row: number } | null = null
  let bestHits = 0
  let bestDist = Infinity
  let bestBase = Infinity
  for (let row = BASE_POS.row - 6; row <= BASE_POS.row - 2; row++) {
    if (row < 1) continue
    for (let ci = 0; ci < cols.length; ci++) {
      const col = cols[ci]!
      if (col < 1 || col > 23) continue
      if (!isPassable(world.tileMap, col, row, false)) continue
      let hits = 0
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) > huntRadius) continue
        if (cellCanHit(world, player, col, row, t)) hits += 1
      }
      if (hits === 0) continue
      const dist = Math.abs(col - pc.col) + Math.abs(row - pc.row)
      const dBaseCell = Math.abs(col - BASE_POS.col) + Math.abs(row - BASE_POS.row)
      if (
        hits > bestHits ||
        (hits === bestHits && (dist < bestDist || (dist === bestDist && dBaseCell < bestBase)))
      ) {
        bestHits = hits
        bestDist = dist
        bestBase = dBaseCell
        best = { col, row }
      }
    }
  }
  return best
}

/**
 * 格中心是否落在敌车车身轴上：敌车横向射击 ⇒ 与它同车身行；纵向射击 ⇒ 同车身列。
 * 站在敌车弹道上时，轴上的格能**直着打到它**，离一格的对角位只能蹭角（g154：
 * (17,23) 对底行左行的 468，`cellCanHit` 为真但 84 拍只开 3 枪、0 伤害）。
 */
function onThreatAxis(threat: Tank, col: number, row: number): boolean {
  const v = DIR_VECTORS[threat.dir]
  const c = col * CELL + CELL / 2
  const r = row * CELL + CELL / 2
  if (v.dy !== 0) return c >= threat.x && c <= threat.x + threat.w - 1
  if (v.dx !== 0) return r >= threat.y && r <= threat.y + threat.h - 1
  return false
}

/**
 * DEFEND 模式的 HUNT 站位（用户口径 2026-12-13；2026-12-14 加封弹道）：
 *   ① **先封裸奔弹道**：`laneAhead === 'base'` 时取 `sealPlate` 的格（车身挡弹比「能打到它」直接）；
 *   ② 否则在基地带里挑「现在就能打到威胁、且不比威胁更远离基地」的格；
 *   ③ 只做 **≤maxWalk 格微调**（缺省 3），禁止 DEFEND 段内长转场。
 * 排除威胁自己的 2×2 车身（同格 `cellCanHit` 恒真）。找不到 ⇒ null（调用方保留/原地）。
 */
export function defendStanceCell(
  world: World,
  player: Tank,
  threat: Tank,
  maxWalk = 8,
  holdNow = resolveRuleEnv().defHoldNow,
): { col: number; row: number } | null {
  const pc = centerCell(player)
  const tc = centerCell(threat)
  const td = Math.abs(tc.col - BASE_POS.col) + Math.abs(tc.row - BASE_POS.row)
  const walk = walkDistField(world.tileMap, tankCell(player), maxWalk)
  const near = (col: number, row: number): boolean =>
    Math.abs(col - pc.col) + Math.abs(row - pc.row) <= maxWalk && walk[row * 25 + col]! >= 0
  // 候选守位排除口径（2026-12-16 收敛）：
  //   · 旧口径拿候选比威胁 `centerCell`（≈ 左上+1）排除 3×3：放行了左上重叠格，却把右侧/下方
  //     邻接但不重叠的封路格排除（例：威胁 tankCell=(9,24)、候选=(11,24)，玩家夹在敌车与基地
  //     之间挡弹；g106 底行右行车 87 拍拆家）。
  //   · 纯 `tankCell` 足迹重叠口径（几何精确）x202：尾2000 +3、整局 −4（143 vs 147）、尾1500 −1。
  //     整局里若干局依赖旧口径的贴身位；几何精确版反而把候选推远。
  //   · 收敛 = 旧口径 ∪（**非重叠** 且 严格比威胁更靠近基地的右下邻接格）：既保留旧口径的
  //     贴身守位（整局 147），又放行威胁→基地之间的封路格。三口径：尾2000 189 / 尾1500 186 /
  //     整局 147（旧 188/186/147；纯新 191/185/143）。
  const threatCell = tankCell(threat)
  const dBaseAt = (col: number, row: number): number =>
    Math.abs(col - BASE_POS.col) + Math.abs(row - BASE_POS.row)
  const threatBaseD = dBaseAt(tc.col, tc.row)
  const awayFromThreat = (col: number, row: number): boolean => {
    const legacyAway = Math.abs(col - tc.col) > 1 || Math.abs(row - tc.row) > 1
    if (legacyAway) return true
    const overlaps = Math.abs(col - threatCell.col) <= 1 && Math.abs(row - threatCell.row) <= 1
    return !overlaps && dBaseAt(col, row) < threatBaseD
  }
  // ① 弹道格：裸奔（base）必封；环墙（ring）只在**环墙只剩 ≤3 块**时封（早期封 ring 车道
  // 实测整局 -6 胜：把车从真正的基地弹道拉走）。`sealPlate` 已排除环墙砖与不可站。
  const plates = sealPlate(world, threat, maxWalk, ringBricksLeft(world) <= 3)
  let axisCell: { col: number; row: number } | null = null
  let axisPd = Infinity
  let plainCell: { col: number; row: number } | null = null
  let plainPd = Infinity
  for (let i = 0; i < plates.length; i++) {
    const c = plates[i]!
    if (!near(c.col, c.row) || !awayFromThreat(c.col, c.row)) continue
    const pd = Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
    if (onThreatAxis(threat, c.col, c.row)) {
      if (pd < axisPd) {
        axisPd = pd
        axisCell = c
      }
    } else if (pd < plainPd) {
      plainPd = pd
      plainCell = c
    }
  }
  // 只在「最近的角落位已经堵不住这一发」时才换轴线位：敌车开过之后，中心列以西的封路格
  // 会落到弹丸起点的**背后**（g154：(17,23) 粘住 84 拍只开 3 枪、0 伤害）。最近格还封得住
  // 时不换 —— 中途多走 1 格去站敌车行，整局少胜 3 局（x185 g18/131/138/163/173）。
  const plainBlock = plainCell ? sealsLaneAt(world, plainCell.col, plainCell.row, threat) : false
  const block = axisCell && !plainBlock ? axisCell : (plainCell ?? axisCell)
  if (block) return block
  const r0 = Math.max(1, BASE_POS.row - 8)
  const r1 = Math.min(GRID - 2, BASE_POS.row)
  const c0 = Math.max(1, BASE_POS.col - 8)
  const c1 = Math.min(GRID - 2, BASE_POS.col + 8)
  let best: { col: number; row: number } | null = null
  let bestScore = Infinity
  // **当前格也是候选**（A/B `RULE_DEF_HOLDNOW`）：已经能打到这个威胁、且不在它身上时，
  // 站着打（pd=0）与「走进基地带」按同一把尺子比（g154：人站 row 19–20 能打，规则下到 row 23–25）。
  if (
    holdNow &&
    awayFromThreat(pc.col, pc.row) &&
    // **站着不挨打才站**：当前格在下一拍实弹上就不站（整局 23 局转输里，DEAD 全是站桩吃弹）。
    threatAt(world, pc, pc, undefined, player) < THREAT_BULLET_PENALTY &&
    cellCanHit(world, player, pc.col, pc.row, threat) &&
    isPassable(world.tileMap, pc.col, pc.row, false)
  ) {
    const dNow = Math.abs(pc.col - BASE_POS.col) + Math.abs(pc.row - BASE_POS.row)
    best = { col: pc.col, row: pc.row }
    bestScore = 0.5 * dNow
  }
  for (let row = r0; row <= r1; row++) {
    for (let col = c0; col <= c1; col++) {
      const d = Math.abs(col - BASE_POS.col) + Math.abs(row - BASE_POS.row)
      if (d > td) continue
      if (!awayFromThreat(col, row)) continue
      const pd = Math.abs(col - pc.col) + Math.abs(row - pc.row)
      if (pd > maxWalk) continue
      if (walk[row * 25 + col]! < 0) continue
      if (!isPassable(world.tileMap, col, row, false)) continue
      if (!cellCanHit(world, player, col, row, threat)) continue
      const score = pd + 0.5 * d
      if (score < bestScore) {
        bestScore = score
        best = { col, row }
      }
    }
  }
  return best
}

/**
 * 附近狙击位（用户口径 2026-12-13）：玩家周围 ≤maxWalk 格里，找「现在就能直线打到 target」的格。
 * 不靠未来的进线预测，只要此刻有射线；最近者优先。
 */
export function nearbyShootCell(
  world: World,
  player: Tank,
  target: Tank,
  maxWalk = 4,
): { col: number; row: number } | null {
  const pc = tankCell(player)
  const walk = walkDistField(world.tileMap, pc, maxWalk)
  let best: { col: number; row: number } | null = null
  let bestD = Infinity
  for (let dr = -maxWalk; dr <= maxWalk; dr++) {
    for (let dc = -maxWalk; dc <= maxWalk; dc++) {
      const d = Math.abs(dc) + Math.abs(dr)
      if (d > maxWalk || d >= bestD) continue
      const col = pc.col + dc
      const row = pc.row + dr
      if (col < 1 || col > GRID - 2 || row < 1 || row > GRID - 2) continue
      if (walk[row * 25 + col]! < 0) continue
      if (!isPassable(world.tileMap, col, row, false)) continue
      if (!cellCanHit(world, player, col, row, target)) continue
      best = { col, row }
      bestD = d
    }
  }
  return best
}

/** 基地守位：优先封「威胁→基地」的裸奔弹道，否则取威胁同侧、基地上方 2–4 行的可站格。 */
export function defendCell(world: World, threat: Tank): { col: number; row: number } | null {
  const lane = laneAhead(world, threat)
  if (lane === 'base') {
    const plate = sealPlate(world, threat, 6)
    if (plate.length > 0) return plate[0]!
  }
  const c = centerCell(threat)
  const side = c.col < BASE_POS.col ? -1 : c.col > BASE_POS.col + 1 ? 1 : 0
  for (let dr = 2; dr <= 4; dr++) {
    const row = BASE_POS.row - dr
    if (row < 1) continue
    for (let dc = 0; dc <= 4; dc++) {
      const cols = dc === 0 ? [c.col] : [c.col - dc, c.col + dc]
      for (const col of cols) {
        if (col < 1 || col > 23) continue
        if (side !== 0 && (col < BASE_POS.col ? -1 : col > BASE_POS.col + 1 ? 1 : 0) !== side)
          continue
        if (!isPassable(world.tileMap, col, row, false)) continue
        return { col, row }
      }
    }
  }
  return null
}
