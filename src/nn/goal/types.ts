/**
 * types.ts — `GoalController` 的目标/选项/统计类型与 goal type 枚举。
 *
 * 拆分自 `src/nn/goal-controller.ts`（2026-12-10，1580 行 → 模块化）。枚举值是与
 * `goal-set.ts` / 标签口径 / P1d 模型输出共用的对外契约，**数值不可改**。
 */

/** §3.3.1 的 type 枚举（与 `goal-set.ts` / 标签口径同源）。 */
export const GOAL_NONE = 0
export const GOAL_DEFEND = 1
/** P0 旧 5 类标签保留；P2/P3 不再产出。 */
export const GOAL_ATTACK = 2
export const GOAL_PICKUP = 3
export const GOAL_CARVE = 4
export const GOAL_NAVIGATE = 5
export const GOAL_HOLD = 6
/** 2026-12-08：与 P1d 模型输出对齐，SHOOT/HUNT 分开进执行器。 */
export const GOAL_SHOOT = 7
export const GOAL_HUNT = 8

/** §3.3.2 canonical 序：DEFEND > PICKUP > SHOOT > HUNT > ATTACK > CARVE > NAVIGATE（HOLD 最后）。 */
export const CANONICAL_ORDER: readonly number[] = [
  GOAL_DEFEND,
  GOAL_PICKUP,
  GOAL_SHOOT,
  GOAL_HUNT,
  GOAL_ATTACK,
  GOAL_CARVE,
  GOAL_NAVIGATE,
  GOAL_HOLD,
]

export interface GoalTokenLike {
  type: number
  targetKind?: number // 0 none / 1 cell / 2 entity
  cell?: number // 0..624 (25×25)
  slot?: number // 实体槽（1..4 敌槽，按像素距离排序；只在注入时判身份）
  /** A1：`packMatchKey(tier, bonus, cell26)`；没有 ⇒ 退化成「注入时冻结格」。 */
  matchKey?: number
  /**
   * 目标集身份（同进程内稳定）：`huntRelaxMatch` 的「宽松匹配」只允许退化到
   * **携带 trackId 的本任务目标**（避免单目标场景抓错人）。缺省无 ⇒ 不退化。
   */
  trackId?: number
}

export interface GoalControllerOptions {
  /** 重规划周期（拍）。缺省 30（引擎实测约 23 拍/格，10 拍重算太浪费）。 */
  replanEvery?: number
  /** 目标存活预算（拍）；超时即弹槽。0/缺省 = 不限。 */
  horizonTicks?: number
  /** A1 实体重锚（缺省 true）。`false` = 旧行为（目标格冻结），只用于 A/B。 */
  a1?: boolean
  /** G1 保命层（缺省 true）。`false` = 配对零点的「无 dodge」臂。 */
  dodge?: boolean
  /** A/B：SHOOT 也走 dodge（旧臂）。缺省 false = SHOOT 站定不闪避。 */
  dodgeShoot?: boolean
  /** SHOOT 空放枪门（缺省 `tuning.BLIND_MIN_PROB`；0 = 关）：无精确解时得分低于它就不开火。 */
  shootMinScore?: number
  /** 长提前量放行门（缺省 `tuning.LEAD_MIN_PROB` = 1）：`leadProbability` 低于它就不打。 */
  leadMinProb?: number
  /** 横穿时机模型（缺省 true；`false` 为旧臂）：预测敌人穿过当前射线，提前 ≤ `CROSS_WAIT_MAX_TICKS` 持火等待。 */
  crossWait?: boolean
  /**
   * 转向开火（2026-12-10 用户口径，缺省 false = 旧臂）：空间目标行进途中，
   * 侧面/背面火线出现大概率命中的敌人（或即将进入火线）时，转头开枪，
   * 保持到转向冷却结束再转回原方向继续该路目标。
   */
  turnFire?: boolean
  /** 转向开火的最低命中概率门（缺省 `tuning.TURNFIRE_MIN_PROB`）。 */
  turnFireMinProb?: number
  /**
   * 打完即收（A/B 臂，缺省 false）：侧/背一发出膛就请求回原路径方向，
   * 引擎在转向冷却内会把坦克 halt 到冷却结束 —— 漂移只有这一两拍的几像素。
   * 缺省 `false` = 保持侧/背朝向满 `TURNFIRE_HOLD_TICKS` 拍再转回（用户口径原文）。
   */
  turnFireRelease?: boolean
  /**
   * 威胁感知 A*（缺省 true）：把「会和敌弹/枪口同时到达」的格子加代价绕行，
   * 让受击从「走进火线再靠 dodge 硬扛」变成「路线本身就避开」。
   */
  threatAvoid?: boolean
  /**
   * 敌方炮口射线在 A* 里的格罚上限（缺省 `tuning` 的 `THREAT_LANE_PENALTY=1.2`）。
   * 逐拍对齐 2026-12-11：受击差的根因是「走进火线的次数」，扫描用（缺省不变）。
   */
  threatLanePenalty?: number
  /** 敌方炮口射线的投影长度（格，缺省 14）。 */
  threatLaneCells?: number
  /**
   * 每拍「下一步是否迈出去」的动态威胁门（缺省 false = 旧臂）：目的地格若与敌弹
   * 时间对齐就停一拍。与 `threatAvoid` 的独立开关，便于配对 A/B。
   */
  threatHold?: boolean
  /**
   * 提前规避（缺省 true）：下一步落点若与敌弹时间对齐 ⇒ 换一步走（仍朝目标、落点安全），
   * 而不是停住或撞上去。`false` = 配对旧臂（直走）。
   */
  threatStep?: boolean
  /**
   * 站定射击（A/B 臂，缺省 false）：就绪 + 朝向射线可打时停一拍再开火，
   * 复刻人类「约 30% 时间站着打」的节奏。
   */
  stopFire?: boolean
  /**
   * 交火站定（缺省 true，`false` = 配对旧臂）：正前方射线上有敌人、这一发还在冷却、且道具还早
   * ⇒ 停 ≤`HOLD_FIRE_MAX_TICKS` 拍等这一枪。与 `stopFire`（只停 1 拍）不同：这是跨拍状态。
   */
  holdFire?: boolean
  /** 交火站定的安全闸（缺省 false，A/B 用）：被敌弹/敌方枪口覆盖的位置不站，站定时变危险即退出。 */
  holdFireSafe?: boolean
  /** 站定期间道具余量不足即退出（缺省 false，A/B 用）。 */
  holdFireSlackExit?: boolean
  /** 「只留不朝基地 + 冷却」档（缺省 false，A/B 用）：放开其余限制，用于验证安全闸。 */
  holdFireOpen?: boolean
  /**
   * 顺路开火的横向容差（格，缺省 `OPFIRE_LATERAL_CELLS`，A/B 用）。
   * 只作用于「行进的当前朝向」那一枪，不碰交火站定与选位开火。
   */
  opfireLateral?: number
  /** 「落点与敌弹时间对齐」的判定窗口（拍，缺省 `THREAT_STEP_WINDOW_TICKS`，A/B 用）。 */
  threatStepWindow?: number
  /** 选位开火（缺省 true，`false` = 配对旧臂）：当前朝向打不到、邻格能打到时先走那一格。 */
  fireStep?: boolean
  /**
   * 选位开火的路线保护（缺省 true，仅 `fireStep` 开启时生效）：只允许「不倒退、且不比当前格
   * 离目标更远」的邻格。逐拍对齐发现旧版会为开一枪往回/往外走一步，路线被打乱是
   * pickup 完成率下降的主因。`false` = 旧版四方向任选（配对臂）。
   */
  fireStepToward?: boolean
  /** 转向预判（缺省 true，`false` = 配对旧臂）：换向冷却未过时先沿已提交方向继续走，别把整拍送给 halt。 */
  turnDefer?: boolean
  /**
   * 一步横向脱离火线（缺省 false，A/B 用）：本拍要迈进的新格落在近处敌方枪口射线上时，
   * 改走一个垂直方向（新格不在任何火线、不远离目标、落点安全）。
   */
  laneStep?: boolean
  /**
   * 进火线前等安全窗口（缺省 false，A/B 用）：下一步要跨进近处敌方枪口射线、而那辆车
   * 马上要开枪（cd ≤ 8）时，先在原地等它把这一枪打出去（最多 12 拍），再跨。
   */
  laneWait?: boolean
  /**
   * 掩体停顿（缺省 false，A/B 用，R13）：该站定时若当前 2×2 足迹在任何敌车视线里，
   * 先走一步到「没有任何敌车看得见、不在任何枪口射线上、落点无弹」的邻格再站；
   * 找不到掩体就照原样站定（不白绕路）。
   */
  coverStop?: boolean
  /**
   * 定时火线定价（缺省 false，A/B 用）：A* 只对「我到达时敌人正好在开枪窗口里」的火线格
   * 加罚；敌人刚开过枪时火线免费 ⇒ 跨线自然排进安全窗口。
   */
  laneTiming?: boolean
  /**
   * 清路优先（缺省 false，A/B 用）：转向开火在多个可打目标里**优先选挡在路径上的那辆**
   * （评分 ×1.6），先把挡路的清掉，少被迫穿它的火线。
   */
  routeClear?: boolean
  /**
   * 选路偏向交火（缺省 true）：给「站该格就能顺路打」的格子记负代价，
   * A* 偏向走得稍长但一路能开火的路线。`false` = 配对旧臂（纯最短路）。
   */
  fireRoute?: boolean
  /**
   * 路线层掩体（缺省 false，A/B 用，R13）：给「没有任何敌车看得见」的格子记负代价，
   * A* 偏向墙后的路线；玩家枪在冷却时折扣更重（0.45 vs 0.2）。
   */
  coverRoute?: boolean
  /** 路线层掩体的冷却中折扣（缺省 `COVER_ROUTE_BONUS_COOLING`；剂量扫描用，就绪折扣减半）。 */
  coverRouteBonus?: number
  /**
   * 「结合道具倒计时」（缺省 true）：目标道具不是马上消失时，放开战斗节奏
   * （转向开火路径闸放宽、允许站定射击），换命中；快消失时照旧抢时间。
   */
  slackCombat?: boolean
  /**
   * 隔砖开火（缺省 true）：射线先撞砖但砖后有敌人 ⇒ 先崩砖开线。
   * 钢墙/基地挡住的不打。`false` = 配对旧臂（只在射线直通敌人时开火）。
   */
  breachFire?: boolean
  /**
   * HUNT 远程松射击（A/B 臂，缺省 false = 旧行为）：无精确拦截解时，只要「差半格 + 射线通」
   * 就按低概率先打一发（与 SHOOT 的 `looseShotDir` 兜底同一条）。缺省关的理由是旧口径
   * 「HUNT 要省弹等站位」；hunt 配对实测执行器干等时间过长（见 tools/sim/human-replay/hunt-gap.ts）。
   */
  huntLoose?: boolean
  /**
   * HUNT 「见到谁好打就打谁」（缺省 true；`false` = 旧行为只打跟踪目标）：
   * 直接开火对**所有**存活敌车求拦截解（与 SHOOT 同口径），完成判据不变
   * （仍是跟踪目标死亡才弹槽）。hunt 配对实测：跟踪目标长期无解时执行器一枪不发
   * （g61 探针 297 拍 blockedShots 218），人类则打一切进入火线的敌人；
   * 缺省开后清场 45.5%→68.8%（tools/sim/human-replay/hunt-gap.ts，112 场景）。
   */
  huntAnyTarget?: boolean
  /**
   * HUNT 也走「提前规避一步」（A/B 臂，缺省 false）：safeStep 此前只对空间目标生效
   * （怕打断 HUNT 站位节奏）。hunt 配对实测受击仍 3× 人类，本开关单独验证。
   */
  threatStepHunt?: boolean
  /**
   * HUNT 宽松匹配（缺省 true；`false` = 旧行为）：排队目标因漂移预算/tier 变化 matchKey
   * 失配时，退化为「最近存活敌车」，避免反复判 invalid 弹槽、原地打转。
   * hunt-gap 实测：清场 68.8%→85.7%、invalid 计数归零（112 场景）。
   */
  huntRelaxMatch?: boolean
  /**
   * HUNT「平行伴行」（A/B 臂，缺省 false）：玩家已在目标旁侧走廊（横向 ≤2 格、纵向 −6..+2）
   * 时**停走伴行**，靠 `tryDirectFire` 按冷却节奏打侧击/背击——对应人类追杀连招的
   * 「保持平行车道并行，cooldown 好就转向侧击一下」与慢甲目标的处理。
   */
  huntEscort?: boolean
  /**
   * 「挡路敌车」有射击解时**不盲目顶射**（A/B 臂，缺省 false）：贴脸被目标挡住时，
   * 盲开当前朝向会空放（hunt1-g111：解在上方却连射 5 枪向右、240 拍零命中）。
   * 关掉时保持 pickup 验证过的「顶着打」（绕行/等冷却在 550 场景里掉完成率）。
   */
  blockAim?: boolean
  /**
   * 「等更好命中面」无进展上限（A/B 臂，缺省 false）：连续 `FACE_WAIT_BREAK_TICKS`
   * 拍没移动时不再等站位、就地开火——防「站位在脚边但被目标车身堵死」的永久等待
   * （hunt1-g111：240 拍零开枪）。
   */
  faceWaitBreak?: boolean
  /**
   * HUNT 也「顺路开火」（A/B 臂，缺省 false）：沿当前朝向射线有敌就顺手打一枪
   * （空间目标原有能力）。中盘限时击杀实测：执行器 63% 的拍「无拦截解」且几乎不动，
   * 需要利用赶路途中的火线。只置 firing、不碰 moveDir，走位逻辑不变。
   */
  opfireHunt?: boolean
  /**
   * HUNT「近开火位」（缺省 true；仅**单目标**任务生效）：站位候选距离 3..5 放宽到 1..5。
   * 限时击杀实测：追移动敌人的 3-5 格站位环耗时巨大（绕行+目标移动 ⇒ 追不上）；
   * hunt1 +0.7pp、≤1× +2.6pp。多目标清场贴脸=暴露（终局 n03 -7pp），故 solo 限定。
   */
  huntNearStance?: boolean
  /**
   * HUNT 也允许「转向开火」（A/B 臂，缺省 false）：伴行/接近途中侧向火线出现好机会就转头打一枪，
   * 对应人类追杀连招的「错身侧击」那一步（原为空间目标专属）。
   */
  turnFireHunt?: boolean
  /**
   * HUNT 站位避开敌方射线（A/B 臂，缺省 false）：`pickStance` 候选评分减去
   * 「被敌方枪口射线覆盖」的罚分。hunt 配对实测：清场率已接近人类，但受击仍 ~3×、
   * 转向振荡多（ humans 站定/短移，我们围着敌人绕）。
   */
  huntSafeStance?: boolean
  /**
   * HUNT「横扫脱离弹道」（A/B 臂，缺省 false）：有敌方子弹沿轴线飞来、还有 ≥8 拍到达、
   * 自己中心离弹道 < 26px（2×2 坦克要这么宽才真正出弹道）时，横移一步离开弹道。
   *
   * 依据（2026-12-11，`tmp/hunt-shot-probe2.ts`，1,143 段配对）：敌人按计时器沿自身朝向
   * 开火、不瞄玩家 ⇒ 命中 = 开火那刻玩家压在炮口轴线上；弹道无遮挡时**人类只中 41%、
   * 执行器中 72%**，差的就是飞行期（15–30 拍）的横移。`dodge-l0` 只在弹 3 格内触发、
   * 且按 12px 判安全，实测追不上。
   */
  huntEvade?: boolean
  /** `huntEvade` 的安全横向净空（px，玩家中心到弹道中线）；缺省 26（坦克半宽 16 + 弹 2 + 余量）。 */
  huntEvadeClearance?: number
  /** `huntEvade` 的最小剩余到达拍数；缺省 8（再近就来不及横移出弹道）。 */
  huntEvadeMinTicks?: number
  /**
   * HUNT「枪口即将开火」预判（A/B 臂，缺省 false）：没有在飞敌弹时，若某辆存活敌车的冷却
   * 剩余 ≤6 拍且玩家正压在它炮口轴线上（≤8 格、弹道无遮挡），也横移出轴线。
   *
   * 依据（hunt-gap「目标全死即停」口径，`tmp/parked-attrib.ts` + `tmp/hunt-shot-probe2.ts`）：
   * 执行器 421 次受击里 378（90%）发生在**移动中**，「停着挨打」只占 7% ⇒ 缺口是走在/走进
   * 敌人轴线上；近距（≤8 格）开火后 15–30 拍就到，等子弹出来再挪已经晚了。
   */
  huntEvadeMuzzle?: boolean
  /** 枪口预判的就绪窗口（拍）；缺省 6，0 = 只躲「现在就能开火」的枪口。 */
  huntEvadeMuzzleReady?: number
  /** 枪口预判复躲冷却（拍）；缺省 12。 */
  huntEvadeMuzzleCd?: number
  /**
   * 枪口预判的走位门（缺省 `'along'`）：`'any'` 任何走位都躲、`'along'` 只躲沿炮口轴走、
   * `'stand'` 只躲站定。横穿轴线的暴露只有一两拍，横移无收益；站定的横移没有路线成本。
   */
  huntEvadeMuzzleMode?: 'any' | 'along' | 'stand'
  /**
   * 基地封路站位（defend1 族，缺省 **false**，2026-12-11）：某辆敌车的朝向射线中途**没有环墙砖**
   * 就撞到基地（基地裸奔、下一发就能拆家）时，把「站到这条弹道上的格」加入 HUNT 站位候选，
   * 并给 `SEAL_STANCE_BONUS` 的加分 —— 即用 2×2 车身替基地挡那一发。
   *
   * 依据：执行器全杀光率已超人类（89.6% vs 86.3%），唯一落后的是丢基地（8.0% vs 3.1%）；
   * 逐拍对账显示人类在这类场景靠**车身压弹道**救场（`seal.ts` 头注释有 g17-17-t1316 的现场）。
   */
  baseSeal?: boolean
  /**
   * 只把封路格并进 **HUNT 站位候选**、不做移动覆盖（缺省 false）。人类普查
   * （`tmp/human-seal-census.ts`）显示挡弹拍 81.9% 本来就能打到那辆车、37.7% 就在基地 3 格内
   * ⇒ 挡弹是「站在能开火的位置」的副产品，不是专门跑去当盾。
   */
  baseSealStance?: boolean
  /** 封路候选离基地的最大格数（缺省 6）。 */
  baseSealCells?: number
  /** 环墙剩余 ≤ 该格数时**提前**封路（缺省 0 = 只在弹道真裸奔时封）。 */
  baseSealRing?: number
  /**
   * 环墙剩余 ≤ 该格数时把 HUNT 站位的**命中面权重清零**（缺省 0 = 关）：不再为了「打背后」
   * 绕路，只按「离我最近的射击位」选站。见 `controller.applyBaseSeal` 注释里的逐拍依据。
   */
  baseFlatFace?: number
  /**
   * HUNT 站位滞后（缺省 0 = 旧行为）：敌车漂移 ≤ N 格时沿用旧站位，不每拍重选。
   * 旧行为在敌车移动时等于「每拍重选」，目标格跟着滑、路径每拍重启，坦克会绕圈
   * （`tmp/zero-hit-trace.ts` g17-991：68 拍 0 开枪、基地被拆）。
   */
  stanceHold?: number
  /**
   * 被敌车顶住且**四向都打不到它**时侧移绕开（缺省开，`false` 回退旧行为）。
   * 依据：g68-t3852 旧行为 900 拍 19 发全打钢墙、命中 0、位置不动。
   */
  unblockStep?: boolean
  /**
   * 路线避开敌车车体（A/B，缺省 false）：A* 成本图给存活敌车的 2×2 车体加
   * `TANK_BODY_PENALTY`。A* 本身不看坦克，路径会直接穿过敌车（冰期 g68/g113：
   * 顶着唯一出口的敌车来回摆 1,200 拍、0 杀）。只对 HUNT/ATTACK 生效。
   */
  avoidTankBody?: boolean
  /**
   * 沿火线推进（A/B，缺省 false）：HUNT 开火且朝向已对准时，若路径首步就是这一枪的方向，
   * 边走边打（不原地停车）。用户 2026-12-12：开火打击目标时沿火线向下一个敌人/道具靠近，
   * 争取冰期收益最大化。
   */
  fireAdvance?: boolean
  /**
   * 进度看门狗（拍，A/B，缺省 0 = 关）：HUNT/ATTACK 连续这么多拍既无命中、又没换格
   * ⇒ 判 unreachable 弹槽（`stats.unreachable` 同时计数）。用于「目标可走但打不到」的
   * 冰期顶车死锁；只在调用方显式开启时生效。
   */
  stallAbandonTicks?: number
  /**
   * 「等它进线」（缺省 false）：HUNT 此刻无射击解、但敌人再走几拍就会横穿**已有射击解**的
   * 那条射线时，站住等它进线再打（复用 SHOOT 的 `crossWait` 判据），而不是推进贴身。
   */
  huntWait?: boolean
  /**
   * 炮口车道门（缺省 false）：候选落点若被「`fireTimer` 快到时」的敌车炮口射线覆盖，则不进。
   * 与 `threatStep`（只看在飞弹）互补：这一条治「弹还没出生就踩进车道」。
   */
  muzzleGate?: boolean
  /** 炮口车道门的开火窗口（拍，缺省 8）。 */
  muzzleGateTicks?: number
  /** 仅在环墙剩余 ≥N 格时启用炮口门（缺省 0 = 不限；用来避免削弱基地防守）。 */
  muzzleGateMinRing?: number
  /**
   * 按**车道本身**判定是否允许挡弹（比 `muzzleGateMinRing` 更准）：某敌车炮口弹道已经裸奔直通基地
   *（`laneAhead === 'base'`）时，不把它的车道当危险格 —— 让车身继续挡在那里。
   */
  muzzleGateAllowBaseLane?: boolean
  /** 站位滞后只在「离目标 ≤N 格」时生效（缺省 0 = 不限）。 */
  stanceHoldRange?: number
  /** 封路的「贴脸」门（缺省 0）：敌车离基地 ≤ 该格数才封路（只在真要进门时拿车身去换）。 */
  baseSealNear?: number
  /** 封路最多跨几格（缺省 0 = 不限）：只在「本来就在附近」时才挪位挡弹。 */
  baseSealMaxRun?: number
}

export interface GoalControllerStats {
  /** 总弹槽数 = completed + expired + unreachable（不变式，单测钉死）。 */
  switches: number
  /** 目标格进入 2×2 足迹 ⇒ 完成。 */
  completed: number
  /** `horizonTicks` 到期（缺省 0 = 不限，所以通常为 0）。 */
  expired: number
  /** A* 无路 / 看门狗判卡死 / 连续顶墙 / 目标本身非法。 */
  unreachable: number
  /** A1：连续失配达阈值 ⇒ valid=0 弹槽（实体目标**活着但找不到**：tier/bonus 不匹配或漂移超限）。 */
  invalid: number
  /** A1：跟踪中的敌人已死亡/消失 ⇒ 目标作废（SHOOT/HUNT 的「已经打死了」大体落在这一桶）。 */
  targetGone: number
  /** A1：成功重锚（每拍一次）的次数。 */
  reanchors: number
  /** A1：单拍没匹配到目标的次数（未达阈值也记）。 */
  mismatches: number
  /** A1：重锚时换到了另一个 tank id 的次数（matchKey 碰撞会暴露在这里）。 */
  idSwitches: number
  replans: number
  carves: number
  /** SHOOT/HUNT 真正开火的次数（不计入弹槽不变式）。 */
  shots: number
  /** 跟踪目标被命中的次数（hp 下降/非致命命中计数上升；现阶段 SHOOT/HUNT 的完成判据）。 */
  hits: number
  blockedShots: number
  /** 按 `lead.ts` 概率模型**提前量**开火的次数（不含当面命中 / 冻结目标）。 */
  leadShots: number
  /** 其中真正命中的次数（标定用：命中率 vs 估算概率）。 */
  leadHits: number
  /** 这些提前量射击的**估算概率之和**（与 `leadShots` 相除 = 平均预测概率）。 */
  leadProbSum: number
  /** G1：dodge-l0 覆盖移动方向的次数（不计入弹槽不变式）。 */
  dodges: number
  /** G1：覆盖类型（横移出弹道 / 沿弹道后退）。 */
  dodgePerp: number
  dodgeRetreat: number
  /** 诊断：本拍有目标但没走到开火裁决的次数（`!goalCell` / 重锚弹槽）。 */
  silentNoGoal: number
  /** 诊断：走到裁决但 SHOOT 没有开火（没有无砖方向）。 */
  silentNoLane: number
  /** 诊断：firing 置起的拍数 / 冷却就绪拍数。 */
  firingTicks: number
  readyTicks: number
  /** 横穿时机模型：为等交会点而主动持火的拍数。 */
  crossWaits: number
  /** 转向开火：侧面/背面转头射击的触发次数（不计入弹槽不变式）。 */
  turnFires: number
  /** 动态威胁门：因「目的地与敌弹时间对齐」而停拍的次数。 */
  stepHolds: number
  /** 一步横向脱离火线：改步的次数。 */
  laneSteps: number
  /** 进火线前等安全窗口：停拍的次数。 */
  laneWaits: number
  /** 为站定而先走进掩体的一步次数（`coverStop`）。 */
  coverSteps: number
  /** 横扫脱离弹道（`huntEvade`）：横移改步的次数（在飞敌弹触发）。 */
  evades: number
  /** 枪口预判（`huntEvadeMuzzle`）：横移改步的次数（敌方即将开火触发）。 */
  muzzleEvades: number
  /** 封路站位（`baseSeal`）：选中的站位落在「裸奔弹道」上的次数。 */
  seals: number
  /** 封路覆盖：为封路改步的次数。 */
  sealSteps: number
  /** 封路覆盖：已经在弹道上、停住守位的拍数。 */
  sealHolds: number
}

/** 空统计块（构造与 `reset()` 用同一份，别在别处手抄字段）。 */
export function emptyStats(): GoalControllerStats {
  return {
    switches: 0,
    completed: 0,
    expired: 0,
    unreachable: 0,
    invalid: 0,
    targetGone: 0,
    reanchors: 0,
    mismatches: 0,
    idSwitches: 0,
    replans: 0,
    carves: 0,
    shots: 0,
    hits: 0,
    blockedShots: 0,
    leadShots: 0,
    leadHits: 0,
    leadProbSum: 0,
    dodges: 0,
    dodgePerp: 0,
    dodgeRetreat: 0,
    silentNoGoal: 0,
    silentNoLane: 0,
    firingTicks: 0,
    readyTicks: 0,
    crossWaits: 0,
    turnFires: 0,
    stepHolds: 0,
    laneSteps: 0,
    laneWaits: 0,
    coverSteps: 0,
    evades: 0,
    muzzleEvades: 0,
    seals: 0,
    sealSteps: 0,
    sealHolds: 0,
  }
}
