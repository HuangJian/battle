/**
 * contracts/options.ts — Rule AI 选项分组与默认值约定（plan/rule-ai-module-refactor.plan.md P1）。
 *
 * 分组（按架构层）：
 *   · GoalOptions          上层目标识别（原 AutoGoalOptions 字段）
 *   · ExecutorOptions      执行器生命周期 / 目标切换 / 守位 / 基地回防
 *   · CombatOptions        开火 / 转向开火 / 交火站定
 *   · NavigationOptions    寻路 / 路径跟随 / 威胁避让 / 站定粘滞
 *   · SurvivalOptions      闪避 / 封路 / 冰面提交 / 炮口门 / 安全切入
 *   · FreezePolicyOptions  冰期策略（5 模式 + 阈值）
 * 兼容聚合保留：GoalControllerOptions / AutoGoalOptions（字段名与语义不变）。
 * 默认值仍由各执行器按字段读取（P1 不删除任何选项语义）；已与代码对齐的漂移注释在本文件更正。
 * 'process.env' 只允许在本文件的 'resolveRuleEnv' 读取（边界测试钉死）。
 */

import type { GoalTokenLike } from './goal'

/** 规则环境变量快照（保留变量名与默认值语义，见 plan P1）。 */
export interface RuleEnv {
  /** 'RULE_UNLOCK !== '0''（缺省开）。 */
  unlock: boolean
  /** 'Number(RULE_DEF_HOLDNOW ?? 0) > 0'（缺省 0 = 关）。 */
  defHoldNow: boolean
  /** 'RULE_PICKUP_TIER_GATE !== '0''（缺省开）。 */
  pickupTierGate: boolean
  /** 'Number(RULE_PICKUP_CRIT_BASE ?? '10')'（缺省 10）。 */
  pickupCritBase: number
}

export function resolveRuleEnv(env: Record<string, string | undefined> = process.env): RuleEnv {
  return {
    unlock: env.RULE_UNLOCK !== '0',
    defHoldNow: Number(env.RULE_DEF_HOLDNOW ?? 0) > 0,
    pickupTierGate: env.RULE_PICKUP_TIER_GATE !== '0',
    pickupCritBase: Number(env.RULE_PICKUP_CRIT_BASE ?? '10'),
  }
}

export interface ExecutorOptions {
  /** 寻路预射的最大飞行拍（缺省 `tuning.ROUTE_MAX_FLIGHT_TICKS` = 12）。 */
  routeMaxFlight?: number

  /** 选位开火（缺省 true，`false` = 配对旧臂）：当前朝向打不到、邻格能打到时先走那一格。 */
  fireStep?: boolean

  /**
   * 选位开火的路线保护（缺省 true，仅 `fireStep` 开启时生效）：只允许「不倒退、且不比当前格
   * 离目标更远」的邻格。逐拍对齐发现旧版会为开一枪往回/往外走一步，路线被打乱是
   * pickup 完成率下降的主因。`false` = 旧版四方向任选（配对臂）。
   */
  fireStepToward?: boolean

  /**
   * 掩体停顿（缺省 false，A/B 用，R13）：该站定时若当前 2×2 足迹在任何敌车视线里，
   * 先走一步到「没有任何敌车看得见、不在任何枪口射线上、落点无弹」的邻格再站；
   * 找不到掩体就照原样站定（不白绕路）。
   */
  coverStop?: boolean

  /**
   * 「结合道具倒计时」（缺省 true）：目标道具不是马上消失时，放开战斗节奏
   * （转向开火路径闸放宽、允许站定射击），换命中；快消失时照旧抢时间。
   */
  slackCombat?: boolean

  /**
   * HUNT 宽松匹配（缺省 true；`false` = 旧行为）：排队目标因漂移预算/tier 变化 matchKey
   * 失配时，退化为「最近存活敌车」，避免反复判 invalid 弹槽、原地打转。
   * hunt-gap 实测：清场 68.8%→85.7%、invalid 计数归零（112 场景）。
   */
  huntRelaxMatch?: boolean

  /**
   * 基地挨打 ⇒ 开 `BASE_ALERT_TICKS` 拍的回防窗口（**缺省开**，2026-12-13）。
   * 窗口内 `maybeBaseFallback` 放宽四个门：目标数、严格判据、环墙格数、威胁半径（`BASE_ALERT_DIST`）。
   * 依据：整局拆家 44 局（人类 10），拆家前玩家离基地 p50 仅 7 格、距上次 DEFEND 49 拍。
   * 剂量：窗口 120 拍 + 告急守位 6 格 ⇒ 整局 **122→126 胜、拆 44→40**（4 进 0 出）；
   * 倒数 100 拍面板逐项不变（那 100 拍里基地基本不掉血）。
   * 另试并否决：「不等掉血、已经能打到基地就插队」整局 119 胜 / 拆 50 ⇒ 不要加回来。
   */
  baseAlert?: boolean

  /**
   * 回防窗口内的 DEFEND 站位半径（格，缺省 `BASE_ALERT_STANCE`=6；非窗口内固定 4）。
   * 见 `tuning.BASE_ALERT_STANCE` 的依据；A/B 用 `RULE_BASE_ALERT_STANCE` 覆盖。
   */
  baseAlertStance?: number

  /** 回防窗口长度（拍，缺省 `BASE_ALERT_TICKS`=240）：每次基地掉血重新计时。 */
  baseAlertTicks?: number

  /** 回防窗口内的「算威胁」半径（格，缺省 `BASE_ALERT_DIST`=10）。 */
  baseAlertDist?: number

  /**
   * HUNT 站位评分里「命中面」每级的分值（A/B，缺省 100 = 旧行为「命中面绝对优先」）。
   * 评分 = `命中面(0..3) × 本值 − 曼哈顿距离(格)` ⇒ 100 时绕 100 格换一次背击也值；
   * 0 = 只按距离选最近的可打格（= 「就地能打就打」）。
   *
   * 依据（2026-12-12 x185 逐帧，`hunt1-g94-t2854`）：人类在敌车正列 6–9 格外站定开火，
   * 4 枪 4 中 0 受击；执行器为抢「背后命中面 +300」的站位，路径 13–20 格每拍被敌车移动重置，
   * 960 拍才打死同一辆（damage 372）。
   */
  huntFaceWeight?: number

  /**
   * HUNT 单目标自动档（缺省 false）：目标集里只有**一辆** HUNT 时，自动换成
   * `crossWaitMax=80` + `huntFaceWeight=8`；多目标时用调用方给的缺省值。
   *
   * 依据（2026-12-12 x185 配对，用户拍板）：
   *   · hunt1（单目标 1,129 段）：damage −5.5%、受击 −7.5%、完成率持平、≤1× +1.8pp；
   *   · long-hunt：全清 +0.9pp、damage −6%、里程 −7%；
   *   · 终局多目标（174 段）：拍 +7%、≤1× −6.3pp、死亡 +1 ⇒ **明确变差**。
   * 所以必须按目标数门控（与 `huntNearStance` 的 solo 门控同族）。
   */
  huntSoloTune?: boolean

  /**
   * 基地急救（A/B 臂，缺省 false）：HUNT 期间若有一辆敌车**已经贴到基地 4 格内且朝向指向基地**，
   * 把它插到目标队首（只重排、不新增目标），打完再回原目标；90 拍冷却避免来回抖。
   *
   * 依据（2026-12-12 x185 终局 174 段）：19 段翻转里 **15 段是基地被拆**，且这些段执行器的
   * damage 常为 0 —— 不是打不动，是敌人绕过来拆家时它还在追远处目标。终局目标集里本来就
   * 有那辆车，缺的只是「谁在打基地就先打谁」的优先级。
   */
  baseRescue?: boolean

  /**
   * 多目标火线覆盖（缺省 true，`--no-multi-cover` 为配对旧臂）：`pickStance` 先在「能打当前目标」的候选里筛，
   * 再按「这个格还能覆盖多少辆**其它**威胁敌人」加分。
   *
   * 依据（2026-12-12 逐帧 `hunt-g143-t5084`）：敌 652 从 (12,0) 直线南下 18 格拆家，
   * 人类走到 (10,6)→(11,12) 站在它的**路径前方**等；执行器全程咬左上角那辆到基地被拆。
   * 旧的 `pickStance` 只看当前目标，看不到「非当前目标正在逼近基地」。
   *
   * 权重：威胁基地（`laneAhead === 'base'`）+4、残血一发就死 +2、其它 +1；
   * 用 `shot-model` 判真能打（砖挡不算），不是同行同列几何。
   */
  huntMultiCover?: boolean

  /** 每权重分的覆盖加分（缺省 `HUNT_MULTI_COVER_W`=12）。 */
  huntMultiCoverW?: number

  /**
   * 基地前瞻威胁（A/B，缺省 false）：用**敌人预测前进轨迹**判断它会不会进入
   * 「能直射基地格」的位置（`cellShootsBase`：沿 4 向扫到 `base`，砖/钢挡、水不挡），
   * 命中则把站位目标换成它（只换站位，不改 `goals` / `trackedId`）。
   *
   * 与 `huntMultiCover` 的 `laneAhead ∈ {base,ring}` 区别：`laneAhead` 只看**当前朝向**，
   * 敌人转身/横移时漏判；本判据看「按现在速度再走 N 拍会不会架到基地射界上」。
   * 依据（2026-12-12 x185 终局 9 段基地被拆逐拍对照）：人类全部在敌人贴到基地前 3–6 格
   * 用火线打死；exec 在 `g164` 追北边的 897 时，876 从 (5,21) 走到 (7,25) 一枪拆家。
   */
  huntBaseAhead?: boolean

  /** 预测拍数（缺省 `HUNT_BASE_AHEAD_TICKS`=48）。 */
  huntBaseAheadTicks?: number

  /** 离基地的格距上限（缺省 `HUNT_BASE_THREAT_MAX_CELLS`=12）。 */
  huntBaseAheadCells?: number

  /**
   * 基地前瞻威胁的**开火锁定**（A/B，缺省 false）：存在前瞻威胁时，`tryDirectFire`
   * 只考虑它（不然还是按 face/tick 挑别的车）。依据同 `huntBaseAhead`。
   */
  huntBaseAheadLock?: boolean

  /**
   * 站位粘滞（A/B，缺省 false）：上一拍选定的站位**现在仍能打中同一目标**（从站位格中心
   * 对四向求拦截解、目标离站位 ≤12 格）时，继续用它，不因敌人挪了一格就重选。
   *
   * 依据（2026-12-12 终局 9 段逐拍）：`g97` 玩家在 (10,22) 想下到 (5,24)，敌人沿 row 24
   * 右移一格、站位跟着移一格 ⇒ `reanchor` 每拍清 `replanTimer`，A* 首步在 left/down 间切，
   * 转向闸（13 拍）把车钉在环墙上 20+ 拍；人类在同一局面站住打或一次绕到位。
   * 与 `huntStanceLock` 的区别：锁 24 拍不看可用性（实测 damage +10.9%）；这里每拍验证
   * 「还能打」⇒ 不能打就立刻重选。
   */
  huntStanceStick?: boolean

  /**
   * 基地威胁兜底（**缺省开**；`false` 为 A/B 关断）：当前目标远离基地（或没有目标）、而有一辆车
   * 已经贴到基地射界（`cellShootsBase` / `laneAhead ∈ {base,ring}` / ≤3 格 / 前瞻 12 拍内会进）
   * 时，把它作为 HUNT 目标插到队首。
   *
   * 依据（2026-12-12 人类目标回放臂 g129/g138）：这两段在人类目标流下仍丢基地——g138 标签空档时
   * `trk=-/st=-` 干等，565 从 (2,24) 走到 (4,24) 拆家；g129 标签一直咬 921（远离基地），855 在
   * (5,24) 拆家。不是「贴脸无射界」，是**目标流没覆盖 exec 世界的基地威胁**。
   * 启用条件（2026-12-12 调校，`tmp/ab/fb-*` 矩阵）：目标数 ≤2（稀疏目标集）· 环墙 ≤10 ·
   * tracked 距基地 >14（只打断「远离基地」的任务）· 前瞻半径 12。3–4 目标快照集放宽实测
   * 每版都新增基地被拆（g29/g177/g76/g89/g151/g24）⇒ 上限保持 2。
   */
  huntBaseFallback?: boolean

  /** 兜底触发的敌车离基地格距上限（缺省 8）。 */
  huntBaseFallbackDist?: number

  /** 兜底只在目标数 ≤ 该值时生效（缺省 2：目标层主+副槽；快照式 3–4 目标不插队）。 */
  huntBaseFallbackMaxGoals?: number

  /**
   * 3–4 目标快照集的**实验**上限（缺省 2 = 关闭放宽）：> `huntBaseFallbackMaxGoals` 时改走
   * 严格判据（只救「已经能直射基地」或 ≤3 格的车，不做前瞻预测）。
   * 实测（2026-12-12）：`wide=4` 的非严格/严格两版都新增基地被拆（g29/g177/g24 与
   * g76/g89/g151），g129 反而救不了 ⇒ 缺省不放宽，保留作未来目标层的实验位。
   */
  huntBaseFallbackWideGoals?: number

  /**
   * 放宽到 3–4 目标时是否改用**严格判据**（缺省 true）：只救「已经能直射基地」或 ≤3 格的车。
   * 只在 `huntBaseFallbackWideGoals > huntBaseFallbackMaxGoals` 时才有意义。
   */
  huntBaseFallbackStrict?: boolean

  /**
   * 兜底的环墙门：剩余环墙砖 ≤ 该值才插队（缺省 **6**）。
   * 剂量（2026-12-12）：6 = 9 段人类目标 8 清场/0 拆 · hunt1 95.5%/基地 8；
   * 10 = 7 清场/0 拆 · hunt1 95.1%；4 = g138 928 BASE（太紧）⇒ 取 6。
   */
  huntBaseFallbackRing?: number

  /** 兜底的「当前目标已在基地附近」门：tracked 距基地 ≤ 该值就不插队（缺省 14）。 */
  huntBaseFallbackTrackedDist?: number

  /**
   * 「拦在敌人和基地之间」站位加分（A/B `RULE_BLOCK`；缺省 **0 = 关**）：HUNT 候选格离基地**比目标更近**
   * 时加这么多分（≈ 等效距离格）。依据（g104/g158）：清场纯追远车，基地被偷袭打穿；用户口径 2026-12-14。
   * **实测否决（2026-12-14）**：12 = 189 胜 / 拆 13、4 = 189 / 11（基线 193 / 8）—— 为守基地放弃射击
   * 站位反而打不死人，基地照样被拆。保持 0，勿开。
   */
  huntBlockBase?: number

  /**
   * 基地威胁目标锁定（A/B，缺省 false）：`tryDirectFire` 的射击目标集里，若当前 tracked 敌车
   * 满足 DEFEND 标签口径（`isDefendThreat`），就**只打它**、不切去打其它不威胁基地的车，
   * 直到它死。用户 2026-12-12 口径：一直在威胁基地的敌人要一直朝它开火，打死为止。
   */
  baseThreatLock?: boolean

  /**
   * HUNT 站位时间锁（A/B，缺省 false）：选定站位格后 `HUNT_STANCE_LOCK_TICKS`（24）拍内不重选，
   * 除非目标换了或连续 8 拍无射击解。
   *
   * 依据（2026-12-12 逐帧 `hunt1-g94-t2854`）：`stanceCell` 在 0,9→0,10→0,14→0,3→0,4→0,5→0,6→
   * 0,8→0,10 之间跳，180 拍走了 30+ 格、3 中、多次受击；人类在 (4.0,16.6) 一步不动 180 拍、
   * 5 枪 5 中 0 受击。全语料跨格里程 exec 10,700 vs 人类 5,023（2.13×）。
   */
  huntStanceLock?: boolean

  /**
   * HUNT 站位候选的距离上限（格，A/B，缺省 0 = 旧行为 5/4）。放宽后远处「能打到的格」也进候选。
   */
  huntStanceMax?: number

  /**
   * 站位评分里「曼哈顿距离」每格的扣分（A/B，缺省 1 = 旧行为）。旧口径下命中面 +100 等于
   * 「绕 100 格也值」，实测执行器会为背击穿越半张地图（`hunt1-g58-t854`：31 格路径、
   * 477 拍 95% 无解），而人类在脚边 6–9 格朝上等到进线、120 拍一枪击杀。
   */
  huntStanceDist?: number

  /**
   * 补刀优先的**权重**（A/B，缺省 0 = 关）：HUNT/DEFEND 选枪时，`hp ≤ player.damage`
   * （一发就死）的车命中概率乘这个值。依据（x202 倒数 100 拍）：DEFEND+HUNT 段人类
   * 82.6% 移动、45.7% 开火、0.74 杀/段，规则 92.8% / 36.6% / 0.44；同段伤害/杀
   * 人类 135、规则 181 —— 缺口是「把血打散在厚血车上」，不是「打得少」。
   * 2.0 实测整局 −6 胜（压过基地威胁），需要更软的权重。
   */
  huntFinishW?: number

  /**
   * 残血收口权重（A/B，缺省 0 = 关 —— **实测否决，勿开**；`RULE_HUNT_WOUND`）：`tryDirectFire`
   * 选枪时（HUNT / SHOOT / ATTACK 共用，**不只** HUNT/DEFEND），**≤2 发即死** 的车命中概率乘
   * `1 + W`（还差 1 发）或 `1 + W/2`（还差 2 发）。
   *
   * 依据（末 500 拍 x202，同窗命中目标序列）：段均长 1.88 vs 人类 2.23、单发段 48.3% vs 32.7%、
   * 回打旧目标 6.0% vs 2.5%、命中/杀 2.77 vs 2.50 —— 看上去是「打到一半换车」。
   * 实测 W=0.5/1.0：段均长 1.88→1.89（几乎不动）、胜 196→195、拆 6→7 ⇒ **换车不是打分造成的**，
   * 是残血车不在当拍火线上。站位层版本（`woundedTargetW`）同样否证。
   */
  huntWoundW?: number

  /**
   * DEFEND 段专用的站位粘滞 / 时间锁（A/B，缺省 false）：
   * `defendStanceStick` = 上一拍站位仍能打中同一威胁就继续用；`defendStanceLock` = 24 拍内
   * 不重选（除非换目标或无解 8 拍）。全局版（`huntStanceStick` / `huntStanceLock`）实测负收益，
   * 但 DEFEND 段移动 92.8% vs 人类 82.6% 且击杀转化只有一半 ⇒ 只在该段试。
   */
  defendStanceStick?: boolean

  defendStanceLock?: boolean

  /**
   * DEFEND 段**执行目标锁定**（A/B，缺省 false）：当前正在打的 defend HUNT 目标若仍在
   * 新目标集里且存活，注入后继续执行它，不跟随每 12 拍的威胁分排序换人。
   * 依据（x185 g35）：底行两辆 150/250HP 同时压家，目标在 #978/#1261 之间反复翻转，
   * 玩家在 (12,22) 左右摆位、120 拍内两边都没打死，基地 120→0。
   * 与 `baseThreatLock`（只影响开火）不同：这里只锁定**执行顺序**，开火仍打所有有解目标。
   */
  defendTargetHold?: boolean

  /**
   * 同目标射击偏置（A/B，缺省 0 = 关）：`tryDirectFire` 选枪时，**当前 tracked 敌车**的
   * 命中概率乘以 `1 + bias`（其它车不变）。依据（x202 倒数 100 拍 DEFEND+HUNT）：双方射击
   * 1.6 vs 1.7 发/百拍、命中率 75% vs 88%，但伤害/杀 规则 181 vs 人类 135 —— 我们把血
   * 打散在多辆厚血车上。硬锁（`baseThreatLock` / `huntBaseAheadLock`）实测负，这里只做软偏置。
   */
  huntFocusBias?: number

  /**
   * DEFEND 远距封弹道回退（A/B，缺省 false —— 实测中性，勿开）：`defendStanceCell` 在 4/6 格内
   * 找不到「能打到威胁且不比它更远离基地」的格时，退回**追敌人格**——实战里常追到敌车身后
   * （x202 末 500 拍 g178：基地 6 血，敌车在 (3,24) 朝右打基地，玩家从 (2,19) 往 (2,24) 落，
   * 站在了弹道后面，787 拍被拆）。打开后先用 12 格半径再找一次封弹道/守位格，找不到才追。
   *
   * 实测（末 500 拍，同面板）：胜/拆 194/8 不变，但终局拍 mean 627→683、同 500 拍胜 97→94、
   * 换局 5 进 2 出（g21/g161 救回、g40/g61 丢掉，g61 从 1334 拍到 7626 拍）。
   * g178 本身仍被拆：远回退确实把站位从「敌车身后」改成封弹道格 (5,23)，但**到不了**——
   * DEFEND 判据是「基地威胁」（`defend-threat.ts` 四条并集），敌车在被墙挡住的左下角徘徊时
   * 判据时有时无，玩家先跟着追（stance=追车格），等判据亮起时只剩 ~200 拍、距离 8-9 格，
   * 输在「谁先到弹道格」的竞速上。⇒ 真正的杠杆在**判据时机/竞速**，不在守位半径。
   */
  defendFarFallback?: boolean

  /** DEFEND 段守位半径（格，缺省 4；告急窗口用 `baseAlertStance`）。A/B 用 `RULE_DEF_WALK`。 */
  defendStanceWalk?: number

  /**
   * 环墙剩余 ≤ 该格数时把 HUNT 站位的**命中面权重清零**（缺省 0 = 关）：不再为了「打背后」
   * 绕路，只按「离我最近的射击位」选站。见 `controller.applyBaseSeal` 注释里的逐拍依据。
   */
  baseFlatFace?: number
}

export interface CombatOptions {
  /** SHOOT 空放枪门（缺省 `tuning.BLIND_MIN_PROB`；0 = 关）：无精确解时得分低于它就不开火。 */
  shootMinScore?: number

  /**
   * SHOOT 空转 N 拍后向最近敌车靠拢（拍数；缺省 0 = 关，站死）。A/B 开关。
   * 依据（2026-12-12 整局面板）：`--shoot` 局里 SHOOT 目标执行 344k 拍、其中 38% 原地空转、
   * 超时 49 局——站住等敌人进火线，敌人走开后就自己和基地一起被放干。
   */
  shootIdleClose?: number

  /**
   * **SHOOT 清火线**（A/B，缺省 false）：四向都打不通、但某一向只隔砖、且砖后面这条车道里
   * 有敌车 ⇒ 先朝砖打一发凿开（人类口径：首个 SHOOT 段 68.9 拍照样带 CARVE 标签，
   * `tmp/human-shoot-struct.ts` x202 201 局；用户 2026-12-13「开段可能要持续开枪清出火线」）。
   */
  shootCarve?: boolean

  /**
   * **SHOOT 压制射击**（A/B，缺省 false）：朝向对着一条**通的车道**时，不等精确拦截解，
   * 按冷却持续开火（占住这条走廊）。
   * 依据（`tmp/human-shoot-struct.ts` x202 201 局）：人类首个 SHOOT 段 6.3 发、其中 84% 出膛时
   * 车道是通的、只有 40% 车道带里此刻有车 —— 人类不是「有解才打」，是持续压住走廊；
   * 执行器 3.8 发、命中率与人类相同（42%），开枪数被「必须算得出拦截解」卡死。
   */
  shootSpray?: boolean

  /**
   * **有提前量的压制**（A/B，缺省 false）：`shootSpray` 的改进版——空走廊不再无脑放，
   * 只在「有敌车会在 `shootSprayLead` 拍内进入我这条车道」时开火（炮口对准入口）。
   * 依据（`tmp/shoot-seg-takeover.ts --force-cell`，40 局）：强制站在人类那一格时，
   * 规则 1148 发通车道的枪里 585 发（48%）打的是空走廊，命中率只有 **24.3%**；
   * 而「开火瞬间车道带里有车」的 637 发命中 **61.2%**。人类整体 65%——他们打的是「入口」。
   */
  shootSprayAim?: boolean

  /**
   * **站定射击的距离门**（格；0 = 关）：`SHOOT` 里只打「命中拍 × 弹速 ≤ 该格数」的枪。
   * 依据（`--force-cell` 40 局，按开火距离的命中率）：≤4 格 76.9% · 5–8 格 55.8% ·
   * 9–12 格 48.6% · **>12 格 28.3%**——长枪既打不中又吃掉 50 拍冷却。
   */
  shootFireMaxCells?: number

  /**
   * **入口预射**（A/B，缺省 false）：空带开火只对「即将横穿进我车道」的车——
   * 横向距离 2–5 格、正朝我车道走，且「它进带的拍」≈「子弹飞到那一列的拍」（±2）。
   * 依据：人类 1286 发里 1225 发（95%）是空带预射，命中 66.9%；规则只有 19.5%。
   */
  shootPreFireEntry?: boolean

  /** 压制射击只朝北（人类 SHOOT 拍 **80.5% 朝北**——敌车从北面下基地，这条是漏斗口）。 */
  shootSprayNorthOnly?: boolean

  /**
   * **开火时机门**（A/B，缺省 false）：横穿/转身的敌车不提前量开火。
   * 判据：不是「当面必中」（`frozenSafe`）、距离 > 4 格、且敌人速度主要**横向**于我的车道
   * ⇒ 这一枪跳过（等它转成朝我/沿线走）。
   * 依据：5–8 格命中只有 55.8%（人类 70%+），这一段是主力交火距离。
   */
  shootFireTiming?: boolean

  /**
   * **转向稳定门**（拍；0 = 关）：`SHOOT` 里距离 ≥5 格的提前量开火，只打「最近一次转向
   * 距今 ≥ 该拍数」的敌车——AI 每几拍就换向，匀速外推对刚转向的目标误差最大。
   * 依据：同格同枪数下 5–8 格命中只有 55%（人类 70%+），方向门无效 ⇒ 差在「它稳不稳」。
   */
  shootFireStable?: number

  /**
   * **开火唯一出口门**（A/B，缺省 false）：`SHOOT` 的每一次开火都过 `fireGate` ——
   * 只放行 ① 敌车**此刻**就在我这条车道带内、≤10 格、且射线通（不需要外推）；
   * 或 ② 存在飞行 ≤10 拍的精确解（敌人来不及转向）。
   * 依据（强制人类格 40 局）：538/1119 发空枪里 **421 发（38%）是「预测它会横穿、它转走了」**，
   * 而 `--fire-max` / `--no-spray` / 稳定门都压不下来——因为那些枪不是从精确解路径打出去的。
   */
  shootFireGate?: boolean

  /** `fireGate` 的距离上限（格；**缺省 0 = 不设限**——人类在 19 格照样命中，距离门是错的）。 */
  shootFireGateCells?: number

  /** `fireGate` 的飞行上限（拍；**缺省 0 = 不设限**）。 */
  shootFireGateTicks?: number

  /** 提前量窗口（拍，缺省 8）：敌车还有 ≤ 这么多拍就进我的车道 ⇒ 现在开火。 */
  shootSprayLead?: number

  /**
   * **空闲转向开放走廊**（A/B，缺省 false）：没有射击解、朝向那条车道还被砖挡着时，
   * 转到一条通行车道（优先「带里有敌车」，其次通路最长，并列朝北优先），而不是站着朝墙。
   * 依据：首段 140 拍阻塞里 30.7%（38.9 拍/局）是「车道通但朝向被砖挡」（`classifyBlocked`）。
   */
  shootIdleFace?: boolean

  /**
   * **只从「有解」路径开火**（A/B，缺省 false）：SHOOT 里关掉盲射 / 压制 / 松射三条兜底，
   * 只有 `tryDirectFire` 算出拦截解（或横穿持火）时才扣冷却。
   *
   * 依据（x202 · 1798 段 · 注入人类站位，`tmp/shoot-seg-takeover.ts --force-cell`）：按「模型预测
   * 飞行拍」分桶，**有解的枪两臂几乎一样准**（≤6 拍 96.7% vs 人类 98.2%、13–20 拍 85.0% vs 85.0%），
   * 差距全在「模型无解」的枪：人类 3,091 发命中 30.2%、规则 4,149 发命中 10.4%。而冷却（≈48 拍）
   * 是硬预算（每段最多 ~4 发）⇒ 无解枪不只是白打，还把「有解那一拍」的冷却占掉了
   * （规则有解枪只有 1.09 发/段，人类 1.91）。
   */
  shootSolutionOnly?: boolean

  /**
   * **压制射击的邻近门**（格；0 = 关）：`shootSpray` 的空走廊开火，只在「前方车道横向
   * `N` 格内真有敌车」时才放（敌车正往这条道拐/擦着走）。
   *
   * 依据（x202 · 1798 段 · 注入人类站位）：把空带枪按「最近敌车离弹道的横向距离」分桶，
   * 人类 2,924 发里 1,805 发（62%）是 **2–3 格**（相邻车道、正拐进来）命中 27.2%；
   * 规则 3,369 发里 **2,934 发（87%）是 9+ 格**（那条道根本没人）命中 2.7%——
   * 这些枪不但白打，还占掉 ≈48 拍的冷却，把「真有解」的那一拍挤没了。
   */
  shootSprayNear?: number

  /**
   * **朝最近威胁压枪**（A/B，缺省 false）：没有精确解时，不再朝当前朝向的空走廊放，
   * 而是**转到「最近敌车横向最贴」的那条通车车道**再开火（人类口径：空带枪 62% 打的是
   * 横向 2–3 格、正往我这条道拐的车，命中 27.2%；规则 87% 打的是 9+ 格外的空道，命中 2.7%）。
   * 判据只用几何：`along 1..20`、车道不先撞砖、不朝基地、横向距离最小。
   */
  shootAimNearest?: boolean

  /** SHOOT 的「松射」兜底（横向差 ≤1 格 + 射线通就按 p=0.2 打；缺省 true）。 */
  shootLoose?: boolean

  /**
   * 松射的横向容差（格，缺省 1）：`looseShotDir` 原来只认 ≤1 格（16px），
   * 但人类空带枪 62% 打的是**横向 2–3 格、正拐进我车道**的车（命中 27.2%）——
   * 这些枪在引擎里就是「弹丸擦着车身过」，1 格的门把它们全判成不可打，
   * 于是退回「朝空走廊无脑放」（命中 2.7%）。
   */
  shootLooseCells?: number

  /**
   * **SHOOT 站位的像素级对齐**（A/B，缺省 false）：没有射击解的那一拍，朝站位格挪到
   * 像素对齐（`|dx|>4px`）再站定。
   *
   * 依据（x202 · 1798 段 · 段首注入人类站位）：规则与人类的像素位置中位差 **30.7px**、
   * 行/列中位错 **1 格**——`drive()` 只要目标格落进 2×2 足迹就不再走，而 SHOOT 分支更是
   * 一到能开火就 `setMove(null)`。把车摆到人类那一格后同段命中 1.34 → 1.80/段。
   */
  shootAlignPx?: boolean

  /**
   * **寻路预射**（A/B，缺省 false）：匀速直线无解时，按敌方 `aiState.targetX/Y` 复刻它的
   * 贪心路线（`src/ai/route-predict.ts`），算「它拐进我火线的那一拍」再开火。
   *
   * 依据（x202 · 1798 段）：按模型预测飞行拍分桶，两臂在**有解**的桶里已经持平
   * （≤6 拍 98.3% vs 人类 98.2%、13–20 拍 82.9% vs 85.0%），唯一的洞是「模型无解」
   * 那 3,867 发（13.9% vs 人类 30.2%）——人类打的是「这辆车会拐进我这条道」。
   */
  shootRoutePredict?: boolean

  /**
   * **预测车道摆炮口**（A/B，缺省 false）：没有射击解时，按敌方路线（`route-predict`）算出
   * 「哪条车道最先会进车」，先把炮口转过去等——**不花冷却**。与 `shootRoutePredict`（赌一枪）
   * 的分工见 `controller.routeLaneDir` 的注释。
   */
  shootRouteFace?: boolean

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

  /**
   * 顺路开火的纵向距离上限（格，缺省 `OPFIRE_MAX_CELLS`=5）。
   * 人类在走廊里**持续压枪**（SHOOT 段 40% 的枪车道里此刻没车；HUNT 开火拍 45.5%），
   * 不是「算得出拦截解才打」。A/B 用 `RULE_OPFIRE_MAX` 放宽，验证「压走廊」是否值。
   */
  opfireMaxCells?: number

  /**
   * HUNT 压走廊（A/B，缺省 false —— **实测否决，勿开**）：朝向车道通、枪已就绪时，
   * **即使当前朝向带里没有敌车**也扣扳机。
   *
   * 提出依据（x202 末 500 拍）：HUNT 开火拍 24.9% vs 人类 42.9%，而规则的 `readyTicks`
   * 恰是 42.9%，看上去是「就绪却没扣扳机」。
   *
   * 实测（末 500 拍，同面板）：开火拍 24.9%→27.5%，但**子弹 1379→2117 发、命中 1028→972、
   * 击敌率 74.5%→45.9%、未命中（空枪）174→950**、胜 194→192、同 500 拍胜 97→88。
   * ⇒ 那个 42.9% 是**按住扳机**的读数（`SimulationPlayer` 是电平触发：按住就按冷却连发），
   * 人类每发枪摊 12.8 拍开火、规则摊 8.1 拍 —— 差的不是「算不算得出解」，是「有没有按住」。
   * 真正该对齐的是**每次接敌的出手次数/命中率**（规则 1.3 发/百拍 · 80.2% vs 人类 1.5 · 77.4%），
   * 不是开火拍数。留作配对臂，缺省关。
   */
  huntSpray?: boolean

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
   * HUNT 也「顺路开火」（**缺省开**，2026-12-13）：沿当前朝向射线有敌就顺手打一枪
   * （空间目标原有能力）。只置 firing、不碰 moveDir，走位逻辑不变。
   *
   * 倒数 100 拍面板：人类 HUNT 段 45.5% 的拍在开火，执行器只有 16.5% ⇒ 击杀/百拍 0.59 vs 1.23。
   * 打开后 fire 拍 31.5%、击杀 0.57（面板持平），但**整局 185 局 120→122 胜、拆家 50→44**
   * —— 前提是同时修掉「顺路开火 ⇒ 不躲弹」的旧耦合（见 `controller.applyEvade`）。
   * 只开这一项不修躲弹：整局 120→112。
   */
  opfireHunt?: boolean

  /**
   * HUNT「冷却期对准就站定等这一枪」（A/B 臂，缺省 false）：`tryDirectFire` 已经算出可命中的
   * 射击方向 `bestDir`、但枪还在冷却（`fireReady=false`）时，若当前朝向已对准，就**站定等待**
   * 而不是继续跑位。
   *
   * 依据（2026-12-12 逐拍对齐，x185 hunt1 1,129 段配对）：两臂与最近敌车的**距离分布完全相同**
   * （3–4 格 32% vs 33%、5–8 格 41% vs 40%），差别全在移动占比（exec 78% / human 50%）；
   * 受击 287 vs 99（2.9×）。四象限（`tmp/probe-distance.ts`）：exec「有解+移动」占 32.2% ——
   * 冷却 49 拍期间全在跑位，而人类是停在已对准的火线上等冷却。
   * pickup 的同族机制 `holdFire`（缺省开）已实测受击 −9.6%、命中 +5.5%，但只对空间目标生效。
   */
  huntHoldAim?: boolean

  /**
   * HUNT 进线时机门（A/B，缺省 false）：本拍要跨进的**新前缘**落在「马上要开火」（冷却 ≤6 拍）
   * 的敌车炮口轴线上、而**我当前足迹不在任何这种轴线上**时，先停一拍等它把这一枪打出去。
   *
   * 依据（2026-12-12 long-hunt 1,126 段配对，逐弹归因）：执行器受击 61.6% 发生在**移动中**
   * （人类 46.5%），其中 23% 是「进线 ≤2 拍就中弹」（人类 11.5%）、射手 79% 是 `attackBase`；
   * 「危险暴露拍」（站在 cd≤6 敌车轴线上）执行器移动中 6.4% vs 人类 4.1%。即缺口是**跨进枪口那一刻**。
   *
   * 与 `muzzleGate`（`safeStep` 里改方向）的区别：只停一拍不改向 ⇒ 不把路径拽偏
   * （`--muzzle-gate` 实测清场 −0.8pp、振荡 21→30 就是改方向改出来的）。
   */
  huntLaneGate?: boolean

  /**
   * 命中面 ETA 闸（A/B，缺省 false）：`tryDirectFire` 里「为更好的命中面走 1–3 格」的等待
   * 必须不晚于**现在这一枪的命中拍**（`stanceDist × 每格拍数 ≤ bestTick + 4`）。
   *
   * 依据（2026-12-12 终局 8 段逐拍）：玩家 1px/拍，走 2 格 ≈ 32 拍，比一发 7 格外的子弹
   * （26 拍）还慢；旧口径只看「站位在 3 格内且面更好」就原地不打，走过去的路上目标已换位。
   * `g171` 因此 58 拍有解却没开一枪；`g125` 因此走进基地右侧死角被打死。
   */
  huntFaceEta?: boolean

  /**
   * HUNT 开火前的转向提交检查（A/B，缺省 false）：`player.dir !== bestDir` 且
   * `turnWillCommit` 为 false 时，只请求转向、不开火。
   *
   * 依据（2026-12-12 g125 逐拍）：引擎在「本拍请求的转向被拒」时会回退朝向并取消开火
   * （`SimulationCombat.applyTurnCooldown`），而 `tryDirectFire` 的 `forceMove(bestDir)`
   * 绕过方向保持闸 ⇒ 23 拍里 9 拍 `firing=1` 却零子弹（g97 1 拍）。SHOOT 分支已有此检查。
   */
  huntTurnGate?: boolean

  /**
   * 拦截站位（A/B，缺省 false）：用 `pickStanceByPath` 在「玩家 9 邻域 + 敌人 24 拍后位置
   * 的 3×3」里选「走得到、且落地后等 ≤`huntInterceptWait` 拍真能打中」的格。
   *
   * 与 `huntStancePath` 的区别：旧版对「移动过去的格」只算落地即打（`waitAtDest=0`），
   * 于是「站到敌人前方等它进线」永远选不到，只剩「现在就能打」= 追尾巴。玩家 1px/拍 <
   * 装甲/快车 1–1.5px/拍 ⇒ 追不上。人类录像里全是「提前 2–3 格站住等」。
   */
  huntIntercept?: boolean

  /** 落地后允许等待的拍数（缺省 40）。 */
  huntInterceptWait?: number

  /**
   * 开火目标按「残血一发就死 / 正在打基地」加权（A/B，缺省 false）：排序主键从「命中概率」
   * 改为「命中概率 × 目标价值」。依据：`hunt-g143-t5084` exec hits 5 kills 0（三辆厚血车各挨
   * 105、一辆没死），人类 hits 4 kills 1 ⇒ 不是打不动，是火力分散。
   */
  huntFireWorth?: boolean

  /**
   * 提前量预测位置的可站立校验（**缺省开**，`false` 为 A/B 旧臂）：`tryDirectFire` 用匀速外推
   * 得到命中时刻 `t` 后，要求敌人 2×2 足迹在 `x+vx·t, y+vy·t` 处不落在砖/钢/水/基地上。
   * 依据（x202 末 300 拍 g46）：顶行最后一辆被边界顶住，外推位置穿过墙，模型据此朝上开枪，
   * 177 发只有 1 中、9432 拍超时。墙体外的「未来位置」是模型幻觉，不是可打的提前量。
   */
  leadReachCheck?: boolean

  /**
   * HUNT「原地守线」候选（A/B，缺省 true）：把**玩家当前格**也作为站位候选参与评分。
   *
   * 依据（2026-12-12 逐帧，三个片段的共同点）：人类在 `hunt1-g58-t854` **一步未动**
   * （t=1..144 全程 (2.0,16.0) 朝上，只在 t=120 目标从 col 4 走到 col 2 进入同一射击列时开一枪），
   * `hunt1-g94-t2854` 同样站定 240 拍；而执行器从同一快照出发，为「目标周围 3–5 格的站位」
   * 走了 31 / 19 格。**根因不是「不会等」，是 `pickStance` 的候选集里根本没有「原地」** ——
   * 目标在 16 格外时，玩家所在格离目标 18 格，永远进不了「目标周围 5 格」的候选。
   *
   * 评分：现在能打 = `faceScale * 3`（等同背击）；目标会在 d 拍后横穿我某条射线 =
   * `faceScale * 3 * (1 − d / HOLD_MAX_TICKS)`；打不到也等不到 = 0（不参与）。
   */
  huntHoldCell?: boolean

  /**
   * 「等它进线」（缺省 false）：HUNT 此刻无射击解、但敌人再走几拍就会横穿**已有射击解**的
   * 那条射线时，站住等它进线再打（复用 SHOOT 的 `crossWait` 判据），而不是推进贴身。
   */
  huntWait?: boolean

  /**
   * 「横穿时机」的等待上限（拍，缺省 12 = 旧行为）。`crossWaitFor` 只在「敌人 d 拍后横穿我
   * 现在的射线、且那时真有拦截解」时才站住，`d > 本值` 就不等。
   *
   * 依据（2026-12-12 x185 逐帧，`hunt1-g58-t854`）：人类在 (2,16) 朝上**站了 120 拍**等目标
   * 从 col 4 走到 col 1 进线，一枪击杀（0 受击）；执行器同期为「目标周围 3–5 格的站位」走了
   * 31 格、95% 的拍无射击解、477 拍才完成。hunt1 全语料实测执行器跨格里程是人类的 **2.13×**
   * （每杀 9.1 格 vs 3.85 格），而开枪数/命中数与人类持平。
   */
  crossWaitMax?: number
}

export interface NavigationOptions {
  /** 重规划周期（拍）。缺省 30（引擎实测约 23 拍/格，10 拍重算太浪费）。 */
  replanEvery?: number

  /** 目标存活预算（拍）；超时即弹槽。0/缺省 = 不限。 */
  horizonTicks?: number

  /** A1 实体重锚（缺省 true）。`false` = 旧行为（目标格冻结），只用于 A/B。 */
  a1?: boolean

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

  /** 「落点与敌弹时间对齐」的判定窗口（拍，缺省 `THREAT_STEP_WINDOW_TICKS`，A/B 用）。 */
  threatStepWindow?: number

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
   * HUNT 也走「提前规避一步」（A/B 臂，缺省 false）：safeStep 此前只对空间目标生效
   * （怕打断 HUNT 站位节奏）。hunt 配对实测受击仍 3× 人类，本开关单独验证。
   */
  threatStepHunt?: boolean

  /**
   * HUNT「平行伴行」（A/B 臂，缺省 false）：玩家已在目标旁侧走廊（横向 ≤2 格、纵向 −6..+2）
   * 时**停走伴行**，靠 `tryDirectFire` 按冷却节奏打侧击/背击——对应人类追杀连招的
   * 「保持平行车道并行，cooldown 好就转向侧击一下」与慢甲目标的处理。
   */
  huntEscort?: boolean

  /**
   * HUNT「近开火位」（缺省 true；仅**单目标**任务生效）：站位候选距离 3..5 放宽到 1..5。
   * 限时击杀实测：追移动敌人的 3-5 格站位环耗时巨大（绕行+目标移动 ⇒ 追不上）；
   * hunt1 +0.7pp、≤1× +2.6pp。多目标清场贴脸=暴露（终局 n03 -7pp），故 solo 限定。
   */
  huntNearStance?: boolean

  /**
   * HUNT「火线覆盖」局部搜索（A/B，缺省 false）：**不再向目标/站位移动**，每拍只在
   * 「停住 / 四向各迈 1 格」这 5 个动作里挑一个，评分是「下一发的火线价值」：
   *   · 覆盖的敌人数量（多目标优先）
   *   · 其中「残血一发就死」「正威胁基地」的权重更高
   *   · 最早命中拍（打得更快更好）
   *   · 同一覆盖下离基地更近（留出回防余量）
   *   · 微移本身扣分（能停就停）
   * 五个动作都打不到任何敌人时才回退到原来的「追站位/追敌人」逻辑。
   *
   * 依据（2026-12-12 x185 逐拍，`tmp/probe-distance.ts` / `hunt-gap` rows）：两臂与最近
   * 敌车的距离分布完全相同（3–4 格 32% vs 33%、5–8 格 41% vs 40%），差别全在**机动**——
   * hunt1 跨格里程 exec 10,700 vs human 5,023（2.13×，每杀 9.1 格 vs 3.85 格）、换向 3.66×，
   * 而开枪 0.98×、命中 0.92×；受击却是 2.9×（致死 44 vs 9）。人类是「站定等进线」，
   * 执行器是「追着目标周围 3–5 格的站位跑」。
   */
  huntLocalCover?: boolean

  /**
   * HUNT 像素对齐（A/B，缺省 true）：站位格已被 2×2 足迹覆盖、但**像素没对齐**（|Δ| > 4px）
   * 且连续无射击解时，朝站位格迈半步、把炮口挪进正确的那一列/行。
   *
   * 依据（2026-12-12 逐帧，`hunt-g7-t4624`）：目标在 col 0，执行器停在 x=29.8px 的 2×2 覆盖位
   * （覆盖 col 0、炮口却落在 col 1），col 1 上方有砖 ⇒ 四方向 `shot-model` 全 -1，
   * 但站位判定是「覆盖格」⇒ 认为已到位，`path` 空、`moveDir` 空，**930 拍站死、0 枪**
   * （`aligned=0`）。人类在同一目标上走到 x=0 贴墙、4 枪击杀。
   * 判据必须是像素：`pickStance` 评估的是「格中心能打」，落点却可以是格内任意像素。
   */
  huntPixelAlign?: boolean

  /**
   * 贴脸无射界侧移（A/B，缺省 false）：连续 `noSolRun>=8` 且当前目标离基地 ≤8 格时，
   * 在相邻格里找「挪过去任一方向能打到它」的格，先挪一格。
   *
   * 依据（2026-12-12 g97/g129/g138）：最近 3–4 格却有 80–95 拍四向全 -1（自家环墙/基地挡），
   * 执行器在墙边反复贴墙/朝砖开火，不换一条火线。
   */
  huntNoLosStep?: boolean

  /**
   * 绕基地换侧（A/B，缺省 false）：威胁和玩家在基地两侧（水平）、威胁在逼近基地时，
   * 站位改为「威胁同侧、基地上方 3–6 格、威胁列 ±2」，先把车换到能打的一侧。
   * 只在目标数 ≤2 时启用（同 `huntBaseFallback`）。依据：g129 人类目标臂里玩家在东侧，
   * 855 在西侧拆家，玩家沿 row 20–22 绕但 180+ 拍被环墙卡住（noSol=178）。
   */
  huntSideSwitch?: boolean

  /** 危险门控：环墙剩余砖 ≤ 该值（缺省 2）且目标离基地 ≤ `huntDangerDist` 才启用上面两个修复。 */
  huntDangerRing?: number

  /** 危险门控：目标离基地的格距上限（缺省 3）。 */
  huntDangerDist?: number

  /**
   * 站位可达性（A/B，缺省 false）：`pickStance` 的候选距离改用**可走 BFS 步数**
   * （`aim.walkDistField`，砖/钢/水/基地挡），超过 `huntWalkCap` 或不可达的候选软拒绝。
   *
   * 依据（2026-12-12 终局 9 段逐拍）：`g97` 玩家 (10,22) 选到 (5,24)——曼哈顿 7、
   * 实际要绕过基地环墙；`g171` 站在 (14,15) 隔着环墙朝 7 格外的车开火；`g33` 走 20+ 格
   * 去一个永远到不了的站位。人类在同一局面都在 3–6 格、一条通的火线上打完。
   */
  huntWalkStance?: boolean

  /** 可走步数上限（缺省 12）：超过即视为「现在去不到」。 */
  huntWalkCap?: number

  /**
   * HUNT 走位用 **ETA 评分**（A/B，缺省 false）：站位分 = `最早精确命中拍 = 到达拍 + 弹飞行拍`，
   * 取代旧的 `命中面 × 100 − 曼哈顿距离`。
   *
   * 依据（2026-12-12 用户口径 + 逐帧）：旧评分里一次背击值 100 格路程 ⇒ 执行器为背击穿越半张地图
   * （`hunt1-g58-t854` 走 31 格，人类原地不动 120 拍等目标进列）。ETA 把「走过去的拍数」与
   * 「到位后几拍能打中」放在同一把尺子上，站定（到达 0 拍）与跑位能直接比。
   * 候选集同时纳入「玩家周围 4 格」——旧候选只有目标周围 5 格环，**永远选不到「原地」**。
   */
  huntStanceEta?: boolean

  /**
   * HUNT 站位用「预测轨迹 + 最早命中」决策（A/B，缺省 false）：**放弃当前打不中的枪**，
   * 改为在「停 / 8 邻域移动一格」之间比较「最早真实命中拍」，并给「被敌方炮口覆盖」的格加罚。
   *
   * 与 `huntStanceEta` 的区别：命中判定走 `predictEnemyPath`（**敌车撞墙即停**），不是匀速外推。
   * 依据：`hunt1-g58-t854` 的 `frozen=57.5` 拍解在匀速模型下作废（目标位移 65px），但目标撞到
   * 地图边界后**停在原地**，那一枪其实可算准。
   */
  huntStancePath?: boolean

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

  /** 站位滞后只在「离目标 ≤N 格」时生效（缺省 0 = 不限）。 */
  stanceHoldRange?: number
}

export interface SurvivalOptions {
  /**
   * 终局侧翼优先（缺省 true，2026-12-18 g35 录像）：清场阶段（剩余敌 ≤3）且目标
   * 没有直射基地时，优先背击/侧击站位并避开敌方子弹可命中的位置；护盾/冰冻期例外。
   * `false` = 配对旧臂。
   */
  endgameFlank?: boolean

  /**
   * 安全切入检查（缺省 true，2026-12-18 g35 录像）：按地图炮弹方向/速度过滤会命中的
   * 站位格/迈步方向；`false` = 配对旧臂。
   */
  safeEntry?: boolean

  /** G1 保命层（**缺省 false**，按 controller 构造 `opts.dodge === true` 校正；`true` = 开，`false` = 配对零点的「无 dodge」臂）。 */
  dodge?: boolean

  /** A/B：SHOOT 也走 dodge（旧臂）。缺省 false = SHOOT 站定不闪避。 */
  dodgeShoot?: boolean

  /**
   * 躲弹方向偏好「更靠近站位格」（A/B，缺省 false）：`readyMuzzleDir` 两侧都能走时，
   * 选让「到站位格的曼哈顿距离」更小的那侧，避免躲弹把车带离目标（绕远 = 段变长 = 更多暴露）。
   */
  huntEvadeMuzzleToward?: boolean

  /**
   * 枪口预判的最小距离（格，缺省 0 = 不设下限）：贴脸（≤3 格）的枪口躲不掉、也不该躲，
   * 先打完这一枪。依据（2026-12-12 hunt1 A/B）：`--evade-muzzle` 让 25 段从「60–150 拍完成」
   * 变成 240/480 拍超时（`hunt1-g36-t4315` 114→480 拍、dirFlips 0→33），全是贴脸互射段被躲弹打断节奏。
   */
  huntEvadeMuzzleMinDist?: number

  /** 枪口预判的最大距离（格，缺省 8）：更远的枪口留给「弹已在飞」的 `evadeDir` 处理。 */
  huntEvadeMuzzleCells?: number

  /** 枪口预判躲弹后握住方向的拍数（缺省 4 = 只够引擎接受转向，随后立刻回原路径）。 */
  huntEvadeMuzzleHold?: number

  /**
   * 冰面横向提交（**缺省开**；`false` 为 A/B 关断；门 = `baseFallbackActive`，与 `huntBaseFallback`
   * 同开才生效）：冰上想横向走而车身正被垂直滑行带着走时，连续按提交方向直到到达目标列/被挡
   * （最多 `HUNT_ICE_COMMIT_TICKS` 拍），不做垂向纠偏（人类「按住左等滑停」）。
   * 依据（2026-12-12 g129）：引擎轴锁要求 `|vx|>=|vy|` 才换轴，`vy` 按
   * `ICE_DECEL_TRACTION=0.05` 衰减、`vx` 单拍上限 `≈0.37` ⇒ 需连续按横向 ~20 拍；
   * 执行器每 12 拍因漂一行改按 `up` 纠偏，vy 重新拉满，永远差 1–2 拍（x 170+ 拍不动）。
   * 无门版 174 面板新增 g139/g108 两段基地被拆（`tmp/ab/ice`）；门=换侧版对 g129 无效
   * （换侧站位在北侧 row 21，横穿后打不到 row 24 的拆家车）。
   */
  huntIceCommit?: boolean

  /**
   * 残血保命优先（A/B，缺省 false）：HUNT 时若 `hp ≤ 50% maxHp`，闪避**可以覆盖开火**
   * （正常路径里 `applyEvade` 遇到「本拍已决定开火」就直接让路，等于永远不为躲弹放弃一枪）。
   *
   * 用户口径（2026-12-12）：除 defend 为残血基地挡枪外，HUNT 要尽量避免被击中；
   * 敌弹轨迹是确定性的（弹速 + 方向已知），能不能打中我是可算的，不需要概率模型。
   * 依据：x185 受击仍 2.2×（hunt1 1.39 vs 0.64），致死几何与人类同分布、次数 4×。
   */
  huntEvadeLowHp?: boolean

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

  /** 封路的「贴脸」门（缺省 0）：敌车离基地 ≤ 该格数才封路（只在真要进门时拿车身去换）。 */
  baseSealNear?: number

  /** 封路最多跨几格（缺省 0 = 不限）：只在「本来就在附近」时才挪位挡弹。 */
  baseSealMaxRun?: number
}

/** 兼容聚合：字段与旧版逐项一致（158 字段）。 */
export interface GoalControllerOptions
  extends ExecutorOptions, CombatOptions, NavigationOptions, SurvivalOptions {}

/** 目标层选项（原 AutoGoalOptions 104 字段，归入 GoalOptions）。 */
export interface GoalOptions {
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

/** 兼容聚合：工具/测试仍 import AutoGoalOptions。 */
export interface AutoGoalOptions extends GoalOptions {}

/** 冰期策略选项（5 模式 near/score/combat/underfoot/item + 阈值）。 */
export interface FreezePolicyOptions {
  /** 基地威胁半径（格）：`laneAhead ∈ {base, ring}` 且敌车离基地 ≤ 它 ⇒ P0。缺省 12（defend 族同口径）。 */
  baseThreatCells?: number

  /** 交战半径：最近敌 ≤ 它 ⇒ 交战优先。缺省 10。 */
  engageCells?: number

  /** 后期交战半径。缺省 **0**（普查：人类晚期只在 ≤6 格仍交战，且整体转向拾取/回位）。 */
  lateEngageCells?: number

  /** 拾取半径（格）。缺省 **14**（后期拾取优先；早期/中期只在没有 10 格内敌人时用作兜底）。 */
  pickupCells?: number

  /**
   * 优先级模式（A/B 用）：
   *   · `score`（缺省，2026-12-12 用户口径）：**没有固定优先级** —— 敌人/道具一起按 A* 路线长度打分，
   *     距离接近（≤`densityToleranceCells`）时选「敌人+道具更密集」的方向；
   *     中/后期给基地威胁与 freeze/fence/bomb 加距离折扣；boom 与 bonus 车有掉落权衡；
   *   · `near` / `combat` / `underfoot` / `item`：旧固定优先级臂（保留复现）。
   */
  mode?: 'score' | 'combat' | 'underfoot' | 'item' | 'near'

  /** `near` 模式的拾取半径（格）。缺省 3。 */
  pickupNearCells?: number

  /** 中期（25–66%）专用的脚边拾取半径（格）；缺省 = `pickupNearCells`（3）。 */
  midPickupNearCells?: number

  /** `score` 模式：两个候选的路线长度差 ≤ 它时，改选「周围敌人+道具更多」的那个（格）。缺省 2。 */
  densityToleranceCells?: number

  /** `score` 模式：密度统计半径（格）。缺省 3。 */
  densityRadiusCells?: number

  /** `score` 模式：中/后期给基地威胁敌人的路线折扣（格）。缺省 6。 */
  baseThreatBonusCells?: number

  /** `score` 模式：中/后期给 freeze/fence/bomb 道具的路线折扣（格）。缺省 3。 */
  specialItemBonusCells?: number

  /** `score` 模式：后期给**所有**道具的路线折扣（格）。缺省 0（A/B 用）。 */
  lateItemBonusCells?: number

  /**
   * `score` 模式：候选落在玩家当前朝向的射线走廊（横向 ≤1 格）时的路线折扣（格）。
   * 用户 2026-12-12「开火打击目标时沿火线向下一个敌人/道具靠近」的选目标版。缺省 0（A/B 用）。
   */
  lineBonusCells?: number

  /**
   * `score` 模式：敌人路线长度的折扣（格）。语义是「火线覆盖 ≈ 在目标外 2–5 格就能打」，
   * 路线到敌人格会高估击杀成本。缺省 0（A/B 用）。
   */
  enemyLenDiscountCells?: number

  /** `score` 模式：冻结道具的路线折扣（格，全期；捡到 = +20s 零风险）。缺省 2。 */
  freezeItemBonusCells?: number

  /**
   * `score` 模式：后期（剩余 ≤25%）只把**这个格距内**的敌人纳入候选（0 = 不限；
   * 基地威胁不受限）。缺省 0 = 现状（A/B 臂用）—— 2026-12-12 数据分析显示
   * score 的拾取缺口集中在冰后/晚期：晚期仍在按 A* 打分挑近敌打，而缺省臂把
   * 晚期交战半径压到 0 后专心扫道具。>0 时给「晚期先扫货」一个硬闸。
   */
  lateEnemyMaxCells?: number

  /**
   * `score` 模式：boom 与精英怪（bonus 车）的掉落权衡（格）。若最近 bonus 车的路线长度
   * ≤（boom 路线长度 + 该值），先点杀它拿掉落、再回来捡 boom；否则直接 boom 清场
   * （boom 击杀不掉道具）。缺省 2。
   */
  boomEliteMarginCells?: number

  /** 后期阈值（归一化剩余）。缺省 0.25（plan §4.2 用户先验）。 */
  lateRem?: number

  /** 早期阈值。缺省 0.66。 */
  earlyRem?: number

  /** 副目标：主目标为 HUNT 时，脚边道具（≤ 该格数）挂第二槽。缺省 2，0 = 关。 */
  secondaryPickupCells?: number

  /** 副目标：主目标为 PICKUP 时，近敌（≤ 该格数）挂第二槽。缺省 6，0 = 关。 */
  secondaryHuntCells?: number

  /**
   * **冻结道具优先**（2026-12-11 普查追加）：冰期捡到 `freeze` 道具 = `freezeTimer += 20s`，
   * 是人类冰期比执行器长的唯一来源（人类冻结段 p90 1,720 拍 vs 执行器 1,199 拍）。
   * 缺省 **true**（配对 A/B：击杀 433→449、命中 1,175→1,249、拾取 127→151、冰拍 +2.4k）。
   */
  freezeItemFirst?: boolean

  /**
   * 道具到期紧急度（拍）：`剩余寿命 − 路线耗时 ≤ 该值` 的道具插队拾取（不止冻结道具）。
   * 缺省 0 = 关。`ROUTE_TICKS_PER_CELL` 与控制器 `itemSlackTicks()` 同口径。
   */
  itemUrgencyTicks?: number

  /**
   * **顺路拾取**（并行载体，0 = 关）：主目标是 HUNT 时，若某道具满足
   * `(玩家→道具)+(道具→目标) − (玩家→目标) ≤ N`，把它并进目标集。控制器按 canonical 序
   * 把 PICKUP 排在 HUNT 前 ⇒ 先顺手捡、再回到目标，不打断主线（副槽完成率单独报）。
   */
  onRoutePickupCells?: number

  /** 跳过这些敌车 id（调度器用来跳过已判不可达的目标；只影响实体目标的候选）。 */
  skipEnemyIds?: ReadonlySet<number>
}

// ------------------------------------------------------------------ 默认值集中（P2）
// 执行器/目标层选项的缺省字面量统一放这里；字段语义见上方分组接口。
export const DEFAULT_GOAL_CONTROLLER_OPTIONS = {
  a1: true,
  avoidTankBody: false,
  baseAlert: true,
  baseFlatFace: 0,
  baseRescue: false,
  baseSeal: false,
  baseSealCells: 6,
  baseSealMaxRun: 0,
  baseSealNear: 0,
  baseSealRing: 0,
  baseSealStance: false,
  baseThreatLock: false,
  blockAim: false,
  breachFire: false,
  coverRoute: false,
  coverStop: false,
  crossWait: true,
  defendFarFallback: false,
  defendStanceLock: false,
  defendStanceStick: false,
  defendStanceWalk: 4,
  defendTargetHold: false,
  dodge: false,
  dodgeShoot: false,
  endgameFlank: true,
  faceWaitBreak: false,
  fireAdvance: false,
  fireRoute: true,
  fireStep: true,
  fireStepToward: true,
  holdFire: true,
  holdFireOpen: false,
  holdFireSafe: false,
  holdFireSlackExit: false,
  horizonTicks: 0,
  huntAnyTarget: true,
  huntBaseAhead: false,
  huntBaseAheadLock: false,
  huntBaseFallback: true,
  huntBaseFallbackDist: 8,
  huntBaseFallbackMaxGoals: 2,
  huntBaseFallbackRing: 6,
  huntBaseFallbackStrict: true,
  huntBaseFallbackTrackedDist: 14,
  huntBaseFallbackWideGoals: 2,
  huntBlockBase: 0,
  huntDangerDist: 3,
  huntDangerRing: 2,
  huntEscort: false,
  huntEvade: true,
  huntEvadeLowHp: false,
  huntEvadeMuzzle: true,
  huntEvadeMuzzleMinDist: 0,
  huntEvadeMuzzleMode: 'any',
  huntEvadeMuzzleToward: false,
  huntFaceEta: false,
  huntFaceWeight: 100,
  huntFinishW: 0,
  huntFireWorth: false,
  huntFocusBias: 0,
  huntHoldAim: false,
  huntHoldCell: false,
  huntIceCommit: true,
  huntIntercept: false,
  huntInterceptWait: 40,
  huntLaneGate: false,
  huntLocalCover: false,
  huntLoose: false,
  huntMultiCover: true,
  huntNearStance: true,
  huntNoLosStep: false,
  huntPixelAlign: true,
  huntRelaxMatch: true,
  huntSafeStance: false,
  huntSideSwitch: false,
  huntSoloTune: true,
  huntSpray: false,
  huntStanceDist: 1,
  huntStanceEta: false,
  huntStanceLock: false,
  huntStanceMax: 0,
  huntStancePath: false,
  huntStanceStick: false,
  huntTurnGate: false,
  huntWait: false,
  huntWalkCap: 12,
  huntWalkStance: false,
  huntWoundW: 0,
  laneStep: false,
  laneTiming: false,
  laneWait: false,
  leadReachCheck: true,
  muzzleGate: false,
  muzzleGateAllowBaseLane: false,
  muzzleGateMinRing: 6,
  muzzleGateTicks: 12,
  opfireHunt: true,
  opfireLateral: 1.0,
  replanEvery: 30,
  routeClear: false,
  safeEntry: true,
  shootAimNearest: false,
  shootAlignPx: false,
  shootCarve: false,
  shootFireGate: false,
  shootFireGateCells: 0,
  shootFireGateTicks: 0,
  shootFireMaxCells: 0,
  shootFireStable: 0,
  shootFireTiming: false,
  shootIdleClose: 0,
  shootIdleFace: false,
  shootLoose: true,
  shootLooseCells: 1,
  shootPreFireEntry: false,
  shootRouteFace: false,
  shootRoutePredict: false,
  shootSolutionOnly: false,
  shootSpray: false,
  shootSprayAim: false,
  shootSprayLead: 8,
  shootSprayNear: 0,
  shootSprayNorthOnly: false,
  slackCombat: true,
  stallAbandonTicks: 0,
  stanceHold: 2,
  stanceHoldRange: 8,
  stopFire: false,
  threatAvoid: true,
  threatHold: false,
  threatStep: true,
  threatStepHunt: false,
  turnDefer: true,
  turnFire: true,
  turnFireRelease: false,
  unblockStep: true,
} as const

export const DEFAULT_GOAL_OPTIONS = {
  baseLeash: true,
  closeBaseSlack: 0,
  closeBonus: 6,
  closeRadius: 5,
  huntRadius: 40,
  lastDefendFrame: -1,
  lastHitFrame: -1,
  lastShootFrame: -1,
  lastShotFrame: -1,
  lowHpRetreat: 0,
  multiHunt: 0,
  multiHuntBand: 0,
  nearBaseDist: 16,
  nearestWhenSafe: false,
  opening: false,
  openingWindow: 900,
  pickupDetour: 6,
  pickupFirstRadius: 6,
  pickupQuietBase: 12,
  pickupRadius: 8,
  pickupValueBonus: 0,
  pickupWide: 16,
  shoot: false,
  shootAfterTick: 0,
  shootAlignTakeoverOnly: false,
  shootCooldown: 60,
  shootDuel: false,
  shootDuelAligned: false,
  shootEndgameOff: 0,
  shootEntryClearBase: 0,
  shootEntryDefendHold: 0,
  shootEntryDirect: false,
  shootEntryEndgameOff: 0,
  shootEntryFreshGate: false,
  shootEntryFreshWindow: 600,
  shootEntryMaxRemaining: 0,
  shootEntryMaxRow: 24,
  shootEntryMinHp: 0,
  shootEntryMinKills: 0,
  shootEntryNearMax: 0,
  shootEntryNoLine: false,
  shootEntryNorthClear: false,
  shootEntryPick: false,
  shootEntryWalk: 5,
  shootExitDrainHorizon: 0,
  shootExitDrainMin: 0.5,
  shootExitPreBase: 0,
  shootExpectMin: 0.6,
  shootHold: false,
  shootHoldHorizon: 240,
  shootHoldMin: 0.5,
  shootHop: 0,
  shootHopMargin: 0.5,
  shootHopMinShootTicks: 90,
  shootHopTicks: 240,
  shootHorizon: 40,
  shootIntercept: false,
  shootInterceptHold: false,
  shootKeepPredict: false,
  shootMaxDist: 0,
  shootMaxHitTicks: 0,
  shootMaxTicks: 0,
  shootMode: 'spot',
  shootNearGuard: 0,
  shootOnlyPrimary: false,
  shootOpening: 1200,
  shootPickBaseW: 0.8,
  shootPickForwardW: 0,
  shootPickFutureW: 1,
  shootPickGateW: 0.5,
  shootPickLaneW: 0.8,
  shootPickMinExpect: 0,
  shootPickMinScore: 0.2,
  shootPickMuzzleAllow: 0,
  shootPickNearW: 1.2,
  shootPickNeedLine: false,
  shootPickNorthW: 1.0,
  shootPickNowW: 2.0,
  shootPickStay: false,
  shootPickStepW: 1.6,
  shootPlayerMaxBase: 0,
  shootPostDefMinHp: 0,
  shootPressureBand: 16,
  shootPressureMax: 0,
  shootQuietBase: 12,
  shootReentry: true,
  shootStaleByHit: false,
  shootStaleMaxEnemies: 999,
  shootStaleTicks: 0,
  shootStand: false,
  shootStandMaxBase: 16,
  shootStillOnly: false,
  shootWithHunt: false,
  stick: 0,
  woundedTargetW: 0,
} as const

export const DEFAULT_FREEZE_POLICY_OPTIONS = {
  baseThreatCells: 12,
  engageCells: 10,
  lateEngageCells: 0,
  pickupCells: 14,
  pickupNearCells: 3,
  midPickupNearCells: 3,
  mode: 'near' as const,
  lateRem: 0.25,
  earlyRem: 0.66,
  secondaryPickupCells: 2,
  secondaryHuntCells: 6,
  freezeItemFirst: true,
  itemUrgencyTicks: 0,
  onRoutePickupCells: 0,
  densityToleranceCells: 2,
  densityRadiusCells: 3,
  baseThreatBonusCells: 6,
  specialItemBonusCells: 3,
  freezeItemBonusCells: 2,
  lateEnemyMaxCells: 0,
  lateItemBonusCells: 0,
  lineBonusCells: 2,
  enemyLenDiscountCells: 0,
  boomEliteMarginCells: 2,
} as const
