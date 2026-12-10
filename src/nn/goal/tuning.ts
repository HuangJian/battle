/**
 * tuning.ts — 执行器的全部魔法数（格宽/朝向保持/拦截窗口/站位重算/A1 漂移）。
 *
 * 单独成文件的原因：这些值是「调过参的」，改一个就动行为；集中放一处便于对照
 * `docs/nn/p2-executor.md` 与历次 A/B 记录，避免散落在 1500 行里没人能一眼看全。
 */
import { CELL, type Direction } from '../../constants'

/** 25×25 顶点网格（`GoalToken.cell` 的域）。 */
export const N = 25

/** 方向最短持有拍数：> turnCooldownMs/TICK_MS（hard 的 200ms ≈ 12 拍）。 */
export const TURN_HOLD_TICKS = 13

/** 站位选择时一次换向折算多少格路（hard 的换向≈12 拍 ≈ 1.5 格，取 2）。 */
export const TURN_COST_CELLS = 2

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
/** 站位面门调优：只有「正面→背/侧」或站位距离 ≤ 此值时，才为更好的命中面等待。 */
export const STANCE_HOLD_NEAR = 2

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
export const OPFIRE_MAX_CELLS = 4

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
export const TURNFIRE_MIN_PATH_CELLS = 6
