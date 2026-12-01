/**
 * rollout-telemetry.ts — rollout 采集的**指标口径单一实现**（2026-11-29，plan/intent-course-full-metrics §2.1）。
 *
 * 为什么单独立家：per-tick（`export-rl-rollout.ts`）与 intent（`export-intent-rollout.ts`）
 * 两条采集腿都要写「逐局指标快照」，而列名/行宽/累加口径此前只活在 per-tick 导出器里
 * ⇒ intent 侧只能自造字段名（或干脆不写）。这里把三样东西收成一份：
 *
 * 1. **Φ 指标矩阵**（`METRICS_DIM` / `METRICS_VERSION` / `METRICS_COLUMN_NAMES` /
 *    `Telemetry` / `buildMetricsRow`）—— 从 `export-rl-rollout.ts` **逐字搬来**（行为零变化），
 *    导出器改 re-export，历史 import 面一个字不改。⚠ 它就是 `biz/reward_library.py::METRICS`
 *    的跨语言列序 oracle。
 * 2. **逐局可测子集**（`PER_GAME_KEYS` / `GameTelemetry` / `observeGame*` /
 *    `gameMetricValues`）—— 控制台行为面板与 `_PER_GAME_FIELDS` 消费的那批键，键名一律取自
 *    `METRICS_COLUMN_NAMES`（禁止自造）。
 * 3. **分敌种索引**（`ENEMY_KIND_ORDER` / `enemyKindIndex`）。
 *
 * 分层：纯观测，不写 World、不读 RNG（AGENTS §2.1/§2.3）。`GameTelemetry` 只被采集器持有，
 * 不进 `World`（§2.2）。
 */
import type { World } from '../../src/game/World'
import type { GameEvent } from '../../src/types'
import { BASE_POS, ENEMIES_PER_STAGE, GRID, START_LIVES } from '../../src/constants'
import { allEnemiesCleared } from '../../src/game/SimulationEffects'
import { nextStuckTicks, playerCenterCell } from '../../src/game/stuck-detect'
import {
  damageClusterStats,
  nearestEnemyDistPx,
  nearestPickupDist,
  playerHpRatio,
} from '../../src/nn/danger-metrics'
import { threatSplit } from '../../src/ai/god/ThreatBudget'

// ---- 41 维指标列序（MUST mirror `nn-training/biz/reward_library.py::METRICS`）----
// 改任一侧必须同步另一侧 + manifest metrics_version 不变则任何 shape[0] 下游
// 会静默错读。idx10=starsCollected 补 plan §4.1 表的空槽（连续编号 0..20）。
// idx21–28=道具流分类型计数（§9，metric v3：spawn/got × bomb/tank/freeze/shield，
// 追加在尾部，老列号不动）。idx29=puSpawnStar（v4：star 供给列，拾取列 idx10 已有）。
// idx30=clearTick（v5：敌人首次全灭的 tick，哨兵 -1 = 本局未清场）。
// idx31–38=分敌种击杀/命中（metrics v6，plan/t5-metrics-v6：kills/hits ×
// basic/fast/power/armor，追加在尾部，0–30 列号永久不动）。列序 = ENEMY_KIND_ORDER。
// idx39=puGotOther（metrics v7，plan/pickup-shaping.plan.md Phase 0 顺手项）：
//   `puGot*` 四桶只认 bomb/tank/freeze/shield，而 fence/boat/repair/emp/decoy/mine/
//   guard/frenzy/sacrifice/rewind 等类型拾取后四桶全零（x5⑩「puGot* 全零输出 bug」，
//   根因 = 未分桶的类型走输入侧却无输出侧桶）；残差桶让
//   `powerUpsCollected ≡ starsCollected + puGot{4} + puGotOther` 恒成立（可测守恒）。
//   不进任何公式（"不进训练变量"）。
// idx40=pickupDist（metrics v7 头牌列，plan/pickup-shaping.plan.md §3）：每决策步玩家
//   到最近**可达**拾取（powerUp.alive）中心格的 **BFS 路径距离**（v16 起；v7–v15 是
//   曼哈顿直距）。格可走 = 2×2 车身能覆盖（`isPassable`）；不可达/无存活拾取/玩家
//   不在场 ⇒ 哨兵 `PICKUP_DIST_SENTINEL`（-1，公式侧 where 归零）。势能法趋近塑形项
//   的量纲：墙另一侧的道具必须按绕行计，否则势能会把人钉在墙这侧。
// idx41–44=危险暴露四列（metrics v8，plan/x20-dodge-avoidance.plan.md §2）：
//   playerHpRatio（hp/maxHp，clamp01，与 obs s19 同源）· dangerTicks（累计 hpRatio<0.4 的
//   tick）· threatTicks（累计「在敌方弹道/炮口线上」的 tick，口径**冻结**在
//   `src/nn/danger-metrics.ts`；**v13 起冻/盾期豁免**，见字段注释）· dmgFirst600（tick<600 的累计承伤；`player_damage`
//   事件本就不含致死一击，见 `SimulationCombat.ts:604-609`）。与 v7 同规：**不进任何
//   现存公式**（只加观测、不改公式），但 bump METRICS_VERSION ⇒ 旧 v7 语料不兼容
//   （加载期按行宽/版本响亮报错，不静默错读）。
// idx45–49=命中方位计数（metrics v9，plan/geo-threat-instrumentation.plan.md §1.1）：
//   backHits / sideHits / frontHitsExempt / farHits / geoFallback。分类器唯一实现 =
//   `src/nn/hit-geometry.ts::classifyHit`（纯逻辑、真值表单测）。
//   · 几何取**开火时刻**的 shooter 格 + **命中时刻**的受害车快照（`enemy_hit`
//     新增 targetId/targetDir/targetX/targetY/bulletId，加法只读字段）；
//   · `farHits` = 轴向开火**物理不可能命中**的份额（开火后目标自己走进弹道），只作监视、
//     不定价。⚠ 它**不是**「非瞄准份额」的全量：地雷/牺牲等爆炸类击杀不推 `enemy_hit`
//     （全仓唯一推点 = `SimulationCombat.bulletHitsTank`）⇒ 那些击杀不落任何方位桶；
//   · **普通 front 不单列**：frontHits ≡ enemyHits − back − side − frontHitsExempt − far
//     （可测守恒；跨局对账用它，不要另立第 10 列）；
//   · `geoFallback` = bulletId 反查不到开火记录的命中数（state-init 交棒时已在飞的弹），
//     不进 front 推导，跨局对账时单独列示。
//   · 击杀**不单列**：击中即按同几何计同样激励，wKill 照旧在终点结算（plan §1.1）。
// idx50–53=穿越税观测族（metrics v9，plan §1.3）：onLaneTicks（raw 永真）·
//   onLaneExemptTicks（lane ∧ 冻/盾，**加法列**，不是从 raw 里扣）· onLaneMoveTicks
//   （在线且本 tick 中心格变化）· onLaneHoldFireTicks（在线且静止且本 tick 开火输出）。
//   公式侧净价 = `-w*d(onLaneTicks) + w*d(onLaneExemptTicks)`；四个都是累计 tick
//   计数器（Φ 逐行差分 ⇒ 直接入公式 = 每 tick 罚款且 Φ 无界，须封顶或改深度型势）。
// idx54–68=「差距四族」15 列（metrics v10，plan/metrics-v10-gap-columns.plan.md §1）：
//   54 stopTicks（本 tick **无移动输出**的累计；动作头 idx0 = STOP；评估侧同义 `getMoveDirection() === null`）·
//   55 fireHeldTicks（本 tick **开火输出为真**的累计；= `fireHeld` 的 tick 累计，不是实弹）·
//   56 idleTicks（累计 `player.moving === false`；想动被挡也计，与 export-eval-game 既有 `idleTicks` 同义）·
//   57 enemyDist（**每行采样**：最近存活**已激活**敌车中心距（px）；无车/玩家不在场 = 哨兵 -1）·
//   58 nearEnemy4Ticks（累计最近敌距 ≤ `NEAR_ENEMY_BAND_PX`（4 格 = 64px，pin 值）的 tick）·
//   59 damageBursts（相邻两笔扣血间隔 ≤ 120t 的次数；`damageClusterStats`）·
//   60 maxDamage120（任意以某笔为起点的 120t 滑窗内最大累积承伤；同上，单调）·
//   61 damageWhileLow（扣血那一刻 `playerHpRatio < 0.4` 的那部分伤害累计；
//      份额 = 本列 ÷ playerDamageTaken，离线可算）·
//   62–64 encl1Ticks/encl2Ticks/encl3pTicks（同拍与玩家**同行/同列**的敌车数
//      = 1 / = 2 / ≥ 3 的 tick 累计；谓词 = `src/nn/danger-metrics.ts::alignedEnemyCount`，
//      19px 物理带 + 轴无遮挡 + 已激活；互斥划分）·
//   65 enclMax（本局同拍包围敌数**峰值**；每行同值，单调不减；v10 批次内顺位自 idx68）。
// v10 批次内整理（未签入，允许）：移除 enclExempt1/2/3pTicks 三列；enclMax 顺位 68→65。
// idx66–73 ＝ aim-dodge-levers 8 列（plan/aim-dodge-levers.plan.md §4；v10 批次内追加）：
//   66 aimHits（玩家弹命中，含致死；开火结果族；**回写列**——信用落开火决策步）·
//   67 aimHitDistSum（Σ 命中距离（格）：开火拍玩家中心格 → 命中拍受害车中心格切比雪夫）·
//   68 aimBricks（真拆砖/破钢；`terrain_destroyed.bulletId`；一弹多格只落一次）·
//   69 aimIgnited（弹弹对消，`bullet_cancelled`；只观测）·
//   70 aimMisses（打钢未破/出界/基地/局末在飞；≡ hit 镜像，勿同腿）·
//   71 hurtWeight（敌弹火线承伤 Σ(6−x)，x≤5；结算于 player_damage/player_hit；**回写列**）·
//   72 enclWeightTicks（n≥2 ⇒ Σ max(0,5−d)；**拌入**豁免 A）·
//   73 cornerWeightTicks（四角锚点 Σ max(0,4−d)；**拌入**豁免 A）。
//   恒等式：playerShots = aimHits+aimBricks+aimIgnited+aimMisses（局末在飞归 miss）。
//   量纲：54–56/58/62–64/72–73 是累计 tick 计数器（Φ 逐行差分 ⇒ 直接入公式 = 每 tick
//   罚款且 Φ 无界）；59/60/65 单调增（差分 ≥ 0）；57 带 -1 哨兵，公式侧必须 `where` 归零；
//   66–71 是**回写列**（开火拍信用；不得当逐窗口速率用）。
// metrics v11（plan/metrics-v11-hotlane.plan.md §2，**本批只签入 2 列**）：idx74 nearSqSum ·
//   idx75 postHitLaneTicks —— 两条都是累计计数器（同 54–56 的量纲警告：直接入公式 = 每 tick
//   罚款且 Φ 无界）；两条**拌入**豁免 A（只累计非豁免拍）；74 有效半径 2 格，与 raw-only 的
//   nearEnemy4Ticks（4 格像素带）不是等比量（勿互比）。
//   ⚠ 第三列 `pickupProxMax`（原 idx76）**未签入**：§4bis.4 两条杀线在 E0 探针上命中
//   （见 plan §2.1 / §4bis 执行记录），故本批不建；常量与核一并未入本模块。
// **本常量必须与 `buildMetricsRow` 的行宽一致** —— 2026-09-12 的 P0：只改了行、没改
// 这里，`metrics.set(row, i * METRICS_DIM)` 每局越界抛 RangeError，整条采集腿零产出。
// 导出仅供测试断言行宽（tests/export-rl-rollout-metrics.test.ts）。
export const METRICS_DIM = 93
/**
 * metrics **v12**：v11 的热线族 2 列（idx74–75，plan/metrics-v11-hotlane.plan.md §2；第三列被
 * §4bis 杀线拦下）+ v12 的 freeze ∪ 道具盾窗口 3 列（idx76–78，
 * plan/nn-capability-upgrade.plan.md §4-B5）。与 Python METRICS_VERSION 同步；
 * 变更元组 = shard 格式变更（老规矩，见文件头注释）。
 *
 * ★ 2026-10-20 修正：v12 那次加列（idx76–78）**只 bump 了 Python 侧、漏了 TS** ——
 * `METRICS_DIM` 已经 79（= v12 的行宽），常量却还写 11，而两条测试也锁着 11。
 * 后果：所有新 rollout shard 的 manifest 声明 `metrics_version=11`，发布端的行宽版本门
 * （`iter_shard_dirs` → `_shard_metrics_version != METRICS_VERSION`）把**每一局都过滤掉**
 * ⇒ `[run_rl] remote it1: 无完整 shard（traj ... 空）——无法发布 job` ⇒ 三门课全部
 * `aborted ppo`，而 shard 明明已经落在 `it1/dist/self/` 里。
 */
export const METRICS_VERSION = 18
/**
 * 列名（顺序 = `buildMetricsRow` 的实现顺序，SSOT）。Python `reward_library.METRICS`
 * 必须与本数组**逐位相等**（跨语言列序 oracle，sb P2-D；tests/export-rl-rollout-metrics.test.ts）。
 * 只做顺序/命名的对账 —— 数值语义仍以 `buildMetricsRow` 为准。
 */
/**
 * ⚠ **raw-only 名单**（plan/aim-dodge-levers.plan.md §3.6，**仅审计，不得定价**）：
 * `encl1Ticks`/`encl2Ticks`/`encl3pTicks`、`nearEnemy4Ticks`、`onLaneMoveTicks`、
 * `onLaneHoldFireTicks` —— 它们是未豁免的 raw 累计（含冻/盾拍），与拌入列
 * （`enclWeightTicks`/`cornerWeightTicks`/`hurtWeight`，豁免 A）**不得直接对照**；
 * 定价请用拌入列。v9 已签入列的 raw/豁免对（`onLaneTicks`/`onLaneExemptTicks`）不受影响。
 */
export const METRICS_COLUMN_NAMES: readonly string[] = [
  'ticks',
  'kills',
  'lives',
  'playerHits',
  'playerDamageTaken',
  'playerShots',
  'enemyHits',
  'powerUpsCollected',
  'powerUpsSpawned',
  'stuckTicks',
  'starsCollected',
  'baseAlive',
  'baseWallTotal',
  'baseWallIntact',
  'basePressureSum',
  'basePressureSamples',
  'firstKillTick',
  'playerDeaths',
  'cellsVisited',
  'playerLevel',
  'enemyTotal',
  'puSpawnBomb',
  'puSpawnTank',
  'puSpawnFreeze',
  'puSpawnShield',
  'puGotBomb',
  'puGotTank',
  'puGotFreeze',
  'puGotShield',
  'puSpawnStar',
  'clearTick',
  'killsBasic',
  'killsFast',
  'killsPower',
  'killsArmor',
  'hitsBasic',
  'hitsFast',
  'hitsPower',
  'hitsArmor',
  'puGotOther',
  'pickupDist',
  'playerHpRatio',
  'dangerTicks',
  'threatTicks',
  'dmgFirst600',
  'backHits',
  'sideHits',
  'frontHitsExempt',
  'farHits',
  'geoFallback',
  'onLaneTicks',
  'onLaneExemptTicks',
  'onLaneMoveTicks',
  'onLaneHoldFireTicks',
  'stopTicks',
  'fireHeldTicks',
  'idleTicks',
  'enemyDist',
  'nearEnemy4Ticks',
  'damageBursts',
  'maxDamage120',
  'damageWhileLow',
  'encl1Ticks',
  'encl2Ticks',
  'encl3pTicks',
  'enclMax',
  'aimHits',
  'aimHitDistSum',
  'aimBricks',
  'aimIgnited',
  'aimMisses',
  'hurtWeight',
  'enclWeightTicks',
  'cornerWeightTicks',
  'nearSqSum',
  'postHitLaneTicks',
  // v6 B5（plan §4-B5）：窗口分母 + 窗内命中 + 死亡派生盾诊断。
  'freezeShieldWindowTicks',
  'hitsInFreezeShieldWindow',
  'deathDerivedShieldTicks',
  // ---- metrics v13（2026-11-01，plan/r5-next §11.3 + §5-P0-4；纯追加）----
  // 基地威胁四轴（互斥等级，`ThreatBudget::threatSplit` 唯一实现）+ 弹道两列。
  'thBreach',
  'thBreachAimed',
  'thDirect',
  'thDirectAimed',
  'thShotsAtBaseCum',
  'thBulletsAtBase',
  'thCostBreach',
  'thCostBreachAimed',
  'thCostDirect',
  'thCostDirectAimed',
  // v15：wallPressTicks（v13 判据的唯一列；累计 tick，公式侧用差分）
  'wallPressTicks',
  // v17：基地环内有敌的 tick 数（0..ticks）。用途见 docs/nn/experiments.md §161：
  // 「进来之后打不死」是 NN 与 God 差距的大头，奖励侧需要一个逐拍入侵读数。
  'baseIntruderTicks',
  // ---- metrics v18（2026-11-22，g10-press 结课 / §163）：环内**事件流**两列 ----
  // v17 的 `baseIntruderTicks/(ticks+1)` 是**比率式** ⇒ Φ 每拍增量 ∝ 1/t，罚不到后期；
  // 而比率的分母让「拖长局」也能降读数。这两列是**单调累计的计数**（每拍增量 0/1），
  // 公式侧用差分 ⇒ 每个事件恒定金额：`ringKilledCum` = 打掉一个**已经进环**的敌人的次数。
  'ringKilledCum',
  // 进环次数（同一辆车出环再进算两次；与 eval 侧 `ringIntruders` 同口径）。
  // ⚠ **只读、不上价**：给 `ring_kill_rate` 做分母（训练侧也能直接算比率），
  //   但**不要**按它扣钱——§160 补三 实测 NN 放进去的压力本来就比 God 少，罚"来"
  //   只会把它推向"追出去打"，那是 g7-def 的老毛病。
  'ringIntrudedCum',
]

/** 分敌种计数的固定顺序（与 export-eval-game.ENEMY_KIND_ORDER 同契约）。 */
export const ENEMY_KIND_ORDER = ['basic', 'fast', 'power', 'armor'] as const

/** kind → ENEMY_KIND_ORDER 下标；非敌车 kind 返回 -1（零分配热路径，AGENTS §14）。 */
export function enemyKindIndex(kind: string): number {
  switch (kind) {
    case 'basic':
      return 0
    case 'fast':
      return 1
    case 'power':
      return 2
    case 'armor':
      return 3
    default:
      return -1
  }
}

// ---- per-game telemetry（语义逐字段对齐 simulation-runner）----
export interface Telemetry {
  enemyTotal: number
  startLives: number
  playerDeaths: number
  /** 玩家被命中次数（player_hit 事件：死亡 + 星盾消耗）。玩具奖励的 w_dmg 项。 */
  playerHits: number
  /** 非致命扣血累计（player_damage 事件 damage 累计，§2.4）。 */
  playerDamageTaken: number
  playerShots: number
  powerUpsSpawned: number
  powerUpsCollected: number
  starsCollected: number
  /** 分类型掉落/拾取（道具流遥测，§9）：spawn-side 经 census 按 pu.type 计数，
   * pickup-side 经 powerup_collected 事件按 e.powerUp 计数（census 对账余量
   * 归不清类型的那笔，沿用既有保守口径）。列序见 metricsRow 尾部 idx 21–28。 */
  puSpawnBomb: number
  puSpawnTank: number
  puSpawnFreeze: number
  puSpawnShield: number
  puGotBomb: number
  puGotTank: number
  puGotFreeze: number
  puGotShield: number
  /** 残差桶（metrics v7）：拾取类型不在 {star,bomb,tank,freeze,shield} 的收集数
   * （fence/boat/repair/emp/decoy/mine/guard/frenzy/sacrifice/rewind）——
   * 让 `powerUpsCollected ≡ stars + 四桶 + 本桶` 恒成立（x5⑩ 全零 bug 的补桶）。 */
  puGotOther: number
  /** star 掉落数（c4 基线发现 star 供给不可测：拾取有列、掉落无列） */
  puSpawnStar: number
  baseWallTotal: number
  baseWallIntact: number
  basePressureSum: number
  basePressureSamples: number
  cellsVisited: Set<number>
  firstKillTick: number | undefined
  /** 敌人**首次全灭**的 tick（`allEnemiesCleared` 首次为真）；undefined = 本局未清场。
   *  2026-09-12 新增：敌人全灭后若场上还有道具会进 BONUS TIME 窗口（≈600 tick）才
   *  stage_clear，而 max_ticks 可能在窗口结束前截断。reward 侧需要「清场 tick」才能
   *  只豁免该窗口的 tick 惩罚（此前只能用 `min(ticks, wTickFree)` 近似）。
   *  与 firstKillTick 同构：标量、每行 metrics 写同值、未成立时哨兵 -1。 */
  clearTick: number | undefined
  /** 命中敌方累计（enemy_hit 事件数，含致死命中）。 */
  enemyHits: number
  /** 分敌种玩家击杀（tank_destroyed by=player，kind ∈ ENEMY_KIND_ORDER）。metrics v6。 */
  killsByKind: [number, number, number, number]
  /** 分敌种命中（enemy_hit.targetKind）。metrics v6；含致死命中。 */
  hitsByKind: [number, number, number, number]
  /** 连续「原地 + 未命中」tick 数。 */
  stuckTicks: number
  // ---- metrics v8：危险暴露（plan/x20-dodge-avoidance.plan.md §2）----
  /** 累计 `hpRatio < DANGER_HP_THRESHOLD` 的 tick（仅玩家存活时计）。 */
  dangerTicks: number
  /** 累计「在敌方弹道/炮口线上」的 tick（仅玩家存活时计）。
   *  ⚠ v9 起**谓词已改定义**（19px 带 + 无半径上限 + 判墙体遮挡）⇒ 与 v8 读数不可比。
   *  ⚠ **v13 起冻/盾期豁免**（`exposureExempt`）：冻结/道具盾起效期间**不累计**。
   *  为什么必须豁免：这条价被 guard/stuck/tempo/all/base/lam **六条腿全部定价**，
   *  而冻结期敌人打不出弹、盾期挨打不掉血 ⇒ 继续收税等于罚"窗内上前"，
   *  与 `hitsInFreezeShieldWindow`（专门奖励窗内命中）方向相反，实测表现就是"冻期也龟缩"。
   *  与同族一致：`enclWeightTicks`/`cornerWeightTicks`/`hurtWeight`/`postHitLaneTicks` 早就是拌入 A。
   *  `onLaneTicks` **不跟着改**：它是 raw 永真 + `onLaneExemptTicks` 加法列的设计（公式自己减），
   *  两套口径各有用途，别混。 */
  threatTicks: number
  /** tick < `DMG_FIRST_WINDOW_TICKS` 的累计承伤（致死一击本就不在 player_damage 里）。 */
  dmgFirst600: number
  // ---- metrics v9：命中方位计入（plan/geo-threat-instrumentation.plan.md §1.1）----
  /** 背刺命中（受害者身后开火）。 */
  backHits: number
  /** 侧击命中（含同格贴身 + 近身对角 scrum）。 */
  sideHits: number
  /** 正面命中**但冻/盾豁免**（aimed 域非 far 一律进此桶；公式侧按 back 价给）。 */
  frontHitsExempt: number
  /** 轴向开火物理不可能命中的份额（开火后目标自己走进弹道）；只观测、不定价。
   * ⚠ 不含爆炸类击杀（地雷/牺牲不走 `enemy_hit`）⇒ 不是「非瞄准份额」的全量。 */
  farHits: number
  /** bulletId 反查不到开火记录的命中数（state-init 交棒时已在飞的弹）。 */
  geoFallback: number
  // ---- metrics v9：穿越税观测族（plan §1.3）----
  /** 在线 tick 累计（raw，永真；含豁免拍）。 */
  onLaneTicks: number
  /** 在线 ∧ 冻/盾 的 tick 累计（raw 的**子集**，加法列）。 */
  onLaneExemptTicks: number
  /** 在线 ∧ 本 tick 中心格变化。 */
  onLaneMoveTicks: number
  /** 在线 ∧ 静止 ∧ 本 tick 开火输出（架枪直读，反证门用）。 */
  onLaneHoldFireTicks: number
  // ---- metrics v10：差距四族（plan/metrics-v10-gap-columns.plan.md §1）----
  /** 累计「本 tick 无移动输出」（动作头 idx0 = STOP，held 到下一决策步）。 */
  stopTicks: number
  /** 累计「本 tick 开火输出为真」（fire head held；非 `bullet_fired` 实弹）。 */
  fireHeldTicks: number
  /** 累计 `player.moving === false`（想动被地形挡也计）。 */
  idleTicks: number
  /** 累计「最近敌距 ≤ `NEAR_ENEMY_BAND_PX`」的 tick（玩家存活 ∧ 有已激活敌车）。 */
  nearEnemy4Ticks: number
  /** 扣血那一刻 `playerHpRatio < DANGER_HP_THRESHOLD` 的伤害累计（份额分母 = playerDamageTaken）。 */
  damageWhileLow: number
  /** 扣血事件 tick（升序，事件属 t-1；`damageClusterStats` 用它算 bursts/max120）。 */
  damageTicks: number[]
  /** 扣血事件伤害量（与 `damageTicks` 同长同序）。 */
  damageAmounts: number[]
  /** 同拍包围敌车数 = 1 / = 2 / ≥ 3 的 tick 累计（互斥划分）。 */
  encl1Ticks: number
  encl2Ticks: number
  encl3pTicks: number
  /** 本局同拍包围敌数峰值（每行同值，单调不减；v10 批次内顺位 idx65）。 */
  enclMax: number
  // ---- aim-dodge-levers：开火结果族 + 承伤族 + 暴露杠杆（plan/aim-dodge-levers.plan.md §4）----
  /** 玩家弹命中（含致死）；**回写列**（信用落开火决策步）。恒等式左端 = playerShots。 */
  aimHits: number
  /** Σ 命中距离（格；开火拍玩家中心格→命中拍受害车中心格，切比雪夫）。 */
  aimHitDistSum: number
  /** 真拆砖/破钢数（`terrain_destroyed.bulletId`；一弹多格只结算一次）。rung 空场恒 0。 */
  aimBricks: number
  /** 弹弹对消数（`bullet_cancelled`；只观测）。 */
  aimIgnited: number
  /** 未命中且未破坏数（打钢未破/出界/基地/局末在飞；≡ hit 镜像）。 */
  aimMisses: number
  /** 敌弹火线承伤 Σ max(0,6−x)（x≤5；结算于击伤拍；**回写列**；A 拌入）。 */
  hurtWeight: number
  /** 被包围距离加权 tick 累计（n≥2 ⇒ Σ max(0,5−d)；**拌入**豁免 A）。 */
  enclWeightTicks: number
  /** 角落距离加权 tick 累计（Σ max(0,4−d)，d≤3；**拌入**豁免 A）。 */
  cornerWeightTicks: number
  // ---- metrics v11：热线族 2 列（plan/metrics-v11-hotlane.plan.md §2；idx74–75）----
  /** 全敌 Σ(K_NEAR_SQ−d)²（d ≤ 3 格切比雪夫；**有效 2 格**）；**拌入**豁免 A。 */
  nearSqSum: number
  /** 被击中后仍留在该源火线轴上的 tick 累计（整数轴；窗关 = 源转向/死亡/局终；**拌入**豁免 A）。 */
  postHitLaneTicks: number
  // ---- B5（plan §4-B5）：窗口三列 ----
  /** `freeze ∪ 道具盾` 的 tick 累计（**已剔**复活盾与星盾 grace）。奖励分母。 */
  freezeShieldWindowTicks: number
  /** 上述窗口内玩家命中敌车的次数（按命中拍归属）。 */
  hitsInFreezeShieldWindow: number
  /** 死亡派生盾（复活盾 + star-shield grace）的 tick 累计；只判读，不进奖励。 */
  deathDerivedShieldTicks: number
  // ---- metrics v13（2026-11-01；plan/r5-next §5-P0-4 / §11.3）----
  /** **真·累计**卡墙拍（idx9 `stuckTicks` 是"当前连续段"，不是累计；报告侧另有 `stuckMax`）。 */
  stuckTicksCum: number
  /** 非 hold、想走、本 tick 零位移、且已提交朝向的前脸被地形挡的拍数。 */
  wallPressTicks: number
  /** v17：基地环内（≤`BASE_INTRUDER_CELLS` 格）有存活敌的 tick 数（0..ticks）。 */
  baseIntruderTicks: number
  /** v18：打掉「已进环的敌人」的次数（单调；进环过的车才计，出环后再杀不计）。 */
  ringKilledCum: number
  /** v18：进环次数（同一辆车出环再进算两次；只读，不上价）。 */
  ringIntrudedCum: number
  /** 请求方向 ≠ 已提交朝向（转向被冷却按回）的拍数。 */
  cooldownRejectTicks: number
  /** 累计「敌弹朝鹰/环墙发射」次数（按弹 id 去重，见 `seenBaseBulletIds`）。 */
  thShotsAtBaseCum: number
  /** v13：四档**累计成本流**（每决策步增量 = `min(2, 当前计数)`，单调）。
   *  为什么必须是累计：`r[i] = Φ[i+1]−Φ[i]` ⇒ 瞬时计数写进 Φ 只在进入/离开跳一次，
   *  持续暴露的每步 r 恒为 0（实测 120 拍 sum(r)=0.000）。 */
  thCostBreach: number
  thCostBreachAimed: number
  thCostDirect: number
  thCostDirectAimed: number
}

export function countBaseWall(world: World): number {
  // 与 runner 的 countBaseWall 同一环格定义（8 格保护圈，brick/steel 算完整）。
  const bc = BASE_POS.col
  const br = BASE_POS.row
  let n = 0
  for (let col = bc - 1; col <= bc + 2; col++) {
    if (isSolid(world, col, br - 1)) n++
  }
  for (let row = br; row <= br + 1; row++) {
    if (isSolid(world, bc - 1, row)) n++
    if (isSolid(world, bc + 2, row)) n++
  }
  return n
}

function isSolid(world: World, col: number, row: number): boolean {
  const t = world.tileMap.get(col, row)
  return t === 'brick' || t === 'steel'
}

/** aim-dodge-levers 新列下标（与 `buildMetricsRow` / `METRICS_COLUMN_NAMES` 同序）。 */
export const AIM_COL = {
  hits: 66,
  dist: 67,
  bricks: 68,
  ignited: 69,
  misses: 70,
  hurt: 71,
  encl: 72,
  corner: 73,
} as const

/** 回写补丁（内部/测试共用形状）：`[from, to)` 行区间内 `rows[i][col] += delta`。 */
export interface SuffixPatch {
  col: number
  from: number
  to: number
  delta: number
}

/**
 * 回写补丁应用（纯函数；plan/aim-dodge-levers.plan.md §3.4/§7.1）。
 *
 * 区间补丁 = 「后缀累加」的等价位实现：`[from, to)` 是结算时**已经推出去**的行
 * （开火行之后 … 结算行），这些行补 delta；其后的行由 `buildMetricsRow` 读 tel
 * （结算时已 +delta）自然携带。打包前调用一次 ⇒ 开火行之后的所有行都含该结算，
 * `r[fireRow] = Φ[fireRow+1] − Φ[fireRow]` 拿到信用（§3.4）。
 *
 * `to` 允许超出 `rows.length`（结算晚于终局行边界的历史补丁）⇒ 内部 clamp，不抛不越界。
 * 纯函数：只改 `rows[i][col]`，不读 world / RNG（回写不进 `tickHash`，§3.4）。
 */
export function applySuffixPatches(rows: number[][], patches: ReadonlyArray<SuffixPatch>): void {
  const n = rows.length
  for (let pi = 0; pi < patches.length; pi++) {
    const p = patches[pi]
    const end = p.to < n ? p.to : n
    for (let i = p.from; i < end; i++) rows[i][p.col] += p.delta
  }
}

/**
 * 单行 metrics 快照（列序 = 文件头 `METRICS_DIM` 的 SSOT 实现）。
 *
 * 语义 = 旧 countersPhi 的同刻状态（tick t 决策前）；行宽必须恒为 `METRICS_DIM`。
 * 提为模块级导出函数（而非 `runOne` 内的闭包）只为让测试能直接断言行宽 —— 这条
 * 断言正是 2026-09-12 那次「加列忘改 `METRICS_DIM`」P0 的护栏。
 */
export function buildMetricsRow(t: number, world: World, tel: Telemetry): number[] {
  tel.baseWallIntact = countBaseWall(world) // 与旧 countersPhi 同侧效应
  // v13：基地威胁四轴 + 在飞弹（每行算一次；≤4 车 + 少量弹，零热路径压力）。
  const split = threatSplit(world)
  // v13：四档**累计成本流**。增量按**决策步**（本函数每次调用 = 一个决策快照）——
  // 生产列只能落在这里，逐拍累加会差 K 倍（plan §3.3 的 10× 教训）。
  tel.thCostBreach += Math.min(2, split.breach)
  tel.thCostBreachAimed += Math.min(2, split.breachAimed)
  tel.thCostDirect += Math.min(2, split.direct)
  tel.thCostDirectAimed += Math.min(2, split.directAimed)
  // 伤害成簇（v10）：两类读数都由事件序列一次算出（单调增，零分配；见 danger-metrics）。
  const rowDamage = damageClusterStats(tel.damageTicks, tel.damageAmounts)
  return [
    t, // 0 ticks
    world.killCount, // 1 kills
    world.lives, // 2 lives
    tel.playerHits, // 3 playerHits
    tel.playerDamageTaken, // 4 playerDamageTaken
    tel.playerShots, // 5 playerShots
    tel.enemyHits, // 6 enemyHits
    tel.powerUpsCollected, // 7 powerUpsCollected
    tel.powerUpsSpawned, // 8 powerUpsSpawned
    tel.stuckTicks, // 9 stuckTicks
    tel.starsCollected, // 10 starsCollected
    world.tileMap.isBaseDestroyed() ? 0 : 1, // 11 baseAlive
    tel.baseWallTotal, // 12 baseWallTotal
    tel.baseWallIntact, // 13 baseWallIntact
    tel.basePressureSum, // 14 basePressureSum
    tel.basePressureSamples, // 15 basePressureSamples
    tel.firstKillTick === undefined ? -1 : tel.firstKillTick, // 16 firstKillTick（哨兵 -1）
    tel.playerDeaths, // 17 playerDeaths
    tel.cellsVisited.size, // 18 cellsVisited
    world.playerLevel, // 19 playerLevel
    tel.enemyTotal, // 20 enemyTotal
    tel.puSpawnBomb, // 21 puSpawnBomb
    tel.puSpawnTank, // 22 puSpawnTank
    tel.puSpawnFreeze, // 23 puSpawnFreeze
    tel.puSpawnShield, // 24 puSpawnShield
    tel.puGotBomb, // 25 puGotBomb
    tel.puGotTank, // 26 puGotTank
    tel.puGotFreeze, // 27 puGotFreeze
    tel.puGotShield, // 28 puGotShield
    tel.puSpawnStar, // 29 puSpawnStar
    tel.clearTick === undefined ? -1 : tel.clearTick, // 30 clearTick（v5；-1 = 未清场）
    tel.killsByKind[0], // 31 killsBasic
    tel.killsByKind[1], // 32 killsFast
    tel.killsByKind[2], // 33 killsPower
    tel.killsByKind[3], // 34 killsArmor
    tel.hitsByKind[0], // 35 hitsBasic
    tel.hitsByKind[1], // 36 hitsFast
    tel.hitsByKind[2], // 37 hitsPower
    tel.hitsByKind[3], // 38 hitsArmor
    tel.puGotOther, // 39 puGotOther（v7：四桶外拾取残差，x5⑩ 全零 bug 补桶）
    nearestPickupDist(world), // 40 pickupDist（v16：最近可达拾取中心格的 BFS 路径距离，哨兵 -1）
    playerHpRatio(world), // 41 playerHpRatio（v8：hp/maxHp，clamp01；玩家不在场 = 0）
    tel.dangerTicks, // 42 dangerTicks（v8：累计 hpRatio<0.4 的 tick）
    tel.threatTicks, // 43 threatTicks（v9 改定义：19px 带 + 无半径 + 判遮挡；v13 起冻/盾期豁免）
    tel.dmgFirst600, // 44 dmgFirst600（v8：tick<600 的累计承伤，不含致死一击）
    tel.backHits, // 45 backHits（v9：背刺命中）
    tel.sideHits, // 46 sideHits（v9：侧击命中，含同格 + scrum）
    tel.frontHitsExempt, // 47 frontHitsExempt（v9：正面的冻/盾豁免桶）
    tel.farHits, // 48 farHits（v9：轴向打不到的炸弹/流弹份额，不定价）
    tel.geoFallback, // 49 geoFallback（v9：开火记录反查失败数，不进 front 推导）
    tel.onLaneTicks, // 50 onLaneTicks（v9：在线 tick raw）
    tel.onLaneExemptTicks, // 51 onLaneExemptTicks（v9：raw 的冻/盾子集）
    tel.onLaneMoveTicks, // 52 onLaneMoveTicks（v9：在线且中心格变化）
    tel.onLaneHoldFireTicks, // 53 onLaneHoldFireTicks（v9：在线且静止且开火）
    tel.stopTicks, // 54 stopTicks（v10：本 tick 无移动输出的累计）
    tel.fireHeldTicks, // 55 fireHeldTicks（v10：本 tick 开火输出为真）
    tel.idleTicks, // 56 idleTicks（v10：player.moving === false）
    nearestEnemyDistPx(world), // 57 enemyDist（v10：最近已激活敌车距离 px；哨兵 -1）
    tel.nearEnemy4Ticks, // 58 nearEnemy4Ticks（v10：最近敌距 ≤ 4 格）
    rowDamage.bursts, // 59 damageBursts（v10：相邻扣血 ≤120t 的次数）
    rowDamage.max120, // 60 maxDamage120（v10：120t 滑窗最大承伤）
    tel.damageWhileLow, // 61 damageWhileLow（v10：低血期承伤；份额分母 = idx4）
    tel.encl1Ticks, // 62 encl1Ticks（v10：同拍同行/同列敌车 = 1）
    tel.encl2Ticks, // 63 encl2Ticks（v10：= 2）
    tel.encl3pTicks, // 64 encl3pTicks（v10：≥ 3）
    tel.enclMax, // 65 enclMax（v10 批次内顺位自 68）
    tel.aimHits, // 66 aimHits（aim-dodge：命中，含致死；回写列——补丁见 §3.4）
    tel.aimHitDistSum, // 67 aimHitDistSum（aim-dodge：Σ 命中距离（格））
    tel.aimBricks, // 68 aimBricks（aim-dodge：真拆砖/破钢）
    tel.aimIgnited, // 69 aimIgnited（aim-dodge：对消；只观测）
    tel.aimMisses, // 70 aimMisses（aim-dodge：未命中一律 miss，含局末在飞）
    tel.hurtWeight, // 71 hurtWeight（aim-dodge：敌弹火线承伤；回写列）
    tel.enclWeightTicks, // 72 enclWeightTicks（aim-dodge：n≥2 ⇒ Σ max(0,5−d)；拌入 A）
    tel.cornerWeightTicks, // 73 cornerWeightTicks（aim-dodge：Σ max(0,4−d)；拌入 A）
    tel.nearSqSum, // 74 nearSqSum（v11：全敌 Σ(3−d)²；拌入 A）
    tel.postHitLaneTicks, // 75 postHitLaneTicks（v11：热线窗停留 tick；拌入 A）
    tel.freezeShieldWindowTicks, // 76 B5：freeze ∪ 道具盾拍（剔死亡派生盾）
    tel.hitsInFreezeShieldWindow, // 77 B5：窗内命中敌车（分母 = idx76）
    tel.deathDerivedShieldTicks, // 78 B5：复活盾 + 星盾 grace 拍（诊断）
    // ---- metrics v13（2026-11-01，plan/r5-next §11.3）：基地威胁四轴 + 弹道 ----
    split.breach, // 79 thBreach：只有破墙射界、炮口未对准
    split.breachAimed, // 80 thBreachAimed：破墙射界 + 已对准
    split.direct, // 81 thDirect：直击射界、炮口未对准
    split.directAimed, // 82 thDirectAimed：直击射界 + 已对准
    tel.thShotsAtBaseCum, // 83 thShotsAtBaseCum：累计朝鹰/环墙发射（单调）
    split.bulletsAtBase, // 84 thBulletsAtBase：当前在飞（只观测，不上价）
    // ---- v13 追加（idx85–88）：四档累计成本流（E-BT 的定价输入）----
    tel.thCostBreach, // 85
    tel.thCostBreachAimed, // 86
    tel.thCostDirect, // 87
    tel.thCostDirectAimed, // 88
    tel.wallPressTicks, // 89（v15：逐 tick 累计，公式侧用差分/速率）
    tel.baseIntruderTicks, // 90（v17：基地环内有敌的 tick 数；与 eval 侧 ringIntruders 同环）
    tel.ringKilledCum, // 91（v18：环内击杀次数；累计计数，公式侧差分 = 每杀恒定金额）
    tel.ringIntrudedCum, // 92（v18：进环次数；只读，做 ring_kill_rate 的分母）
  ]
}

// ============================================================================
// 逐局可测子集（intent / per-tick 共用的「单局画像」口径）
// ============================================================================

/**
 * 每局可测的指标键 = 控制台行为面板（`dashboard/src/web/view/behavior-metrics.ts`）
 * 与 `worker/reports.py::_PER_GAME_FIELDS` 消费的那批列。**键名必须来自
 * `METRICS_COLUMN_NAMES`**（tests/sim/rollout-telemetry.test.ts 逐位断言）——
 * 自造字段名会让读方静默丢列。
 *
 * 刻意不含 Φ 专属的暴露/穿越/回写族（`thCost*`/`aim*`/`onLane*` …）：intent 的奖励是
 * `intent-window-v1`，没有这些读数，硬填只会写伪值（缺读数 = 字典里没有该键）。
 */
export const PER_GAME_KEYS = [
  'ticks',
  'kills',
  'lives',
  'playerHits',
  'playerDamageTaken',
  'playerShots',
  'enemyHits',
  'powerUpsCollected',
  'powerUpsSpawned',
  'stuckTicks',
  'starsCollected',
  'baseAlive',
  'baseWallTotal',
  'baseWallIntact',
  'basePressureSum',
  'basePressureSamples',
  'firstKillTick',
  'playerDeaths',
  'cellsVisited',
  'playerLevel',
  'enemyTotal',
  'puSpawnBomb',
  'puSpawnTank',
  'puSpawnFreeze',
  'puSpawnShield',
  'puGotBomb',
  'puGotTank',
  'puGotFreeze',
  'puGotShield',
  'puSpawnStar',
  'clearTick',
  'killsBasic',
  'killsFast',
  'killsPower',
  'killsArmor',
  'hitsBasic',
  'hitsFast',
  'hitsPower',
  'hitsArmor',
  'puGotOther',
  'pickupDist',
  'playerHpRatio',
] as const

/** 逐局累加器（只被采集器持有，不进 World —— AGENTS §2.2）。 */
export interface GameTelemetry {
  enemyTotal: number
  startLives: number
  playerHits: number
  playerDamageTaken: number
  playerShots: number
  enemyHits: number
  powerUpsCollected: number
  powerUpsSpawned: number
  starsCollected: number
  puSpawnBomb: number
  puSpawnTank: number
  puSpawnFreeze: number
  puSpawnShield: number
  puSpawnStar: number
  puGotBomb: number
  puGotTank: number
  puGotFreeze: number
  puGotShield: number
  puGotOther: number
  playerDeaths: number
  stuckTicks: number
  baseWallTotal: number
  baseWallIntact: number
  basePressureSum: number
  basePressureSamples: number
  cellsVisited: Set<number>
  firstKillTick: number | undefined
  clearTick: number | undefined
  killsByKind: [number, number, number, number]
  hitsByKind: [number, number, number, number]
  /** 上一 tick 的玩家中心格（停滞判定用；首 tick null）。 */
  prevCell: { col: number; row: number } | null
  /** power-up census：见过的 id / 上一 tick 存活 id（同 tick 拾取对账）。 */
  seenPuIds: Set<number>
  prevLivePuIds: Set<number>
}

/** 新建逐局累加器（初值取关卡/难度；`baseWallTotal` = 开局环墙格数）。 */
export function createGameTelemetry(world: World, stage: unknown): GameTelemetry {
  const initialWall = countBaseWall(world)
  return {
    enemyTotal: (stage as { enemyCount?: number } | null)?.enemyCount ?? ENEMIES_PER_STAGE,
    startLives: world.difficulty?.startLives ?? START_LIVES,
    playerHits: 0,
    playerDamageTaken: 0,
    playerShots: 0,
    enemyHits: 0,
    powerUpsCollected: 0,
    powerUpsSpawned: 0,
    starsCollected: 0,
    puSpawnBomb: 0,
    puSpawnTank: 0,
    puSpawnFreeze: 0,
    puSpawnShield: 0,
    puSpawnStar: 0,
    puGotBomb: 0,
    puGotTank: 0,
    puGotFreeze: 0,
    puGotShield: 0,
    puGotOther: 0,
    playerDeaths: 0,
    stuckTicks: 0,
    baseWallTotal: initialWall,
    baseWallIntact: initialWall,
    basePressureSum: 0,
    basePressureSamples: 0,
    cellsVisited: new Set<number>(),
    firstKillTick: undefined,
    clearTick: undefined,
    killsByKind: [0, 0, 0, 0],
    hitsByKind: [0, 0, 0, 0],
    prevCell: null,
    seenPuIds: new Set<number>(),
    prevLivePuIds: new Set<number>(),
  }
}

/** 事件环的当拍读数（`observeGameTick` 的输入）。 */
export interface GameEventTally {
  /** 本 tick 拾取数（census 对账用）。 */
  collectedThisTick: number
  /** 本 tick 是否命中敌车（停滞判定用）。 */
  hitEnemyThisTick: boolean
}

/**
 * 新建 per-decision **全量** `Telemetry`（`buildMetricsRow` 的 Φ 输入）。
 *
 * 与 `createGameTelemetry`（逐局可测子集）分开：这里还要危险暴露 / 瞄准几何 /
 * 基地威胁成本一族。初值口径 = 历史 `export-rl-rollout.runOne` 的内联初始化，
 * 逐字段一致（`startLives` 取**当前** `world.lives` —— state-init 交棒后可能已非难度初值）。
 */
export function createTelemetry(world: World, stage: unknown): Telemetry {
  const wall = countBaseWall(world)
  return {
    enemyTotal: (stage as { enemyCount?: number } | null)?.enemyCount ?? ENEMIES_PER_STAGE,
    startLives: world.lives,
    playerDeaths: 0,
    playerHits: 0,
    playerDamageTaken: 0,
    playerShots: 0,
    powerUpsSpawned: 0,
    powerUpsCollected: 0,
    starsCollected: 0,
    puSpawnBomb: 0,
    puSpawnTank: 0,
    puSpawnFreeze: 0,
    puSpawnShield: 0,
    puGotBomb: 0,
    puGotTank: 0,
    puGotFreeze: 0,
    puGotShield: 0,
    puGotOther: 0,
    puSpawnStar: 0,
    baseWallTotal: wall,
    baseWallIntact: wall,
    basePressureSum: 0,
    basePressureSamples: 0,
    cellsVisited: new Set<number>(),
    firstKillTick: undefined,
    clearTick: undefined,
    enemyHits: 0,
    killsByKind: [0, 0, 0, 0],
    hitsByKind: [0, 0, 0, 0],
    stuckTicks: 0,
    dangerTicks: 0,
    threatTicks: 0,
    dmgFirst600: 0,
    backHits: 0,
    sideHits: 0,
    frontHitsExempt: 0,
    farHits: 0,
    geoFallback: 0,
    onLaneTicks: 0,
    onLaneExemptTicks: 0,
    onLaneMoveTicks: 0,
    onLaneHoldFireTicks: 0,
    stopTicks: 0,
    fireHeldTicks: 0,
    idleTicks: 0,
    nearEnemy4Ticks: 0,
    damageWhileLow: 0,
    damageTicks: [],
    damageAmounts: [],
    encl1Ticks: 0,
    encl2Ticks: 0,
    encl3pTicks: 0,
    enclMax: 0,
    aimHits: 0,
    aimHitDistSum: 0,
    aimBricks: 0,
    aimIgnited: 0,
    aimMisses: 0,
    hurtWeight: 0,
    enclWeightTicks: 0,
    cornerWeightTicks: 0,
    nearSqSum: 0,
    postHitLaneTicks: 0,
    freezeShieldWindowTicks: 0,
    hitsInFreezeShieldWindow: 0,
    deathDerivedShieldTicks: 0,
    stuckTicksCum: 0,
    wallPressTicks: 0,
    baseIntruderTicks: 0,
    ringKilledCum: 0,
    ringIntrudedCum: 0,
    cooldownRejectTicks: 0,
    thShotsAtBaseCum: 0,
    thCostBreach: 0,
    thCostBreachAimed: 0,
    thCostDirect: 0,
    thCostDirectAimed: 0,
  }
}

/**
 * 消费一 tick 的事件（`world.consumeEvents()`）并累加逐局计数。
 *
 * 与 per-tick 导出器的历史口径逐字段一致（击杀/阵亡/开火/扣血/命中/拾取分型）：
 * `tank_destroyed.by === 'player'` 之外**不**计击杀（bomb 清屏走 `recordEnemyKill`、
 * 不推事件——这是已知缺口，两侧同口径，不要在这里补）。
 */
export function observeGameEvents(
  t: GameTelemetry,
  events: Iterable<GameEvent>,
  tick: number,
): GameEventTally {
  let collectedThisTick = 0
  let hitEnemyThisTick = false
  for (const e of events) {
    if (e.type === 'tank_destroyed') {
      if (e.by === 'player') {
        // 事件属 tick `t-1`（消费时刻已推进一拍，与 per-tick 导出器同口径）。
        if (t.firstKillTick === undefined) t.firstKillTick = tick - 1
        if (e.tank.allegiance === 'enemy') {
          const ki = enemyKindIndex(e.tank.kind)
          if (ki >= 0) t.killsByKind[ki]++
        }
      }
      if (e.tank.isPlayer) t.playerDeaths++
    } else if (e.type === 'player_hit') {
      t.playerHits++
    } else if (e.type === 'player_damage') {
      t.playerDamageTaken += e.damage
    } else if (e.type === 'bullet_fired') {
      if (e.bullet.isPlayer) t.playerShots++
    } else if (e.type === 'enemy_hit') {
      t.enemyHits++
      hitEnemyThisTick = true
      const ki = enemyKindIndex(e.targetKind)
      if (ki >= 0) t.hitsByKind[ki]++
    } else if (e.type === 'powerup_collected') {
      collectedThisTick++
      t.powerUpsCollected++
      if (e.powerUp === 'star') t.starsCollected++
      else if (e.powerUp === 'bomb') t.puGotBomb++
      else if (e.powerUp === 'tank') t.puGotTank++
      else if (e.powerUp === 'freeze') t.puGotFreeze++
      else if (e.powerUp === 'shield') t.puGotShield++
      else t.puGotOther++
    }
  }
  return { collectedThisTick, hitEnemyThisTick }
}

/**
 * 逐 tick 收尾：停滞/到访格/清场 tick/基地环墙 + power-up census。
 *
 * `pressure` = 本 tick 的基地压力采样（per-tick 用 `-potential`，与 scoreRun 的
 * `basePressureMean` 同源；不传则 0，只累加样本数）。
 */
export function observeGameTick(
  t: GameTelemetry,
  world: World,
  tally: GameEventTally,
  opts: { tick: number; pressure?: number } = { tick: 0 },
): void {
  const player = world.player
  const cell = playerCenterCell(player ?? null)
  if (player?.alive) {
    // 停滞（`src/game/stuck-detect.ts` 同源）：存活 ∧ 中心格不变 ∧ 本 tick 未命中。
    t.stuckTicks = nextStuckTicks(t.stuckTicks, true, cell, t.prevCell, tally.hitEnemyThisTick)
    if (cell) {
      t.cellsVisited.add(cell.row * GRID + cell.col)
    }
  } else {
    t.stuckTicks = 0
  }
  t.prevCell = cell

  // power-up census（seen-ids + 同 tick 拾取对账；与 per-tick 导出器逐字同口径）。
  const live = new Set<number>()
  for (const pu of world.powerUps) {
    live.add(pu.id)
    if (!t.seenPuIds.has(pu.id)) {
      t.seenPuIds.add(pu.id)
      t.powerUpsSpawned++
      const kind = pu.type
      if (kind === 'bomb') t.puSpawnBomb++
      else if (kind === 'tank') t.puSpawnTank++
      else if (kind === 'freeze') t.puSpawnFreeze++
      else if (kind === 'shield') t.puSpawnShield++
      else if (kind === 'star') t.puSpawnStar++
    }
  }
  let vanished = 0
  for (const id of t.prevLivePuIds) if (!live.has(id)) vanished++
  t.powerUpsSpawned += Math.max(0, tally.collectedThisTick - vanished)
  t.prevLivePuIds = live

  t.baseWallIntact = countBaseWall(world)
  t.basePressureSum += opts.pressure ?? 0
  t.basePressureSamples++
  if (t.clearTick === undefined && allEnemiesCleared(world)) t.clearTick = opts.tick
}

/**
 * 收局快照 → `metricValues`（canonical 列名；**缺读数不进字典**，不写 0）。
 *
 * `ticks` / `lives` / `playerLevel` / `baseAlive` 取终局 World（与 per-tick 的终局行同源），
 * `pickupDist` / `playerHpRatio` 取终局采样（哨兵 -1 / 0 的口径由 danger-metrics 定义）。
 */
export function gameMetricValues(
  t: GameTelemetry,
  world: World,
  ticks: number,
): Record<string, number> {
  const out: Record<string, number> = {
    ticks,
    kills: world.killCount,
    lives: world.lives,
    playerHits: t.playerHits,
    playerDamageTaken: t.playerDamageTaken,
    playerShots: t.playerShots,
    enemyHits: t.enemyHits,
    powerUpsCollected: t.powerUpsCollected,
    powerUpsSpawned: t.powerUpsSpawned,
    stuckTicks: t.stuckTicks,
    starsCollected: t.starsCollected,
    baseAlive: world.tileMap.isBaseDestroyed() ? 0 : 1,
    baseWallTotal: t.baseWallTotal,
    baseWallIntact: countBaseWall(world),
    basePressureSum: t.basePressureSum,
    basePressureSamples: t.basePressureSamples,
    firstKillTick: t.firstKillTick === undefined ? -1 : t.firstKillTick,
    playerDeaths: t.playerDeaths,
    cellsVisited: t.cellsVisited.size,
    playerLevel: world.playerLevel,
    enemyTotal: t.enemyTotal,
    puSpawnBomb: t.puSpawnBomb,
    puSpawnTank: t.puSpawnTank,
    puSpawnFreeze: t.puSpawnFreeze,
    puSpawnShield: t.puSpawnShield,
    puGotBomb: t.puGotBomb,
    puGotTank: t.puGotTank,
    puGotFreeze: t.puGotFreeze,
    puGotShield: t.puGotShield,
    puSpawnStar: t.puSpawnStar,
    clearTick: t.clearTick === undefined ? -1 : t.clearTick,
    killsBasic: t.killsByKind[0],
    killsFast: t.killsByKind[1],
    killsPower: t.killsByKind[2],
    killsArmor: t.killsByKind[3],
    hitsBasic: t.hitsByKind[0],
    hitsFast: t.hitsByKind[1],
    hitsPower: t.hitsByKind[2],
    hitsArmor: t.hitsByKind[3],
    puGotOther: t.puGotOther,
    pickupDist: nearestPickupDist(world),
    playerHpRatio: playerHpRatio(world),
  }
  return out
}

/** 供测试断言：`PER_GAME_KEYS` 每一项都必须有独立的值来源（不是拼出来的空壳）。 */
export const PER_GAME_KEY_SET: ReadonlySet<string> = new Set(PER_GAME_KEYS)

/** 未知键过滤（读方按「缺键 = 未知」处理；写出前再守一道，防未来的手写字典污染列名）。 */
export function canonicalizeMetricValues(raw: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const k of PER_GAME_KEYS) {
    const v = raw[k]
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
  }
  return out
}
