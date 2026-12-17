/**
 * auto-goal.ts — **Rule AI 的上层目标层（人类对齐的最小版）**。读 `World`，输出 `GoalTokenLike[]`。
 *
 * 本文件是编排器：选主威胁 → 守位 → 顺路拾取 → 多目标槽 → SHOOT。具体规则拆到同目录模块：
 *   · `goal-threat-score.ts` 主威胁打分（离基地近 / 裸奔 / 能直射 / 贴身）
 *   · `goal-defend.ts`       守位的三种口径（能打到威胁 / 覆盖多威胁 / 旧口径兜底）
 *   · `goal-pickup.ts`       顺路拾取（freeze/bomb/fence 近处优先）
 *   · `goal-shoot.ts`        站定狙击与狙击位（`shootMode` 两臂）
 *   · `goal-opening.ts`      开局哨位（`opening` 臂）
 *   · `goal-base-alert.ts`   基地威胁识别与「能拆家的车提前」
 *   · `goal-geom.ts`         共用几何（基地距离 / 朝北长射界 / 从某格能否命中）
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
 * v16（2026-12-12，**整局面板** `tools/sim/human-replay/auto-goal-game.ts`）：从人类录像的
 * 开局世界起跑 185 局，旧缺省 84 胜（45.4%）/ 66 拆家；三条规则改动后 **122 胜（65.9%）/ 45 拆**：
 *   · `nearBaseDist` 12→**16**（「先打眼前这辆」只在 16 格内没有敌车时生效）：107 胜 / 44 拆。
 *   · `ringDanger` 6→**2**（环墙门只留急救）：低档 0–2 都在 115–117 胜的平台，8 档崩到 13 胜。
 *   · `defendLos` 缺省**开**（守位必须能打到威胁）：单开 97 胜；与上两条合并 122 胜 / 45 拆。
 * 对照臂（同面板 185 局）：`--open` 109、`--stick 1` 110、`--every 8` 92、`--shoot` 19、
 * `--no-pickup` 72、`--defend-dist 10` 114 / 6 117、`--pickup-radius 6` 113 / 10 90。
 * 全部选项的逐条实测见 `DECISIONS.md §2026-12-12-auto-goal-*`。
 */
import {
  BASE_POS,
  CELL,
  DIR_VECTORS,
  GRID,
  POWERUP_TIMEOUT_MS,
  TICK_MS,
  type Direction,
} from '../../constants'
import type { World } from '../../game/World'
import type { PowerUp, Tank } from '../../types'
import { findPath } from '../../utils/pathfind'
import { cellShootsBase } from './base-threat'
import { vertexForCell } from './freeze'
import {
  APPROACH_MIN_PLAYER_ROW,
  approachColumnTank,
  approachingBaseColumn,
  bottomRowLaneThreat,
  bottomRowPrecursor,
  defendThreats,
  downLaneFiringThreat,
  southLanePriorityThreat,
} from './defend-threat'
import { baseThreatTank } from './goal-base-alert'
import { bottomRowInterceptCell, defendCell, defendCellLos, nearbyShootCell } from './goal-defend'
import { dBaseOf, northLaneClear } from './goal-geom'
import { pickOpeningCell } from './goal-opening'
import {
  HIGH_VALUE_PICKUPS,
  HIGH_VALUE_PICKUPS_ALERT,
  LOW_VALUE_PICKUPS,
  MEDIUM_VALUE_PICKUPS,
  NO_PICKUPS,
  PICKUP_FIRST_TYPES,
  bestPickup,
  nearestPickup,
  nearestPickupOnWay,
  safeDefendPickup,
  safeValuePickup,
  type PickupTarget,
} from './goal-pickup'
import { matchKeyOf } from './goal-set'
import {
  anyInLine,
  basePressure,
  duelAdvantage,
  duelBlocked,
  expectAtCell,
  pcCell,
  pickHopCellEV,
  pickStanceCell,
  pickInterceptSpot,
  interceptHitsAt,
  pickShootTarget,
  pickSnipeSpot,
  predictCoverageAt,
  shootTickAt,
  uncoveredMuzzles,
} from './goal-shoot'
import { threatScore } from './goal-threat-score'
import { centerCell, isShielded, tankCell } from './grid'
import { ROUTE_TICKS_PER_CELL } from './tuning'
import { laneAhead } from './seal'
import { enemyLaneCovers } from './threat'
import {
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  GOAL_SHOOT,
  type GoalTokenLike,
} from './types'

/** 终局期门槛：剩余敌车数（含正在出生的，`world.enemiesRemaining`）≤ 该值即进入终局收尾。 */
const ENDGAME_ENEMIES = 3
/**
 * 终局期也不绕路捡的道具（用户口径 2026-12-17）：`boat` / `decoy` / `mine` / `repair` / `shield`。
 * 只有严格顺路（去主 HUNT 目标的路上经过，绕路 = 0 格）才捡；其余道具照常。
 */
const ENDGAME_ONWAY_PICKUPS: ReadonlySet<string> = new Set([
  'boat',
  'decoy',
  'mine',
  'repair',
  'shield',
])

/**
 * 25×25 顶点格是否落在玩家 2×2 足迹（左上角 `col,row`）里——与执行器的到达判据同口径。
 */
function coversCell(cell: number, col: number, row: number): boolean {
  if (cell < 0) return false
  const c = cell % 25
  const r = (cell / 25) | 0
  return c >= col && c <= col + 1 && r >= row && r <= row + 1
}

/** 玩家到最近活敌的曼哈顿**格距**（无活敌 = 999）。 */
function nearestEnemyDist(world: World, player: Tank): number {
  const pc = centerCell(player)
  let best = 999
  for (const t of world.allTanks) {
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const c = centerCell(t)
    const d = Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
    if (d < best) best = d
  }
  return best
}

/**
 * `woundedTargetW` 的折扣量（0 = 不调）。**选目标与粘滞比较必须共用它**：粘滞块用原始
 * `threatScore` 时，加权刚选出的残血车会被立刻拉回上一份目标（旋钮失效）。
 */
function woundDiscount(t: Tank, player: Tank | null, on: boolean, w: number): number {
  if (!on || !player) return 0
  const hitsLeft = Math.ceil(t.hp / Math.max(1, player.damage))
  if (hitsLeft > 2) return 0
  return w * (hitsLeft <= 1 ? 2 : 1)
}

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
  /**
   * 顺路拾取半径（格，缺省 8；**0 = 战斗期拾取全关**，含顺路与价值优先两条分支）：
   * 最近存活道具在半径内时给 PICKUP。清场后的 bonus 窗口（无活敌）不受它约束。
   */
  pickupRadius?: number
  /**
   * 宽半径（格，缺省 **16**；≤ `pickupRadius` = 关）：「去 HUNT 目标路上」的道具，只要绕路 ≤ `pickupDetour` 也捡。
   * 依据：同世界对比里人类 22% 的标签拍在捡道具，我们 8 格半径漏掉大半；直接放大半径
   * （10 格 = 90 胜）会离基地太远 ⇒ 用绕路上限而不是纯半径。
   */
  pickupWide?: number
  /**
   * 规则 4 的「基地撑得住」门（格，缺省 **12**）：有敌车进到基地该距离内就不算安全，
   * 高价值道具只在 `pickupFirstRadius` 内优先。用户口径 2026-12-13（HUNT 切换规则 4）。
   */
  pickupQuietBase?: number
  /** 顺路拾取的绕路上限（格，缺省 **6**）：`d(Player,PU) + d(PU,目标) − d(Player,目标)`。
   *  整局面板：宽 16 / 绕 6 = 125 胜（基线 122）、命尽 9（基线 11）、阵亡 226（基线 238）；绕 8 反而 117。 */
  pickupDetour?: number
  /**
   * 「近距离」优先门（格，缺省 6）：freeze/bomb/fence 在 ≤ 该距离时 `priority=1`（先于 DEFEND）；
   * 6–`pickupRadius` 之间仍捡，但排在 DEFEND 后。
   */
  pickupFirstRadius?: number
  /**
   * 价值优先拾取的距离折扣（格，缺省 **0 = 关**；A/B 用 `RULE_PICKUP_VALUE`）。
   *
   * 旧选择只取「最近的那一个」：近处有星/地雷时，远处的炸弹根本不会进入候选。
   * 依据（末 500 拍 x202，同窗）：人类拾取 bomb 37 / emp 24 / freeze 21，规则 20 / 16 / 12；
   * 人类同窗击杀里 **18.7%（78/417）是非子弹击杀**（炸弹），而最差的 26 局里 54/70 的
   * 击杀差就是这类非子弹击杀。打开后：炸弹/EMP/冻结的距离按 `d − bonus` 计分，
   * 基地安静时高价值道具的候选半径放宽到 `pickupWide`。**基地受威胁时 `fence` 也算高价值**
   * （用户口径 2026-12-14：它直接给基地加墙）。见 `goal-pickup.ts::bestPickup`。
   */
  pickupValueBonus?: number
  /**
   * 残血收口的**站位目标**权重（A/B，缺省 **0 = 关 —— 实测否决，勿开**；`RULE_WOUND_TARGET`）：
   * 基地无威胁时，≤2 发即死的车在 `threatScore` 上减去 `W`（差 1 发再翻倍），让站位先去能打它的格。
   *
   * 为什么放在站位层：开火层同权重（`huntWoundW`）实测无效（段均长 1.88→1.89、胜 196→195）
   * —— 残血车常常不在当拍火线上，先得站过去。
   * 实测（末 500 拍）：W=3 胜 195 / 拆 7、W=6 胜 193 / 拆 9（基线 196/6）；段均长只 1.88→1.91、
   * 单发段 48.3%→46.5% ⇒ 收口方向能微调行为，但**净负**：为残血车改站位的代价高于多打两发。
   */
  woundedTargetW?: number
  /**
   * SHOOT 站定（**面板/评估缺省开**，`--no-shoot` 关；API 缺省仍 false）：非 defend 场景下，
   * 站定开火打「当前火线上最该打的那辆车」。2026-12-12 晚重测：`enemy` 目标 + 同目标 HUNT 副槽 +
   * 命中 ≤12 拍 + 开局 600 拍后启用 ⇒ 整局面板 118 胜（无 SHOOT 125；28 翻转进 / 35 翻转出，
   * McNemar p≈0.38，统计上与基线不可分）；「人类首个 SHOOT 起接管」151 局 84→**104** 胜。
   */
  shoot?: boolean
  /**
   * SHOOT 目标形态（面板缺省 `'enemy'`）：
   *   · `'enemy'`——目标 = 火线上第一个进入的敌人（带同目标 HUNT 副槽时命中后继续追）。
   *   · `'spot'`——**目标 = 狙击位**（空间目标）：站到安全、看得到最多敌人的位置，
   *     敌人进火线就开火，打到就是赚到；不绑定具体敌人。
   */
  shootMode?: 'spot' | 'enemy'
  /**
   * SHOOT 同时挂一个同目标的 HUNT 副槽（**面板/评估缺省开**；API 缺省 false）：SHOOT 的完成判据是
   * **命中**（打中就弹槽），弹槽后到下一次注入（≤12 拍）之间执行器没有目标 ⇒ HOLD。挂 HUNT 副槽后
   * 命中即自动接着追同一辆车，压力不断档（整局面板 73→106 胜）。
   */
  shootWithHunt?: boolean
  /**
   * SHOOT 目标的距离上限（格，缺省 0 = 不限）：超过上限的目标不站定（退回 HUNT）。
   * 人类 SHOOT 段离最近敌 p50 7–10 格；远距站定会停住推进。
   */
  shootMaxDist?: number
  /**
   * 只在「已经站定」时给 SHOOT（缺省 false）：玩家仍有速度（|vx|+|vy| > 0.05）就继续 HUNT。
   * 依据：人类 SHOOT 标签的定义就是同格停留 ≥60 拍；边走边停的 SHOOT 在整局面板掉胜率。
   */
  shootStillOnly?: boolean
  /**
   * SHOOT 只打主目标（缺省 false）：`pickShootTarget` 选出的车必须就是本拍主威胁，
   * 否则退回 HUNT。避免「站定打 A、主目标 B 压家」的注意力分裂。
   */
  shootOnlyPrimary?: boolean
  /**
   * SHOOT 的「几拍内能命中」上限（API 缺省 0 = 不限；**面板/评估缺省 12**）：`shootTickAt` 超过
   * 该值就不站定（退回 HUNT）。远距解只是「猜敌人直线走」，站定的收益低、代价高（面板 106→116 胜）。
   */
  shootMaxHitTicks?: number
  /** SHOOT 的起始拍（缺省 0 = 立即可用）：`world.frame` 小于它时不给 SHOOT。 */
  shootAfterTick?: number
  /**
   * **残局关 SHOOT**（敌人剩余 ≤ 该值时不再自选新 SHOOT 段；缺省 0 = 关）。
   *
   * 依据（x202 · 199 局 · 最后一段 SHOOT 接管到终局）：残局里自选新站定段把胜率从
   * 183/199 压到 178/199，基地被拆 15→19；段数不是问题，**站定时长**是——敌人压家时
   * 站着不动等于把基地让出去。接管那一段仍然照打，只是之后不再重开。
   */
  shootEndgameOff?: number
  /** 仅禁止残局**新开/再入** SHOOT（剩余敌 ≤ N；已据守段不受影响）。 */
  shootEntryEndgameOff?: number
  /**
   * **剩余敌上限门**（缺省 0 = 关）：仅当 `world.enemiesRemaining <= N` 才允许 SHOOT。
   * 用于把对齐臂的 SHOOT 限制在中后盘：全局从头接管时开局 20 辆敌车，若早期就开 SHOOT 站桩
   * 会丢节奏（x202 整局面板 111 vs 默认 147）；last1000 起始剩余敌 p50 7 / p90 11。
   */
  shootEntryMaxRemaining?: number
  /**
   * **最少击杀门**（缺省 0 = 关）：仅当本局已击杀数 `enemiesTotal - enemiesRemaining >= N` 才允许 SHOOT。
   * 与 `shootEntryMaxRemaining` 同类（把 SHOOT 限制到中后盘，跨关卡总敌数无关），用于全局从头接管时
   * 不在开局 0 击杀就站桩丢节奏（last1000 起始已击杀 p50 ≈13，take 长段也在中后盘）。
   */
  shootEntryMinKills?: number
  /** 新开/再入 SHOOT 的最低玩家血量（玩家 hp < N 时不新开；已据守段不受影响）。 */
  shootEntryMinHp?: number
  /**
   * **DEFEND 刚结束窗口（`lastDefendFrame` 后 180 拍）开 SHOOT 的最低玩家血量**（缺省 0 = 关，
   * 与 `shootEntryMinHp` 独立）：该窗口的 `postDef` 分支在 picker 之前直接给 SHOOT，绕过了
   * `shootEntryMinHp`。x202 last1000 g158（hp 7 时从该窗口进 SHOOT 空转 36 拍）加门后胜，
   * 但接管面板 g44/g109 同门回退（13→11/14）⇒ 单独开成 opt-in 供 A/B 与窄化。
   */
  shootPostDefMinHp?: number
  /**
   * **基地压力门**（API 缺省 0 = 关；面板/评估缺省 **0**，旧基线 0.2）：`basePressure` 超过该值就不开新 SHOOT 段。
   * 用户口径：SHOOT 的前提是「基地无威胁」，判据应是基地受压程度，不是剩余敌人数。
   */
  shootPressureMax?: number
  /** 基地压力计分带（格；API 缺省 16，面板/评估缺省 **40** = 全图）。 */
  shootPressureBand?: number
  /** SHOOT 时玩家离基地的最大格距（缺省 0 = 不限；`--shoot-player-max-base 16` 是整局面板更好的臂）。 */
  shootPlayerMaxBase?: number
  /**
   * SHOOT 没目标时**原地观察 / 转移狙击位**（缺省 false = 退回 HUNT 追近）。
   * 面板实测（174 段）105 清场 / 12 拆（不开启时 136 / 6、基线 137 / 7）——终局里「不追」
   * 就是放基地被打，所以缺省关，只作 A/B。
   */
  shootHold?: boolean
  /**
   * **SHOOT = 狙击位置**（用户口径 2026-12-13；面板缺省开，`--no-shoot-stand` 关）。
   *
   * SHOOT 是在**安全位置**、**基地无威胁**时对**游荡敌人**的远程狙击：**没有特定的打击目标**，哪个敌人
   * 进入火线能打到就打它（打到就是赚到）。目标是**据守的格**（`targetKind:1`），不是某个敌人，
   * **命中/击杀都不会结束它**。结束只有四种变化（见 `docs/rule-ai.md §SHOOT 定位`）：
   *   ① 敌人即将打基地 ⇒ DEFEND + HUNT（`baseThreatTank` / 守位目标）；
   *   ② 玩家被敌人火线覆盖、无对枪优势 ⇒ HUNT 闪避（`enemyLaneCovers`）；
   *   ③ 高价值道具（freeze/bomb/fence）在安全前提下可达 ⇒ PICKUP；
   *   ④ 当前位长时间没有开火机会（承诺期 `shootIdleHold` 不续约）⇒ NAVIGATE/CARVE 换新聚集点。
   *
   * 依据（`tmp/human-shoot-cond.ts`，60 局人类录像）：SHOOT 拍 **98.8% 静止**、段长 p50 125 拍、
   * 段内「无火线」最长游程 p50 37 拍、占整局 31.5%；旧实现（追着敌人打 + 命中即弹槽）SHOOT
   * 只占 10.5%、段长 p50 28 拍。
   */
  shootStand?: boolean
  /**
   * 换位判据用的**未来窗口**（拍，缺省 **40**）：`expectAtCell` 估计未来这么多拍里会有多少敌车
   * **走进这一格的火线**（BFS 走格数 ÷ 16 拍/格；只隔 `maxCarve` 格砖的火线格按 0.5 折算）。
   * **不看「发呆了多少拍」**（用户口径 2026-12-13）。
   */
  shootHorizon?: number
  /**
   * **开段**的预期下限（缺省 **0.6**）：新站一个位时，未来 `shootHorizon` 拍进火线的车数低于它就是
   * 「这个位没仗打」⇒ 不站（继续 HUNT）。
   */
  shootExpectMin?: number
  /**
   * **据守**的预期下限（缺省 **0.5**，滞回的下沿）：已经在位上时用更长的窗口 `shootHoldHorizon`
   * 和更低的门，只有「这个位接下来 4 秒真的不会有车进火线」才换位。
   * 依据（40 局人类录像，`tmp/human-shoot-cond.ts`）：人类 SHOOT 拍在 240 拍窗口下预期 p10 **2**、
   * ≥0.5 占 99.4%；**段内最小**只有 1.8% 降到 0 —— 人类会站在「120 拍窗口暂时没车」的低谷里，
   * 但不会站在「240 拍都没车」的死位。用同一个 120 拍门续约会把这些低谷误判成转场（段长 p50 36 vs 人类 300）。
   */
  shootHoldMin?: number
  /** 据守判据的窗口（拍，缺省 **240**）：与 `shootHoldMin` 配对使用。 */
  shootHoldHorizon?: number
  /** 一段狙击结束后的冷却（拍，API 缺省 60；**面板/评估缺省 120**）：冷却期内不再进入 SHOOT（任何退出口都写，见 `exitShoot`）。 */
  shootCooldown?: number
  /**
   * 狙击位的基地距离上限（格，API 缺省 **16**；**面板/评估缺省 40**）：只在基地带内据守。
   * 人类 SHOOT 的 `dBase` 分布：≤14 占 53.8%、≤16 占 66.4%、≤20 占 81.2%。
   * 整局面板 A/B（60 局，长据守策略）：上限 20 = 25 胜 / 基地被拆 21；**16 = 36 胜 / 17**
   * （无 SHOOT 站定基线 34）。远于 16 格的狙击位回防太慢，站得再久也不划算。
   * **长 SHOOT 段接管面板（x202）推翻 16**：40 把「进 SHOOT 太晚」的 delta p50 从 149 → 29、
   * 召回 30% → 38%；继续放宽（配合 shootAfterTick 0 / nearGuard 0 / cooldown 30）到delta p50 16、
   * 召回 69%，SHOOT 拍伤害/拍仍高于人类。见 docs/rule-ai.md §长 SHOOT 段接管面板。
   */
  shootStandMaxBase?: number
  /**
   * **基地安静门**（格，缺省 **12**）：有任何敌车进到基地 `dBase ≤` 该值以内 ⇒ 这一段不站定，交给
   * HUNT/DEFEND。没有这条门时整局面板 SHOOT 占 25%、基地被拆 99（`--no-shoot` 46）——站定会放敌人过去。
   */
  shootQuietBase?: number
  /**
   * **开段清场半径**（格，0 = 关，缺省 0）：开新 SHOOT 段要求场上没有敌车 `dBase ≤ N`
   * （仅拦入口，不拦已据守段）。A/B：last1000 的对手常在 dBase 14–20 时进入 HUNT 追车，
   * 对齐臂（picker）却因 `defendThreats` 尚空改去占狙位（g121 k277：dBase14 的车 826 后致拆家）。
   */
  shootEntryClearBase?: number
  /**
   * **开段防守时态门**（拍，0 = 关，缺省 0）：刚有 DEFEND 段结束的 N 拍内，不允许 picker/reentry
   * **新开** SHOOT 段（已据守段不受影响）。针对 A3 g121 k277：DEFEND+HUNT 刚结束一拍就切
   * NAVIGATE/SHOOT，放走 dBase14 的 826 后拆家；用 `lastDefendFrame` 的时态而不是静态 dBase。
   */
  shootEntryDefendHold?: number
  /** 首次开段状态门：无近期 SHOOT 时要求满血满家且无近敌；再入段（window 内有 SHOOT）放行。 */
  shootEntryFreshGate?: boolean
  shootEntryFreshWindow?: number
  /** 上一次规则目标集含 SHOOT 的拍（由调用方回传）。 */
  lastShootFrame?: number
  /**
   * **对枪放行**（缺省关，A/B）：狙击位上正对着我的那辆敌车，如果这一拍我也能打中它
   * （`shootTickAt >= 0`），两发炮弹会正面对撞——这是对枪，不是挨打，不因此撤位。
   * 只数「我打不到」的炮口（含 power 车）。依据：人类 SHOOT 拍 6.9% 被炮口压着仍站
   * （`tmp/human-shoot-struct.ts` 201 局）；接管早退里 MUZZLE 占 51/183。
   */
  shootDuel?: boolean
  /**
   * 提前拦截门（2026-12-14）的玩家行下限（缺省 18）。玩家 row ≥ 它且没有任何 DEFEND 威胁时，
   * 「正朝基地列横移」的车提前进 DEFEND+HUNT。人类在 g154 是 row 18–20 就把它打死。
   * 剂量扫描：越小 ⇒ 触发面越宽（c6 全开 = 126 胜），越大 ⇒ 越窄。
   */
  approachMinRow?: number
  /** 对枪只放行「正对着」的那辆（斜向炮口一律撤位；A/B）。 */
  shootDuelAligned?: boolean
  /**
   * **自选重入**（缺省 true = 旧行为；面板缺省改成 **false**，A/B 用 `--shoot-reentry` 打开）：
   * 允许目标层在「没站在位上」时自己挑一个当前格开新的一段 SHOOT。
   *
   * 为什么缺省关（2026-12-13，x202）：接管臂 183 局 —— 关掉 84→114 胜（McNemar χ²=10.3, p=0.001）、
   * 基地被拆 61→48；整局面板 60 局 36→42 胜、基地被拆 17→14、阵亡 81→62。
   * 三个更严的门（expect 1.5 / 2.0、quiet 8、冷却 24）读数单调：**SHOOT 拍越多胜率越低**
   * （0 拍 42 胜 → 12.3k 拍 39 → 13.1k 拍 37 → 14.5k 拍 36）—— 自选站位是当前最大负资产，
   * 站位选择器（哪一格值 200 拍）还没做出来之前不该自己站。**人类给的那段照打**（接管注入）。
   */
  shootReentry?: boolean
  /**
   * **段尾小挪**（格数，0 = 关；接管臂缺省 4）：一段 SHOOT 没仗打时不直接交给 HUNT，
   * 先在 `shootHop` 格（曼哈顿）内挑一个「未来 4 秒进火线车数 ≥ `shootExpectMin`、不被炮口压着、
   * 在基地带内」的相邻位，`NAVIGATE`（`stanceHop`）过去；到了就按「已据守」续段。
   * 依据（x202 201 局）：人类相邻 SHOOT 段换位格距 p50 **4 格**（同格 22.8%）、段尾 NAV 20.2%；
   * 规则层原本 0% 走 NAV。**只挪不远征**：超出 `shootHop` 一律交给 HUNT（远征实测基地被拆翻倍）。
   */
  /**
   * **开段不要求「现在就能打中」**（A/B，缺省 false）：人类开段时 92% 的车道上并没有车，
   * 但 expect240 中位是 **2**（`tmp/human-shoot-start.ts` 80 局）——他们在**预占来路**，
   * 不是等车进线才站。打开后只用 `expect ≥ shootExpectMin` + 基地带 + 安静门。
   */
  shootEntryNoLine?: boolean
  /**
   * **开段预期窗口**（拍；缺省 = `shootHorizon`）：`shootReentry` 用 `expectAtCell` 判「现在开段值不值」。
   * 只约束开新段（不改变续段 `shootHoldHorizon`）：240 拍（15 格）下 `expect≥0.9` 在任意非 SHOOT
   * 拍上 81% 成立，开段门形同虚设；整局 g61 k=360 因此钉死在远角 2000+ 拍。
   */
  shootEntryHorizon?: number
  /**
   * **自选开段要求朝北长射界**（缺省 false）：人类长 SHOOT 段所在格 82.2% `northLaneClear`，
   * 非 SHOOT 拍只有 62.4%。规则自选开段用「当前格」时经常停在朝北被砖堵死的格（g61 k=360
   * 在 (11,15)，北向 0 射界，站 2000+ 拍只空放），人类同拍在 (15,14)（朝北通）。
   */
  shootEntryNorthClear?: boolean
  /** 自选开段要求最近活敌 ≤ 该格距（0 = 关）。人类 SHOOT 进入拍最近敌 p50=6、p90=14。 */
  shootEntryNearMax?: number
  /**
   * **单段最长承诺**（拍；0 = 关）：一段 SHOOT 最长持续这么多拍就强制交回 HUNT（并进 `shootCooldown`
   * 冷却）。人类平均 SHOOT 段约 192 拍（`tmp/analyze-shoot-exit.ts`，1880 段）——长窗口里人类是
   * 短段反复续，不是一次 2000 拍的承诺；规则旧行为一旦进 SHOOT 可以钉死整局。
   */
  shootMaxTicks?: number
  /**
   * **非防御主动出场：短窗预期枯竭**（拍；缺省 **120**，0 = 关）。x202 人类 SHOOT 真实出场 77% 不是 DEFEND：
   * 下一目标 HUNT/NAV/PICKUP/FREEZE，出场拍几乎 100% 开始按方向键移动；此时 `expect240<0.5` 仅
   * 2–11%、`expect60<0.5` 34–60%（hold 对照 29%）。打开后在无当前火线且 `expect(horizon) < min`
   * 时立即退 SHOOT 交回 HUNT；x202 整局（gate0.5）：关 134 → 120/0.9 **136**，与 preBase24 同开 **139**。
   */
  shootExitDrainHorizon?: number
  /** 短窗枯竭阈值（缺省 **0.9**，配合 `shootExitDrainHorizon`）。 */
  shootExitDrainMin?: number
  /**
   * **基地前置预警**（格；缺省 **24**，0 = 关）：x202 DEFEND 混合出场拍 `defendThreats` 在中心格对齐前只覆盖
   * 46%（中心格对齐后 100%，但全局换中心格整局 129→112、`gate0.5` 134→119，已否决，保留左上角口径）；
   * 对真实出场（77%）也晚了中位 205 拍。敌车 `dBase ≤ N` 且朝基地/环墙有进攻几何
   * （`downLaneFiringThreat` / `laneAhead base|ring` / 直射基地 / 横移进基地列 / 底行威胁）即提前退 SHOOT 回 HUNT。
   */
  shootExitPreBase?: number
  /**
   * **贴身护栏**（格，0 = 关；缺省 0）：最近活敌与该格距 ≤ N 时不**开** SHOOT、也不**续** SHOOT
   * （交回 HUNT 打/走）。依据：x202 长 SHOOT 段（≥1000 拍）里人类 97.8% 的拍最近敌 > 2 格、
   * 91.6% > 3 格——人类不把「站定」用在贴脸位；压力门放开后 g15 k=1024 就出现「在 2 格外的
   * 满血敌车旁站定」的分叉。只约束站定，不约束 HUNT/SHOOT 以外的行为。
   */
  shootNearGuard?: number
  /**
   * **开段选位器**（用户口径 2026-12-13）：开段时不是「站在脚下这一格」，而是在 `shootEntryWalk` 格内
   * 按人类特征挑一个**预占来路**的位（`pickStanceCell`：基地带 + 不被炮口压 + 有可用车道 +
   * `expect` 最高）。挑不到就回 HUNT。
   */
  /** 开段选位器的玩家行上限（格；缺省 24=不限；设 23 表示不在基地底行起 SHOOT）。 */
  shootEntryMaxRow?: number
  shootEntryPick?: boolean
  /**
   * **选位命中脚下时直接开 SHOOT**（缺省 false，A/B）：旧路径一律先发 NAVIGATE(stanceHop)，
   * 即便 `pickStanceCell` 返回的就是玩家当前格，也要等下一次 replan（6/12 拍）才真正进 SHOOT，
   * 整局里白白让出交火窗口。
   */
  shootEntryDirect?: boolean
  /**
   * **选位器开段必须有当前火线**（缺省 false，A/B）：`shootEntryPick` 分支不要求「现在就能打到一辆」，
   * 开局敌车还在上方、玩家在底部时也会选一个脚下格起 SHOOT，把推进节奏换成原地站桩
   * （x202 从头整局接管 111 vs 默认 147：g193 k=74/98 每 24 拍有 12 拍 HOLD/SHOOT 空转）。
   * 打开后仅在 `anyInLine(world, player, tanks)` 时才允许 picker 开段（与 `shootReentry` 同口径）。
   */
  shootPickNeedLine?: boolean
  /**
   * **选位器开段的最小预期**（拍窗 `shootHorizon` 内进火线的敌车数；缺省 0 = 关）：
   * `pickStanceCell` 返回的格若 `expectAtCell < N` 就不开段（退回 HUNT/后续分支）。
   * 用于挡住「开局敌车还在上方、玩家在底部也选个脚下格起 SHOOT 站桩」的无效开段，
   * 而不靠 `shootAfterTick`/`shootPressureMax` 这类会误伤长 SHOOT 接管的粗门。
   */
  shootPickMinExpect?: number
  /**
   * **对齐参数仅在「接管人类目标集」上下文生效**（缺省 false，A/B）：true 时若 `takeover !== true`
   * （即从开局自跑、没有外部人类目标注入），把对齐臂最影响全局的 4 个旋钮回落到面板默认：
   * `shootPressureMax=0.2` / `shootAfterTick=600` / `shootStandMaxBase=16` / `shootEntryPick=false`。
   *
   * 依据（x202 · 202 局从头整局接管）：对齐臂 pd50 全开 111 vs 默认 147（gained 27 / lost 63）。
   * 单字段消融：4 个旋钮单独加入默认臂全部 147，但 `shootPressureMax:0` 单开 −19、
   * `shootAfterTick:0` 单开 −19、`standMaxBase:40` −4，两者同时 111。根因是**同一状态冲突**：
   * 长 SHOOT 接管（g27 t0=357 / base=120 / 剩敌 20）与从头开局早期完全同态，人类在该处选择
   * SHOOT，而规则自选 SHOOT 会把推进节奏换成站桩（baseDead 39）。因此对齐放宽只在接管面板
   * （t0 注入了人类目标集）启用；从开局自跑回落默认口径，胜率 147 不回退。
   */
  shootAlignTakeoverOnly?: boolean
  /** 本次运行是否处于「接管人类目标集」上下文（由 takeover 面板 runner 置 true；缺省 false）。 */
  takeover?: boolean
  /** 几何选位器的最低头寸分（缺省 0.2；新选位公式见 `pickStanceCell`）。 */
  shootPickMinScore?: number
  /** 几何选位器的每步移动成本（缺省 1.6；越大越不愿离开当前格）。 */
  shootPickStepW?: number
  /** 几何选位器朝北长射界权重（缺省 1.0）。 */
  shootPickNorthW?: number
  /** 几何选位器离基地距离权重（缺省 0.8；正=偏向离基地更远/更靠上）。 */
  shootPickBaseW?: number
  /**
   * 几何选位器车头朝向邻格加分（缺省 **0**；旧 1.5）。
   * 2026-12-15 修复：车头邻格加分与 `nearW` 压过了火线指标（openLanes 0.15 /
   * fireArea 0.045 / eCov 0.1），导致在差 1–2 格的段里选到火线更差的邻格；
   * 现在不再给车头邻格无条件加分。
   */
  shootPickForwardW?: number
  /** 几何选位器靠近最近敌车加分（缺省 1.2；旧 1.8）。 */
  shootPickNearW?: number
  /** 几何选位器“当前已有无遮挡直射火线的敌车数”权重（缺省 **2.0**）。 */
  shootPickNowW?: number
  /** 几何选位器四向可用车道数（`laneUse`，可凿 ≤4 格内一砖）权重（缺省 **0.8**）。 */
  shootPickLaneW?: number
  /** 选位器预测火线硬门（`maxHitW < gateW` 淘汰；缺省 **0.5** = 当前同线；0.2 允许 1 格前瞻但整局掉胜）。 */
  shootPickGateW?: number
  /** 预测命中在选位打分里的附加权重（缺省 **1**；0 = 只用当前直射 nowHits，旧 134 胜口径）。 */
  shootPickFutureW?: number
  /** 选位器最多允许的敌方炮口覆盖数（0=旧严格；1=允许 1 个对枪/忽略 power 检查；99=忽略炮口过滤）。 */
  shootPickMuzzleAllow?: number
  /**
   * **据守续约同样用预测火线**（缺省 false，A/B）：`shootEntryPick` 选的是未来可达火线的格，
   * 但旧续约只认 `anyInLine`（当前就有解），导致「选到未来格 → NAVIGATE → 下一拍 hasLine=false
   * 续不上 → 永远进不了 SHOOT」的断层；打开后 predicted maxHitW ≥ `shootPickGateW` 也可续。
   */
  shootKeepPredict?: boolean
  /**
   * **选位先占当前格**（缺省 **false**，A/B）：`pickStanceCell` 若当前脚下格本身是合格候选
   * （可通过、基地带内、分数 ≥ `shootPickMinScore`、不被炮口压），就直接选它，不再挪到
   * 相邻格。快照口径评估（x202 · 380 个人类切入快照）可把同格从 19.2% 提到 **95.5%**；
   * 但 back=20 闭环面板会把首次落点同格从 45.5% 压到 26.8%（时机略升），用户选择
   * back=20 后缺省关；要复现快照口径 >90% 可显式设 true 或跑 `shoot-stance-eval.ts`。
   */
  shootPickStay?: boolean
  /**
   * **拦截位口径**（用户口径 2026-12-13「按敌人→基地走廊选位」）：开段和续段都用几何判据
   * 而不是「预期分」——开段挑「站在外侧来车的走廊上、这条车道我能打穿」的格（`pickInterceptSpot`），
   * 续段只问「走廊里还有没有朝基地走的外侧车」（`interceptHitsAt > 0`）。
   */
  shootIntercept?: boolean
  /** 续段也用「走廊里还有没有车」判据（缺省 false = 仍用 `expect`）。 */
  shootInterceptHold?: boolean
  /** 选位器的搜索半径（格，缺省 5；人类段尾位移 p50 3 / p90 9）。 */
  shootEntryWalk?: number
  shootHop?: number
  /** 小挪的评估窗口（拍，缺省 240）：站满 `T` 与「走 t1 再打 T−t1」比较收益率。 */
  shootHopTicks?: number
  /** 小挪的收益率门槛（缺省 0.5）：`moveYield ≥ stayYield + margin` 才挪。 */
  shootHopMargin?: number
  /** 到新位后至少还要能打的拍数（缺省 90）。 */
  shootHopMinShootTicks?: number
  /**
   * 开局窗口（拍，缺省 1200 ≈ 人类开局 SHOOT 段起始拍 p75 509 的两倍余量）：这段时间的狙击位必须
   * 有一条「从站的位置往北打到地图最北端」的通路（敌人从北边下来时会在这条线上暴露）。
   */
  shootOpening?: number
  /**
   * 开局目标（缺省 **false**，`--open` 为实验臂）：场上没有活敌时给一条 `NAVIGATE` 到「中场上方的
   * 哨位」，而不是空目标集（执行器原地 HOLD）。见 `goal-opening.ts`。实测中性/负 ⇒ 缺省关。
   */
  opening?: boolean
  /** 开局窗口（拍，缺省 900）：只在 `world.frame` 小于它时给开局哨位。 */
  openingWindow?: number
  /**
   * 守位必须**能从那里打到威胁**（缺省 **true**；`defendLos:false` 为旧口径臂）。见 `goal-defend.ts`。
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
  /**
   * 上一次 DEFEND 生效的拍（缺省 `-1` = 从未防守）。由调用方逐拍维护（返回目标集里带 DEFEND/defend 的拍）。
   * 用它开「防守刚结束 2–3 秒」的窗口；`prev` 只活一次重规划，盖不住这么长。
   */
  lastDefendFrame?: number
  /**
   * SHOOT 段「多久没开过枪 ⇒ 不再续约」（拍，缺省 0 = 关；面板缺省 **180**，`RULE_SHOOT_STALE=0` 关）。
   *
   * 续约判据原本只有 `expectAtCell`（未来 `shootHoldHorizon` 拍里还有车会进火线），**不看自己
   * 有没有真的在开枪** —— 敌车在远端横向游走时「预期」一直为正，规则就钉在狙击位不动。
   * 实测（末 500 拍 x202 · g77）：最后一辆在顶行游走，规则从接管起钉在 (2,14) 1694 拍只开 **1 发**，
   * 人类同窗 HUNT 251 拍把它打死。传了 `lastShotFrame` 且超过该阈值 ⇒ 本拍不续 SHOOT，
   * 落到 HUNT 去追（与注释里「④ 长时间没有开火机会 ⇒ 换位」对应）。
   * 剂量（末 500 拍）：120 = 194/8（g178 仍拆）· **150 = 195/7（g178 转胜 654 拍）** ·
   * 180 = 195/7 · 240 = 194/8 ⇒ 取 180（3 秒整，避开 150/180 的窄窗；见 DECISIONS）。
   */
  shootStaleTicks?: number
  /**
   * 「剩余敌车数 ≤ 该值才启用 `shootStaleTicks`」（缺省 **1**）。
   *
   * 长面板口径（x202 ≥1000 拍段接管）：多车窗口里人类 SHOOT 段本来就包含「等车进火线」的
   * 空窗，时间门会把对齐人类时长的大段切成碎段（180 全量：召回 71.1% · 最长 472 · 区间 8.9；
   * 关掉：74.1% · 516.8 · 5.0）。但 g77「最后一辆远端游走、钉在位上 1694 拍只开 1 发」
   * 仍需兜住。**2026-12-15 整局修复**：残局限定（旧缺省 1）让多车期钉死成为最大败因（g61
   * 2182 拍 SHOOT 1631 拍空转）⇒ 缺省改回 **999 = 全局启用**；人类长 SHOOT 拍 gap>180 仅 0.9%，
   * 长面板召回只从 74.3→72.8。见 DECISIONS §rule-ai-shoot-persistent-fix。
   */
  shootStaleMaxEnemies?: number
  /** 玩家上一次**真的打出子弹**的拍（`world.fireDone` 增长时更新；缺省 `-1` = 未跟踪）。 */
  lastShotFrame?: number
  /** 玩家上一次**命中敌车**的拍（`enemy_hit` 事件；缺省 `-1` = 未跟踪）。 */
  lastHitFrame?: number
  /** stale 门按「上次命中」而非「上次开火」计（缺省 false）：盲射/空枪不重置计时。 */
  shootStaleByHit?: boolean
  /** 「基地附近」门（格，缺省 16）：没有敌人该距离内时，允许先打玩家身边 5 格内的车（g143 口径）。 */
  nearBaseDist?: number
  /** g143「先打眼前这辆」的半径（格，缺省 5）。 */
  closeRadius?: number
  /**
   * 基地无压力时先打「离玩家最近」的敌车（缺省 **false**，A/B 用）。
   * 依据（同世界对比，命尽局）：人类只有 64.3% 的拍在打「离基地最近」的那辆，我们 85.2%；
   * 双方都在打、但目标不同时 3446 拍里人类选的车离基地更远（p50 5 格）。
   * 「无压力」= 没有任何活敌满足：dBase ≤ 8 / 裸奔弹道 / 能直射基地 / 紧贴环墙。
   */
  nearestWhenSafe?: boolean
  /**
   * 残血退回基地侧（HP ≤ 该值，缺省 0 = 关）：玩家残血且 5 格内还有活敌时，先给一个
   * 「能打到威胁的基地侧格」当 NAVIGATE，而不是继续贴身 HUNT。
   * 依据：整局面板 185 局我们阵亡 226 次（人类 56 次），阵亡现场 74% 在 HUNT、最近敌 p50 4 格。
   */
  lowHpRetreat?: number
  /**
   * 威胁打分里「贴身（≤3 格）」的加分（缺省 **6**；0 = 不看玩家距离）。
   * 同世界对比（命尽局）：双方都在打时目标一致 74.4%，分歧的 3842 拍里 3446 拍人类打的车 dBase 更小
   * （p50 差 5 格）——即我们有时因为「离玩家近」选了更远的车。用 0 / 3 做 A/B。
   */
  closeBonus?: number
  /**
   * 「先打眼前这辆」的基地距离余量（格，缺省 0 = 关）：眼前这辆只有在不比主威胁更远离基地
   * 「超过 slack」时才抢占。防止为了打身边一辆游荡车，放弃一辆正在压向基地的车。
   */
  closeBaseSlack?: number
  /**
   * 多目标 HUNT（追加槽数，缺省 0 = 关）：在多辆敌车同时压家时，按威胁分把后面的车也挂进目标集，
   * 主目标死后执行器**不用等下一次注入**就接着打下一辆。整局面板实测全负（104–120 胜）⇒ 缺省关。
   */
  multiHunt?: number
  /**
   * 多目标 HUNT 的触发带（格，缺省 0 = 不限）：>0 时只在「至少 2 辆活敌 `dBase ≤ band`」才追加，
   * 同时过滤掉带外的车。用来避免中局把远处的车也塞进队列。
   */
  multiHuntBand?: number
  /**
   * 能直射基地的车优先（缺省 false）：任意一辆现在能打到基地 ⇒ 它当主目标，不管评分。
   * 「多辆同时压家」时先掐掉已经架好炮的那一辆。整局面板实测 120 胜 ⇒ 缺省关。
   */
  baseShooterFirst?: boolean
  /**
   * 守位覆盖多威胁（缺省 false）：守位候选按「能打到多少辆压家车」优先，而不是只盯主威胁。
   * 整局面板实测 109 胜 ⇒ 缺省关。
   */
  defendCover?: boolean
  /**
   * 底行横车/南下前驱 leash（缺省 **true**；`RULE_LEASH=0` 回旧臂）：基地受损（≤60% 上限）+
   * 玩家在基地带内（dBase≤10）+ 前驱出现时，HUNT 不追 dBase≥18 的远目标（改为 NAVIGATE 到
   * 基地带守位/拦截格，保留同拍 PICKUP/DEFEND 槽）。
   */
  baseLeash?: boolean
}

/**
 * 纯规则目标识别：主 HUNT（最逼近基地的车） + 可选的 DEFEND 守位 + 可选的顺路 PICKUP
 * + 可选的多 HUNT 槽 + 可选的 SHOOT。无存活敌人 ⇒ `[]`（清场/等刷新）；HOLD 由执行器处理。
 */
export function inferGoals(world: World, opts: AutoGoalOptions = {}): GoalTokenLike[] {
  const goals = inferGoalsInner(world, opts)
  // 用户口径（2026-12-13）：**SHOOT 与 HUNT 互斥**——同一拍不能既站定打又追车。
  // 人类标签同拍两者并存的只有 0.4%（4,683/1.24M 拍），规则里只有 `shootWithHunt`
  // 与 HUNT 兜底两条路会带出并存；这里统一在出口去重（SHOOT 赢，HUNT 全部删除）。
  let hasShoot = false
  for (let i = 0; i < goals.length; i++) if (goals[i]!.type === GOAL_SHOOT) hasShoot = true
  let out = goals
  if (hasShoot) {
    const kept: GoalTokenLike[] = []
    for (let i = 0; i < goals.length; i++) {
      const g = goals[i]!
      if (g.type !== GOAL_HUNT) kept.push(g)
    }
    out = kept.length > 0 ? kept : goals
  }
  // 冰冻期（用户口径 2026-12-17）：所有存活敌车都挂 HUNT target，不设 SHOOT / NAVIGATE goal。
  // 冰期零风险：优先去捡新的 freeze 道具（+20s）、按「基地威胁 > 下半区 > 其它」排序杀敌、
  // 顺路捡沿途道具。放在终局期之前：剩 ≤3 辆时若仍在冰期，同样适用（不再只留严格顺路道具）。
  if (world.freezeTimer > 0) return freezeGoals(world, opts, out)
  // 终局期（用户口径 2026-12-17）：剩余敌 ≤3（含正在出生的）时不再站定狙击或绕路跑位，
  // 所有存活敌车都挂 HUNT target 游猎击杀，且不放行 SHOOT / NAVIGATE goal。
  if (world.enemiesRemaining > 0 && world.enemiesRemaining <= ENDGAME_ENEMIES) {
    return endgameGoals(world, opts, out)
  }
  return out
}

/** 终局期：全敌 HUNT，只保留严格顺路的指定道具拾取。 */
function endgameGoals(
  world: World,
  opts: AutoGoalOptions,
  normal: GoalTokenLike[],
): GoalTokenLike[] {
  const player = world.player
  if (!player || !player.alive) {
    const keep: GoalTokenLike[] = []
    for (let i = 0; i < normal.length; i++) {
      const g = normal[i]!
      if (g.type === GOAL_PICKUP) keep.push(g)
    }
    return keep
  }
  const defendingNow = defendThreats(world)
  const ordered = orderedEnemies(world, opts, player, defendingNow)
  const primary = ordered.length > 0 ? ordered[0]! : null
  const keep: GoalTokenLike[] = []
  for (let i = 0; i < normal.length; i++) {
    const g = normal[i]!
    if (g.type !== GOAL_PICKUP) continue
    if (pickupStrictlyOnWay(world, player, g, primary)) keep.push(g)
  }
  return huntAllGoals(defendingNow, ordered, keep)
}

/**
 * 终局期道具门：`ENDGAME_ONWAY_PICKUPS` 里的道具只有在**严格顺路**（玩家→道具→主 HUNT 目标
 * 的曼哈顿距离等于玩家→主目标的直达距离）时才保留；其余类型照常保留。
 */
function pickupStrictlyOnWay(
  world: World,
  player: Tank,
  pickup: GoalTokenLike,
  primary: Tank | null,
): boolean {
  let type: string | null = null
  let col = 0
  let row = 0
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    const pc0 = Math.floor((pu.x + pu.w / 2) / CELL)
    const pr0 = Math.floor((pu.y + pu.h / 2) / CELL)
    if (vertexForCell(world, pc0, pr0) !== pickup.cell) continue
    type = pu.type
    col = pc0
    row = pr0
    break
  }
  if (type === null || !ENDGAME_ONWAY_PICKUPS.has(type)) return true
  if (!primary) return false
  const pc = centerCell(player)
  const tc = centerCell(primary)
  const direct = Math.abs(tc.col - pc.col) + Math.abs(tc.row - pc.row)
  const via =
    Math.abs(col - pc.col) +
    Math.abs(row - pc.row) +
    Math.abs(tc.col - col) +
    Math.abs(tc.row - row)
  return via <= direct
}

/**
 * 冰冻期（`world.freezeTimer > 0`）：敌车不动、不开枪，是零风险窗口。
 * 用户口径（2026-12-17 g20 回放）：
 *   · 新的 freeze 道具出现 ⇒ 赶去捡（+20s，只要可达且能在过期前走到）；
 *   · 持续击杀敌人，优先级：威胁基地敌车 > 下半区敌车 > 其它；
 *   · 去高优先级目标的路上顺路捡道具；多条耗时相差不多的路线，优先选沿途能捡到更多道具的。
 * 纯函数、只读 World；`normal` 只用来保留普通目标层算出的 PICKUP（EMP/bomb 等在冰期免费）。
 */
function freezeGoals(
  world: World,
  opts: AutoGoalOptions,
  normal: GoalTokenLike[],
): GoalTokenLike[] {
  const player = world.player
  if (!player || !player.alive) {
    const keep: GoalTokenLike[] = []
    for (let i = 0; i < normal.length; i++) {
      const g = normal[i]!
      if (g.type === GOAL_PICKUP) keep.push(g)
    }
    return keep
  }
  const defendingNow = defendThreats(world)
  const from = tankCell(player)
  const items = collectFreezeItems(world, player)
  const ordered = orderedFreezeEnemies(world, opts, player, defendingNow, items)
  // 冰期道具优先：捡到 = `freezeTimer += 20s`。只在 A* 可达且按保守速度能在过期前走到时选。
  const freezeItem = pickFreezeItem(from, items)
  let dest: { col: number; row: number } | null = null
  let primaryItemId = -1
  if (freezeItem) {
    dest = { col: freezeItem.vcol, row: freezeItem.vrow }
    primaryItemId = freezeItem.pu.id
  } else if (ordered.length > 0) {
    const ec = tankCell(ordered[0]!)
    dest = {
      col: Math.max(0, Math.min(GRID - 2, ec.col)),
      row: Math.max(0, Math.min(GRID - 2, ec.row)),
    }
  }
  const onWay = dest ? pickOnWayItem(world, from, items, dest, primaryItemId) : null

  const keep: GoalTokenLike[] = []
  const seen = new Set<number>()
  const pushPickup = (g: GoalTokenLike): void => {
    if (g.type !== GOAL_PICKUP || g.cell === undefined || seen.has(g.cell)) return
    seen.add(g.cell)
    keep.push(g)
  }
  // 顺路道具先走（同一 priority 下 controller 按输入顺序稳定排序：先捡顺路的、再去主目标）。
  if (onWay)
    pushPickup({ type: GOAL_PICKUP, targetKind: 1, slot: 0, cell: onWay.cell, priority: 1 })
  if (freezeItem) {
    pushPickup({ type: GOAL_PICKUP, targetKind: 1, slot: 0, cell: freezeItem.cell, priority: 1 })
  }
  for (let i = 0; i < normal.length; i++) {
    const g = normal[i]!
    if (g.type === GOAL_PICKUP) pushPickup(g)
  }
  return huntAllGoals(defendingNow, ordered, keep)
}

/** 冰冻期敌车优先级：0 = 威胁基地 / 1 = 下半区 / 2 = 其它。 */
const FREEZE_LOWER_HALF_ROW = Math.ceil(GRID / 2)
/** 冰冻期路线耗时相差 ≤ 该格数时，优先选「沿途能捡到更多道具」的路线。 */
const FREEZE_ROUTE_TIE_CELLS = 2
/** 去主目标路上允许的顺路道具额外绕路（格）。 */
const FREEZE_ONWAY_DETOUR_CELLS = 2
/** A* 不可达哨兵（真实路线长度远小于它）。 */
const FREEZE_ROUTE_UNREACHABLE = 999

interface FreezeItemInfo {
  pu: PowerUp
  /** 道具中心格（26 格域，用于足迹/路线判定）。 */
  col: number
  row: number
  /** 可站拾取顶点（25 顶点域，`GoalTokenLike.cell` 同口径）。 */
  cell: number
  vcol: number
  vrow: number
  route: number
  path: Direction[] | null
  /** 剩余寿命（拍）。 */
  lifeTicks: number
}

interface FreezeEnemyRank {
  tank: Tank
  tier: number
  route: number
  itemsAlong: number
  threat: number
  id: number
}

function freezePath(
  world: World,
  from: { col: number; row: number },
  to: { col: number; row: number },
): Direction[] | null {
  const clamp = (v: number): number => Math.max(0, Math.min(GRID - 2, v))
  const a = { col: clamp(from.col), row: clamp(from.row) }
  const b = { col: clamp(to.col), row: clamp(to.row) }
  if (a.col === b.col && a.row === b.row) return []
  const boat = (world.player?.boatTimer ?? 0) > 0
  return findPath(world.tileMap, a, b, { breakBrick: true, ignoreWater: boat })
}

/** 沿路线 2×2 足迹会踩到的活道具数量（不含 `excludeId`）。 */
function freezeItemsOnPath(
  from: { col: number; row: number },
  path: readonly Direction[],
  items: readonly FreezeItemInfo[],
  excludeId: number,
): number {
  let col = Math.max(0, Math.min(GRID - 2, from.col))
  let row = Math.max(0, Math.min(GRID - 2, from.row))
  const seen = new Set<number>()
  const visit = (): void => {
    for (let i = 0; i < items.length; i++) {
      const it = items[i]!
      if (it.pu.id === excludeId || seen.has(it.pu.id)) continue
      if ((it.col === col || it.col === col + 1) && (it.row === row || it.row === row + 1)) {
        seen.add(it.pu.id)
      }
    }
  }
  visit()
  for (let i = 0; i < path.length; i++) {
    const v = DIR_VECTORS[path[i]!]
    col += v.dx
    row += v.dy
    visit()
  }
  return seen.size
}

function collectFreezeItems(world: World, player: Tank): FreezeItemInfo[] {
  const from = tankCell(player)
  const out: FreezeItemInfo[] = []
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    const cell = vertexForCell(world, col, row)
    if (cell < 0) continue
    const vcol = cell % 25
    const vrow = Math.floor(cell / 25)
    const path = freezePath(world, from, { col: vcol, row: vrow })
    out.push({
      pu,
      col,
      row,
      cell,
      vcol,
      vrow,
      route: path ? path.length : FREEZE_ROUTE_UNREACHABLE,
      path,
      lifeTicks: Math.max(0, (POWERUP_TIMEOUT_MS - pu.lifeTimer) / TICK_MS),
    })
  }
  return out
}

/** 选一个冰期道具：可达且能在过期前走到；多条耗时相差不多时优先沿途道具更多的路线。 */
function pickFreezeItem(
  from: { col: number; row: number },
  items: readonly FreezeItemInfo[],
): FreezeItemInfo | null {
  const cands: Array<{ it: FreezeItemInfo; along: number }> = []
  let minRoute = Infinity
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!
    if (it.pu.type !== 'freeze' || !it.path) continue
    if (it.route * ROUTE_TICKS_PER_CELL > it.lifeTicks) continue
    cands.push({ it, along: freezeItemsOnPath(from, it.path, items, it.pu.id) })
    if (it.route < minRoute) minRoute = it.route
  }
  let best: FreezeItemInfo | null = null
  let bestAlong = -1
  for (let i = 0; i < cands.length; i++) {
    const { it, along } = cands[i]!
    if (it.route > minRoute + FREEZE_ROUTE_TIE_CELLS) continue
    if (
      !best ||
      along > bestAlong ||
      (along === bestAlong &&
        (it.route < best.route || (it.route === best.route && it.pu.id < best.pu.id)))
    ) {
      best = it
      bestAlong = along
    }
  }
  return best
}

/** 顺路道具：去主目标（`dest`）的路上额外绕路 ≤ 阈值；同绕路取路线短者。 */
function pickOnWayItem(
  world: World,
  from: { col: number; row: number },
  items: readonly FreezeItemInfo[],
  dest: { col: number; row: number },
  excludeId: number,
): FreezeItemInfo | null {
  if (items.length === 0) return null
  const directPath = freezePath(world, from, dest)
  if (!directPath) return null
  const direct = directPath.length
  let best: FreezeItemInfo | null = null
  let bestExtra = Infinity
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!
    if (it.pu.id === excludeId || !it.path) continue
    if (it.route * ROUTE_TICKS_PER_CELL > it.lifeTicks) continue
    const rest = freezePath(world, { col: it.vcol, row: it.vrow }, dest)
    if (!rest) continue
    const extra = it.route + rest.length - direct
    if (extra > FREEZE_ONWAY_DETOUR_CELLS) continue
    if (
      !best ||
      extra < bestExtra ||
      (extra === bestExtra &&
        (it.route < best.route || (it.route === best.route && it.pu.id < best.pu.id)))
    ) {
      best = it
      bestExtra = extra
    }
  }
  return best
}

/** 冰冻期敌车分层：基地威胁 > 下半区 > 其它。 */
function freezeEnemyTier(world: World, t: Tank, defendIds: ReadonlySet<number>): number {
  if (defendIds.has(t.id)) return 0
  const c = centerCell(t)
  if (dBaseOf(t) <= 6) return 0
  if (laneAhead(world, t) === 'base') return 0
  if (cellShootsBase(world, c.col, c.row)) return 0
  if (southLanePriorityThreat(world, t)) return 0
  if (c.row >= FREEZE_LOWER_HALF_ROW) return 1
  return 2
}

/**
 * 冰冻期全敌排序：先按优先级分层，同层内以 A* 路线耗时为主；耗时相差 ≤ 容差时
 * 优先选沿途能捡到更多道具的路线，再比威胁分 / id 保持确定性。
 */
function orderedFreezeEnemies(
  world: World,
  opts: AutoGoalOptions,
  player: Tank,
  defendingNow: Tank[],
  items: readonly FreezeItemInfo[],
): Tank[] {
  const from = tankCell(player)
  const defendIds = new Set<number>()
  for (let i = 0; i < defendingNow.length; i++) defendIds.add(defendingNow[i]!.id)
  const closeBonus = opts.closeBonus ?? 6
  const ranks: FreezeEnemyRank[] = []
  for (let i = 0; i < world.allTanks.length; i++) {
    const t = world.allTanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    const path = freezePath(world, from, tankCell(t))
    ranks.push({
      tank: t,
      tier: freezeEnemyTier(world, t, defendIds),
      route: path ? path.length : FREEZE_ROUTE_UNREACHABLE,
      itemsAlong: path ? freezeItemsOnPath(from, path, items, -1) : 0,
      threat: threatScore(world, t, player, closeBonus),
      id: t.id,
    })
  }
  const out: Tank[] = []
  for (let tier = 0; tier <= 2; tier++) {
    const pool: FreezeEnemyRank[] = []
    for (let i = 0; i < ranks.length; i++) if (ranks[i]!.tier === tier) pool.push(ranks[i]!)
    while (pool.length > 0) {
      let minRoute = Infinity
      for (let i = 0; i < pool.length; i++) {
        if (pool[i]!.route < minRoute) minRoute = pool[i]!.route
      }
      let best = 0
      for (let i = 1; i < pool.length; i++) {
        const a = pool[i]!
        if (a.route > minRoute + FREEZE_ROUTE_TIE_CELLS) continue
        const b = pool[best]!
        if (b.route > minRoute + FREEZE_ROUTE_TIE_CELLS) {
          best = i
          continue
        }
        if (a.itemsAlong !== b.itemsAlong) {
          if (a.itemsAlong > b.itemsAlong) best = i
          continue
        }
        if (a.route !== b.route) {
          if (a.route < b.route) best = i
          continue
        }
        if (a.threat !== b.threat) {
          if (a.threat < b.threat) best = i
          continue
        }
        if (a.id < b.id) best = i
      }
      out.push(pool[best]!.tank)
      pool.splice(best, 1)
    }
  }
  return out
}

/** 冰冻期 / 终局期的敌车排序（稳定，避免每 12 拍重排换靶振荡）。 */
function orderedEnemies(
  world: World,
  opts: AutoGoalOptions,
  player: Tank,
  defendingNow: Tank[],
): Tank[] {
  const enemies: Tank[] = []
  for (let i = 0; i < world.allTanks.length; i++) {
    const t = world.allTanks[i]!
    if (t.alive && t.allegiance === 'enemy') enemies.push(t)
  }
  const ordered: Tank[] = []
  // 排序（冻结期每拍重算也不抖）：
  //   ① 玩家 5 格内的贴身车优先（普通层的 close 规则；g194 走近 879 后要先打它）；
  //   ② 其余按静态威胁分（离基地近 / 直射 / 残血；g185/g109/g160-t1500 先掐最危险的车），
  //      同分再按离玩家近。
  const pc = centerCell(player)
  const closeR = opts.closeRadius ?? 5
  const distToPlayer = (t: Tank): number => {
    const c = centerCell(t)
    return Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
  }
  const nearBaseDist = opts.nearBaseDist ?? 16
  let nearBase = false
  for (let i = 0; i < enemies.length; i++) {
    if (dBaseOf(enemies[i]!) <= nearBaseDist) {
      nearBase = true
      break
    }
  }
  ordered.push(...enemies)
  ordered.sort((a, b) => {
    const ad = distToPlayer(a)
    const bd = distToPlayer(b)
    // 基地安全优先级：0 = DEFEND 威胁车；1 = 南下直射威胁（可直达底行打基地/环墙）；
    // 2 = 其它无基地威胁目标。南下威胁必须压过贴身/静态分更低的无威胁车（g0 k=306）。
    const aDef = defendingNow.some((e) => e.id === a.id)
      ? 0
      : southLanePriorityThreat(world, a)
        ? 1
        : 2
    const bDef = defendingNow.some((e) => e.id === b.id)
      ? 0
      : southLanePriorityThreat(world, b)
        ? 1
        : 2
    if (aDef !== bDef) return aDef - bDef
    // 与普通层同口径：基地附近有车（nearBase）时不启用「贴身 5 格优先」，仍按基地威胁分。
    const aClose = !nearBase && ad <= closeR ? 0 : 1
    const bClose = !nearBase && bd <= closeR ? 0 : 1
    if (aClose !== bClose) return aClose - bClose
    if (aClose === 0) {
      return (
        ad - bd || threatScore(world, a, null, 0) - threatScore(world, b, null, 0) || a.id - b.id
      )
    }
    return threatScore(world, a, null, 0) - threatScore(world, b, null, 0) || a.id - b.id
  })
  return ordered
}

/** 全敌 HUNT 目标集：DEFEND 状态标记 + 保留项（PICKUP）+ 每辆敌车一个 HUNT token。 */
function huntAllGoals(
  defendingNow: Tank[],
  ordered: Tank[],
  keep: GoalTokenLike[],
): GoalTokenLike[] {
  const out: GoalTokenLike[] = []
  if (defendingNow.length > 0) {
    out.push({ type: GOAL_DEFEND, targetKind: 0, slot: 0, cell: -1 })
  }
  for (let i = 0; i < keep.length; i++) out.push(keep[i]!)
  for (let i = 0; i < ordered.length; i++) {
    const t = ordered[i]!
    const tc = centerCell(t)
    const isDef = defendingNow.some((e) => e.id === t.id)
    out.push({
      type: GOAL_HUNT,
      targetKind: 2,
      slot: i + 1,
      cell: Math.min(24, tc.col) + 25 * Math.min(24, tc.row),
      matchKey: matchKeyOf(t.aiState?.level, !!t.bonus, tc.col, tc.row),
      trackId: t.id,
      ...(isDef ? { defend: true } : {}),
    })
  }
  return out
}

function inferGoalsInner(world: World, opts: AutoGoalOptions = {}): GoalTokenLike[] {
  const huntRadius = opts.huntRadius ?? 40
  const nearBaseDist = opts.nearBaseDist ?? 16
  const closeRadius = opts.closeRadius ?? 5
  const closeBonus = opts.closeBonus ?? 6
  const lowHpRetreat = opts.lowHpRetreat ?? 0
  const stick = opts.stick ?? 0
  const multiHunt = Math.max(0, opts.multiHunt ?? 0)
  const multiHuntBand = opts.multiHuntBand ?? 0
  const baseShooterFirst = opts.baseShooterFirst === true
  const baseLeashOn = opts.baseLeash !== false
  const pickupRadius = opts.pickupRadius ?? 8
  // `pickupRadius: 0` = 拾取全关（含顺路）；否则宽半径缺省 16。
  const pickupWide = pickupRadius <= 0 ? 0 : (opts.pickupWide ?? 16)
  const pickupDetour = opts.pickupDetour ?? 6
  const pickupFirstRadius = opts.pickupFirstRadius ?? 6
  const pickupQuietBase = opts.pickupQuietBase ?? 12
  const pickupValueBonus = Math.max(0, opts.pickupValueBonus ?? 0)
  let shoot = opts.shoot === true
  // 对齐臂参数仅在接管上下文（t0 注入人类目标集，runner 置 `takeover:true`）生效；
  // 非接管（从开局自跑）整体回落旧面板默认口径（pressure 0.2 / after 600 / stand 16 / picker 关等）。
  const alignFallback = opts.shootAlignTakeoverOnly === true && opts.takeover !== true
  const pressureMax = alignFallback ? 0.2 : (opts.shootPressureMax ?? 0)
  const shootAfterTick = alignFallback ? 600 : (opts.shootAfterTick ?? 0)
  const shootEndgameOff = alignFallback ? 0 : (opts.shootEndgameOff ?? 0)
  const shootStaleTicks = alignFallback ? 0 : (opts.shootStaleTicks ?? 0)
  const pressureBand = opts.shootPressureBand ?? 16
  const shootMode = opts.shootMode ?? 'spot'
  const shootHold = opts.shootHold === true
  const shootStand = opts.shootStand === true
  const shootHorizon = Math.max(4, opts.shootHorizon ?? 40)
  const shootExpectMin = Math.max(0, opts.shootExpectMin ?? 0.6)
  const shootHoldMin = Math.max(0, opts.shootHoldMin ?? 0.5)
  const shootHoldHorizon = Math.max(4, opts.shootHoldHorizon ?? 240)
  const shootCooldown = Math.max(0, opts.shootCooldown ?? 60)
  const shootStandMaxBase = Math.max(0, alignFallback ? 16 : (opts.shootStandMaxBase ?? 16))
  const shootQuietBase = Math.max(0, opts.shootQuietBase ?? 12)
  const shootEntryClearBase = Math.max(0, Math.floor(opts.shootEntryClearBase ?? 0))
  const shootEntryDefendHold = Math.max(0, Math.floor(opts.shootEntryDefendHold ?? 0))
  const shootEntryFreshGate = opts.shootEntryFreshGate === true
  const shootEntryEndgameOff = Math.max(0, Math.floor(opts.shootEntryEndgameOff ?? 0))
  const shootEntryMinHp = Math.max(0, alignFallback ? 0 : (opts.shootEntryMinHp ?? 0))
  const shootPostDefMinHp = Math.max(0, alignFallback ? 0 : (opts.shootPostDefMinHp ?? 0))
  const shootEntryFreshWindow = Math.max(0, Math.floor(opts.shootEntryFreshWindow ?? 600))
  const shootNearGuard = Math.max(0, Math.floor(opts.shootNearGuard ?? 0))
  /** 提前拦截门的「玩家已在基地带」行下限（剂量扫描用；缺省 `APPROACH_MIN_PLAYER_ROW`）。 */
  const approachRow = opts.approachMinRow ?? APPROACH_MIN_PLAYER_ROW
  const shootDuel = opts.shootDuel === true
  const shootDuelAligned = opts.shootDuelAligned === true
  const shootReentry = opts.shootReentry !== false
  const shootEntryNoLine = opts.shootEntryNoLine === true
  const shootEntryHorizon = Math.max(4, opts.shootEntryHorizon ?? shootHorizon)
  const shootEntryNearMax = Math.max(0, Math.floor(opts.shootEntryNearMax ?? 0))
  const shootMaxTicks = Math.max(0, Math.floor(opts.shootMaxTicks ?? 0))
  const shootExitDrainHorizon = Math.max(0, Math.floor(opts.shootExitDrainHorizon ?? 0))
  const shootExitDrainMin = opts.shootExitDrainMin ?? 0.5
  const shootExitPreBase = Math.max(0, Math.floor(alignFallback ? 0 : (opts.shootExitPreBase ?? 0)))
  const shootEntryMaxRow = Math.max(
    0,
    Math.min(24, Math.floor(alignFallback ? 24 : (opts.shootEntryMaxRow ?? 24))),
  )
  const shootEntryPick = !alignFallback && opts.shootEntryPick === true
  const shootEntryDirect = opts.shootEntryDirect === true
  const shootPickNeedLine = opts.shootPickNeedLine === true
  const shootPickMinExpect = Math.max(0, opts.shootPickMinExpect ?? 0)
  const shootPickMinScore = opts.shootPickMinScore ?? 0.2
  const shootPickStepW = alignFallback ? 1.6 : (opts.shootPickStepW ?? 1.6)
  const shootPickNorthW = opts.shootPickNorthW ?? 1.0
  const shootPickBaseW = alignFallback ? 0.8 : (opts.shootPickBaseW ?? 0.8)
  const shootPickForwardW = opts.shootPickForwardW ?? 0
  const shootPickNearW = alignFallback ? 1.2 : (opts.shootPickNearW ?? 1.2)
  const shootPickNowW = opts.shootPickNowW ?? 2.0
  const shootPickLaneW = opts.shootPickLaneW ?? 0.8
  const shootPickGateW = alignFallback ? 0.5 : (opts.shootPickGateW ?? 0.5)
  const shootPickFutureW = opts.shootPickFutureW ?? 1
  const shootPickMuzzleAllow = Math.max(0, Math.floor(opts.shootPickMuzzleAllow ?? 0))
  const shootKeepPredict = opts.shootKeepPredict === true
  const shootPickStay = opts.shootPickStay === true
  const shootIntercept = opts.shootIntercept === true
  const shootInterceptHold = opts.shootInterceptHold === true
  const shootEntryWalk = Math.max(1, Math.floor(opts.shootEntryWalk ?? 5))
  const shootHop = Math.max(0, Math.floor(opts.shootHop ?? 0))
  const shootHopTicks = Math.max(60, Math.floor(opts.shootHopTicks ?? 240))
  const shootHopMargin = Math.max(0, opts.shootHopMargin ?? 0.5)
  const shootHopMinShootTicks = Math.max(0, Math.floor(opts.shootHopMinShootTicks ?? 90))
  const shootOpening = opts.shootOpening ?? 1200
  const tanks = world.allTanks
  /** 上一份目标集里的「小挪」NAVIGATE（`stanceHop`）：正在走向/已到达备用狙击位。 */
  const prevHopGoal = opts.prev?.find((g) => g.type === GOAL_NAVIGATE && g.stanceHop === true)

  const player = world.player && world.player.alive ? world.player : null
  // **基地压力门**：用户口径「SHOOT 的前提是基地无威胁」。判据是基地受压程度，不是剩余敌人数。
  // **只拦「开新段」**：已经在位上（prev 的 SHOOT 覆盖玩家）时不看这一门——SHOOT 的结束条件
  // 已有四条（`defendThreats` / `baseThreatTank` / 炮口 / 基地安静门），压力计分带内的远车
  // （x202 g19：两辆在 dBase 22–23、无人压家，压力 0.87）不该把人类站满 100 拍的段掐断。
  if (shoot && pressureMax > 0 && basePressure(world, world.allTanks, pressureBand) > pressureMax) {
    const prevShootGate = opts.prev?.find((g) => g.type === GOAL_SHOOT)
    let holding = false
    if (shootStand && player && prevShootGate) {
      const pc0 = tankCell(player)
      const gateCell =
        (prevShootGate.targetKind ?? 1) === 1 && (prevShootGate.cell ?? -1) >= 0
          ? prevShootGate.cell!
          : pc0.col + 25 * pc0.row
      holding = coversCell(gateCell, pc0.col, pc0.row)
    }
    if (!holding) shoot = false
  }
  // DEFEND（用户口径 2026-12-13）：基地处于威胁中的片段 ⇒ **所有**威胁车按威胁分排队。
  // 集合判据与语料标签同源（`defend-threat.ts` 四条规则的并集），执行由 HUNT 承担。
  const defendList: Tank[] = defendThreats(world)
  // 底行横车 / 南下直射前驱 leash 的剂量门（用户口径 2026-12-16，目标层实现）：
  // 只在基地已受损（≤60% 上限）且玩家在基地带附近时启用。基地满血时主动出击把南下车杀在
  // 半路是赢局（x202 g14：base120 追到 row7 杀掉 1428 获胜）；受损后（g0/g36/g106/g194 都从
  // base70 起）才需要守基地带。
  const baseLeashReady =
    baseLeashOn &&
    world.baseHp > 0 &&
    world.baseHp * 100 <= world.baseMaxHp * 60 &&
    player !== null &&
    dBaseOf(player) <= 10
  let bottomPrecursor = false
  if (baseLeashReady) {
    for (let i = 0; i < tanks.length; i++) {
      if (bottomRowPrecursor(world, tanks[i]!)) {
        bottomPrecursor = true
        break
      }
    }
  }
  // 提前拦截（用户纪律 2026-12-14）：**当前没有任何 DEFEND 威胁、且玩家已在基地带**时，
  // 把「正朝基地列横移」的车提前当成威胁。依据 x202 g154：人类在 row 18–20 中就把它打死
  // （k=380 kill 13→14），而规则等它下到底行（row 23+）才认，接触时只剩 ~2 个开火槽。
  // 三道门同时成立才生效（c6 全开时整局 126）：① 无现有 DEFEND ② 玩家 row ≥ 18
  // ③ 车在基地带的同一行车道上朝基地列开。
  if (!shoot && defendList.length === 0 && player && tankCell(player).row >= approachRow) {
    const early = approachColumnTank(world)
    if (early) defendList.push(early)
  }
  defendList.sort(
    (a, b) => threatScore(world, a, player, closeBonus) - threatScore(world, b, player, closeBonus),
  )
  const defending = defendList.length > 0
  // 用户口径 2026-12-17（g36 0:15）：场上有「南下转直击」敌车（任意列，含出生闪烁期）时
  // 视为紧迫防守：不开 SHOOT 站定、不捡非高防守价值道具，转 HUNT 提前移动拦截。
  // 紧迫南下威胁：downLaneFiringThreat 且（southLanePriorityThreat 或 基地列走廊 ±5/±6）。
  // 只按任意列 downLaneFiringThreat 会把「地图最北端任意一辆朝下车」都当紧迫威胁（600 局 −17）。
  const southUrgent = (t: Tank): boolean => {
    if (!downLaneFiringThreat(world, t)) return false
    if (southLanePriorityThreat(world, t)) return true
    const cc = Math.floor((t.x + t.w / 2) / CELL)
    return cc >= BASE_POS.col - 5 && cc <= BASE_POS.col + 6
  }
  // 只在基地已受损（未满血且 ≤70）时启用：无门槛会把满血基地局的南下威胁也一律拉去拦截/禁 SHOOT，
  // 600 局 A/B 实测 433→415（−18）；与 g36 接管点（baseHp=70/120）一致。
  // `baseHp < baseMaxHp` 同时排除测试/经典模式里 1/1 的满血基底。
  let southDirectThreat = false
  if (world.baseHp <= 70 && world.baseHp < world.baseMaxHp) {
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy') continue
      if (southUrgent(t)) {
        southDirectThreat = true
        break
      }
    }
  }
  /** 底行横车/南下前驱 leash（目标层）：基地受损 + 玩家在基地带附近 + 前驱出现时，
   * 不追 dBase≥18 的远车（改为基地带守位 NAVIGATE）。 */
  const baseLeash = baseLeashReady && bottomPrecursor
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
  // 残血收口（A/B `woundedTargetW`，缺省 0 = 关）：**站位目标**转向 ≤2 发即死的车。
  // 依据：开火层加权（`huntWoundW`）实测无效（段均长 1.88→1.89、胜 196→195）——残血车
  // 通常不在当拍火线上，必须**先站过去**；命中落空证据：本窗命中里落在「窗口内没死」的车上的
  // 比例 规则 121/714 vs 人类 34/846。
  const woundedTargetW = Math.max(0, opts.woundedTargetW ?? 0)
  const woundedOk = woundedTargetW > 0 && !defending && baseThreatTank(world) === null
  let bestThreat: Tank | null = null
  let bestThreatScore = Infinity
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (dBaseOf(t) > huntRadius) continue
    const score =
      threatScore(world, t, player, closeBonus) -
      woundDiscount(t, player, woundedOk, woundedTargetW)
    if (score < bestThreatScore) {
      bestThreatScore = score
      bestThreat = t
    }
  }
  // 基地无压力时先打最近的（用户对比读数：人类不总是盯基地最近的那辆）。
  if (opts.nearestWhenSafe === true && player && !close) {
    let pressured = false
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      const tc = centerCell(t)
      const lane = laneAhead(world, t)
      if (
        dBaseOf(t) <= 8 ||
        lane === 'base' ||
        lane === 'ring' ||
        cellShootsBase(world, tc.col, tc.row)
      ) {
        pressured = true
        break
      }
    }
    if (!pressured) {
      const pc = centerCell(player)
      let near: Tank | null = null
      let nearD = Infinity
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) > huntRadius) continue
        const tc = centerCell(t)
        const d = Math.abs(tc.col - pc.col) + Math.abs(tc.row - pc.row)
        if (d < nearD) {
          nearD = d
          near = t
        }
      }
      if (near) bestThreat = near
    }
  }
  const closeSlack = opts.closeBaseSlack ?? 0
  let best: Tank | null = bestThreat
  if (close) {
    if (closeSlack <= 0) best = close
    else if (!bestThreat || dBaseOf(close) <= dBaseOf(bestThreat) + closeSlack) best = close
  }
  // 「已经架好炮」优先（用户口径：多辆同时压家时先掐能直射基地的那辆）。
  if (baseShooterFirst) {
    let shooter: Tank | null = null
    let shooterD = Infinity
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (dBaseOf(t) > huntRadius) continue
      const tc = centerCell(t)
      if (!cellShootsBase(world, tc.col, tc.row)) continue
      const d = dBaseOf(t)
      if (d < shooterD) {
        shooterD = d
        shooter = t
      }
    }
    if (shooter) best = shooter
  }
  // 目标粘滞（`stick`）：上一份目标集的主 HUNT 目标还能打就继续打，避免 ±1 分噪声换人
  // （换人 = `setGoals` 清路径；整局超时局的 DEF 注入量是胜局的 10 倍）。
  // **只在基地安全时生效**（2026-12-13）：不设门时 stick=2/4/999 整局 121/118/92 胜、
  // 拆家 53/51/68 —— 「粘住远处目标」会让基地没人管；人类的口径是「目标不变」但**基地威胁优先**。
  if (best && stick > 0 && opts.prev && !nearBase) {
    const prevHunt = opts.prev.find(
      (g) => g.type === GOAL_HUNT && g.trackId !== undefined && g.trackId !== best!.id,
    )
    const prevTank =
      prevHunt?.trackId === undefined
        ? null
        : (tanks.find((t) => t.id === prevHunt.trackId && t.alive && t.spawnTimer <= 0) ?? null)
    if (prevTank && prevTank.allegiance === 'enemy' && dBaseOf(prevTank) <= huntRadius) {
      // 与选目标同口径的加权分：否则 `woundedTargetW` 刚选出的残血车会被本块立刻拉回。
      const prevScore =
        threatScore(world, prevTank, player, closeBonus) -
        woundDiscount(prevTank, player, woundedOk, woundedTargetW)
      const bestScore =
        threatScore(world, best, player, closeBonus) -
        woundDiscount(best, player, woundedOk, woundedTargetW)
      if (prevScore <= bestScore + stick) best = prevTank
    }
  }
  // 有基地威胁 ⇒ 主目标固定为威胁分最高的那辆（不再被 close / stick 抢走）。
  if (defending) {
    best = defendList[0]!
    // `baseShooterFirst`（多车压家时先掐「当前已架好可直射基地」的那辆）此前写在 `defending`
    // 覆盖之前 ⇒ 防守段永不生效。这里在防御目标队列里再按「现在能直射基地」优先一次。
    if (baseShooterFirst) {
      for (let i = 0; i < defendList.length; i++) {
        const t = defendList[i]!
        // 只把基地 12 格内的直射位车提到队首；更远角上的「可取直射位」车（g160 的 652 dBase 24）
        // 抢队首会把守家车拉去远角，基地反被近车拆。
        if (dBaseOf(t) > 12) continue
        const tc = centerCell(t)
        if (cellShootsBase(world, tc.col, tc.row)) {
          best = t
          break
        }
      }
    }
  }
  // **南下可直射车最高 HUNT 优先级**（用户口径 2026-12-17，g19 k=900）：
  // 敌车一开始南下、且该列一路到底行无钢、底行可直射基地/环墙（`downLaneFiringThreat`）时，
  // 它就该是主 HUNT，压过没有基地威胁的其它 HUNT target（如 k=900 的 801 分更低但无威胁）。
  // 门：已有 DEFEND 威胁、或当前 best 本身就在威胁基地（lane base/ring、直射基地格、底行横向车）
  // 时不抢主目标 —— 否则会重演 g154 的 468：正在拆家的车没带 defend 标记，被远处南下车盖过。
  if (best) {
    const bestThreatensBase =
      laneAhead(world, best) === 'base' ||
      laneAhead(world, best) === 'ring' ||
      cellShootsBase(world, centerCell(best).col, centerCell(best).row) ||
      bottomRowLaneThreat(world.tileMap, best, world.frame) ||
      southLanePriorityThreat(world, best)
    let south: Tank | null = null
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (!southLanePriorityThreat(world, t)) continue
      if (
        !south ||
        threatScore(world, t, player, closeBonus) < threatScore(world, south, player, closeBonus)
      )
        south = t
    }
    // 用户口径 2026-12-17（g106 0:05 / g13 0:06）：基地残血时，若当前 DEFEND 主目标远在
    // dBase≥18（如出生位贴可射击列的远车），更逼近基地的活敌（dBase 更小，含已转向/被击中
    // 正在贴家附近的南下转直击车）应夺回主 HUNT，不能追远车放走眼前的拆家威胁。
    const lowBase = world.baseHp > 0 && world.baseHp <= 70 && world.baseHp < world.baseMaxHp
    let nearLead: Tank | null = null
    if (defending && lowBase && dBaseOf(best) >= 18) {
      let nearScore = Infinity
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) >= dBaseOf(best)) continue
        // 只夺回「真南下直击」或已压到基地近旁（dBase≤12）的威胁，避免把其它中等距离目标拉进来。
        if (!southLanePriorityThreat(world, t) && dBaseOf(t) > 12) continue
        const score = threatScore(world, t, player, closeBonus)
        if (score < nearScore) {
          nearScore = score
          nearLead = t
        }
      }
    }
    if (!bestThreatensBase && (!defending || nearLead !== null)) {
      // 原口径（g0/g19）：southLanePriorityThreat 优先；DEFEND 低血则夺回更近的目标。
      if (defending && nearLead) best = nearLead
      else if (south) best = south
      else if (!defending) {
        // 新增兜底（g36 0:15）：基地走廊 ±5/±6 的南下直击车也提前 HUNT 拦截。
        let loose: Tank | null = null
        let looseScore = Infinity
        for (let i = 0; i < tanks.length; i++) {
          const t = tanks[i]!
          if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
          if (!southUrgent(t)) continue
          const score = threatScore(world, t, player, closeBonus)
          if (score < looseScore) {
            looseScore = score
            loose = t
          }
        }
        if (loose) best = loose
      }
    }
  }
  // 基地带 leash（目标层，用户口径 2026-12-16）：前驱出现 + 基地受损 + 玩家在基地带附近时，
  // 目标离基地太远（dBase≥18）就不再追出去（g0 追 965 横跨全图 / g194 追 636、874 北上），
  // 改为 NAVIGATE 到带内守位/拦截格（同拍仍保留 PICKUP/DEFEND，不吞掉高价值道具）。
  let leashHold = -1
  if (baseLeash && player && best && bottomRowPrecursor(world, best) && dBaseOf(best) >= 18) {
    const hold = bottomRowInterceptCell(world, player, best)
    // 冰冻期敌人不动：若守位格已被玩家 2×2 足迹覆盖，执行器会立刻 completeGoal 弹空槽 ⇒
    // 每次 replan 都重发同一个已覆盖 NAVIGATE = 整段 12–24 拍 HOLD 无限循环（g165 站桩 1200 拍）。
    // 仅冰冻期跳过（平时敌人会动、下拍目标格/守位会变，改它会造成大范围时序翻转）。
    const holdCovered =
      hold !== null &&
      coversCell(hold.col + 25 * hold.row, tankCell(player).col, tankCell(player).row)
    if (hold && !(world.freezeTimer > 0 && holdCovered)) {
      leashHold = hold.col + 25 * hold.row
    }
  }
  if (!best) {
    // **清场后的 bonus window**（`pickupWindowEntered`）：场上还有道具时游戏保持 `playing`，
    // 人类会把剩下的道具捡完 —— 全部捡完立刻 `stageclear`；目标层返回 [] 只能原地等满
    // 601 拍窗口。x202 倒数 100 拍（202 局）：规则臂 HOLD 占 27.9% 的拍、61 局；同窗胜场
    // 91 vs 人类 191，慢的局几乎全是这段等待。bonus 期没有敌人，拾取不看「顺路」半径。
    if (player && world.enemiesRemaining <= 0 && world.pickupWindowEntered) {
      const pu = nearestPickup(world, player, 999)
      if (pu) return [{ type: GOAL_PICKUP, targetKind: 1, slot: 0, cell: pu.cell }]
    }
    // 开局 / 等刷新：没有活敌。人类不会站在出生点——立刻北上到基地带（见 `opening` 的读数）。
    if (opts.opening === true && player && world.frame <= (opts.openingWindow ?? 900)) {
      const cell = pickOpeningCell(world, player)
      if (cell >= 0) return [{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell }]
    }
    return []
  }
  const c = centerCell(best)
  const goals: GoalTokenLike[] = []
  // DEFEND 是**状态标记**（无目标格）：只表示基地受威胁，执行交给同集的 HUNT。
  const defend: GoalTokenLike | null = defending
    ? { type: GOAL_DEFEND, targetKind: 0, slot: 0, cell: -1 }
    : null
  let pickup: GoalTokenLike | null = null
  // `pickupRadius: 0` = 战斗期拾取全关：所有分支（近半径 / 高价值 / 顺路）都不进候选。
  // 旧实现只把 `near` / `far` 置 0，`highRadius` 在基地不安静时仍回退到 `pickupFirstRadius`，
  // 于是 `pickupValueBonus > 0` 时「关闭拾取」的 A/B 仍会返回 PICKUP。
  if (player && pickupRadius > 0) {
    // 基地安静（「高价值道具优先 / 放宽半径」的前提）：
    // 没有车进到 `pickupQuietBase` 以内，且 `baseThreatTank === null`。
    let baseSafe = baseThreatTank(world) === null
    if (baseSafe) {
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) <= pickupQuietBase) {
          baseSafe = false
          break
        }
      }
    }
    // 基地受威胁时高价值半径收回 `pickupFirstRadius`（6 格）：4–6 格内的高价值道具
    // 仍可先于 DEFEND（PICKUP priority=1），更远的不值得离开守位。
    const highRadiusNow = baseSafe ? pickupWide : pickupFirstRadius
    // 先看半径内的；没有则看「去目标路上顺手」的（宽半径 + 绕路上限）。
    // 价值优先（`pickupValueBonus`）：炸弹/EMP/冻结折算掉 `valueBonus` 格距离，
    // 「近处一颗星 vs 6 格外一个炸弹」会去拿炸弹（人类同窗炸弹拾取 37 vs 规则 20）。
    // 剂量饱和（2026-12-14）：折扣 4/8/12/16 与高价值半径 16/24 扫下来，炸弹拾取恒为 24 ——
    // 剩余缺口是**掉落供应**（掉落 = 击杀产物：人类同窗 24 个炸弹掉落 vs 规则 15），不是选择。
    let target: PickupTarget | null
    let safeValue = false
    const defendPick = (defending && world.baseHp < world.baseMaxHp) || southDirectThreat
    if (defendPick) {
      // 用户口径 2026-12-17（g36 0:04）：DEFEND（及有南下转直击敌车的紧迫防守）期只捡
      // 安全可达且 ≤12 格的高防守价值道具（freeze / bomb / fence / emp）；星/盾/坦克等
      // 中价值与非高价值一律不捡，避免离开守位去捡 star、放走压家/南下敌车。
      target = safeDefendPickup(world, player, 12, 12)
    } else {
      target =
        pickupValueBonus > 0
          ? bestPickup(world, player, {
              near: pickupRadius,
              far: pickupWide,
              dest: { col: c.col, row: c.row },
              maxDetour: pickupDetour,
              valueBonus: pickupValueBonus,
              highRadius: highRadiusNow,
              // 基地受威胁 ⇒ fence 也算高价值（用户口径 2026-12-14）。
              highTypes: baseSafe ? HIGH_VALUE_PICKUPS : HIGH_VALUE_PICKUPS_ALERT,
              // 低价值（boat/repair/mine）：基地安全时 4 格内顺路才捡；受威胁不捡。
              lowTypes: baseSafe ? LOW_VALUE_PICKUPS : NO_PICKUPS,
              lowRadius: 4,
              // 中价值（frenzy/star/tank 等）：非 DEFEND 时 10 格内、绕路 ≤3 才捡（用户口径 2026-12-14）。
              mediumTypes: baseSafe && !defending ? MEDIUM_VALUE_PICKUPS : NO_PICKUPS,
              // DEFEND 期连「近半径顺捡」也关掉（见 goal-pickup 的门控说明，g178）。
              defending,
              mediumRadius: 10,
              mediumDetour: 3,
              // 可走距离上限（A/B：12 格只拦非高价值 → PICKUP 23%→22.2%，但胜 194→193，收益不抵；保持关）。
              maxWalk: 0,
            })
          : (nearestPickup(world, player, pickupRadius) ??
            (pickupWide > pickupRadius
              ? nearestPickupOnWay(
                  world,
                  player,
                  pickupWide,
                  { col: c.col, row: c.row },
                  pickupDetour,
                )
              : null))
      // 用户口径 2026-12-17（g13 0:04，player 有 shield、基地无威胁、star 在左边却不捡）：
      // 无 DEFEND 时，距离不远（≤10 格，沿用中价值半径）且安全可达的高/中价值道具应捡尽捡，
      // 不被「去 HUNT 目标顺路」的绕路门挡住，也不被 SHOOT 站定忽略（priority=1 让 SHOOT 退出）。
      if (!defending) {
        const safe = safeValuePickup(world, player, 10, 12)
        if (safe) {
          const targetIsValue =
            target !== null &&
            (HIGH_VALUE_PICKUPS.has(target.type) || MEDIUM_VALUE_PICKUPS.has(target.type))
          if (!target || !targetIsValue) {
            target = safe
            safeValue = true
          }
        }
      }
    }
    if (target) {
      pickup = { type: GOAL_PICKUP, targetKind: 1, cell: target.cell, slot: 0 }
      // 用户口径（2026-12-13，HUNT 切换规则 4 / 5）：
      //   · freeze / bomb / fence = 极高价值：近处（≤`pickupFirstRadius`）照旧先拿；**基地撑得住**
      //     时放宽到 `pickupWide`；
      //   · 其它道具：不置 1 ⇒ 与 HUNT 并存（执行器先顺路拿，再回 HUNT）。
      if (PICKUP_FIRST_TYPES.has(target.type)) {
        if (target.d <= pickupFirstRadius || (baseSafe && target.d <= pickupWide))
          pickup.priority = 1
      }
      if (safeValue || defendPick) pickup.priority = 1
    }
  }
  // 残血不贴脸：先退到「能打到威胁的基地侧格」，下一份目标集会自然回到 HUNT。
  // 护盾期子弹打不穿盾 ⇒ 不需要残血后撤。
  if (lowHpRetreat > 0 && player && player.hp <= lowHpRetreat && !isShielded(player)) {
    const pc = centerCell(player)
    let near = Infinity
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      const tc = centerCell(t)
      const d = Math.abs(tc.col - pc.col) + Math.abs(tc.row - pc.row)
      if (d < near) near = d
    }
    if (near <= 5) {
      const cell = defendCellLos(world, player, best) ?? defendCell(world, best)
      if (cell) {
        goals.unshift({
          type: GOAL_NAVIGATE,
          targetKind: 1,
          slot: 0,
          cell: Math.min(24, cell.col) + 25 * Math.min(24, cell.row),
        })
      }
    }
  }
  if (pickup && pickup.priority === 1) goals.push(pickup)
  if (defend) goals.push(defend)
  if (pickup && pickup.priority !== 1) goals.push(pickup)
  // leash 生效：用基地带守位 NAVIGATE 取代远目标 HUNT（保留同拍 PICKUP/DEFEND 槽）。
  if (leashHold >= 0) {
    goals.push({ type: GOAL_NAVIGATE, targetKind: 1, slot: 1, cell: leashHold })
    return goals
  }
  const hunt: GoalTokenLike = {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(best.aiState?.level, !!best.bonus, c.col, c.row),
    trackId: best.id,
  }
  if (defending) hunt.defend = true
  // **防守刚结束的 SHOOT vs HUNT**（用户口径 2026-12-13）：用显式 `lastDefendFrame` 开 180 拍（±3s）窗口，
  // 不靠 `prev`（只活一次重规划）。先找附近 ≤4 格「现在就有直线」的格，再比收益（站位 vs 原地追）。
  const lastDef = opts.lastDefendFrame ?? -1
  const lastShootFrame = opts.lastShootFrame ?? -1
  let postDefBaseQuiet = true
  if (player) {
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (dBaseOf(t) <= shootQuietBase) {
        postDefBaseQuiet = false
        break
      }
    }
  }
  if (
    lastDef >= 0 &&
    world.frame - lastDef <= 180 &&
    shoot &&
    shootStand &&
    player &&
    !defending &&
    !(shootPostDefMinHp > 0 && player.hp < shootPostDefMinHp) &&
    baseThreatTank(world) === null &&
    !southDirectThreat &&
    postDefBaseQuiet &&
    shootTickAt(world, player, best) >= 0
  ) {
    const spot = nearbyShootCell(world, player, best, 4)
    if (spot) {
      const here0 = tankCell(player)
      const expectSpot = expectAtCell(world, player, tanks, spot.col, spot.row, shootHorizon)
      const expectHere = expectAtCell(world, player, tanks, here0.col, here0.row, shootHorizon)
      if (expectSpot >= expectHere) {
        goals.push({ type: GOAL_SHOOT, targetKind: 1, slot: 0, cell: spot.col + 25 * spot.row })
        return goals
      }
    }
  }
  // SHOOT = 狙击位置（用户口径 2026-12-13）：状态只写在目标 token 的 `untilFrame` 上，由调用方回传。
  //   · SHOOT 的 `cell` = 正在据守的位；换位判据不是「发呆多少拍」，而是 `expectAtCell`
  //     （未来 `shootHorizon` 拍会有多少敌车进这条行/列）。
  let spotCell = -1
  let spotMuzzled = false
  let cooldownUntil = 0
  if (shootStand && shoot && player) {
    const tc0 = tankCell(player)
    // `prev` 里的 SHOOT 可以是**实体目标**（接管时原样注入人类目标集、或旧 enemy 口径）：
    // 只要它还在，就说明「此刻正在据守」，位 = 玩家脚下这一格（SHOOT 是位置，不是敌人）。
    const prevShoot = opts.prev?.find((g) => g.type === GOAL_SHOOT)
    if (prevHopGoal && (prevHopGoal.cell ?? -1) >= 0 && !prevShoot) {
      spotCell = prevHopGoal.cell!
    } else if (prevShoot) {
      spotCell =
        (prevShoot.targetKind ?? 1) === 1 && (prevShoot.cell ?? -1) >= 0
          ? prevShoot.cell!
          : tc0.col + 25 * tc0.row
    }
    // 对枪优势检查**每拍都做**（进入时也要查：进入时不查 = 对着敌车炮口站定，实测阵亡翻倍）。
    // 用户口径（2026-12-13）：「被敌人火线覆盖、**无对枪优势**」才撤。人类 SHOOT 拍 88.3% 不在
    // 任何敌车炮口射线上（只有 11.7% 在）——放行「1 个炮口互射」实测整局面板掉胜率（60 局：
    // 36 → 29），站定挨打的代价 > 多打一枪，所以仍按「有任何炮口压着就撤」。
    if (shootDuel) {
      spotMuzzled = isShielded(player)
        ? false
        : uncoveredMuzzles(world, player, tanks, shootDuelAligned) > 0
    } else {
      spotMuzzled = false
      // 护盾期子弹打不穿盾 ⇒ 不需要因炮口覆盖撤出 SHOOT（用户口径 2026-12-17：不需要 dodge）。
      if (!isShielded(player)) {
        for (let i = 0; i < tanks.length; i++) {
          const t = tanks[i]!
          if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
          if (enemyLaneCovers(world, t, centerCell(player))) {
            spotMuzzled = true
            break
          }
        }
      }
    }
    // 变化 ①/② 或「离开了位」⇒ 这一段结束：记冷却（冷却只写在 HUNT 的 `untilFrame` 上）。
    if (prevShoot && (spotMuzzled || !coversCell(spotCell, tc0.col, tc0.row))) {
      cooldownUntil = world.frame + shootCooldown
    }
    // 转场会被 `prevNav` 覆盖；冷却由 HUNT token 跨决策携带。
    for (let i = 0; opts.prev && i < opts.prev.length; i++) {
      const g = opts.prev[i]!
      if (g.type === GOAL_HUNT && (g.untilFrame ?? 0) > cooldownUntil) {
        cooldownUntil = g.untilFrame ?? 0
      }
    }
    if (cooldownUntil > world.frame) hunt.untilFrame = cooldownUntil
  }
  // 多目标 HUNT（用户 2026-12-12：「多辆敌车同时压家」的目标排序）：主目标死后执行器直接弹到
  // 下一辆，不用等 12 拍的下一份目标集。候选按威胁分（离基地近 / 裸奔 / 能直射 / 贴身）排，
  // 只在 `multiHuntBand` 门内（0 = 不限）追加。
  const extraHunts: GoalTokenLike[] = []
  if (defending) {
    // 所有威胁都排队（执行器 4 槽上限）：主目标 + 最多 3 个副目标，顺序 = 威胁分。
    const cap = Math.min(3, defendList.length - 1)
    for (let i = 0; i < cap; i++) {
      const t = defendList[i + 1]!
      const tc = centerCell(t)
      const tok: GoalTokenLike = {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 2 + i,
        cell: Math.min(24, tc.col) + 25 * Math.min(24, tc.row),
        matchKey: matchKeyOf(t.aiState?.level, !!t.bonus, tc.col, tc.row),
        trackId: t.id,
        defend: true,
      }
      extraHunts.push(tok)
    }
  } else if (multiHunt > 0) {
    let inBand = 0
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (multiHuntBand > 0 && dBaseOf(t) <= multiHuntBand) inBand += 1
    }
    if (multiHuntBand <= 0 || inBand >= 2) {
      // 手工取前 multiHunt 个最小分（不 sort 整个数组）。
      const picked: Tank[] = []
      for (let n = 0; n < multiHunt; n++) {
        let pick: Tank | null = null
        let pickScore = Infinity
        for (let i = 0; i < tanks.length; i++) {
          const t = tanks[i]!
          if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
          if (t === best) continue
          if (dBaseOf(t) > huntRadius) continue
          // 带门同时是**过滤**门：只把真正压向基地的车放进追加槽。
          if (multiHuntBand > 0 && dBaseOf(t) > multiHuntBand) continue
          let dup = false
          for (let k = 0; k < picked.length; k++) if (picked[k] === t) dup = true
          if (dup) continue
          const s = threatScore(world, t, player, closeBonus)
          if (s < pickScore) {
            pickScore = s
            pick = t
          }
        }
        if (!pick) break
        picked.push(pick)
      }
      for (let i = 0; i < picked.length; i++) {
        const t = picked[i]!
        const tc = centerCell(t)
        extraHunts.push({
          type: GOAL_HUNT,
          targetKind: 2,
          slot: 2 + i,
          cell: Math.min(24, tc.col) + 25 * Math.min(24, tc.row),
          matchKey: matchKeyOf(t.aiState?.level, !!t.bonus, tc.col, tc.row),
          trackId: t.id,
        })
      }
    }
  }
  // SHOOT 站定（用户口径 2026-12-12）：**无距离限制**，目标随时切换——
  // 「开火冷却就绪后第一个进入火线的敌人」；多个敌人在不同方向**近乎同时**进入火线时，
  // 按价值选：最可能威胁基地 > 能掉落道具 > 残血 > 其它。
  // 只在非 defend 场景站定（站定会放弃追击；基地有车能拆家必须继续 HUNT）。
  let shootBaseOk = true
  if (player && (opts.shootPlayerMaxBase ?? 0) > 0) {
    const pc0 = centerCell(player)
    shootBaseOk = Math.abs(pc0.col - 12) + Math.abs(pc0.row - 24) <= (opts.shootPlayerMaxBase ?? 0)
  }
  if (
    shoot &&
    player &&
    !defend &&
    shootBaseOk &&
    world.frame >= shootAfterTick &&
    world.enemiesRemaining > shootEndgameOff &&
    ((opts.shootEntryMaxRemaining ?? 0) <= 0 ||
      world.enemiesRemaining <= (opts.shootEntryMaxRemaining ?? 0)) &&
    ((opts.shootEntryMinKills ?? 0) <= 0 ||
      world.enemiesTotal - world.enemiesRemaining >= (opts.shootEntryMinKills ?? 0)) &&
    baseThreatTank(world) === null &&
    !southDirectThreat
  ) {
    if (shootStand) {
      // SHOOT = 狙击位置（用户口径 2026-12-13，见 `docs/rule-ai.md §SHOOT 定位`）。
      // 目标 = 一个**格**（基地带内、长射界、对枪安全、真能打中一枪），站住不动由执行器 SHOOT
      // 分支扫四向开火；**没有特定打击目标**，谁进火线打谁，**命中/击杀都不结束它**。
      // 结束只有四种变化：① 基地威胁（外层 `!defend && baseThreatTank===null` 门）
      // ② 被炮口覆盖 ③ 高价值道具 ④ 长时间没有开火机会（承诺期不续约 ⇒ 换位）。
      // ③：高价值道具（freeze/bomb/fence）在安全前提下可达 ⇒ 这一段先让 PICKUP 走。
      let pickupSafe = false
      if (pickup && pickup.priority === 1 && pickup.cell !== undefined) {
        const pcol = pickup.cell % 25
        const prow = (pickup.cell / 25) | 0
        pickupSafe = true
        for (let i = 0; i < tanks.length; i++) {
          const t = tanks[i]!
          if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
          if (enemyLaneCovers(world, t, { col: pcol, row: prow })) {
            pickupSafe = false
            break
          }
        }
      }
      // **退出一段 SHOOT 的任何路径都进冷却**：此前 `cooldownUntil` 只在「被炮口压着 / 离开位」时写，
      // 预期低 / 时间门 stale / 基地安静等退出不写 ⇒ 下一拍 `prev` 里没有冷却，reentry 立刻重开同一段。
      // 整局实测：g61 退出后 30–60 拍又钉回同一格，退化成功率被这个抖动吃掉。
      const exitShoot = (): void => {
        if (opts.prev?.some((g) => g.type === GOAL_SHOOT) && shootCooldown > 0) {
          const until = world.frame + shootCooldown
          if ((hunt.untilFrame ?? 0) < until) hunt.untilFrame = until
        }
      }
      const nearBlock = shootNearGuard > 0 && nearestEnemyDist(world, player) <= shootNearGuard
      if (nearBlock || spotMuzzled || pickupSafe) {
        // 贴身敌车 / 被敌人火线覆盖（无对枪优势）/ 高价值道具 ⇒ 撤出狙击位
        exitShoot()
        goals.push(hunt)
        for (const g of extraHunts) goals.push(g)
        return goals
      }
      // SHOOT = 狙击位（用户口径 2026-12-13）：站住，由执行器 SHOOT 分支扫四向开火。
      //   · 继续据守的条件 = **这一格未来还有敌车会走进火线**（`expectAtCell`），不是「站了多少拍」；
      //     掉到 `shootHoldMin` 以下立刻转场（变化 ④）。
      //   · **基地安静**门：有任何敌车进到基地 `shootQuietBase` 格内 ⇒ 不站定（去 HUNT/DEFEND）。
      //     整局面板实测：没有这条门时 SHOOT 占 25%、基地被拆 99（无 shoot 46）——站定会放敌人过去。
      let baseQuiet = true
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) > shootQuietBase) continue
        const db = dBaseOf(t)
        const ec = centerCell(t)
        // 只把「真的在/即将打基地（或已贴到家）」的车当威胁；单纯路过基地 12 格内的车
        // （g115：764 沿 row13 向左横穿，dBase=12）不该把 SHOOT 段掐掉（人类同拍仍站定射击）。
        if (
          db <= 6 ||
          laneAhead(world, t) === 'base' ||
          laneAhead(world, t) === 'ring' ||
          cellShootsBase(world, ec.col, ec.row) ||
          downLaneFiringThreat(world, t) ||
          approachingBaseColumn(world.tileMap, t) ||
          bottomRowLaneThreat(world.tileMap, t, world.frame)
        ) {
          baseQuiet = false
          break
        }
      }
      // 基地受压（敌车进入基地 `shootQuietBase` 格内）⇒ 立即退出 SHOOT 段并交回 DEFEND/HUNT；
      // 外层的 `!defend` / `baseThreatTank` 门同样在 DEFEND 段一出现就拦住 SHOOT，不设豁免。
      if (!baseQuiet) {
        exitShoot()
        goals.push(hunt)
        for (const g of extraHunts) goals.push(g)
        return goals
      }
      const tc = tankCell(player)
      const pcIdx = tc.col + 25 * tc.row
      const covered = spotCell >= 0 && coversCell(spotCell, tc.col, tc.row)
      let staleExit = false
      // **两档判据**（用户口径「低于一定值就转场」；阈值由人类录像标定）：
      //   · 据守中（covered）= 这个位**接下来 4 秒**还有没有车会进火线（`shootHoldHorizon` / `shootHoldMin`）；
      //   · 新开一段 = 短窗口 `shootHorizon` 内真的够热闹（`shootExpectMin`）+ 现在就能打到一辆 + 在基地带内。
      // 只用一个窗口会让「短暂的 2 秒低谷」被误判成转场（接管首段 p50 36 vs 人类 300）。
      const prevShootTok = opts.prev?.find((g) => g.type === GOAL_SHOOT)
      // 当前火线上有可命中敌车：交火中不因 max/stale 计时误伤本段（用户口径 2026-12-15）。
      const hasLine = anyInLine(world, player, tanks)
      const holdCol = spotCell >= 0 ? spotCell % 25 : tc.col
      const holdRow = spotCell >= 0 ? (spotCell / 25) | 0 : tc.row
      // `shootKeepPredict`（A/B）：预测火线达标也算「有仗打」（与选位器硬门同口径），
      // 否则选位器选出的未来格在「当前无解」的等待拍会被 stale/60 拍上限立刻切掉。
      const predOk =
        shootKeepPredict &&
        predictCoverageAt(world, player, tanks, holdCol, holdRow, 0).maxHitW >= shootPickGateW
      const onLine = hasLine || predOk
      // 非防御主动出场①：基地前置预警（dBase≤N + 有进攻几何）⇒ 提前交回 HUNT，不等 defendThreats。
      if (shootExitPreBase > 0) {
        let preThreat = false
        for (let i = 0; i < tanks.length; i++) {
          const t = tanks[i]!
          if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
          if (dBaseOf(t) > shootExitPreBase) continue
          const ec = centerCell(t)
          const lane = laneAhead(world, t)
          if (
            downLaneFiringThreat(world, t) ||
            lane === 'base' ||
            lane === 'ring' ||
            cellShootsBase(world, ec.col, ec.row) ||
            approachingBaseColumn(world.tileMap, t) ||
            bottomRowLaneThreat(world.tileMap, t, world.frame)
          ) {
            preThreat = true
            break
          }
        }
        if (preThreat) {
          exitShoot()
          goals.push(hunt)
          for (const g of extraHunts) goals.push(g)
          return goals
        }
      }
      // 非防御主动出场②：短窗预期枯竭且当前无火线 ⇒ 主动退 SHOOT 去 HUNT（不等 expect240 枯竭）。
      if (
        shootExitDrainHorizon > 0 &&
        !onLine &&
        expectAtCell(world, player, tanks, holdCol, holdRow, shootExitDrainHorizon) <
          shootExitDrainMin
      ) {
        exitShoot()
        goals.push(hunt)
        for (const g of extraHunts) goals.push(g)
        return goals
      }
      const capHit =
        !onLine &&
        shootMaxTicks > 0 &&
        prevShootTok !== undefined &&
        (prevShootTok.untilFrame ?? Infinity) <= world.frame
      const recentDefend =
        shootEntryDefendHold > 0 && lastDef >= 0 && world.frame - lastDef <= shootEntryDefendHold
      // 首次开段状态画像（x202 长 SHOOT 14 段起手：base120 / 满血 / c16=0）：只在「无近期 SHOOT」时要求，
      // 再入段（距上次 SHOOT ≤ window）直接放行，避免拦掉长窗口中段被防守打断后的二次开段。
      const freshEntry =
        shootEntryFreshGate &&
        !(lastShootFrame >= 0 && world.frame - lastShootFrame <= shootEntryFreshWindow)
      const endgameEntryBlocked =
        shootEntryEndgameOff > 0 && world.enemiesRemaining <= shootEntryEndgameOff
      const lowHpEntryBlocked =
        shootEntryMinHp > 0 && player !== null && player.hp < shootEntryMinHp
      let freshBlocked = false
      if (freshEntry && player) {
        if (world.baseHp < 120) freshBlocked = true
        else if (shootEntryClearBase > 0) {
          for (let i = 0; i < tanks.length; i++) {
            const t = tanks[i]!
            if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
            if (dBaseOf(t) <= shootEntryClearBase) {
              freshBlocked = true
              break
            }
          }
        }
      }
      if (covered) {
        const interceptHold = shootIntercept && shootInterceptHold
        const expectOk = interceptHold
          ? interceptHitsAt(world, player, tanks, spotCell) > 0
          : expectAtCell(world, player, tanks, holdCol, holdRow, shootHoldHorizon) >= shootHoldMin
        // 选位器发来 stanceHop 且已到位（prev 是 NAVIGATE 不是 SHOOT）也算「据守中」，
        // 否则「picker 选未来格 → 到位后 hasLine=false → keepWhy 失效 → 退 HUNT → 下拍再
        // NAVIGATE」会永远进不了 SHOOT（x202 last1000 g61/g121：HUNT:12/NAVIGATE:12 无限交替）。
        const fromStanceHop =
          prevShootTok !== undefined || (prevHopGoal !== undefined && prevHopGoal.cell === spotCell)
        const keepWhy = onLine || (fromStanceHop && expectOk)
        const keep =
          !capHit && (prevShootTok !== undefined || cooldownUntil <= world.frame) && keepWhy
        if (keep) {
          // 「长时间没有开火机会 ⇒ 换位」：只有预期不够才算结束是不够的，还要看这一段**有没有
          // 真的开出枪**（`shootStaleTicks`，缺省 0 = 关；见 `AutoGoalOptions`）。
          const stale = shootStaleTicks
          const lastShot =
            opts.shootStaleByHit === true ? (opts.lastHitFrame ?? -1) : (opts.lastShotFrame ?? -1)
          // 时间门缺省全局启用（999）；人类长 SHOOT 拍 gap>180 仅 0.9%（见选项注释）。
          const staleActive = world.enemiesRemaining <= (opts.shootStaleMaxEnemies ?? 999)
          const fired =
            onLine || !staleActive || stale <= 0 || lastShot < 0 || world.frame - lastShot <= stale
          if (fired) {
            goals.push({
              type: GOAL_SHOOT,
              targetKind: 1,
              slot: 0,
              cell: spotCell,
              untilFrame:
                prevShootTok?.untilFrame ??
                world.frame + (shootMaxTicks > 0 ? shootMaxTicks : shootHorizon),
            })
            return goals
          }
          staleExit = true
        }
      } else if (
        !recentDefend &&
        !freshBlocked &&
        !endgameEntryBlocked &&
        !lowHpEntryBlocked &&
        shootIntercept &&
        cooldownUntil <= world.frame
      ) {
        const spot = pickInterceptSpot(world, player, tanks, shootEntryWalk, shootStandMaxBase, 16)
        if (spot && coversCell(spot.cell, tc.col, tc.row)) {
          goals.push({
            type: GOAL_SHOOT,
            targetKind: 1,
            slot: 0,
            cell: spot.cell,
            untilFrame: world.frame + (shootMaxTicks > 0 ? shootMaxTicks : shootHorizon),
          })
          return goals
        }
        if (spot) {
          goals.push({
            type: GOAL_NAVIGATE,
            targetKind: 1,
            slot: 0,
            cell: spot.cell,
            stanceHop: true,
          })
          return goals
        }
      } else if (
        !recentDefend &&
        !freshBlocked &&
        !endgameEntryBlocked &&
        !lowHpEntryBlocked &&
        shootEntryPick &&
        (!shootPickNeedLine || anyInLine(world, player, tanks)) &&
        tc.row <= shootEntryMaxRow &&
        cooldownUntil <= world.frame
      ) {
        // 几何选位器：按出生点/敌分布重心/火线覆盖/安全性与步数挑最佳据守格。
        let baseBusyEntry = false
        const entryClearBase = Math.max(shootQuietBase, shootEntryClearBase)
        if (entryClearBase > 0) {
          for (let i = 0; i < tanks.length; i++) {
            const e = tanks[i]!
            if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
            if (dBaseOf(e) <= entryClearBase) {
              baseBusyEntry = true
              break
            }
          }
        }
        const spot0 = baseBusyEntry
          ? -1
          : pickStanceCell(
              world,
              player,
              tanks,
              shootEntryWalk,
              shootStandMaxBase,
              shootHoldHorizon,
              shootPickMinScore,
              shootPickStepW,
              shootPickNorthW,
              shootPickBaseW,
              shootPickForwardW,
              shootPickNearW,
              shootPickStay,
              shootPickNowW,
              shootPickLaneW,
              shootPickGateW,
              shootPickFutureW,
              shootPickMuzzleAllow,
            )
        const spot =
          spot0 >= 0 &&
          shootPickMinExpect > 0 &&
          expectAtCell(world, player, tanks, spot0 % 25, (spot0 / 25) | 0, shootHorizon) <
            shootPickMinExpect
            ? -1
            : spot0
        if (spot >= 0) {
          // 选中的就是脚下格 ⇒ 可直接开段（可选）；否则先走到位，由下一次 replan 的 covered 分支
          // 确认站定格后再开 SHOOT（对齐人类先站位后切入的切换节奏，避免接管后 1 拍早切）。
          if (shootEntryDirect && coversCell(spot, tc.col, tc.row)) {
            goals.push({
              type: GOAL_SHOOT,
              targetKind: 1,
              slot: 0,
              cell: spot,
              untilFrame: world.frame + (shootMaxTicks > 0 ? shootMaxTicks : shootHorizon),
            })
            return goals
          }
          goals.push({
            type: GOAL_NAVIGATE,
            targetKind: 1,
            slot: 0,
            cell: spot,
            stanceHop: true,
          })
          return goals
        }
      } else if (
        !recentDefend &&
        !freshBlocked &&
        !endgameEntryBlocked &&
        !lowHpEntryBlocked &&
        shootReentry &&
        cooldownUntil <= world.frame
      ) {
        const expectHere = expectAtCell(world, player, tanks, tc.col, tc.row, shootEntryHorizon)
        // 开新的一段 SHOOT 额外要求「现在就能打到一辆」+ 在基地带内：只在预期上站住（还没人进火线）
        // 实测会被游荡敌车绕过去拆家（185 局：基地被拆 99 vs 48）。
        if (
          expectHere >= shootExpectMin &&
          (shootEntryNoLine || anyInLine(world, player, tanks)) &&
          (opts.shootEntryNorthClear !== true || northLaneClear(world, tc.col, tc.row)) &&
          (shootEntryNearMax <= 0 || nearestEnemyDist(world, player) <= shootEntryNearMax) &&
          dBaseOf(player) <= shootStandMaxBase
        ) {
          goals.push({
            type: GOAL_SHOOT,
            targetKind: 1,
            slot: 0,
            cell: pcIdx,
            untilFrame: world.frame + (shootMaxTicks > 0 ? shootMaxTicks : shootHorizon),
          })
          return goals
        }
      }
      // ④' **段尾小挪**（人类那一档）：按「收益率」比较原地站 T 拍 vs 走 t1 拍再打 T−t1 拍。
      //     人类实测：段尾 99.5% 会换格、位移 p50 3 格 / p90 9 / p95 13、**走动期间射速 1.84/百拍
      //     ≈ 站定 1.88**（边走边打）。所以小挪发的是 **SHOOT(新位)** 而不是 NAVIGATE：
      //     `shootTravel` 让执行器走过去，`turnFire` 保证路上照样开火。
      //     还在路上（prev SHOOT 的位 ≠ 我脚下）⇒ 原样续发，不每 12 拍重挑。
      if (shootHop > 0 && spotCell >= 0) {
        if (prevHopGoal && !covered) {
          goals.push({
            type: GOAL_NAVIGATE,
            targetKind: 1,
            slot: 0,
            cell: spotCell,
            stanceHop: true,
          })
          return goals
        }
        const stayYield = expectAtCell(
          world,
          player,
          tanks,
          spotCell % 25,
          (spotCell / 25) | 0,
          shootHopTicks,
        )
        const hop = pickHopCellEV(
          world,
          player,
          tanks,
          spotCell,
          shootHop,
          shootStandMaxBase,
          shootHopTicks,
          stayYield,
          shootHopMargin,
          shootHopMinShootTicks,
        )
        if (hop >= 0 && hop !== spotCell) {
          goals.push({ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: hop, stanceHop: true })
          return goals
        }
      }
      // 预期不够 ⇒ **转场交给 HUNT**：它朝「最逼近基地的那辆」走，天然就是往敌人聚集处去；
      // 到了新位置只要有人进火线（`anyInLine`）就自动开新的一段 SHOOT。
      // （不要在这里自己挑「远处狙击位」：整局面板实测站到自选位 = 击杀 p50 掉到 10、基地被拆翻倍。）
      if (staleExit || capHit) exitShoot()
      goals.push(hunt)
      for (const g of extraHunts) goals.push(g)
      return goals
    }
    if (shootMode === 'enemy') {
      // SHOOT 粘滞：上一份目标集里的 SHOOT 目标还能打、还对枪有优势 ⇒ 继续打它，
      // 不因「站定条件」每拍重算而反复进出集合（每次进出都会 `setGoals` 清路径：
      // 整局面板 shoot 臂注入 15k→23k，胜率 125→106）。
      const prevShoot = opts.prev?.find((g) => g.type === GOAL_SHOOT && g.trackId !== undefined)
      if (prevShoot) {
        const t = tanks.find(
          (x) => x.id === prevShoot.trackId && x.alive && (x.spawnTimer ?? 0) <= 0,
        )
        if (
          t &&
          t.allegiance === 'enemy' &&
          shootTickAt(world, player, t) >= 0 &&
          duelAdvantage(world, player, t, tanks) &&
          (opts.shootOnlyPrimary !== true || t.id === best.id)
        ) {
          const sc = centerCell(t)
          goals.push({
            type: GOAL_SHOOT,
            targetKind: 2,
            slot: 1,
            cell: Math.min(24, sc.col) + 25 * Math.min(24, sc.row),
            matchKey: matchKeyOf(t.aiState?.level, !!t.bonus, sc.col, sc.row),
            trackId: t.id,
          })
          if (opts.shootWithHunt === true) {
            goals.push({
              type: GOAL_HUNT,
              targetKind: 2,
              slot: 2,
              cell: Math.min(24, sc.col) + 25 * Math.min(24, sc.row),
              matchKey: matchKeyOf(t.aiState?.level, !!t.bonus, sc.col, sc.row),
              trackId: t.id,
            })
          }
          return goals
        }
      }
      // A/B 臂（v11）：目标 = 火线上第一个进入的敌人。
      const pick0 = pickShootTarget(world, player, tanks)
      const maxD = opts.shootMaxDist ?? 0
      let pick = pick0
      if (pick && maxD > 0) {
        const pc0 = centerCell(player)
        const tc0 = centerCell(pick)
        if (Math.abs(tc0.col - pc0.col) + Math.abs(tc0.row - pc0.row) > maxD) pick = null
      }
      if (pick && opts.shootStillOnly === true) {
        if (Math.abs(player.vx) + Math.abs(player.vy) > 0.05) pick = null
      }
      if (pick && opts.shootOnlyPrimary === true && pick.id !== best.id) pick = null
      const maxHit = opts.shootMaxHitTicks ?? 0
      if (pick && maxHit > 0) {
        const hit = shootTickAt(world, player, pick)
        if (hit < 0 || hit > maxHit) pick = null
      }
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
        // 副槽 HUNT（`shootWithHunt`）：SHOOT 击杀后弹槽，由它接着追下一辆（不必等下一次注入）。
        if (opts.shootWithHunt === true) {
          goals.push({
            type: GOAL_HUNT,
            targetKind: 2,
            slot: 2,
            cell: Math.min(24, sc.col) + 25 * Math.min(24, sc.row),
            matchKey: matchKeyOf(pick.aiState?.level, !!pick.bonus, sc.col, sc.row),
            trackId: pick.id,
          })
        }
        return goals
      }
      // 火线上有车、但对枪无优势（power / 被反压 / 多炮口）⇒ 切 HUNT（用户口径）；
      // 缺省（`shootHold` 关）没目标也退回 HUNT —— 终局里「不追」就是放基地被打（实测 −31 清场）。
      if (!shootHold || anyInLine(world, player, tanks)) {
        goals.push(hunt)
        for (const g of extraHunts) goals.push(g)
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
    for (const g of extraHunts) goals.push(g)
    return goals
  }
  goals.push(hunt)
  for (const g of extraHunts) goals.push(g)
  return goals
}

export { baseThreatTank, mergeBaseThreat, type BaseThreatOptions } from './goal-base-alert'
