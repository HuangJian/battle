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
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import { cellShootsBase } from './base-threat'
import {
  APPROACH_MIN_PLAYER_ROW,
  approachColumnTank,
  defendThreats,
  downLaneFiringThreat,
} from './defend-threat'
import { baseThreatTank } from './goal-base-alert'
import { defendCell, defendCellLos, nearbyShootCell } from './goal-defend'
import { dBaseOf } from './goal-geom'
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
  shootTickAt,
  uncoveredMuzzles,
} from './goal-shoot'
import { threatScore } from './goal-threat-score'
import { centerCell, tankCell } from './grid'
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

/**
 * 25×25 顶点格是否落在玩家 2×2 足迹（左上角 `col,row`）里——与执行器的到达判据同口径。
 */
function coversCell(cell: number, col: number, row: number): boolean {
  if (cell < 0) return false
  const c = cell % 25
  const r = (cell / 25) | 0
  return c >= col && c <= col + 1 && r >= row && r <= row + 1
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
  /** SHOOT 的起始拍（API 缺省 0；**面板/评估缺省 600**）：`world.frame` 小于它时不给 SHOOT。 */
  shootAfterTick?: number
  /**
   * **残局关 SHOOT**（敌人剩余 ≤ 该值时不再自选新 SHOOT 段；缺省 0 = 关）。
   *
   * 依据（x202 · 199 局 · 最后一段 SHOOT 接管到终局）：残局里自选新站定段把胜率从
   * 183/199 压到 178/199，基地被拆 15→19；段数不是问题，**站定时长**是——敌人压家时
   * 站着不动等于把基地让出去。接管那一段仍然照打，只是之后不再重开。
   */
  shootEndgameOff?: number
  /**
   * **基地压力门**（API 缺省 0 = 关；**面板/评估缺省 0.2**）：`basePressure` 超过该值就不开新 SHOOT 段。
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
  /** 一段狙击结束后的冷却（拍，缺省 60）：冷却期内不再进入 SHOOT（换位/闪避后先 HUNT 一段）。 */
  shootCooldown?: number
  /**
   * 狙击位的基地距离上限（格，缺省 **16**）：只在基地带内据守。
   * 人类 SHOOT 的 `dBase` 分布：≤14 占 53.8%、≤16 占 66.4%、≤20 占 81.2%。
   * 整局面板 A/B（60 局，长据守策略）：上限 20 = 25 胜 / 基地被拆 21；**16 = 36 胜 / 17**
   * （无 SHOOT 站定基线 34）。远于 16 格的狙击位回防太慢，站得再久也不划算。
   */
  shootStandMaxBase?: number
  /**
   * **基地安静门**（格，缺省 **12**）：有任何敌车进到基地 `dBase ≤` 该值以内 ⇒ 这一段不站定，交给
   * HUNT/DEFEND。没有这条门时整局面板 SHOOT 占 25%、基地被拆 99（`--no-shoot` 46）——站定会放敌人过去。
   */
  shootQuietBase?: number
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
   * **据守时不查基地安静门**（缺省关，A/B）：已经站在位上时，敌车进到基地 12 格内不再强制
   * 撤位——外层 `baseThreatTank` 门（能直射基地 / 裸奔弹道 / dBase ≤ 6）仍然生效。
   * 依据：人类 SHOOT 拍只 7.9% 有敌车进 12 格内，但接管早退里 NOQUIET 系占 65/183。
   */
  shootQuietHold?: boolean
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
   * **开段选位器**（用户口径 2026-12-13）：开段时不是「站在脚下这一格」，而是在 `shootEntryWalk` 格内
   * 按人类特征挑一个**预占来路**的位（`pickStanceCell`：基地带 + 不被炮口压 + 有可用车道 +
   * `expect` 最高）。挑不到就回 HUNT。
   */
  shootEntryPick?: boolean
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
  /** 玩家上一次**真的打出子弹**的拍（`world.fireDone` 增长时更新；缺省 `-1` = 未跟踪）。 */
  lastShotFrame?: number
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
  if (!hasShoot) return goals
  const kept: GoalTokenLike[] = []
  for (let i = 0; i < goals.length; i++) {
    const g = goals[i]!
    if (g.type !== GOAL_HUNT) kept.push(g)
  }
  return kept.length > 0 ? kept : goals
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
  const pickupRadius = opts.pickupRadius ?? 8
  // `pickupRadius: 0` = 拾取全关（含顺路）；否则宽半径缺省 16。
  const pickupWide = pickupRadius <= 0 ? 0 : (opts.pickupWide ?? 16)
  const pickupDetour = opts.pickupDetour ?? 6
  const pickupFirstRadius = opts.pickupFirstRadius ?? 6
  const pickupQuietBase = opts.pickupQuietBase ?? 12
  const pickupValueBonus = Math.max(0, opts.pickupValueBonus ?? 0)
  let shoot = opts.shoot === true
  const pressureMax = opts.shootPressureMax ?? 0
  const pressureBand = opts.shootPressureBand ?? 16
  const shootMode = opts.shootMode ?? 'spot'
  const shootHold = opts.shootHold === true
  const shootStand = opts.shootStand === true
  const shootHorizon = Math.max(4, opts.shootHorizon ?? 40)
  const shootExpectMin = Math.max(0, opts.shootExpectMin ?? 0.6)
  const shootHoldMin = Math.max(0, opts.shootHoldMin ?? 0.5)
  const shootHoldHorizon = Math.max(4, opts.shootHoldHorizon ?? 240)
  const shootCooldown = Math.max(0, opts.shootCooldown ?? 60)
  const shootStandMaxBase = Math.max(0, opts.shootStandMaxBase ?? 16)
  const shootQuietBase = Math.max(0, opts.shootQuietBase ?? 12)
  /** 提前拦截门的「玩家已在基地带」行下限（剂量扫描用；缺省 `APPROACH_MIN_PLAYER_ROW`）。 */
  const approachRow = opts.approachMinRow ?? APPROACH_MIN_PLAYER_ROW
  const shootDuel = opts.shootDuel === true
  const shootDuelAligned = opts.shootDuelAligned === true
  const shootQuietHold = opts.shootQuietHold === true
  const shootReentry = opts.shootReentry !== false
  const shootEntryNoLine = opts.shootEntryNoLine === true
  const shootEntryPick = opts.shootEntryPick === true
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
  if (defending) best = defendList[0]!
  // **南下可直射车最高 HUNT 优先级**（用户口径，独立臂 RULE_HUNT_SOUTH_PRI=1）：
  // g154 真凶 926 从 col0 南下、到底行朝右打基地；c5 只在它压到底行才认出，太晚。
  // 提前让 downLaneFiringThreat=true 的车拿最高 HUNT 优先级；hunt+defend 叠加的车仍可盖过。
  if (process.env.RULE_HUNT_SOUTH_PRI === '1') {
    let south: typeof best = null
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
      if (!downLaneFiringThreat(world, t)) continue
      if (
        !south ||
        threatScore(world, t, player, closeBonus) < threatScore(world, south, player, closeBonus)
      )
        south = t
    }
    if (south && (!defending || defendList[0]!.id === south.id)) best = south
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
    // 先看半径内的；没有则看「去目标路上顺手」的（宽半径 + 绕路上限）。
    // 价值优先（`pickupValueBonus`）：炸弹/EMP/冻结折算掉 `valueBonus` 格距离，
    // 「近处一颗星 vs 6 格外一个炸弹」会去拿炸弹（人类同窗炸弹拾取 37 vs 规则 20）。
    // 剂量饱和（2026-12-14）：折扣 4/8/12/16 与高价值半径 16/24 扫下来，炸弹拾取恒为 24 ——
    // 剩余缺口是**掉落供应**（掉落 = 击杀产物：人类同窗 24 个炸弹掉落 vs 规则 15），不是选择。
    const target =
      pickupValueBonus > 0
        ? bestPickup(world, player, {
            near: pickupRadius,
            far: pickupWide,
            dest: { col: c.col, row: c.row },
            maxDetour: pickupDetour,
            valueBonus: pickupValueBonus,
            highRadius: baseSafe ? pickupWide : pickupFirstRadius,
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
    }
  }
  // 残血不贴脸：先退到「能打到威胁的基地侧格」，下一份目标集会自然回到 HUNT。
  if (lowHpRetreat > 0 && player && player.hp <= lowHpRetreat) {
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
  if (
    lastDef >= 0 &&
    world.frame - lastDef <= 180 &&
    shoot &&
    shootStand &&
    player &&
    !defending &&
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
      spotMuzzled = uncoveredMuzzles(world, player, tanks, shootDuelAligned) > 0
    } else {
      spotMuzzled = false
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (enemyLaneCovers(world, t, centerCell(player))) {
          spotMuzzled = true
          break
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
      extraHunts.push({
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 2 + i,
        cell: Math.min(24, tc.col) + 25 * Math.min(24, tc.row),
        matchKey: matchKeyOf(t.aiState?.level, !!t.bonus, tc.col, tc.row),
        trackId: t.id,
        defend: true,
      })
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
    world.frame >= (opts.shootAfterTick ?? 0) &&
    world.enemiesRemaining > (opts.shootEndgameOff ?? 0) &&
    baseThreatTank(world) === null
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
      if (spotMuzzled || pickupSafe) {
        // ② 被敌人火线覆盖（无对枪优势）/ ③ 高价值道具 ⇒ 撤出狙击位
        goals.push(hunt)
        for (const g of extraHunts) goals.push(g)
        return goals
      }
      // SHOOT = 狙击位（用户口径 2026-12-13）：站住，由执行器 SHOOT 分支扫四向开火。
      //   · 继续据守的条件 = **这一格未来还有敌车会走进火线**（`expectAtCell`），不是「站了多少拍」；
      //     掉到 `shootHoldMin` 以下立刻转场（变化 ④）。
      //   · **基地安静**门：有任何敌车进到基地 `shootQuietBase` 格内 ⇒ 不站定（去 HUNT/DEFEND）。
      //     整局面板实测：没有这条门时 SHOOT 占 25%、基地被拆 99（无 shoot 46）——站定会放敌人过去。
      const tcOwn = tankCell(player)
      const coveredOwn = spotCell >= 0 && coversCell(spotCell, tcOwn.col, tcOwn.row)
      let baseQuiet = true
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) <= shootQuietBase) {
          baseQuiet = false
          break
        }
      }
      if (!baseQuiet && !(shootQuietHold && coveredOwn)) {
        goals.push(hunt)
        for (const g of extraHunts) goals.push(g)
        return goals
      }
      const tc = tankCell(player)
      const pcIdx = tc.col + 25 * tc.row
      const covered = spotCell >= 0 && coversCell(spotCell, tc.col, tc.row)
      // **两档判据**（用户口径「低于一定值就转场」；阈值由人类录像标定）：
      //   · 据守中（covered）= 这个位**接下来 4 秒**还有没有车会进火线（`shootHoldHorizon` / `shootHoldMin`）；
      //   · 新开一段 = 短窗口 `shootHorizon` 内真的够热闹（`shootExpectMin`）+ 现在就能打到一辆 + 在基地带内。
      // 只用一个窗口会让「短暂的 2 秒低谷」被误判成转场（接管首段 p50 36 vs 人类 300）。
      if (covered) {
        const holdCol = spotCell % 25
        const holdRow = (spotCell / 25) | 0
        const keep =
          shootIntercept && shootInterceptHold
            ? interceptHitsAt(world, player, tanks, spotCell) > 0
            : expectAtCell(world, player, tanks, holdCol, holdRow, shootHoldHorizon) >= shootHoldMin
        if (keep) {
          // 「长时间没有开火机会 ⇒ 换位」：只有预期不够才算结束是不够的，还要看这一段**有没有
          // 真的开出枪**（`shootStaleTicks`，缺省 0 = 关；见 `AutoGoalOptions`）。
          const stale = opts.shootStaleTicks ?? 0
          const lastShot = opts.lastShotFrame ?? -1
          const fired = stale <= 0 || lastShot < 0 || world.frame - lastShot <= stale
          if (fired) {
            goals.push({
              type: GOAL_SHOOT,
              targetKind: 1,
              slot: 0,
              cell: spotCell,
              untilFrame: world.frame + shootHorizon,
            })
            return goals
          }
        }
      } else if (shootIntercept && cooldownUntil <= world.frame) {
        const spot = pickInterceptSpot(world, player, tanks, shootEntryWalk, shootStandMaxBase, 16)
        if (spot && coversCell(spot.cell, tc.col, tc.row)) {
          goals.push({
            type: GOAL_SHOOT,
            targetKind: 1,
            slot: 0,
            cell: spot.cell,
            untilFrame: world.frame + shootHorizon,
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
      } else if (shootEntryPick && cooldownUntil <= world.frame) {
        // 选位器（人类口径）：在附近按「预占来路」挑；已经在位就别动（路 0 格也算候选）。
        const spot = pickStanceCell(
          world,
          player,
          tanks,
          shootEntryWalk,
          shootStandMaxBase,
          shootHoldHorizon,
          shootExpectMin,
        )
        if (spot >= 0 && coversCell(spot, tc.col, tc.row)) {
          // 选的位就在脚下 ⇒ 直接开段（发 NAVIGATE 会被执行器当「已到达」弹掉，反复空转）。
          goals.push({
            type: GOAL_SHOOT,
            targetKind: 1,
            slot: 0,
            cell: spot,
            untilFrame: world.frame + shootHorizon,
          })
          return goals
        }
        if (spot >= 0) {
          goals.push({
            type: GOAL_NAVIGATE,
            targetKind: 1,
            slot: 0,
            cell: spot,
            stanceHop: true,
          })
          return goals
        }
      } else if (shootReentry && cooldownUntil <= world.frame) {
        const expectHere = expectAtCell(world, player, tanks, tc.col, tc.row, shootHorizon)
        // 开新的一段 SHOOT 额外要求「现在就能打到一辆」+ 在基地带内：只在预期上站住（还没人进火线）
        // 实测会被游荡敌车绕过去拆家（185 局：基地被拆 99 vs 48）。
        if (
          expectHere >= shootExpectMin &&
          (shootEntryNoLine || anyInLine(world, player, tanks)) &&
          dBaseOf(player) <= shootStandMaxBase
        ) {
          goals.push({
            type: GOAL_SHOOT,
            targetKind: 1,
            slot: 0,
            cell: pcIdx,
            untilFrame: world.frame + shootHorizon,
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
