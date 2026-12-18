/**
 * tuning.ts — 执行器的全部魔法数（格宽/朝向保持/拦截窗口/站位重算/A1 漂移）。
 *
 * 单独成文件的原因：这些值是「调过参的」，改一个就动行为；集中放一处便于对照
 * `docs/nn/p2-executor.md` 与历次 A/B 记录，避免散落在 1500 行里没人能一眼看全。
 */
import { CELL, type Direction } from '../../constants'

/** 25×25 顶点网格（`GoalToken.cell` 的域）。 */
export const N = 25

/** 清场/终局门槛：剩余敌车（含正在出生的）≤ 该值即进入终局期（与 `auto-goal.ts` 同值）。 */
export const ENDGAME_ENEMIES = 3

/** 方向最短持有拍数：> turnCooldownMs/TICK_MS（hard 的 200ms ≈ 12 拍）。 */
export const TURN_HOLD_TICKS = 13

/** 站位选择时一次换向折算多少格路（hard 的换向≈12 拍 ≈ 1.5 格，取 2）。 */
export const TURN_COST_CELLS = 2

/**
 * 路线穿砖的每边代价（`chooseAim` → `findPath({ breakBrick })`，单位 = 格路）。
 *
 * 2026-12-13：执行器修好「火线覆盖」之前，穿墙路线**执行不了**（`carvePlan` 反复横移 1px），
 * 规划侧的 5 等于免费；现在凿墙真的会发生，代价必须按实际成本算：
 * 1 格 ≈ 14 拍（1.1px/拍），一发子弹 + 枪口冷却 ≈ 10 拍 ≈ 0.7 格，再加站位暴露。
 * 值越大越像「绕行派」，越小越像「穿墙派」；两臂都跑过整局面板（见 DECISIONS）。
 */
export const BRICK_ROUTE_COST = 5

/**
 * 基地挨打后的「回防窗口」（拍）：`world.baseHp` 一掉就开这么久，窗口内放宽回防判据。
 *
 * 依据（整局 185 局，`ag-b0` = 无窗口）：拆家 44 局（人类 10）。拆家现场 p50：玩家离基地 7 格、
 * 8 格内只有 1 辆活敌、距上一次 DEFEND 49 拍；而基地从首击到被拆 p50 走了 1150 拍 ——
 * 预警时间够长，缺的是「挨打就把车叫回来」的触发。
 *
 * 剂量（同面板，alert 各档）：120 拍 = **126 胜 / 拆 40**（基线 122/44，逐局 4 进 0 出）；
 * 240 = 124/43 · 480 = 125/43 · 60 = 125/41 · 90 = 127/39（与 120 差 2 进 1 出，噪声级）。
 * 取 120 = 2 秒：够把最近的车叫回来，又不会让执行器长时间脱离目标层重规划。
 */
export const BASE_ALERT_TICKS = 120

/** 回防窗口内的「算威胁」半径（格）：离基地这之内的敌车都算威胁（不再要求它朝基地）。 */
export const BASE_ALERT_DIST = 10

/**
 * 执行器队列耗尽后的重注入阈值（拍）：目标层每 `every` 拍重算，若签名没变就不 `setGoals`；
 * 一旦执行器把队内目标全部弹空（弹槽 / 不可达 / 看门狗），同签名会让它**永久 HOLD**
 * （x202 g46：最后一辆 9431 拍、g69：7923 拍，都是「站着等冷却 → 看门狗判不可达 → 不再注入」）。
 * 连续这么多拍「目标层有目标、执行器无可执行目标」⇒ 同签名也重注入一次。
 * 取 24（≈2 个决策周期）：正常弹槽后 12 拍内就会拿到新目标，不会误触发。
 */
export const HOLD_REINJECT_TICKS = 24

/**
 * 回防窗口内的 DEFEND 站位半径（格）：平时 4（`defendStanceCell`，整局调参最优），
 * 告急时放宽——拆家局的敌车多在底行（row 24）横向游走，能打/能封的位常在第 5–7 格，
 * 4 格门会把玩家卡在原地（x202 g128：玩家 (14,21) 卡 40 拍，敌车 (19,25) 沿底行拆完）。
 * 剂量（alert 120 拍）：4 = 123 胜 / 拆 43 · **6 = 126/40** · 5 = 124/42 · 7 = 126/40 ⇒ 取 6。
 */
export const BASE_ALERT_STANCE = 6

/**
 * DEFEND 段守位半径的**远距回退**（格，A/B `defendFarFallback`）：4/6 格内找不到守位格时，
 * 用这个半径再找一次「封裸奔弹道 / 能打到威胁且不更远离基地」的格。
 *
 * 依据（x202 末 500 拍唯一「规则输、人类赢」= g178）：接管时基地 6 血，敌车 705 在 (3,24)
 * 左右贴着基地横向游走、弹道全程裸奔；玩家在 (2,19)（离第 4 列的封路格 7 格），4/6 格门
 * 找不到守位 ⇒ 回退成「追敌人格」= (2,24)，正好落在敌车**身后**（敌车向右 → 玩家在左），
 * 既挡不住弹也打不到车，787 拍后基地被拆。7 格就在门口，门却关着 —— 所以缺的不是更聪明的
 * 评分，而是「近距离没有就再看远一点」的第二道门。
 * 既然后续实测（末 500 拍 202 局同面板）**胜/拆不变**（194/8）、终局拍 mean +56、同 500 拍胜 −3
 * （5 进 2 出：g21/g161 救回、g40/g61 丢掉），本常量只作为 `defendFarFallback` 配对臂的半径，
 * 缺省关；g178 仍被拆 —— 输在判据时机与「谁先到弹道格」的竞速，不在守位半径。
 */
export const DEFEND_FAR_WALK = 12

// ---- 2026-12-08 拦截/站位（与敌人朝向、速度、玩家弹速一起算）----
export const AIM_HORIZON_TICKS = 120
/** 预测解的时限（拍）：只靠敌人匀速外推才中的方向，超出就等下一拍再判断。
 *  （2026-12-10 起这是 `lead.ts` 概率模型的兜底上限，不再是唯一判据。） */
export const AIM_PREDICT_MAX_TICKS = 10
/** 「当面命中」解的安全位移（px）：子弹飞到之前敌人位移 ≤ 此值，冻结解才仍然有效。
 *  超过它敌人已走出命中框，应改用匀速外推（提前量）解。 */
export const FROZEN_SAFE_PX = CELL / 2
/** 提前开火的最低估算命中概率（`lead.ts`）：低于它就等下一拍，别浪费子弹（bulletCap 会锁住再开火）。 */
// 长提前量放行门：1 = 只打敌人物理上无法转向的枪；0.8 = 接受模型判定 80% 可转的提前量。
// 799 窗 A/B：1→1,701 中 / 589 成；0.8→1,721 中 / 599 成（命中率 57.7%→58.5%）。
export const LEAD_MIN_PROB = 0.8
/**
 * **寻路预射的命中折价**（`shootRoutePredict`）：按敌方 `aiState.targetX/Y` 复刻它的贪心路线，
 * 再用这条路线算拦截解。路线的形状是准的，但敌方有 `routeNoise` / `CORRIDOR_ESCAPE_CHANCE`
 * 两处随机（它可能不按最优走）⇒ 用这个概率折价，排序上永远让位于「匀速直线有解」的枪。
 */
export const ROUTE_SHOT_PROB = 0.55
/** 寻路预射最多往前推几格（16 拍/格）。预测准确率随距离衰减（实测 1–4 步 59%、5–8 步 31%、
 *  9–16 步 12%），所以只用来打**近**的交会点。 */
export const ROUTE_PREDICT_STEPS = 16
/** 寻路预射只打「飞行 ≤ 这么多拍」的枪（预测误差随提前量线性放大）。 */
export const ROUTE_MAX_FLIGHT_TICKS = 12

/** SHOOT 转向优势：另一方向盲射分 ≥ 当前朝向 × 此值就先转再打（人类会为明显更好的火线转头）。 */
export const SHOOT_TURN_ADVANTAGE = 1.2
/** 下一发仍有另一方向的预判解时，转向门槛乘数（先打当前，下一发再打它）。 */
export const SHOOT_NEXT_LEAD_KEEP = 1.25
/** 下一发没有另一方向预判解时，转向门槛乘数（更愿意现在转向）。 */
export const SHOOT_NEXT_LEAD_TAKE = 0.9
/** 横穿时机模型：预测敌人中心穿过当前射线的拍，最多提前多少拍持火等待。
 *  超过它就照常盲射/转位，不为一个远期交会点站住不动。 */
export const CROSS_WAIT_MAX_TICKS = 12
export const AIM_SUBSTEPS = 2
export const AIM_DIRS: readonly Direction[] = ['up', 'down', 'left', 'right']
export const OPPOSITE: Record<Direction, Direction> = {
  up: 'down',
  down: 'up',
  left: 'right',
  right: 'left',
}
/** HUNT 站位重算间隔（拍）；敌人格/朝向变化时立即重算。 */
export const STANCE_REFRESH_TICKS = 10

/** HUNT 像素对齐的最大连续拍数（贴墙仍无解就停手，交给弹槽/换位）。 */
export const ALIGN_MAX_TICKS = 16

/**
 * ETA 站位：路程上限（拍）。
 * ⚠ 不要收得太小：目标在 16 格外时，「目标周围的环」全部超出上限 ⇒ 无候选 ⇒ 回退「追敌人格」
 * （2026-12-12 首版 90 拍：hunt1 完成率 96.3%→87.9%、拍 +19%）。
 */
export const ETA_MAX_TICKS = 420
/** 站位面门调优：只有「正面→背/侧」或站位距离 ≤ 此值时，才为更好的命中面等待。 */
export const STANCE_HOLD_NEAR = 2

/**
 * 「等更好命中面」的无进展上限（A/B，见 `GoalControllerOptions.faceWaitBreak`）：
 * 连续这么多拍既没移动也没轮到开火 ⇒ 不再等站位，就地打当前解。
 * 防的是「站位 2 格内但路径被目标车身堵死」的死锁（hunt1-g111：240 拍 0 枪）。
 */
export const FACE_WAIT_BREAK_TICKS = 10

/** A1：中心格漂移容差（格）。超过就不认为是同一个目标。 */
export const A1_DRIFT_MAX = 2
/** A1：漂移窗口的时间放宽率（拍/格）：敌人最快 ~1.5px/拍 ⇒ 1 格 ≈ 11 拍，取 8 有余量。 */
export const A1_DRIFT_TICKS_PER_CELL = 8
/** A1：时间放宽的封顶（格）。再大就不是「同一辆坦克动了」，而是匹配到别的敌人。 */
export const A1_DRIFT_AGE_MAX = 12
/** A1：连续失配拍数阈值；达到即 valid=0 弹槽。 */
export const A1_MISMATCH_PATIENCE = 3

/** 盲射得分门（`lead.blindShotScore`）：得分 ≥ 此值才在「无精确解」时开火。
 *  shoot 不要求命中，但玩家间隔 ≈48 拍 ⇒ 一发是稀缺资源，不能见谁都打。
 *
 *  2026-12-10 A/B（799 段 / 1× / 判分窗口已对齐快照拍，未含窗口后尾流）：0 = 3,102 枪 / 1,324 中 / 42.7%，
 *  0.2 = 2,015 / 1,391 / 69.0% ⇒ 空放枪既拉低命中率、又占冷却挡掉好枪，当时默认 0.2。
 *  当晚用户口径改为命中数优先后再扫：默认 0.02（见下）。0 可复现「每个合法拍都打」的旧臂。 */
// 2026-12-10 命中数优先：0.2 门只开 468 发空放（78% 命中）⇒ 对齐窗口 1,596 中；
// 0.02 门开 1,441 发空放（35% 命中）+ 长提前量 ⇒ 1,721 中（人类 1,871）。
// 见 DECISIONS §2026-12-10-hit-parity-tail-and-gate 与 reports §25。
export const BLIND_MIN_PROB = 0.02

/**
 * 顺路开火的最大纵向距离（格）。空间目标（PICKUP/NAVIGATE/DEFEND）走向目标时，
 * 只打这个距离内的敌人 —— `blindShotScore` 只看横向偏移，正前方 20 格也是满分，
 * 打远敌等于白送。2026-12-10 用户要求「去掉距离限制」，实测 26 格无上限：
 * pickup k10 179→177、总完成 547→546，比 4 格差；故保留 4 格（+ 预判开火补远处机会）。
 */
export const OPFIRE_MAX_CELLS = 5

/**
 * 顺路开火的横向容差（格）：敌人在朝向射线上、但允许有半个车身的偏差也能打。
 * 横向越大单发命中率越低（人类 ~54%），所以只在「多打」与「少送」之间取平衡。
 */
export const OPFIRE_LATERAL_CELLS = 0.75
/** 站定射击（A/B）：连续停拍上限，超过就强制走（避免退化成「等火线」）。 */
export const STOP_FIRE_MAX_RUN = 1

// ---- 2026-12-10（交火站定 holdFire）----
/**
 * 交火站定：最多为「这一发」等多少拍冷却。人类 `aim_stand` 段平均 32.2 拍
 * （550 个 pickup 片段，`tmp/standstill-outcome.ts`），但这一段里含转向与后摇；
 * 我们只等冷却本身，实测 20 拍最省：面板 1745 不变、pickup-gap 命中 220→232(+5.5%)、
 * 受击 3,598→3,254(−9.6%)。放宽到 32/40/49 命中涨到 226/234/234，但面板 1745→1740、
 * ≤1.5× 判据切片掉 0.8pp ⇒ 取 20（扫描见 `reports/pickup-holdfire-20261211.md`）。
 */
export const HOLD_FIRE_MAX_TICKS = 20
/** 触发交火站定所需的剩余路径（格）：收尾段一次站定足以把 1× 预算拖成 timeout。 */
export const HOLD_FIRE_MIN_PATH_CELLS = 4

// ---- 2026-12-10（用户「向人类表现看齐」）选路偏向交火 ----
/** A* 每格开火收益上限（步代价单位；必须 < 1，保证步代价为正、启发式不被破坏）。 */
export const FIRE_ROUTE_BONUS = 0.5 /** 候选排序里「沿途开火收益」的权重（A* 内部计价之外的二次偏好）。 */
export const FIRE_ROUTE_SCORE_K = 1

// ---- 2026-12-10（用户：结合道具倒计时，不急捡就不必赶路）----
/** 道具剩余寿命比路线预计耗时长出这么多（拍），就算「不着急」，可放开战斗节奏。 */
export const SLACK_COMBAT_TICKS = 150
/** 路线耗时估算：每格多少拍（引擎实测约 23 拍/格）。 */
export const ROUTE_TICKS_PER_CELL = 20
/**
 * 「不着急」的**宽松转向开火路径闸**（格）—— 实测比 `TURNFIRE_MIN_PATH_CELLS` 无额外收益，
 * 保留常量备后续面板复用；当前不参与决策。
 */
export const TURNFIRE_MIN_PATH_RELAXED = 2
/** 计入收益的射程（格），与顺路开火同口径。 */
export const FIRE_ROUTE_RANGE_CELLS = 4
/** 计入收益的横向容差（格）。 */
export const FIRE_ROUTE_BAND_CELLS = 0.75
/**
 * 转向开火的横向容差（格）：0.75 以内是「正打」，放宽到 1.5 是「斜向近失」——
 * 敌人只要会走进射线（`shotSolution` 会给概率），就值得为它转头。
 */
export const TURNFIRE_LATERAL_CELLS = 1.5

// ---- 2026-12-11 清路优先（routeClear）----
/** 敌车中心离路径格这么近（曼哈顿格数）算「挡在路线上」。 */
export const ROUTE_CLEAR_CELLS = 2
/** 挡路敌人的转向开火评分倍率（只影响「先打哪辆」，不改触发门槛）。 */
export const ROUTE_CLEAR_BONUS = 1.6

// ---- 2026-12-11 定时火线定价（laneTiming）----
/** 跨过 1 格宽火线需要的拍数（2×2 坦克清空足迹 ≈ 2 格）。 */
export const LANE_CROSS_TICKS = 24
/** 敌人开枪后子弹在火线里还会飞多久（拍）。 */
export const LANE_BULLET_TICKS = 12
/** 定时定价的缺省格罚（`--lane-timing` 打开且未显式给 `--lane-penalty` 时用）。 */
export const LANE_TIMING_PENALTY = 6

// ---- 2026-12-11 进火线前等安全窗口（laneWait）----
/** 只对这么近的枪口等窗口（格）：再远的射线，敌人要打中得先转过来。 */
export const LANE_WAIT_CELLS = 6
/** 枪口还剩这么多拍（含 0）就开枪 ⇒ 先等它把这一枪打出去，再跨。 */
export const LANE_WAIT_CD_MAX = 8
/** 最多等这么多拍（安全阀）：等不到窗口就照原路跨，不把预算耗在路口。 */
export const LANE_WAIT_MAX_TICKS = 12

// ---- 2026-12-12 HUNT 进线时机门（huntLaneGate）----
/**
 * 只对这么近的枪口等窗口（格）。逐弹归因（long-hunt 1,126 段配对）：执行器受击 61.6% 发生在
 * 移动中、其中 23% 是「进线 ≤2 拍就中弹」，射手 79% 是 `attackBase` ⇒ 是「跨进枪口那一刻」被打。
 */
export const HUNT_LANE_GATE_CELLS = 8
/** 枪口还剩这么多拍（含 0）就开枪 ⇒ 先停一拍等它打出去（半个 hard 冷却 ≈ 25 拍的一半）。 */
export const HUNT_LANE_GATE_READY = 6
/** 连续停的上限（安全阀）：等不到窗口就照原路跨，避免被一发给钉死在原地。 */
export const HUNT_LANE_GATE_MAX = 10

// ---- 2026-12-12 HUNT 站位时间锁（huntStanceLock）----
/**
 * 选定站位格后锁定多少拍不再重选。
 *
 * 依据（2026-12-12 逐帧 `hunt1-g94-t2854`）：执行器 `stanceCell` 在 0,9→0,10→0,14→0,3→0,4→0,5→
 * 0,6→0,8→0,10 之间跳（每 10 拍重选 + 目标每格漂移就重算），180 拍里走了 30+ 格、3 中、多次受击；
 * 人类在 (4.0,16.6) 一步不动 180 拍、5 枪 5 中 0 受击。hunt1 全语料跨格里程 exec 10,700 vs
 * 人类 5,023（2.13×）、移动拍占比 73.4% vs 53.5%（long-hunt 逐拍）。24 拍 ≈ 半次 hard 冷却。
 */
export const HUNT_STANCE_LOCK_TICKS = 24
/**
 * 锁定期间「连续无射击解」的提前解锁阈值 —— **实测不启用**：HUNT 冷却期（~49 拍）里
 * `noSolRun` 本来就会涨到 8+（冷却中每拍都算「无解」），拿它当解锁条件等于锁不生效
 * （2026-12-12：24 拍锁在 240 拍片段里命中 0 次，去掉后 230 次）。留常量给后续「按站位格
 * 是否可打」而不是「本拍有没有解」的正确判据。
 */
export const HUNT_STANCE_LOCK_UNLOCK_NOSOL = 8

/**
 * 枪口预判躲弹后「握住该方向」的拍数（缺省 4）：只够引擎接受这次转向，随后立刻回原路径。
 * 旧口径用 `TURN_HOLD_TICKS`(13) 且强制重规划 ⇒ 每次躲弹绕 13 拍，hunt1 25 段由完成变超时
 * （`hunt1-g36-t4315` 114→480 拍、0 伤害）。
 */
export const HUNT_MUZZLE_HOLD_TICKS = 4

/**
 * 枪口预判躲弹的复躲冷却（拍，缺省 45 ≈ 一次 hard 冷却）。
 *
 * 剂量扫描（2026-12-12 x185 hunt1 1,129 段配对，`--evade-muzzle --evade-muzzle-mode any`）：
 *   cd=12 → 清场 94.5% / damage 17,746 / 受击 1.24 / 振荡 33
 *   cd=30 → 95.5% / 17,114 / 1.25 / 24
 *   **cd=45 → 95.9% / 17,456 / 1.30 / 19**（基线 96.3% / 18,712 / 1.39 / 16）
 * 冷却越长，躲弹越少 ⇒ 完成率回到基线，但 damage 收益也变小。45 是「几乎免费」的甜点：
 * hunt1 −0.4pp、终局 **+0.6pp**、long-hunt 击杀持平/全清 +0.4pp，而 damage −5~8.5%、受击 −6~25%。
 * 更激进的 cd=12 能再降受击 ~5%，代价是完成率 −1.3~1.8pp（`DECISIONS §2026-12-12-hunt-muzzle-evade`）。
 */
export const HUNT_MUZZLE_CD_DEFAULT = 45

// ---- 2026-12-12 多目标火线覆盖（huntMultiCover）----
/**
 * 「能覆盖另一辆敌车」的每权重分。与 `faceScale` 同尺度：solo 档命中面 3×8=24，
 * 多目标档 3×100=300。12 = 每辆普通威胁≈半个命中面（solo）/ 威胁基地(权重 5)=60。
 */
export const HUNT_MULTI_COVER_W = 12
/** 超过这个格距的敌车不参与覆盖评分（为远车换位不值）。 */
export const HUNT_MULTI_COVER_MAX_CELLS = 12
/** 站位换「基地威胁目标」的距离上限（格）：只在它真的逼近基地时才放弃当前目标。 */
export const HUNT_BASE_THREAT_MAX_CELLS = 12
/** 基地前瞻威胁的预测拍数：按当前速度走这么多拍仍没架到基地射界 ⇒ 不算威胁。 */
export const HUNT_BASE_AHEAD_TICKS = 48
/**
 * 冰面横向提交（`huntIceCommit`）的最长拍数：提交后按同一方向连按，直到到达目标列/被挡。
 * 引擎轴锁下起步要 ~21 拍才翻轴（`vy` 按 `ICE_DECEL_TRACTION=0.05` 衰减、`vx` 单拍上限
 * `ICE_ACCEL_TRACTION×speed`）；之后跨 10 格（160px）约 160 拍 ⇒ 上限 180。
 */
export const HUNT_ICE_COMMIT_TICKS = 180
/** 冰面提交的最小垂直滑行速度（px/拍）：低于它算已停稳，不提交（同 God `iceGlideMinSpeed`）。 */
export const HUNT_ICE_COMMIT_MIN_VEL = 0.3
/** 覆盖目标缓存的重建间隔（拍）：敌车每拍都在动，太旧会选到废位。 */
export const HUNT_MULTI_COVER_REFRESH = 10

/** 候选排序里「沿途掩体收益」的权重（与 A* 内部计价并联，防止 `path.length` 把偏好抹掉）。 */
export const COVER_ROUTE_SCORE_K = 1

// ---- 2026-12-11 掩体停顿（coverStop，R13）----
/**
 * 找掩体的最大步数。逐拍实测（550 pickup）：在火线上且被看见的 27,336 拍里，
 * 一步内有掩体 383 拍（1.4%）、两步内 2,047 拍（7.5%）⇒ 只搜一步等于这个动作不可用。
 */
export const COVER_MAX_STEPS = 2

// ---- 2026-12-11 一步横向脱离火线（laneStep）----
/**
 * 只对这么近的敌方枪口让路（格）。再远的射线，敌人要打中得先转过来，不值得为它改步。
 * 逐拍对齐：受击差的根因是「走进火线的次数」，不是躲弹；这是最小代价的改步版本。
 */
export const LANE_STEP_CELLS = 6
/** 两次横移之间的最小间隔（拍）：防止「横移—路径拉回—再横移」的抖动。 */
export const LANE_STEP_COOLDOWN_TICKS = 8

// ---- 2026-12-10 转向开火（侧/背面顺路射击）----
/**
 * 侧/背面值得转头的最低命中概率（`aim.shotSolution` 口径）。
 * 0.5 = 「敌人静止且在射线上」（prob 1）或「短提前量解」（prob 1）才转头；
 * 长提前量要概率更高才值得偏离路径。
 */
export const TURNFIRE_MIN_PROB = 0.5
/** 转头后保持朝向的拍数：≥ turnCooldownMs/TICK_MS（hard 200ms ≈ 12），
 *  保证「转回原方向」这一下一定过冷却（用户口径：等转向 cooldown 结束后再转回）。 */
export const TURNFIRE_HOLD_TICKS = 13
/** 两次转头之间的最小间隔（拍）。偏小会在多敌路段反复回头（振荡），偏大会丢掉机会。 */
export const TURNFIRE_COOLDOWN_TICKS = 30
/**
 * 触发转向开火所需的**剩余路径长度下限**（格）。收尾段（剩几格）时间最紧，
 * 一次 13 拍的回头足以把 1× 预算的场景拖成 timeout；路还长时代价占比小得多。
 * 0 = 不看路径长度。
 */
export const TURNFIRE_MIN_PATH_CELLS = 4

// ---- 2026-12-11 路线避开敌车车体（`avoidTankBody`，A/B 缺省关）----
/**
 * A* 成本图里「敌车 2×2 车体」的附加代价（格）。A* 本身不看坦克，路径会直接穿过敌车；
 * 冰期 g68/g113 实测：坦克顶着唯一出口的敌车来回摆 1,200 拍、0 杀。加价后 A* 要么绕路、
 * 要么判不可达（快速弹槽换下一个目标），不再原地顶车。
 * 40 ≈ 半张图的最短路，足够让 A* 宁愿多走几格。
 */
export const TANK_BODY_PENALTY = 40
