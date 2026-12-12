/**
 * auto-goal.ts — **纯规则的目标识别（人类对齐的最小版）**。读 `World`，输出 `GoalTokenLike[]`。
 *
 * 为什么现在做（2026-12-12 用户裁定）：先不进入 NN 训练，目标识别仍用纯规则表达——
 * 根据地图态势自动分析「现在该打谁 / 该守哪」，先支撑危险段 9 段与人类目标对齐
 * （人类目标臂：9 段基地被拆 9→0）。
 *
 * 规则来源（`tmp/analyze-goals.log`，9 段人类标签时间线）：
 *   · 人类的主目标永远是**最逼近基地的那辆车**（不是离玩家最近的）：g138 先打 (8,24) 的贴家车；
 *     g129 NAV 向西 4 格后打 (6,14)；g97 打 (9,1)；g125 打 (15,22)；
 *   · 基地有压力时并行给一个 **DEFEND 守位**（g138 `DEF@6..11,25`、g125 `DEF@16,23`、
 *     g143 `DEF@13,12..17`），目标格在基地/威胁之间；守位是「空间目标」，到达即完成，
 *     然后自动落到 HUNT；
 *   · 车贴到裸奔弹道上（`laneAhead==='base'`）时，守位取 `sealPlate` 的第一格（车身压弹道）。
 *
 * 契约：零 RNG、只读 `World`、不改任何状态；调用方按决策节拍（缺省 12 拍）重新注入。
 * 目标数 ≤3（主 HUNT + 守位 DEFEND + 顺路 PICKUP），与执行器的稀疏目标集工作点一致。
 *
 * v9（2026-12-12）：新增**顺路拾取**——最近道具在 `pickupRadius`（缺省 8 格）内时给 PICKUP。
 * 依据：1019 个非冰冻期掉落里人类拾取 85.9%；掉落→首个 PICKUP 标签的距离 p50=6 / p75=9；
 * 80.7% 的切换发生在 HUNT/SHOOT 标签仍活跃时（人类会从 4 格外的目标身边转身拿道具）。
 * v9.1（用户 2026-12-12）：**freeze/bomb/fence 在近处时 PICKUP 先于 DEFEND**（`priority=1`），
 * 其余类型 / 远处仍 DEFEND > PICKUP。近处 = `pickupFirstRadius`（缺省 6 = 人类切换距离 p50）。
 *
 * v10（2026-12-12）：**SHOOT 站定**——主威胁在 3–`shootRange` 格、玩家更靠家（人类 88% 的
 * SHOOT 段满足）、目标在可射的车道内且射线通 ⇒ 给 SHOOT（站定开火）而不是 HUNT（追近）。
 * 依据：185 局 1705 段人类 SHOOT，时长 p50 122 拍、距离 p50 7、起点对齐 56.1%。
 * **实测负**（174 段 137→129 清场、7→10 拆）⇒ `shootRange` 缺省 0（关），只作 A/B。
 *
 * v10.1（2026-12-12 用户口径）：SHOOT 只在「能赢这一枪」时用，条件收窄成四道门——
 *   〚1〛**非 defend 场景**：有 DEFEND 守位（基地被压/裸奔弹道/环墙危急）⇒ 一律 HUNT；
 *   〚2〛**远距离狙击**：距离 ≥ `shootMinRange`（缺省 5）——近身是对枪，不是狙击；
 *   〚3〛**没被目标火线覆盖**：目标炮口射线压着玩家 ⇒ HUNT（对枪无优势）；
 *   〚4〛**对枪有优势**：非 `power`/带道具车 · 朝玩家的炮口 ≤1 个 · 火线对齐（炮口轴与目标中心
 *        偏差 ≤ `shootLaneTolPx`，缺省 8px；「错开半格」的擦边枪不算优势）⇒ 否则 HUNT。
 * 人类口径原话：「shoot 仅在非 defend 场景下考虑启用，大多是远距离狙击游荡的敌人；当敌人靠近时，
 * 若被敌人火线覆盖、且对枪无优势（power 敌人 / 多个敌人炮口朝向玩家 / 火线错开半格）就切 hunt；
 * 当敌人移动触发 defend 时，通常也切 hunt。」
 * **v10.1 实测仍负**（174 段：缺省门 133 清场/10 拆、`--shoot-min 7` 134/10、
 * 再收紧对齐 135/9；基线 137/7）⇒ `shootRange` 保持缺省 0。门越紧伤害越小但始终低于基线，
 * 病因是**目标选择**（自动打最逼近基地的车，人类 93.2% 打最近敌），不是门槛。
 *
 * v11（用户 2026-12-12 补充）：**SHOOT 没有距离限制**，目标随时切换——选「开火冷却就绪后
 * 第一个进入火线的敌人」；多个敌人在不同方向近乎同时进入火线时按价值选：
 * **最可能威胁基地 > 能掉落道具 > 残血 > 其它**。于是 `shootRange`/`shootMinRange` 退场，
 * 改为布尔开关 `shoot` + `pickShootTarget`（`interceptTickAt` 拿命中拍，窗口 `SHOOT_TIE_TICKS`）。
 * 对枪无优势的三种情况（`power` 车 / 目标炮口压着玩家 / ≥2 个炮口对着玩家）仍然切 HUNT。
 * 没可打目标时：缺省退回 HUNT；开 `shootHold` 则不立刻切——能找到一个「安全且与最多敌人同线」的
 * 狙击位就 NAVIGATE 过去开下一段 SHOOT，否则 NAVIGATE 自身格（原地观察、等敌人进火线）。
 * 实测（174 段）`shootHold` 105 清场 / 12 拆（不开 136 / 6、基线 137 / 7）⇒ 缺省关。
 *
 * v13（用户 2026-12-12）：「shoot 是远距离安全狙击，不应该把目标设定为具体敌人，而是观察哪个敌人
 * 即将进入/停留火线，预判开火，打到就是赚到。所以 shoot 的目标应该是玩家所在的狙击点位。」
 * ⇒ `shootMode` 缺省 `'spot'`：SHOOT 是**空间目标**（`targetKind: 1`，`cell` = 狙击位），不绑敌人、
 * 不绑 matchKey/trackId；站点由 `pickSnipeSpot` 选（安全、与最多敌人同行/同列、真能打到人），
 * 开火交给执行器的 SHOOT 分支（它自己扫四向挑火力）。`'enemy'` 保留 v11 行为作 A/B。
 *
 * 2026-12-12 追加 `mergeBaseThreat`：**保留外部目标集与顺序**，只把「能直射基地/裸奔弹道」
 * 的那辆车提到队首（174 段换批 7 段的下一步，见 `reports/hunt-align2-20261212.md §15.7`）。
 *
 * v16（2026-12-12，**整局面板** `tools/sim/human-replay/auto-goal-game.ts`）：从人类录像的
 * 开局世界起跑 185 局，旧缺省 84 胜（45.4%）/ 66 拆家；三条规则改动后 **122 胜（65.9%）/ 45 拆**：
 *   · `nearBaseDist` 12→**16**（「先打眼前这辆」只在 16 格内没有敌车时生效）：107 胜 / 44 拆。
 *     病因见 trace g6：玩家在 (10,8) 追 4 格外的游荡车，而 d13 的车正压下来拆家；
 *     整局面板的基地被拆现场：玩家 dBase p50 = 6，8 格内活敌 p50 = 1（几乎都是「差一步」）。
 *   · `ringDanger` 6→**2**（环墙门只留急救）：低档 0–2 都在 115–117 胜的平台，8 档崩到 13 胜。
 *   · `defendLos` 缺省**开**（守位必须能打到威胁）：单开 97 胜；与上两条合并 122 胜 / 45 拆。
 * 对照臂（同面板 185 局）：`--open` 109、`--stick 1` 110、`--every 8` 92、`--shoot` 19、
 * `--no-pickup` 72、`--defend-dist 10` 114 / 6 117、`--pickup-radius 6` 113 / 10 90。
 * `opening`（开局哨位）与 `stick`（目标粘滞）保留为选项，实测中性/负 ⇒ 缺省关。
 */
import { BASE_POS, CELL, type Direction } from '../../constants'
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import { isPassable } from '../../utils/grid-search'
import { matchKeyOf } from '../goal-set'
import { centerCell, tankCell } from './grid'
import { vertexForCell } from './freeze'
import { laneAhead, ringBricksLeft, sealPlate } from './seal'
import { interceptTickAt, walkDistField } from './aim'
import { baseInLine } from './grid'
import { cellShootsBase } from './base-threat'
import { enemyLaneCovers } from './threat'
import {
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  GOAL_SHOOT,
  type GoalTokenLike,
} from './types'

export interface AutoGoalOptions {
  /**
   * 基地危急门：环墙剩余砖 ≤ 该值就给 DEFEND 守位（缺省 **2**；整局面板：0–2 同平台 115–117 胜，
   * 6 = 107、8 = 13）。环墙门是「急救」，不是「常态守家」。
   */
  ringDanger?: number
  /** 「已贴家」门：主威胁离基地 ≤ 该值就给 DEFEND 守位（缺省 8；整局面板 10 / 6 都更差）。 */
  defendDist?: number
  /** 主威胁的搜索半径（格）：更远的车不参与主目标（缺省 40 = 全场；g143 的 720 dBase=28）。 */
  huntRadius?: number
  /** 顺路拾取半径（格，缺省 8；0 = 关）：最近存活道具在半径内时给 PICKUP。 */
  pickupRadius?: number
  /**
   * 「近距离」优先门（格，缺省 6）：freeze/bomb/fence 在 ≤ 该距离时 `priority=1`（先于 DEFEND）；
   * 6–`pickupRadius` 之间仍捡，但排在 DEFEND 后。
   */
  pickupFirstRadius?: number
  /**
   * SHOOT 站定（A/B，缺省 **false=关**）：非 defend 场景下，站定开火打「当前火线上最该打的那辆车」
   * （无距离限制；目标随时切换）。实测 v10/v10.1 均低于基线（见报告 §15.10），不能缺省开。
   */
  shoot?: boolean
  /**
   * SHOOT 目标形态（用户 2026-12-12 口径）：
   *   · `'spot'`（缺省）——**目标 = 狙击位**（空间目标）：站到安全、看得到最多敌人的位置，
   *     敌人进火线就开火，打到就是赚到；不绑定具体敌人。
   *   · `'enemy'`（旧 A/B）——目标 = 火线上第一个进入的敌人（v11）。
   */
  shootMode?: 'spot' | 'enemy'
  /**
   * SHOOT 没目标时**原地观察 / 转移狙击位**（缺省 false = 退回 HUNT 追近）。
   *
   * 用户思路（2026-12-12）：人类不会立刻切 HUNT，而是等敌人靠近或换一个「能安全打到最多敌人」的位。
   * 但面板实测（174 段）105 清场 / 12 拆（不开启时 136 / 6、基线 137 / 7）——终局里「不追」
   * 就是放基地被打，所以缺省关，只作 A/B。
   */
  shootHold?: boolean
  /**
   * 开局窗口（拍，缺省 1200 ≈ 人类开局 SHOOT 段起始拍 p75 509 的两倍余量）：这段时间的狙击位必须
   * 有一条「从站的位置往北打到地图最北端」的通路（敌人从北边下来时会在这条线上暴露）。
   */
  shootOpening?: number
  /**
   * 开局目标（缺省 **false**，`--open` 为实验臂）：场上没有活敌（首车还在出生保护 / 全部清完等刷新）
   * 时给一条 `NAVIGATE` 到「中场上方的哨位」，而不是空目标集（执行器原地 HOLD）。
   *
   * 依据（`tools/sim/human-replay` 的人类开局读数，x185 前 40 局）：人类每局都立刻北上——
   * t=360 平均 (col 7.4, row 16.4)、t=720 (7.2, 15.9)，即 `dBase≈13` 的基地带；
   * 首车活体出现在 t≈60 拍、首次击杀 p50 = 625 拍。哨位 = 基地带（`dBase` 9–17）+ 朝北有长射界
   * （敌人从北边下来）+ BFS 可达，按「|dBase−13| → 步数 → 同列」排序。
   */
  opening?: boolean
  /** 开局窗口（拍，缺省 900）：只在 `world.frame` 小于它时给开局哨位，避免中局清完刷新时把玩家拉离基地。 */
  openingWindow?: number
  /**
   * 守位必须**能从那里打到威胁**（缺省 **true**；`defendLos:false` 为旧口径臂）：`defendCell` 在基地带
   * （基地上方 2–5 行、威胁列 ±2 / 基地列 ±1）里挑一格，要求静态弹道能命中威胁；
   * 找不到才退回旧口径（威胁同侧、基地上方 2–4 行）。
   *
   * 依据：整局 trace 里 `DEFEND@4,22` 对威胁 `#767@11,25`——守位在基地另一侧，到了也打不到，
   * 基地照样挨一发（`tmp/agg-base-185` 的 g7）。
   */
  defendLos?: boolean
  /**
   * 目标粘滞（评分余量，缺省 0 = 关）：上一份目标集里的主 HUNT 目标仍然存活、仍在上限内，
   * 且它的威胁分不差于本拍最优超过该余量时，**继续打它**（不因 ±1 分的噪声换人）。
   * 换人会清空执行器路径（`setGoals` 重置 path），整局 trace 里超时局 DEF 注入 109–228 次。
   */
  stick?: number
  /** 上一份目标集（粘滞用；缺省 null = 不粘滞）。只读，调用方持有状态。 */
  prev?: readonly GoalTokenLike[]
  /** 「基地附近」门（格，缺省 12）：没有敌人该距离内时，允许先打玩家身边 5 格内的车（g143 口径）。 */
  nearBaseDist?: number
  /** g143「先打眼前这辆」的半径（格，缺省 5）。 */
  closeRadius?: number
  /**
   * 「先打眼前这辆」的基地距离余量（格，缺省 0 = 关）：眼前这辆只有在不比主威胁更远离基地
   * 「超过 slack」时才抢占。防止为了打身边一辆游荡车，放弃一辆正在压向基地的车。
   */
  closeBaseSlack?: number
}

/** 开局哨位的基地带与可达上限（人类开局读数：dBase p50 13、走 12–13 格）。 */
const OPEN_DBASE_MIN = 9
const OPEN_DBASE_MAX = 17
const OPEN_DBASE_TARGET = 13
const OPEN_WALK_CAP = 18

/** 中心格曼哈顿距离。 */
function dBaseOf(t: Tank): number {
  const c = centerCell(t)
  return Math.abs(c.col - BASE_POS.col) + Math.abs(c.row - BASE_POS.row)
}

/**
 * 主威胁打分（v8，最终）：**离基地距离**为主（人类口径：先打压过来的车），叠三个强信号：
 * `lane='base'`（裸奔）/ 当前直射基地 / 已进入 8 格；贴身（≤3 格）的车再降一档。
 */
function threatScore(world: World, t: Tank, player: Tank | null): number {
  const c = centerCell(t)
  let score = dBaseOf(t)
  const dBase = dBaseOf(t)
  const lane = laneAhead(world, t)
  if (lane === 'base') score -= 8
  else if (lane === 'ring') score -= 3
  if (cellShootsBase(world, c.col, c.row)) score -= 6
  if (dBase <= 8) score -= 6
  if (player) {
    const pc = centerCell(player)
    if (Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row) <= 3) score -= 6
  }
  if (t.hp <= 150) score -= 2
  return score
}

/** SHOOT 四向（顺序不影响结果：取最早命中拍）。 */
const SHOOT_DIRS: readonly Direction[] = ['up', 'down', 'left', 'right']

/**
 * SHOOT「近乎同时进入火线」的窗口（拍）：比最早那一辆晚 ≤ 该值的候选算同时，
 * 改按价值选；更晚的不抢（先到先打）。
 */
const SHOOT_TIE_TICKS = 12

/**
 * 这一辆现在是否在玩家的火线上、几拍后命中（无距离限制）。无解 / 先撞墙 ⇒ -1。
 * 用 `interceptTickAt` 的动目标口径（敌人按当前速度外推），不是「格对齐」几何。
 */
function shootTickAt(world: World, player: Tank, t: Tank): number {
  const px = player.x + player.w / 2
  const py = player.y + player.h / 2
  let best = -1
  for (let i = 0; i < SHOOT_DIRS.length; i++) {
    const dir = SHOOT_DIRS[i]!
    // 朝基地的那一枪不在这条规则里（拆家是 HUNT/DEFEND 的事）。
    if (baseInLine(world, player, dir)) continue
    const tick = interceptTickAt(world, px, py, player.bulletSpeed, t, dir, false)
    if (tick < 0) continue
    if (best < 0 || tick < best) best = tick
  }
  return best
}

/**
 * SHOOT 目标价值（用户口径，越小越优先）：0 最可能威胁基地 · 1 能掉落道具 · 2 残血 · 3 其它。
 */
function shootValue(world: World, t: Tank): number {
  const c = centerCell(t)
  if (cellShootsBase(world, c.col, c.row) || laneAhead(world, t) === 'base' || dBaseOf(t) <= 8)
    return 0
  if (t.bonus) return 1
  if (t.hp <= 150) return 2
  return 3
}

/**
 * 对枪有优势吗（用户 2026-12-12 口径）：`power` 车不打、目标炮口压着玩家不打、
 * 两个以上炮口对着玩家不打——这三种情况站定就是挨打，应该切 HUNT。
 */
function duelAdvantage(world: World, player: Tank, t: Tank, tanks: readonly Tank[]): boolean {
  if (t.kind === 'power') return false
  const pc = centerCell(player)
  if (enemyLaneCovers(world, t, pc)) return false
  let muzzles = 0
  for (let i = 0; i < tanks.length; i++) {
    const o = tanks[i]!
    if (o === player || !o.alive || o.allegiance !== 'enemy' || (o.spawnTimer ?? 0) > 0) continue
    if (enemyLaneCovers(world, o, pc)) muzzles += 1
  }
  return muzzles < 2
}

/**
 * SHOOT 目标：**第一个进入火线的敌人**，多个近乎同时进入时按价值选（基地威胁 > 道具 > 残血 > 其它）。
 * 无距离限制、零 RNG、只读 `World`；没有可打的车 ⇒ null（退回 HUNT）。
 */
function pickShootTarget(world: World, player: Tank, tanks: readonly Tank[]): Tank | null {
  // ① 最早能打中的那一拍（= 第一个进入火线）。
  let first = -1
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (!duelAdvantage(world, player, t, tanks)) continue
    const tick = shootTickAt(world, player, t)
    if (tick < 0) continue
    if (first < 0 || tick < first) first = tick
  }
  if (first < 0) return null
  // ② 窗口内（近乎同时）按价值选；同价值先到先打，再平局取小 id。
  let pick: Tank | null = null
  let pickVal = 99
  let pickTick = Infinity
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (!duelAdvantage(world, player, t, tanks)) continue
    const tick = shootTickAt(world, player, t)
    if (tick < 0 || tick > first + SHOOT_TIE_TICKS) continue
    const val = shootValue(world, t)
    if (
      val < pickVal ||
      (val === pickVal &&
        (tick < pickTick || (tick === pickTick && pick !== null && t.id < pick.id)))
    ) {
      pick = t
      pickVal = val
      pickTick = tick
    }
  }
  return pick
}

/** 玩家当前所在格（25×25 顶点）。 */
function pcCell(player: Tank): number {
  const c = centerCell(player)
  return c.row * 25 + c.col
}

/**
 * 火线上有没有「不值得站定对枪」的车（power / 炮口压着玩家 / ≥2 炮口对着玩家）。
 * 有 ⇒ 不站定：换安全狙击位，或切 HUNT（用户口径）。
 */
function duelBlocked(world: World, player: Tank, tanks: readonly Tank[]): boolean {
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (shootTickAt(world, player, t) < 0) continue
    if (!duelAdvantage(world, player, t, tanks)) return true
  }
  return false
}

/** 火线上（现在就能命中）有没有任意敌车——不看对枪优势。 */
function anyInLine(world: World, player: Tank, tanks: readonly Tank[]): boolean {
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (shootTickAt(world, player, t) >= 0) return true
  }
  return false
}

/**
 * 狙击位的两个口径（用户 2026-12-12）：
 *   · **位置由基地带主导**：不再只在玩家身边找——在「基地区间」（`dBase 6–20`，人类 p50 12–13）里挑，
 *     玩家先去那儿站（人类从出生点走 12–13 格）。
 *   · **开局优先朝北的长射界**：开局段（`world.frame ≤ shootOpening`）必须有一列「从这一格往北打到
 *     地图最北端」的通路（砖/钢/基地挡，水不挡），因为敌人会从北边下来、在这条线上暴露。
 *   · **可以在敌车火线上**（用户更正）：不再把「在炮口射线上」当硬过滤，改用对枪优势判断——
 *     0 个炮口对着我 = 安全；1 个且那辆车不是 power、我也能从这格打它 = 互射，可以站；≥2 个 = 不站。
 */
const SPOT_BAND_MIN = 6
const SPOT_BAND_MAX = 20
const SPOT_NEAR_MIN = 4
const SPOT_NEAR_MAX = 15
const SPOT_DBASE_TARGET = 13
/** 去狙击位的可走步数上限（BFS 步数；要能从远处走回基地带）。 */
const SHOOT_SPOT_WALK_CAP = 14

/** 从 (col,row) 往北打到地图最北端是否无遮挡（砖/钢/基地挡；水不挡弹）。 */
function northLaneClear(world: World, col: number, row: number): boolean {
  for (let r = row - 1; r >= 0; r--) {
    const tile = world.tileMap.grid[r]![col]
    if (tile === 'brick' || tile === 'steel' || tile === 'base') return false
  }
  return true
}

/** 从格中心能否打到这辆敌车（当面判定，不靠提前量）。 */
function cellCanHit(world: World, player: Tank, col: number, row: number, t: Tank): boolean {
  const px = col * CELL + CELL / 2
  const py = row * CELL + CELL / 2
  for (let k = 0; k < SHOOT_DIRS.length; k++) {
    if (interceptTickAt(world, px, py, player.bulletSpeed, t, SHOOT_DIRS[k]!, true) >= 0) {
      return true
    }
  }
  return false
}

/**
 * 站这一格的对枪优势（用户口径）：0 个炮口对着我 ⇒ 安全；1 个且不是 power、且我能从这格打它 ⇒
 * 互射可接受；≥2 个 / power 车 / 打不到它 ⇒ 不站。
 */
function duelOkAtCell(
  world: World,
  player: Tank,
  col: number,
  row: number,
  tanks: readonly Tank[],
): boolean {
  const cell = { col, row }
  let muzzles = 0
  let covering: Tank | null = null
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (!enemyLaneCovers(world, t, cell)) continue
    muzzles += 1
    covering = t
  }
  if (muzzles === 0) return true
  if (muzzles > 1) return false
  if (!covering || covering.kind === 'power') return false
  return cellCanHit(world, player, col, row, covering)
}

/**
 * 人类狙击位的读数（185 局 1705 段，2026-12-12）——站位选择的模仿目标：
 *   · **开局第一个 SHOOT 段**（180 局）：离最近敌 p25 6 / p50 10 / p75 15；与最近敌同行/同列 51.7%；
 *     同行/列敌车数 ≥2 只有 6.7%；dBase p50 13；不在敌车炮口射线 96.1%；起点对齐 39.4%；
 *     离出生点 p50 12（96.7% 站到 ≥5 格外）。
 *   · **HUNT→SHOOT 切换**（846 段、跳过 freeze）：离最近敌 p25 4 / p50 7 / p75 11；同行/同列 69.7%；
 *     ≥2 辆 14.8%；dBase p50 12；不在炮口射线 87.1%；起点对齐 58.2%；离出生点 p50 13。
 */
function pickSnipeSpot(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  opening: boolean,
): { cell: number; hits: number } | null {
  const pc = centerCell(player)
  const bv = player.bulletSpeed
  // 最近敌（人类 94% 的 SHOOT 打的就是这辆）：站位优先对齐它。
  let nearCol = -1
  let nearRow = -1
  let nearD = Infinity
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const c = centerCell(t)
    const d = Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
    if (d < nearD) {
      nearD = d
      nearCol = c.col
      nearRow = c.row
    }
  }
  const walk = walkDistField(world.tileMap, tankCell(player), SHOOT_SPOT_WALK_CAP)
  let bestCell = -1
  let bestHits = 0
  let bestNorth = false
  let bestNearAlign = false
  let bestBand = 0
  let bestBaseGap = Infinity
  let bestWalk = Infinity
  let bestCol = 0
  let bestRow = 0
  // 全图扫「基地带」：位置由基地附近主导，而不是玩家身边。
  for (let row = 1; row <= 23; row++) {
    for (let col = 1; col <= 23; col++) {
      const dBaseCell = Math.abs(col - BASE_POS.col) + Math.abs(row - BASE_POS.row)
      if (dBaseCell < SPOT_BAND_MIN || dBaseCell > SPOT_BAND_MAX) continue
      const steps = walk[row * 25 + col]!
      if (steps < 0) continue
      let hits = 0
      let nearestToCell = Infinity
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        const c = centerCell(t)
        const dc = Math.abs(c.col - col) + Math.abs(c.row - row)
        if (dc < nearestToCell) nearestToCell = dc
        if (c.col === col || c.row === row) hits += 1
      }
      if (hits === 0) continue
      const north = northLaneClear(world, col, row)
      // 开局：必须有朝北的长射界（敌人从北边下来）。
      if (opening && !north) continue
      const nearAlign = nearCol >= 0 && (nearCol === col || nearRow === row)
      const band =
        nearestToCell >= SPOT_NEAR_MIN &&
        nearestToCell <= SPOT_NEAR_MAX &&
        dBaseCell >= SPOT_BAND_MIN + 2 &&
        dBaseCell <= SPOT_BAND_MAX - 2
          ? 1
          : 0
      const baseGap = Math.abs(dBaseCell - SPOT_DBASE_TARGET)
      const better =
        north !== bestNorth
          ? north
          : nearAlign !== bestNearAlign
            ? nearAlign
            : hits !== bestHits
              ? hits > bestHits
              : band !== bestBand
                ? band > bestBand
                : baseGap !== bestBaseGap
                  ? baseGap < bestBaseGap
                  : steps < bestWalk
      if (!better) continue
      if (vertexForCell(world, col, row) < 0) continue
      if (!duelOkAtCell(world, player, col, row, tanks)) continue
      bestCell = row * 25 + col
      bestHits = hits
      bestNorth = north
      bestNearAlign = nearAlign
      bestBand = band
      bestBaseGap = baseGap
      bestWalk = steps
      bestCol = col
      bestRow = row
    }
  }
  if (bestCell < 0) return null
  // 验证：这个位真的能打到至少一辆车（否则是个看着好、实际上被墙堵死的位）。
  const px = bestCol * CELL + CELL / 2
  const py = bestRow * CELL + CELL / 2
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const c = centerCell(t)
    if (c.col !== bestCol && c.row !== bestRow) continue
    for (let k = 0; k < SHOOT_DIRS.length; k++) {
      if (interceptTickAt(world, px, py, bv, t, SHOOT_DIRS[k]!, true) >= 0) {
        return { cell: bestCell, hits: bestHits }
      }
    }
  }
  return null
}

/** 近距离时优先于 DEFEND 的道具类型（用户 2026-12-12 口径）。 */
const PICKUP_FIRST_TYPES: ReadonlySet<string> = new Set(['freeze', 'bomb', 'fence'])

interface PickupTarget {
  /** 25×25 顶点（`vertexForCell`）。 */
  cell: number
  type: string
  /** 玩家中心格→道具格曼哈顿距离。 */
  d: number
}

/**
 * 最近的可拾取道具：玩家中心格到道具格曼哈顿 ≤ `radius`（平局取小 id）。
 * 只读、零 RNG；道具格必须能站 2×2 车身（`vertexForCell`）。
 */
function nearestPickup(world: World, player: Tank, radius: number): PickupTarget | null {
  if (radius <= 0) return null
  const pc = centerCell(player)
  let bestId = -1
  let best: PickupTarget | null = null
  let bestD = radius + 1
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    const d = Math.abs(col - pc.col) + Math.abs(row - pc.row)
    if (d > radius) continue
    if (d > bestD) continue
    if (d === bestD && bestId >= 0 && pu.id > bestId) continue
    const v = vertexForCell(world, col, row)
    if (v < 0) continue
    bestD = d
    bestId = pu.id
    best = { cell: v, type: pu.type, d }
  }
  return best
}

/**
 * 能从「基地带」里的这一格静态打到这辆威胁吗（四向任一）。用于选守位：守位到了打不到人＝白跑。
 * 只读、零 RNG；候选格数量被调用方限制在 ~20 个。
 */
function canHitFromCell(world: World, player: Tank, col: number, row: number, t: Tank): boolean {
  return cellCanHit(world, player, col, row, t)
}

/**
 * 守位（`defendLos` 臂）：在基地上方 2–5 行、威胁列 ±2 / 基地列 ±1 的可站格里，挑
 * **静态能打到威胁**、离玩家最近（曼哈顿）、列尽量对齐威胁的那一格。找不到 ⇒ null。
 */
function defendCellLos(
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
      if (!canHitFromCell(world, player, col, row, threat)) continue
      const score = Math.abs(col - pc.col) + Math.abs(row - pc.row) + 2 * Math.abs(col - tc.col)
      if (score < bestScore) {
        bestScore = score
        best = { col, row }
      }
    }
  }
  return best
}

/** 基地守位：优先封「威胁→基地」的裸奔弹道，否则取威胁同侧、基地上方 2–4 行的可站格。 */
function defendCell(world: World, threat: Tank): { col: number; row: number } | null {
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

export interface BaseThreatOptions {
  /** 「已贴家」门（格）：`dBase ≤ 该值` 直接算威胁（缺省 6）。 */
  nearBase?: number
}

/**
 * 基地威胁：**当前就能直射基地 / 已在裸奔弹道 / 已贴到 `nearBase` 格内**的敌车里
 * `dBase` 最小的一辆（平局取小 id）。零 RNG、只读。
 *
 * 「能直射」就是现在——子弹不走砖的捷径，距离远近不改变「下一发就能拆家」；
 * 所以不加半径门（与兜底的**前瞻**判据不同）。
 */
export function baseThreatTank(world: World, opts: BaseThreatOptions = {}): Tank | null {
  const nearBase = opts.nearBase ?? 6
  let best: Tank | null = null
  let bestD = Infinity
  for (let i = 0; i < world.allTanks.length; i++) {
    const t = world.allTanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const c = centerCell(t)
    const d = Math.abs(c.col - BASE_POS.col) + Math.abs(c.row - BASE_POS.row)
    const urgent =
      d <= nearBase || cellShootsBase(world, c.col, c.row) || laneAhead(world, t) === 'base'
    if (!urgent) continue
    if (d < bestD || (d === bestD && best !== null && t.id < best.id)) {
      bestD = d
      best = t
    }
  }
  return best
}

/**
 * 保留外部目标集与顺序，只把**基地威胁**提到队首：不删除、不重排序其余目标。
 *
 * 174 段 `--danger` 的换批（新增 7 段基地被拆）来自「整体替换目标集」——原计划的目标顺序
 * 被打断。本函数只做人类口径的最小修正：谁现在能拆家，谁先打；其余照旧。
 * 外部集合没有覆盖这辆车（快照之后刷新的）⇒ 插一个 HUNT 队首。
 *
 * **实测否决（2026-12-12）**：外部槽序本身不是人类口径（没有「离基地最近」的主目标、也没有
 * DEFEND），9 段 5/9 清场（4 拆）、174 段 15 拆 ⇒ 只作 `--keep-order` 对照臂，不替换 `inferGoals`。
 */
export function mergeBaseThreat(
  world: World,
  goals: readonly GoalTokenLike[],
  opts: BaseThreatOptions = {},
): GoalTokenLike[] {
  if (goals.length === 0) return []
  const threat = baseThreatTank(world, opts)
  if (!threat) return goals.slice()
  const at = goals.findIndex((g) => g.trackId === threat.id)
  if (at === 0) return goals.slice()
  if (at > 0) {
    const out = goals.slice()
    const [g] = out.splice(at, 1)
    out.unshift(g!)
    return out
  }
  const c = centerCell(threat)
  return [
    {
      type: GOAL_HUNT,
      targetKind: 2,
      slot: 1,
      cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
      matchKey: matchKeyOf(threat.aiState?.level, !!threat.bonus, c.col, c.row),
      trackId: threat.id,
    },
    ...goals,
  ]
}

/**
 * 纯规则目标识别：主 HUNT（最逼近基地的车） + 可选的 DEFEND 守位 + 可选的顺路 PICKUP。
 * 无存活敌人 ⇒ `[]`（清场/等刷新）；HOLD 由执行器处理。
 */
/**
 * 开局哨位：基地带（`dBase` 9–17）内、BFS 可达、朝北有一条打到地图最北端的通路（敌人从北边下来）
 * 的格子。排序 = |dBase−13| → 步数 → 同列（人类开局基本是「正上方走上去」）。
 * 找不到 ⇒ -1（调用方退回空目标集）。只读、零 RNG。
 */
function pickOpeningCell(world: World, player: Tank): number {
  const pc = centerCell(player)
  const walk = walkDistField(world.tileMap, tankCell(player), OPEN_WALK_CAP)
  let best = -1
  let bestBaseGap = Infinity
  let bestSteps = Infinity
  let bestColGap = Infinity
  for (let row = 2; row <= 22; row++) {
    if (row > pc.row - 3) continue
    for (let col = 1; col <= 23; col++) {
      const dBaseCell = Math.abs(col - BASE_POS.col) + Math.abs(row - BASE_POS.row)
      if (dBaseCell < OPEN_DBASE_MIN || dBaseCell > OPEN_DBASE_MAX) continue
      const steps = walk[row * 25 + col]!
      if (steps < 0) continue
      if (!isPassable(world.tileMap, col, row, false)) continue
      if (!northLaneClear(world, col, row)) continue
      const baseGap = Math.abs(dBaseCell - OPEN_DBASE_TARGET)
      const colGap = Math.abs(col - pc.col)
      const better =
        baseGap !== bestBaseGap
          ? baseGap < bestBaseGap
          : steps !== bestSteps
            ? steps < bestSteps
            : colGap < bestColGap
      if (!better) continue
      bestBaseGap = baseGap
      bestSteps = steps
      bestColGap = colGap
      best = row * 25 + col
    }
  }
  return best
}

export function inferGoals(world: World, opts: AutoGoalOptions = {}): GoalTokenLike[] {
  const ringDanger = opts.ringDanger ?? 2
  const defendDist = opts.defendDist ?? 8
  const huntRadius = opts.huntRadius ?? 40
  const nearBaseDist = opts.nearBaseDist ?? 16
  const closeRadius = opts.closeRadius ?? 5
  const defendLos = opts.defendLos !== false
  const stick = opts.stick ?? 0
  const pickupRadius = opts.pickupRadius ?? 8
  const pickupFirstRadius = opts.pickupFirstRadius ?? 6
  const shoot = opts.shoot === true
  const shootMode = opts.shootMode ?? 'spot'
  const shootHold = opts.shootHold === true
  const shootOpening = opts.shootOpening ?? 1200
  const tanks = world.allTanks
  const player = world.player && world.player.alive ? world.player : null
  // 基地附近有没有车：有 ⇒ 按「离基地」排；没有 ⇒ 允许「先清身边 3 格内的车」
  // （g143：三辆车 dBase 24/36/30，人类先打 (6,0) 的 720）。
  let nearBase = false
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (dBaseOf(t) <= nearBaseDist) {
      nearBase = true
      break
    }
  }
  let close: Tank | null = null
  if (!nearBase && player) {
    const pc = centerCell(player)
    let closeD = Infinity
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (dBaseOf(t) > huntRadius) continue
      const c = centerCell(t)
      const d = Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
      // 5 格内（g143：720 中心距玩家 4 格，人类 k=0 就打它）。
      if (d <= closeRadius && d < closeD) {
        closeD = d
        close = t
      }
    }
  }
  // 主威胁（评分最优）总是算：眼前这辆要不要抢占由 `closeBaseSlack` 决定。
  let bestThreat: Tank | null = null
  let bestThreatScore = Infinity
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (dBaseOf(t) > huntRadius) continue
    const score = threatScore(world, t, player)
    if (score < bestThreatScore) {
      bestThreatScore = score
      bestThreat = t
    }
  }
  const closeSlack = opts.closeBaseSlack ?? 0
  let best: Tank | null = bestThreat
  if (close) {
    if (closeSlack <= 0) best = close
    else if (!bestThreat || dBaseOf(close) <= dBaseOf(bestThreat) + closeSlack) best = close
  }
  // 目标粘滞（`stick`）：上一份目标集的主 HUNT 目标还能打就继续打，避免 ±1 分噪声换人
  // （换人 = `setGoals` 清路径；整局超时局的 DEF 注入量是胜局的 10 倍）。
  if (best && stick > 0 && opts.prev) {
    const prevHunt = opts.prev.find(
      (g) => g.type === GOAL_HUNT && g.trackId !== undefined && g.trackId !== best!.id,
    )
    const prevTank =
      prevHunt?.trackId === undefined
        ? null
        : (tanks.find((t) => t.id === prevHunt.trackId && t.alive && t.spawnTimer <= 0) ?? null)
    if (prevTank && prevTank.allegiance === 'enemy' && dBaseOf(prevTank) <= huntRadius) {
      const prevScore = threatScore(world, prevTank, player)
      if (prevScore <= threatScore(world, best, player) + stick) best = prevTank
    }
  }
  if (!best) {
    // 开局 / 等刷新：没有活敌。人类不会站在出生点——立刻北上到基地带（见 `opening` 的读数）。
    if (opts.opening === true && player && world.frame <= (opts.openingWindow ?? 900)) {
      const cell = pickOpeningCell(world, player)
      if (cell >= 0) return [{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell }]
    }
    return []
  }
  const c = centerCell(best)
  const goals: GoalTokenLike[] = []
  const lane = laneAhead(world, best)
  let defend: GoalTokenLike | null = null
  if (
    ringBricksLeft(world) <= ringDanger ||
    dBaseOf(best) <= defendDist ||
    lane === 'base' ||
    lane === 'ring'
  ) {
    const cell =
      (defendLos && player ? defendCellLos(world, player, best) : null) ?? defendCell(world, best)
    if (cell) {
      defend = {
        type: GOAL_DEFEND,
        targetKind: 1,
        cell: Math.min(24, cell.col) + 25 * Math.min(24, cell.row),
        slot: 0,
      }
    }
  }
  let pickup: GoalTokenLike | null = null
  if (player) {
    const target = nearestPickup(world, player, pickupRadius)
    if (target) {
      pickup = { type: GOAL_PICKUP, targetKind: 1, cell: target.cell, slot: 0 }
      // 用户口径：freeze / bomb / fence 且距离不远 ⇒ PICKUP 先于 DEFEND。
      if (PICKUP_FIRST_TYPES.has(target.type) && target.d <= pickupFirstRadius) pickup.priority = 1
    }
  }
  if (pickup && pickup.priority === 1) goals.push(pickup)
  if (defend) goals.push(defend)
  if (pickup && pickup.priority !== 1) goals.push(pickup)
  const hunt: GoalTokenLike = {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(best.aiState?.level, !!best.bonus, c.col, c.row),
    trackId: best.id,
  }
  // v11 SHOOT 站定（用户口径 2026-12-12）：**无距离限制**，目标随时切换——
  // 「开火冷却就绪后第一个进入火线的敌人」；多个敌人在不同方向**近乎同时**进入火线时，
  // 按价值选：最可能威胁基地 > 能掉落道具 > 残血 > 其它。
  // 只在非 defend 场景站定（站定会放弃追击；基地有车能拆家必须继续 HUNT）。
  if (shoot && player && !defend && baseThreatTank(world) === null) {
    if (shootMode === 'enemy') {
      // A/B 臂（v11）：目标 = 火线上第一个进入的敌人。
      const pick = pickShootTarget(world, player, tanks)
      if (pick) {
        const sc = centerCell(pick)
        goals.push({
          type: GOAL_SHOOT,
          targetKind: 2,
          slot: 1,
          cell: Math.min(24, sc.col) + 25 * Math.min(24, sc.row),
          matchKey: matchKeyOf(pick.aiState?.level, !!pick.bonus, sc.col, sc.row),
          trackId: pick.id,
        })
        return goals
      }
      // 火线上有车、但对枪无优势（power / 被反压 / 多炮口）⇒ 切 HUNT（用户口径）；
      // 缺省（`shootHold` 关）没目标也退回 HUNT —— 终局里「不追」就是放基地被打（实测 −31 清场）。
      if (!shootHold || anyInLine(world, player, tanks)) {
        goals.push(hunt)
        return goals
      }
      // 有高价值道具顺路可拿（PICKUP 已在 goals 队首）⇒ 先拿，不急着找狙击位。
      if (pickup) return goals
      const spot = pickSnipeSpot(world, player, tanks, world.frame <= shootOpening)
      const pc = centerCell(player)
      goals.push({
        type: GOAL_NAVIGATE,
        targetKind: 1,
        slot: 0,
        cell: spot ? spot.cell : pc.row * 25 + pc.col,
      })
      return goals
    }
    // 缺省（用户 2026-12-12 口径）：**SHOOT 的目标是狙击位，不是具体敌人**——远距离安全狙击，
    // 观察哪辆车会进/停在火线上，预判开火，打到就是赚到。开火由执行器的 SHOOT 分支负责
    // （它自己扫四个方向、按盲射得分挑方向），规则层只管「站哪里、什么时候不站」。
    //
    // 对枪优势（用户 2026-12-12 补充）：敌人进火线时，自己也可能同时在它的火线上。
    // 有优势才继续站定；没优势（power / 被反压 / 多炮口）则走开——优先换一个安全狙击位开新
    // 一段 SHOOT，找不到安全位才切 HUNT。`pickSnipeSpot` 的候选本就不在任何炮口射线上。
    const spot = pickSnipeSpot(world, player, tanks, world.frame <= shootOpening)
    if (spot && (!duelBlocked(world, player, tanks) || spot.cell !== pcCell(player))) {
      goals.push({ type: GOAL_SHOOT, targetKind: 1, slot: 0, cell: spot.cell })
      return goals
    }
    // 没有（安全的）狙击位：缺省退回 HUNT（穷追）；`shootHold` 则原地观察等敌人进线。
    if (shootHold) {
      const pc = centerCell(player)
      goals.push({ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: pc.row * 25 + pc.col })
      return goals
    }
    goals.push(hunt)
    return goals
  }
  goals.push(hunt)
  return goals
}
