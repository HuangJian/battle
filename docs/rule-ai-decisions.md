# Rule AI 决策归档（DECISIONS.md 条目迁移）

> **定位**：本文档承接 2026-12-11 ～ 2026-12-19 Rule AI 时代散落在 `DECISIONS.md` 里的 175 条成篇正文
> （原 `§2026-12-11-*` ～ `§2026-12-19-rule-ai-*`，行 15858–20886）。清理后 `DECISIONS.md` 不再收录 Rule AI 条目。
>
> **三类去向**：① 已被单元测试固化的机制 → 直接删除，知识载体是 `tests/nn/*.test.ts`；
> ② 可测但当时缺测试的 → 补回归测试后删除；③ 无法单测的用户口径 / 验收基线 / 否决清单 / 诊断结论 /
> 工具口径 → 去芜存菁收敛到本文档。
>
> **维护规则（2026-12-19 用户裁定）**：Rule AI 的新决策**不再写入 `DECISIONS.md`**。
> 能落成单元测试的落测试；不能落测试的（口径、禁令、验收基线、否决清单、诊断结论）追加到本文档；
> 纯 A/B 读数 / 参数调优 / 探针结论进 `docs/*.progress.md` 或报告，禁止双写。

---

## 1. 用户口径与验收基线（硬约束，优先级最高）

这些是用户在录像/接管场景中逐字给出的口径，后续任何 Rule AI 改动不得违背。

| 口径 | 内容 | 来源 |
|---|---|---|
| SHOOT 定位 | 「shoot 的目标是据守位置！不是敌人！也不能因为击杀敌人而结束」；安全位置 + 基地无威胁 + 无特定目标（谁进火线打谁）；结束只有四种变化：敌车打基地→DEFEND+HUNT / 被炮口覆盖→HUNT / 高价值道具可达→PICKUP / 预期不足→转场 | §2026-12-13-rule-ai-shoot-position（§42） |
| HUNT 定义 | 「hunt 的定义是与敌人追逐厮杀……hunt 没有位置目标，所以没有走到位的说法」；五条 goal/target 切换见 `docs/rule-ai.md §HUNT 的定义与切换` | §2026-12-12-rule-ai-hunt-definition（§46） |
| DEFEND 定位 | 「defend 用于表征基地处于威胁中的游戏片段；所有正在威胁基地的敌人都是 defend target……defend 没有 target 格子；defend 期间必须叠加 hunt goal」 | §2026-12-13-rule-ai-defend-marker（§50） |
| 全局启用 SHOOT | 「要全局启用 shoot 目标」；整局面板新旧缺省统计不可分（McNemar p≈0.38），裁决以用户口径 + 接管臂 84→104 为依据；`--no-shoot` 保留旧链路 | §2026-12-12-rule-ai-shoot-default（§40） |
| 统一参数、禁止分流 | 禁止「按面板 / 窗口 / 上下文用开关或参数分流」应对不同接管场景；`huntFaceEta`/`huntWoundW` 保持 opt-in | §2026-12-16-rule-ai-defend-shoot-label-and-faceeta-wound-rejected（§113） |
| 验收门槛 | `last100-cmp --games 202 --jobs 8 --tail 1000` = **197/202** 是唯一验收门槛；从头接管 147/202 明确「不作替代门槛」；不得用降 last1000 换对齐 | §2026-12-15-rule-ai-shoot-restore-legacy-defaults（§110） |
| 危险段预算 | 人类**没赢**的局，规则臂预算 = 接管时剩余敌数 × 300 拍；人类赢了的局维持 `frames + 2400` | §2026-12-14-rule-ai-tail700（§72） |
| 残局判据 | 不能用剩余敌数，要用**基地受威胁压力**（`basePressure` 是因果判据，剩余敌数只是代理） | §2026-12-13-shoot-endgame-off（§49） |
| 回防触发 | 「挨打之后回防」，不是「已经能打基地就插队」（`urgent` 臂 −3 胜/+6 拆，已删） | §2026-12-13-rule-ai-base-alert（§61） |
| 机制类 bug 处置 | 「机制类bug，严格论证确认后，就算胜率微降也要修。如果满池胜率降低超过 1%，就要深入分析原因，修复bug后还要重新优化 Rule AI把胜率找补回来。」 | 2026-12-24 用户裁定（详见同日机制补齐条目） |
| 限制条件数量 | 用户曾要求 hold-fire「只留不朝基地 + 还在冷却两条」，实测放开用 43 局完成率换命中总数（受击 2.4×）⇒ 维持全 5 条件。这是「用户要求 vs 数据」冲突的裁决先例 | §2026-12-11-hold-fire-limits-price（E2） |
| Stage 1 工作点 | 用户裁定接受执行器缺省工作点（速度买枪数不买命中率）；重开须新 `--out` + 预注册兑换率 + 建掩体模型后重跑五臂 | §2026-12-11-stage1-operating-point（E13） |
| 直击基地在飞弹拦截 | 「player 不能躲闪直击基地的炮弹，也不要提前规避；应提前移动到这些炮弹的前进路线上开枪对消，来不及就用身体硬扛」；地形上真能命中 base 的在飞敌弹免除全部避弹/提前规避路径，改走 priority 45 的 `baseIntercept` 提案（对齐弹带 3px 内即转向开枪对消；否则移入弹道车身压线；命中拍严格早于基地命中拍）。回归 `tests/nn/rule-ai-g89-fixes.test.ts`；验收：g89 接管 `gameover k=1134 base=0` → `stageclear k=2905 base=84 kills=20/20`，2100 局 **1699/2100**（基线 1691，+8） | 2026-12-19 g89 反馈 |
| 底行背向基地威胁 | 「底行敌车背向基地时，如果它与基地/环墙间没有钢铁阻隔，也应视为 defend target，优先击杀」；`bottomRowLaneThreat` 水平朝向左右双向扫描（背向也算），钢隔离为假；回归 `tests/nn/rule-ai-g106-bottom-row-defend.test.ts` | 2026-12-19 g106 反馈 |
| 南下转直击提前防守与途中挡弹 | 「南下转直击的敌车距底行 ≤4 格 ⇒ 不考虑背/侧击，立即赶往敌人底行落位列与基地之间的封路格；玩家尚在赶往底行、所在列处于底行敌车列与基地列之间 ⇒ 能算出对消拍就择机开火，否则持续开火压制」；`south-lane.ts` 提供 `southBottomApproachThreat` / `southApproachBlockCell` / `southLaneShotWait`，站位层在满血基地也提前走封路格；底行推进后 `bottomRowInterceptCell` 允许环墙已空侧的贴基地格（如 col10,row24）；途中朝下的压制/对消开火只在目标朝基地方向推进时触发。回归 `tests/nn/rule-ai-g17-fixes.test.ts`；验收：g17 接管 `gameover k=1958 base=0 kills=17/20` → `stageclear k=2947 base=120 kills=20/20`，2100 局 **1741/2100**（基线 1701，+40；翻转 165 胜 / 125 负，gameover 399→358） | 2026-12-19 g17 反馈 |
| SHOOT 期间近距安全拾取 | 「SHOOT 期间，如果当前 tick 开火不是必中，则优先捡取 ≤4 格安全可达的道具（包括低价值的）；捡好道具后如果还符合 shoot 判决，则回到原位或者就近择位 shoot」；`safeShootPickup` 按玩家中心到道具中心欧氏 ≤4 格（≈64px）、真实走格 ≤4、最短路无敌人炮口覆盖筛选，不依赖中心格曼哈顿距离；`goal-planner` 在 SHOOT 无当前火线（`!anyInLine`）时合并 `PICKUP priority=1` + 原 `SHOOT` 位；回归 `tests/nn/rule-ai-g17-fixes.test.ts` | 2026-12-19 g17 反馈 |
| g36 三问题（开火/转弯顺序、死胡同回头、底行对枪落点） | ① 0:17 同拍既开火又转弯：开火方向 == 当前朝向 ⇒ 先打再转（冷却就绪才原地开火并推迟转向），否则先转再打；已行列对齐、间隙 ≤3 格且被敌车炮口对着 ⇒ 优先转向开火对枪，不做横向脱离（`closeAlignedDuelEnemy`，`evadeProposal`/`dodgeProposal` 豁免；旧 `huntEvadeMuzzle` 单测几何改到 4 格外）。② 0:13 敌车直行至死胡同 ⇒ 预测回头方向；仅 DEFEND 期、无其它 defend target、间隙 2–5 格、敌车下半区、玩家正朝它、对齐线路无阻挡时锁位：先像素对齐其行/列，再对枪压制。③ 0:08 底行对枪落点：仅当站位策略已连续处于 `south-intercept` 抖动 ≥24 拍且朝向翻转 ≥1 次、玩家在底行、能比南下转直击敌车快进其底行落点、无其它 defend target 时接管；切入段（距落点 ≤3 格）不提前开火/不闪避，进入落点前用未来 10 拍安全拍择时，到位像素对齐后向北对枪。**逐项隔离验收（2100 局，基线全关 1741）**：仅开火/转弯 **1754（+13）**；仅死胡同回头 **1743（+2，0 胜转负）**；仅底行落点 **1742（+1，0 胜转负）**；三机制全开 **1754（+13）**。回归 `tests/nn/rule-ai-g36-fixes.test.ts` 18 条；g36 回放 `stageclear k=3153 base=70 kills=20/20 lives=3` | 2026-12-19 g36 反馈 |
| g5 两问题（南下转直击立即回防 + 底行背向直击位封路） | ① 0:15 有「南下转直击」敌车（`southStrikeThreat`，含剂量门）且玩家距底行 ≥ 2× 敌车距底行 ⇒ 立即回防：不绕路捡道具/不进 SHOOT；`trySouthRushBlock` 直接去靠近基地一侧的底行封路格（`southRushBlockCell`，`dBase*2+walk`），只跑路径不转头打途中敌人（`southDash`：禁 `tryDirectFire` 转向，只允许沿行进方向的完整弹道前向枪）。② 0:20 底行左侧背向基地的直击位敌车：`tryBottomRowLane` 去掉护盾期豁免，`bottomRowInterceptCell` 传 `maxWalk=24` + `preferBase=true`（仅底行封路调用），玩家护盾期/远距离也继续赶往敌车与基地之间的底行格。回归 `tests/nn/rule-ai-g5-fixes.test.ts` 5 条；g5 回放 `gameover k=1459 base=0 kills=17/20` → `stageclear k=2937 base=77 kills=20/20 lives=5`；2100 局 **1757/2100**（基线 1754，+3；翻转 169 胜/172 负，gameover 346→343）。**满池隔离否决**：`southDash` 以 ed=0（底行目标）也接管或全局禁用开火，700 局子集 557–576/700（基线 585）；收紧为「仅南下途中 ed>0 的当前目标 + 无其它 defend target + 仅禁转向、保留前向枪」后 584/700、2100 局 1757 | 2026-12-19 g5 反馈 |
| g11 0:26（两辆南下转直击侧后方：立即回防 + 入列追击开火） | 基地受损且同场有 ≥2 辆南下转直击威胁、玩家在其侧后方 3–8 行、横向 ≤2 格且同列向下射线无砖/钢/基地阻挡 ⇒ `southCanChaseColumn`/`southQuickColumnEnemy`：① 目标层 `quickReturn` 禁 SHOOT 并把拾取收口到安全高防守价值道具（不绕路捡盾/星）；② 同列（或封路位同列）走 `south-rush-block` 基地侧封路格（`southReturnBlockCell` 扫同场威胁取靠近基地候选，如当前 col10 无夹缝格时取 col8 armor 的 col10,row24）；跨列改走 `south-column-chase`（敌车列、其上方 2 行）并启用 `southChase`：跳过 `tryDirectFire` 转向、只打当前目标的前向枪（`forwardShotHitsTarget`）且不沿任意方向压制。**满池隔离**：首版把 `southDashActive` 扩展到 quick 列/全局禁转向 2100 局仅 1606（−148）；最终保持 g5 southDash 路径不变，g11 收口到「基地受损 + 多辆南下 + 可入列」后 2100 局 **1754/2100**（基线 1754 持平；翻转 171/171，gameover 346；g11 回放 `gameover k=1955 base=0 kills=18/20` → 当前执行器 `stageclear k=3297 base=120 kills=20/20 lives=3`） | 2026-12-19 g11 反馈 |
| g151 两问题（0:34 可击杀背击并道优先 + 0:37 回防摇摆） | ① 0:34 有南下转直击敌车（**不要求基地受损**；仅要求敌车在玩家近邻列 ≤2、同列时玩家须在敌车北侧后方、玩家未上底行）：`southLane.ts::southBackstabPlan` 枚举并道路线（目标行上/下错开身位、原地等敌车前行错开、先横移敌车列 ±2 再并道），校验地形、与敌车逐段碰撞、射击射线、玩家开火冷却/攻击间隔（`ceil(nextFireInterval/TICK_MS)`）/所需命中数/子弹飞行拍数，取在敌车落位底行前可完成击杀且耗时最少的并道格；`stance-selector.ts::trySouthBackstab` 位于 `trySouthApproachBlock` 之后、`tryDefendHold`/`tryBottomRowPriority`/`trySouthIntercept` 之前（优先于底行中间拦截，不抢既有列追击/封路/底行对枪）；`drive.ts` 对 `south-backstab` 只走 `tryDirectFire`（不走机会开火/压制），`controller.ts` 关闭该策略的 `southLaneShotWait` 任意方向压制。② 0:37 摇摆根因：`trySouthColumnChase` 缺少 `southQuickChaseActive` 已有的 `southReturnUrgent` 门，敌车距底行 ≤4 格仍切到 `south-column-chase` 把玩家拉去 (6,18)，随后 `safeStep`/转向门/策略切换造成 up→left→down；且 `trySouthRushBlock` 的 quick 分支在 urgent 下与 `southApproachBlockCell` 的底行格 (9,24)/(8,24) 来回切。修：`trySouthColumnChase` 加 urgent 直接让位；`trySouthRushBlock` quick 加 `!southReturnUrgent`，urgent 统一由 `south-approach-block` 走稳定底行封路格；背击不依赖基地受损（满血基地也生效），玩家已上底行时不接管；执行按最优路线分阶段引导：先到错开/对齐格等待，敌车过安全线后再并入敌车列（需先横移错身位则先到安全列），避免 A* 直走最终格提前横切被挡/来回切策略。回归 `tests/nn/rule-ai-g151-fixes.test.ts` 5 条。验收：g151 录像从初始快照 k=2000 接管 `gameover k=2326 base=0 kills=17/20` → `stageclear abs=4782 base=20 kills=20/20`（abs2015 进 `south-backstab` 并击杀 23979）；0:37 单独 k=2235 接管无北/西摇摆（2247–2308 策略稳定 `south-approach-block` 一路向南），`stageclear` base=20 kills=20/20；满池 2100 局 **1776/2100**（基线 1775，+1；`tmp/rule-hard-g151d.jsonl`） | 2026-12-20 g151 反馈 |
| g62 三问题（近弹切出/对消、互卡死锁、护盾空站） | ① 0:09 近距在飞弹：新增 `core/bullet-intercept.ts::planPlayerBulletIntercept`——只认**会命中玩家车身**的在飞弹（`bulletBaseImpactTicks` 同口径地形推进），先算**横向切出是否来得及**（车体半宽+弹半宽 19px、真实步速与转向提交），来得及返回 null 交 evade；来不及则给「朝来袭弹反向 + 同横带可对撞」的对消计划。执行器 `applyPlayerBulletIntercept` 接管条件：非护盾、计划存在、**执行器本拍已有可提交方向**、该方向不已是此弹的横向规避（垂直弹轴）、且不绕过在飞弹门（原地也中弹或该步不被命中）。② 0:29 视频画面 = **回放播放轨迹**：玩家在底边 `(304,384)` 持续请求 `down` 零位移到结束，周围守卫 9.5 格、敌车 12–18 格（无任何碰撞）。录制帧回放在 `tickHash` 上从 1400–1500 窗口起 DESYNC（`verify-replay`: mismatch@t1500，终局 playing 而非录制的 gameover）。**DESYNC 根因**：`SimulationPlayer.updatePlayerTank` 旧顺序先读 `wasItemPressed('guard'/'frenzy')` 再读 `getMoveDirection()`；`GoalController` 惰性 refresh ⇒ 道具键消费的是**上一拍** refresh 的值，而 `InputRecorder` tick 后 peek 的是**本拍**值 ⇒ 回放把守卫提前一拍触发（g62 录制帧里唯一一次 `guard=true` 在 k=1403，回放 tick 1403 生效 vs 实跑 tick 1404）。修：`SimulationPlayer` 先 `getMoveDirection()/isFiring()`（refresh 落定）再读道具键；录制→回放 roundtrip 2006 拍 `tickHash` 全对（bad=none）。**实跑世界**（接管,tickHash 500–2000 与录制链一致）里 0:29 的 `down` 来自 `corner-overlap`：己方守卫 `allegiance='ally'` 被 `tankBlockingStep`（只看 enemy）当空气，贴上 7px 后守卫转向 snap 进玩家车身 6–8px 成 AABB 互卡。修：`core/grid.ts::allyBlockingStep`（snap 足迹、提前一格；诱饵不算）+ `drive.ts` ⓪-a 不顶守卫、`sidestepAround`/`freezeDrive` 避让；`applyOverlapDeadlock` 仅对敌车生效。③ 0:15 护盾空站：`goal-planner` 新增 `shieldCamp = isShielded && !anyInLine` ⇒ 护盾期火线无人时不新起/不续 SHOOT（有当前火线照旧站定射击）。④ 零进展自救（录像 0:29 可见形态：方向被底边/地形挡死仍持续输出）：`controller.ts::applyZeroProgressEscape` —— 有移动请求且连续 24 拍像素未动、该方向下一像素被地形挡死 ⇒ 清方向 + 强制重规划；连续 3 次仍无进展 ⇒ 判不可达并弹槽。回归 `tests/nn/rule-ai-g62-fixes.test.ts` 7 条（含守卫同拍刷新、贴边零进展自救）；g62 接管 `gameover k=2006 base=0 kills=17/20` → `stageclear k=1760 base=120 kills=20/20 lives=2`；2100 局 **1767/2100**（基线 1754，+13；beHit 2054，dmg 676826，gameover 334；`tmp/rule-hard-g62-fix3.jsonl`） | 2026-12-19 g62 反馈 |
| g24 0:34（南下转直击：开火后应立即直冲底行，消除「先南再北再南」摇摆） | ① 机制：nearLead 把更近的南下车 unshift 为主 HUNT（defend=true）后，`tryDefendHold` 三条件成立时 `holdDefendShotCell` 返回玩家自身格 ⇒ `standingAtGoal` 空路径 ⇒ **原地冻结 23 拍**；随后 nearLead 硬门 `top.dBase≥18` 在敌车 dBase 18→17 时失效，主目标翻回远车、玩家北上——即「先南再北再南」。② 修：目标层 `target-priority.ts::TargetContext.nearLeadStickyId` 滞回（由 `goal-planner.ts` 传入上一份计划的主 HUNT trackId；dBase 跨阈值回落时若仍存活、比 top 更近且 `southLanePriorityThreat` 或 d≤12 则保持队首）；执行层 `stance-selector.ts::tryDefendHold` 加守卫：基地残血（baseHp≤70 且 <max）、追踪的正是南下车、玩家尚未到底行 ⇒ 交回 `tryBottomRowPriority` 封路/对消，不再原地站立等敌进底行弹道。回归 `tests/nn/rule-ai-g24b-fixes.test.ts` 4 条（几何：brick+steel 切断本列使 far `threatensBase=false`）；验收：g24 接管 `gameover k=2220 base=0 kills=14/20 lives=1` → `stageclear k=3941 base=20 kills=20/20 lives=2`（k=2077 起 ST=bottom-row-priority 直下、k=2103 到底行、k=2107 击杀 3171），2100 局 **1775/2100**（基线 1767，+8；beHit 2052，dmg 678132，gameover 326；`tmp/rule-hard-g24b-fix1.jsonl`） | 2026-12-20 g24 反馈 |
| g101 0:02（东边 freeze 赛跑优先）+ g41 0:04（不把横行车顶进直击位） | ① 「地图上有高优先级道具时，只要赶路捡道具时间 < 敌人可能击毁基地时间，都应优先捡该道具」：`goal-pickup.ts::enemyBaseKillTicks`（按炮口已直击基地/环墙/普通逼近三档估 ETA）+ `highPriorityPickupBeforeBaseBreak`（限 `DEFEND_VALUE_PICKUPS`=freeze/bomb/fence/emp，真实走格拍数 < 拆家拍数）；`goal-planner` 在基地受压（defend/南下转直击/quickReturn/rushDash/baseThreat）时允许赛跑 PICKUP priority=1 先于 DEFEND（不受拾取半径/火线路径拦）。② 「对齐目标前预判敌人被卡住的位置是否直击基地/环墙；是直击位则放它前行，原位等侧击或绕行对枪」：`predict/stance-eval.ts::cellFiresBaseOrRing`（口径同 `cellShootsBase`，环墙砖也算）+ `blocksEnemyIntoBaseLine`（**仅「挡住后才 newly 形成直击位」才触发**——敌车当前中心格已能直射基地/环墙时身体阻挡仍是有效防守）；`exec/stance-selector.ts` 仅在玩家与敌车已进入侧击距离（横向间距 ≤6 格、纵向重叠 ≤3.5 格）时介入：原位可侧击 ⇒ `pin-wait` 驻留至敌车越过 player 中心线，否则用带避位谓词的 `pickStance` 换不卡直击位的格。回归 `tests/nn/rule-ai-g101-fixes.test.ts` 3 条 + `tests/nn/rule-ai-g41-fixes.test.ts` 3 条。验收：g101 接管 `gameover k=443 base=0 kills=11/20` → `stageclear k=1917 base=120 kills=20/20`（0:02 起东向 `PICKUP@21,12 p1` 捡 freeze）；g41 接管 `gameover k=413 base=0 kills=13/20` → `stageclear k=1768 base=70 kills=20/20`；2100 局 **1788/2100**（基线 1776，+12；相对仅 g101 的 1791 对照为 3 胜/0 负，残余在噪声带内；`tmp/rule-hard-g41final.jsonl`）。收窄记录：g41 首版全量门 1780（相对仅 g101 的 1791 为 -11），逐局复现（g67/g71/g912）定位到「假想阻挡改站位」过宽 ⇒ 加「新造直击位」+「已可侧击」两道门后 1788 | 2026-12-20 g101/g41 反馈 |
| g20 0:05（冰期对齐不开火/发呆）+ 0:39（活跃直击位被 edge-intercept 抢走） | ① 冰冻期「能打到就不换位」的 HOLD 分支必须真的开火：`exec/drive.ts::freezeDrive` 对齐即停时若 `fireReady` 则置 `firing`/`fireAimDir`（旧版只 `setMove(null)`；叠加 `southDash` 赶路门压掉 `tryDirectFire`，玩家站在目标列里 300+ 拍零输出）。② `exec/stance-selector.ts::edgeInterceptCell` 增活跃直击优先门：tracked 自身 `laneAhead ∈ {base,ring}` 时不得「发现远处预威胁」改去截击别人（g20：tracked 3489 沿底行打穿环墙，玩家却被拉到 col20 截击下行 armor，基地被拆）。回归 `tests/nn/rule-ai-g20-fixes.test.ts` 2 条（先红后绿）。验收：g20 接管 `gameover k=2452 base=0 kills=17/20` → `stageclear k=1710 base=34 kills=20/20`；2100 局 **1793/2100**（基线 1788，+5；翻转 16 胜/11 负；`tmp/rule-hard-g20fix.jsonl`） | 2026-12-20 g20 反馈 |
| g100 0:27（基地列横穿车抢 defend）+ 0:31（来不及躲/对消仍无效躲弹） | ① 0:27：`defend-threat.ts::isHorizontalBaseColumnPasser` —— 横车、中心列在基地两列 ±1、朝基地列行驶（尚未横穿过去）、`isDefendThreat` 成立、不在底行 c5、未贴近 A*≤6 环墙，沿行进方向到基地列窗口边缘的 2×2 足迹无砖/钢/水/基地阻挡 ⇒ 排除出 DEFEND **目标队列**（保留 DEFEND 状态标记与守家态）。`target-priority.ts` 新增 `passer` tier（south_lane 之下、close 之上），`goal-planner.ts` 把排除车追加为**无 defend 标记的低优先级 HUNT 副目标**（不删 HUNT 槽）。② 0:31：`survival/evade.ts::evadeProposal` 在 HUNT 且非 DEFEND 时，若 `planPlayerBulletIntercept` 判定原地会中弹、横向切不出来且开火对消也来不及（`fireTick≤0` 或冷却未就绪/转向不可提交），压掉这次无效躲避、继续走位追击；枪口预判分支仍可独立处理其它威胁。回归 `tests/nn/rule-ai-g100-fixes.test.ts` 5 条。**翻转归因/真实 bug**：首版宽实现 1770/2100（−23）；逐局与满池配对发现四处实现 bug —— 把 passer 压到 close/general 导致 unrelated 车抢主目标；把已横穿/远离基地列的车也当 passer；列窗口 ±2 过宽；从 `defendThreats` 直接删车导致 DEFEND 标记消失、守家策略失效；再从 HUNT 队列删掉副目标、提前拦截 early 入列后 `defending` 仍只看 `allDefendList` 导致 DEFEND 标记丢失。逐一修正后 **1804/2100**（基线 1793，+11，翻转 102/113；单臂：仅 passer 修正 **1811**、仅 evade 1791；`tmp/rule-hard-g100-final3.jsonl`）。未再采纳「baseHp≤70 / 同场 southLanePriorityThreat / 正在移动且反向」等结果型窄门。验收：g100 接管 `gameover abs=6847 base=0 kills=17/20` → `stageclear abs=7761 base=70 kills=20/20 lives=3`；`bun run check` 3443 pass/9 skip/0 fail、`bun run build` 绿；**未 commit/push** | 2026-12-20 g100 反馈 |
| g174 0:35（清场非 DEFEND 安全无伤清场/背侧击 + 冰面移动惯性） | ① 冰面惯性预测：`predict/threat.ts` 新增 `fillIceTrack`（scratch 数组零分配），按引擎 `SimulationCombat.integrateVelocity` 的冰面加速 0.35 / 减速 0.05 + 轴锁 + 垂直轴 snap + 地形/边界阻挡逐拍外推；`stepWouldBeHit` / `existingBulletWouldHitStep` / `existingBulletWouldHitStay` 在玩家中心位于冰面时改用真实滑行轨迹（`simulatedHit` 可读轨迹，在飞弹与敌车下一发共用），使转向前就能识别「旧轴继续滑行 + 轴翻 snap 滑入横穿弹道」。② 清场（敌数≤3）非 DEFEND 冰面安全切场：`predict/threat.ts::stepEntersEnemyFireLane` 检查沿迈步方向的冰面轨迹是否进入任何敌车当前前进炮口射线（已在火线内返回 false 允许脱离）；`exec/drive.ts::safetyMove` 在 `endgameFlankActive && !inDefendPeriod && isTankOnIce` 时把该谓词并入主方向与 `pickSafeEntryDir` 备选（`pickSafeEntryDir` 增可选 `extraUnsafe`，经 `step-guards` / `controller-delegates` 透传）。③ 背/侧击：`predict/stance-eval.ts::flankBackCrossesFireLane`（玩家在敌车前进方向一侧且横向偏轴 ≤2.5 格）；`predict/aim.ts::pickStance` 增 `skipBack` 跳过背击候选，`exec/stance-selector.ts` 在清场非 DEFEND 冰面且前方近火线时传 `skipBack`，并让背击粘滞位失效（改选侧击位）。回归 `tests/nn/rule-ai-g174-fixes.test.ts` 3 条（先红后绿）。**满池归因/收窄**：首版对普通地面也启用火线门/背击跳过 → 2100 局 1799（−5，翻转 31/26）；仅火线门收窄到冰面 1800（−4）；再收窄背击跳过到冰面 **1805/2100**（基线 1804，+1；翻转 13 胜/14 负，beHit 1999，dmg 674796；`tmp/rule-hard-g174-v3.jsonl`）；普通地面一步即可停/转且已有在飞弹/下一发 28 拍检查，不额外拦火线/侧位，避免清场期无谓停走。验收：g174 接管 `gameover k=2328 base=0 kills=19/20 lives=1` → `stageclear k=2421 base=70 kills=20/20 lives=2`（0:35 起冰面上提前向左脱离并切侧击位，无受击；仅 k=1201 早段一次受击）。**非清场期冰面惯性追加（同日用户口径「非清场期的移动，也需要考虑冰面的滑动惯性」；禁止用噪声带接受净负）**：`predict/safe-entry.ts::safeStep` 冰面改用真实弹道轨迹判断（`stepWouldBeHit`，覆盖 PICKUP/NAVIGATE/DEFEND 等空间目标），不再按未开火的推测火线门额外绕行；`exec/drive.ts::safetyMove` 冰面安全切入扩展到非清场 DEFEND（含多敌/强敌，保留 `soloDuelAdvantage` 单非 power 对枪豁免；非 DEFEND 侧/背站位保持既有战术路径），`iceLaneGuard` 冰面全阶段生效；`controller-state.ts`/`controller.ts` 增 `safeEntryStep`，仅冰面避险改向绕开反步护栏（非冰保持原护栏）。回归 `tests/nn/rule-ai-g174-fixes.test.ts` 增至 5 条（④非清场空间目标冰面在飞弹、⑤非清场 DEFEND HUNT 火线，先红后绿）。**负局归因**：初版全阶段 1799/2100（−6，翻转 63/57）；分析 v2 的 48 个 WL 负局逐项隔离出四个机制并修复：① DEFEND 单非 power 对枪（soloDuelAdvantage=true）被冰面安全切入拉走并停火 → 加规则 4 豁免；② 非 DEFEND 侧/背站位（stanceFace>1）被推测火线/轨迹门改向，打断追击/守家 → 非清场扩展收窄到 DEFEND（前方切入由既有 `stanceFace<=1` 门覆盖）；③ 非冰面也放开了反步护栏，打断连续开火节奏 → 仅冰面生效；④ `safeStep` 冰面推测火线门让空间目标反复绕行 → 删除该门，仅留真实弹道 `stepWouldBeHit`。修复后原 48 个 WL 负局复跑全部转胜；满池 **1808/2100**（基线 1805，+3；翻转 8 胜/11 负，base 7/8；`tmp/rule-hard-g174-nonclear-v3.jsonl`）；g174 回放接管仍 `stageclear k=2421 base=70 kills=20/20 lives=2` | 2026-12-20 g174 反馈 |
| g185 0:13（freeze≥60 不按炮口提前规避 + 冰面移动开火惯性） | ① 「freeze 延续期 ≥60 ticks 时不用考虑敌人炮口朝向提前规避」：`survival/evade.ts::evadeProposal` 增 `freezeFarFromThaw = world.freezeTimer >= 60 * TICK_MS`，同时门控规则 5 多炮口脱离（`multiLaneEscapeDir`）、规则 4 单非 power 炮口对齐（`duelAlignDir`）与 `readyMuzzleDir` 枪口预判；已有在飞弹 `evadeDir` 与 <60 拍预判保留。**诊断**：0:13 真凶是规则 4——玩家冰面站定时 `duelAlignDir` 每拍试图把 y 对齐到敌车行，滑过格线 + 顶边挡步后退化成 `away=down`，与 `tryDirectFire` 转向开火互烧转向冷却（旧版整段 freeze 零子弹、上下抖动；只门控 `readyMuzzleDir` 不足）。② 「冰面移动开火加入惯性」：冰面旧轴仍在滑行时转向不会先 snap 垂直轴，且引擎先开火（`SimulationPlayer`）后移动（`updateMovement`），炮弹从当前实际像素位置射出；`exec/fire-control.ts::tryDirectFire` 与 `predict/stance-eval.ts::freezeShotDir` 在 `world.isTankOnIce(player)` 时不再用 snap 假想位，按实际滑行位置判命中，避免幻影枪（普通地面保留原 snap 口径）。回归 `tests/nn/rule-ai-g185-fixes.test.ts` 7 条（规则 4/5/枪口预判门控 + 阈值 60/59 + 冰面 tryDirectFire/freezeShotDir 实位判定，先红后绿）。验收：g185 接管 `gameover k=1412 base=0 kills=17/20 lives=4` → `stageclear k=1510 base=50 kills=20/20 lives=4`（freeze 内 k=450/494/541/589/635/679/725/770/817/863 每发命中，无抖动/无幻影枪）；2100 局 **1816/2100**（基线 1808，+8；翻转 23 胜/15 负，gameover 293→284，baseAlive0 229→224，avgTicks 5102.6→5005.5，dmg 320.9→314.2；`tmp/rule-hard-g185.jsonl`） | 2026-12-20 g185 反馈 |
| g14 0:12（中路无钢关卡，中路环墙击穿后敌车纵向直击基地，player 却在东侧徘徊） | 用户口径：「中路无钢关卡，player 必须要守好中路。特别是中路砖墙都被击穿后，一旦有中路敌人纵向开火的可能，player 必须驻扎中路对枪/挡枪。」实现 `src/ai/rule/goals/mid-lane.ts`：① `midLaneNoSteel` —— 基地两列（`BASE_POS.col..col+1`，classic35 仅 4 关：Riverbed/Steel Web/Checkers/Battlement）row 0..`BASE_POS.row-1` 无钢；② `midLaneDirectThreat` —— 遍历全部存活敌车（含出生闪烁期），朝下且 `laneAhead(world,t)==='base'`（环墙顶砖已穿），取中心行最大（最逼近基地，平局小 id）；③ `midLaneGuardCell` —— 固定 `col=BASE_POS.col`（2×2 足迹覆盖基地两列 12/13），行在敌车足迹下方 2 格..`BASE_POS.row-2`，`isPassable` 且 `walkDistField` 可达；优先 `cellCanHit`（向上对枪），无则退化为同列可通行挡枪格；步数最少，平局靠基地。站位层 `stance-selector.ts::tryMidLaneGuard` 位于 `trySouthBackstab` 之后、`soloDuel`/`tryDefendHold` 之前，不享护盾豁免（旧链条护盾期 `finalizeStance` 跳过 DEFEND 守位、`pickGeneralStance` 把玩家拉去北侧 `(12,5)`），`baseFlatFace>0` 与 `resolveStanceTarget` 同门不换目标，`lastStrategy='mid-lane-guard'`。回归 `tests/nn/rule-ai-g14-fixes.test.ts` 6 条（先红后绿）。验收：g14 接管 `gameover k=883 base=0 kills=16/20 lives=3` → `stageclear k=1485 base=77 kills=20/20 lives=4`；2100 局 **1823/2100**（基线 1818，+5；翻转 8 胜/3 负；仅无钢三关变化：Riverbed +3 / Checkers +1 / Battlement +1；gameover 282→278、baseAlive0 223→219；`tmp/rule-hard-g14.jsonl`） | 2026-12-21 g14 反馈 |
| g196 两问题（0:02 贴底边对齐发呆 + 0:10 南下回防振荡） | ① 0:02 发呆：玩家贴底边 `y=367.2` 朝上站在站位格 `(8,22)` 足迹里 43 拍打不出去——`driveImpl` 像素对齐只认「目标基本静止」（`alignTargetStill`），且 `alignedShotExists` 用对齐**前**玩家位置判 `baseInLine`（`right` 被误判成打自家基地）。修：移动目标放宽对齐必须同时满足 `coversStanceA`（2×2 足迹已覆盖站位格）+ `noSolRun>=20` + `sameLaneCell`（目标与站位格同行或同列）+ `clearsOwnBaseLine`（对齐后某方向 `baseInLine` 由真转假），且 `alignedShotExists` 的假想对齐车体（`alignedGhost=true`）只在该移动目标路径启用、静止目标保持旧口径；上移 1–2px 后 `tryDirectFire` 从实位开出 `right` 命中 27039。② 0:10 振荡：`southNoTurn` 拆为 `southChaseNoTurn`（远距 ≥`SOUTH_CHASE_MIN_DIST`：任何方向不为其它无基地威胁车转头，g0 契约原样保留）+ `southReturnNoTurn`（回防策略 `bottom-row-priority`/`south-approach-block`/`south-rush-block`/`south-column-chase`/`south-backstab` 且基地已受损 `baseHp<=70`：只禁 `frozen` 兜底枪（0.3，无匀速解）为其它车转头；真实提前量/当面解仍可顺手开火）；旧版 `dir !== player.dir` 门挂在 dir 循环顶部（既没覆盖 frozen 兜底，又误杀 live 解），现只在 `frozen>=0` 兜底分支按 `noTurn` 门控。回归 `tests/nn/rule-ai-g196-fixes.test.ts` 9 条（先红后绿）。**满池归因/收窄**：移动目标对齐放宽首版 `coversStanceA` 全量 1798（−18）、加 `noSolRun>=20` 1795（−21）、加 `standingAtGoal` 1795、加 `path.length===0` 1799；仅 `clearsOwnBaseLine` 组合 1811；再加 `sameLaneCell` 1815；ghost 全量启用 1816（0 翻转）但与南下门组合多 1 局翻负 ⇒ ghost 只开移动目标路径；南下门不限基地血量 1815（−1，翻转 12/11），加 `baseHp<=70` 后 1816（7/7 翻转）；最终组合 **1818/2100**（+2，翻转 6 胜/8 负；`tmp/rule-hard-g196-v5.jsonl`）。验收：g196 接管 `gameover k=804 base=0 kills=15/20 lives=5` → `stageclear k=2206 base=34 kills=20/20 lives=5`（0:02 k=100–101 对齐上移、k=102 右转开火命中 27039；0:10 k=633 不再 up 转头振荡）；g185 接管仍 `stageclear k=1510 base=50 kills=20/20 lives=4`；`bun run check` 3463 pass/10 skip/0 fail、`bun run build` 绿；**未 commit/push** | 2026-12-20 g196 反馈 |
| g24-t2500 0:15/0:34（低价值道具 + 下半区全拾取） | 用户口径：「低价值道具也是有用的道具，当基地无威胁时，不算太远的道具应捡尽捡。特别地，如果敌人都在北半区，中路未被打穿，则下半区出现的道具都应该捡掉，这时 pickup 优先级高于 shoot 和 hunt。」实现：`goal-pickup.ts` 新增 `LOWER_HALF_ROW=13` / `allEnemiesNorthHalf` / `midLaneIntact`（基地两列 12/13 row13..base.row-1 每列有砖/钢且无敌车 `laneAhead==='base'`）/ `southHalfPickupWindow` / `nearestLowerHalfPickup(maxDist)`；`bestPickup` 新增 `lowNoDetour`，`goal-planner` 在基地无威胁且非 DEFEND/南下紧迫且不在 SHOOT 段时低价值 5 格内免除顺路门（`lowFree`），常规分支无拾取目标时用下半区最近道具兜底并置 `priority=1`（基地基本完好 ≥70%、玩家在下半区、距离 `min(pickupRadius,6)`、全敌北半区+中路未打穿）。**满池收紧**：初版无距离上限 1804（−19）→ player 下半区 + `baseSafe` 1818 → `maxDist=6` 1819 → 仅无目标兜底 1820 → 加基地完好 ≥70% 后 **1824/2100**（基线 1823，+1；翻转 0 胜 / 1 负（Oasis i161）；`tmp/rule-hard-g24t8.jsonl`）。回归 `tests/nn/rule-ai-g24-t2500-pickup-fixes.test.ts` 7 条 + `rule-ai-drive-contracts` idx72 更新；g24-t2500 接管 `gameover k=2818 base=0 kills=16/20 lives=2` → `stageclear k=4998 base=41 kills=20/20 lives=4`（k=936 拾取 0:15 mine）。**未 commit/push** | 2026-12-21 g24-t2500 反馈 |
| g5-t2500 0:07（南下转直击：纵坐标 ≥ 玩家 2 倍纳入最高 HUNT + 回防优先南向 + 绕障转弯数门） | 用户口径：「南下转直击敌车的 hunt 优先级高于任何其它非 defend target。如果有敌车纵坐标 ≥ player 纵坐标 x2，将其纳入 hunt 目标及时回防，回防路线优先选南向路线。」实现：① `south-lane.ts::southDoubleBelow`（`threat.y > player.y && threat.y >= player.y * 2`）；`southDeepStrikeThreat` 只补原有 `southStrikeThreat` 的盲区（原判据命中时保持旧口径），`downwardStrikeColumn` 允许当前行 ±2 列绕障下到底行且底行向基地/环墙无钢，排除 `dir up` 与当前列下方无阻的横移；② 用户追加口径（2026-12-21 负局发现）：「该敌人如果需要 ≥3 次转弯才进入直击基地/环墙位置，则不对其提升 hunt 优先级」⇒ `baseRingFiringMask`（按 `TileMap.revision` 缓存直击基地/环墙的站位）＋ `reachFiringWithinTwoTurns`（0-1 BFS 按 2×2 足迹变向计转弯，≤2 次才提升；独立回归覆盖 ≥3 次拒绝）；玩家中心列与敌车中心列距 <3 时不升 `south_lane` 优先级（交给普通近身 HUNT，避免把玩家从正上方拉到基地底行）；仅 target-priority 经 `southDeepPriorityThreat` 门控，回防/冲刺链仍用原始 `southDeepStrikeThreat`；③ `southReturnWorthy` / `southUrgentStrikeTarget` / `southDashActive` / `southBlockCellCore` / `attemptSouthRushBlock` 接入 deep；`southBlockCellCore` 仅 `deepStrike`（`maxWarnRows > SOUTH_BOTTOM_WARN_ROWS && southDeepStrikeThreat`）放开 `walkDistField` 全图上限，非 deep 保持旧 24 上限；④ `target-priority.ts` deep 候选归 `south_lane` tier、不被 passer 抢先、`threatensBase` 包含 deep；`goal-planner.ts` southUrgent 包含 deep；`stance-selector.ts::trySouthRushBlock` 增 `deepDash` 触发；回防走 `southRushBlockCell` 基地侧底行封路格（路径优先南向）。回归 `tests/nn/rule-ai-g5t2500-fixes.test.ts` 5 条（含列距门）；验收：g5 回放 `gameover k=940 base=0 kills=8/20` → `stageclear k=3784 base=56 kills=20/20 lives=2`；相关 5 个测试文件 29 pass；满池 2100 局 **1837/2100**（基线 1824，+13；翻转 73 胜/60 负；`tmp/rule-hard-g5t2500o.jsonl`）。收窄记录：无转弯门 1816（−8）→ cellOnly ≤2 转弯 1822（−2，`tmp/rule-hard-g5t2500m.jsonl`）→ 列距门仅作用 target-priority（`southDeepPriorityThreat`）**1837（+13）**；列距门放回回防/冲刺链 1823（−1）、全局 1811（−13）、旁钢条款 1818（−6）均弃用；按到达朝向的转弯门 1816（−8，弃用）。**未 commit/push** | 2026-12-21 g5-t2500 反馈 |
| g23-t2500（北向 SHOOT 选位：基地无威胁 + 敌人多数上半区 ⇒ 选北向通顶火线/出生走廊位） | 用户口径：26-12-21「player 常常龟缩在打不到敌人的位置 shoot，杀伤太少导致游戏超时。当基地无威胁、且敌人大多聚集在上半区时，player 应找到合理位置切入 shoot 状态；最佳选点通常能打通北向到头的火线通道，该火线应覆盖至少一个敌人出生点，或敌人出生后横向移动会进入火线。可参考人类录像集北向 SHOOT 选点，但不得机械记忆关卡地图位置，规则须泛化到所有地图。」实现：① `core/goal-geom.ts::northLaneKind/northLaneClear` 按真实 6px 弹带查 col/col+1 两列（返回 clear/brick/steel；旧单列口径会把相邻列钢墙 3px 误判通路）；② `predict/stance-eval.ts`：`laneWalkDist/futureCoverageAt` 改弹带两列/两行口径；新增 `spawnTopReachCols`（出生点顶部 rows0..3 横向走廊可达列，砖可通/钢水挡），`stanceCandidateScore` 新增 `shootPickNorthLaneW/shootPickSpawnCoverW`（北向 clear=1/brick=0.45/steel=0 + 出生走廊覆盖），权重>0 时钢墙北向格硬淘汰；③ `goals/shoot-stance.ts::pickStanceCell` 尾参接两权重，硬门无解时回落普通口径；`goals/goal-planner.ts` 仅在「基地满血 + 无敌人 dBase≤16 + 敌人多数(≥60%)中心行≤12」时启用北向修复选位：普通选位器已给出可用北向位则保持原轨迹（收紧触发，避免 220 局接管面板翻转）；普通位北向被钢挡死时才用加权选位器寻找 walk≤`shootPickUpperWalk`(=1) 的修复位，且修复位须在出生顶部走廊内，并标 `exactCell:true`；postDef 近位 SHOOT 在同样条件下拒绝北向钢墙位；④ `contracts/goal.ts` 增 `GoalTokenLike.exactCell`；`nav/navigation.ts::chooseAim` 支持 `exactCell`（只保留 `to` 候选，不邻格早停）；`exec/drive.ts`：exact NAVIGATE 在覆盖目标格时先按北向弹带（x 对齐 col*16、δ∈[-2,2]）/像素对齐再完成，避免格内偏移导致同格 NAVIGATE↔HUNT 12 拍振荡；exact SHOOT 仅对 x 对齐（不动无关 y，避免 g9 满池翻转）；`goals/goal-planner.ts::atStanceCell` 用弹带实际覆盖 col c/c+1 + 目标行判定到位（x=c*16-1 几何等价也算到位）；⑤ `defaultGameTask`/`goalOptionsOf` 设 `shootPickNorthLaneW=2.5 / shootPickSpawnCoverW=3.0 / shootPickUpperWalk=1`，`DEFAULT_GOAL_OPTIONS` 新键缺省 0（API 旧行为不变）。回归 `tests/nn/rule-ai-g23-north-shoot.test.ts` 6 条（钢墙 3px 弹带阻挡、顶部走廊分段、多数上半区边界、选位器避开钢墙格、exact NAVIGATE/SHOOT 落位、chooseAim 精确路径），并更新 `auto-goal.test.ts` 朝北射界用例留 col10/11 两列、`rule-ai-edge-quality.test.ts` off-ray 用例敌车改 col5（6px 弹带真实几何）。验收：g23-t2500 接管 `gameover/timeout k=6271 kills=13/16 余3` → **`stageclear k=4783 kills=16/20 base=120 hp=177 deaths=1`**（SHOOT 16 段 1114 拍 16 发 4 杀；无长空转）；x222 `last100-cmp --tail 2500` 220 局面板 209 vs 基线 210（3 胜/4 负，噪声级；g23/g100/g215 增胜，g8/g165/g183/g188 回归中 g165/g183 为弹带口径修正副作用；未继续追）；满池 2100 局 `--seed0 43895720`：**1840/2100** vs 基线 1840（翻转 0/0，`tmp/rule-hard-g23n.jsonl`）；`bun run check` 3500 pass/9 skip/0 fail。注意：北向选位当前仅接管上下文（shootEntryPick/alignFallback 对齐参数）启用，非接管池保留原 shootMode enemy；**未 commit/push** | 2026-12-21 g23-t2500 反馈 |
| g165 0:36（多辆南下转直击 → 最南端优先 + 赶路顺手开火） | 用户口径（2026-12-22）：「地图上同时有多辆南下转直击敌车时，应优先处理最南端的敌车；赶往该目标途中，如果能顺手开火命中其它南下转直击敌车，就顺便打一下」，更正：「赶路途中任何敌车都可以顺手前向枪；其它南下转直击敌车若有转头命中解，就转头打一下、继续赶路」。实现：① `goals/south-lane.ts::southMultiStrikeSouthmost`（≥2 辆 `southStrikeThreat` 才返回最南端；`southRowsToBottom` 最小，平局取 y 大/小 id；深南补盲区 `southDeepStrikeThreat` 不计入，保住 g5-t2500 的深南优先级）；`target-priority.ts` 在 R1/nearLead 之后把最南端提到队首，但要求它比其它 south_lane 候选**至少南 2 行**，且当前第一不是 `base_now` / `laneAhead ∈ {wall,base}`（g217 两处宽实现翻负的收口）。② `exec/drive.ts` 的 `southDash`/`southChase` 前向枪统一用 `committedShotCanHit`：不转头、不停步，前方**任何敌车**命中即开火；`exec/fire-control.ts::otherEnemy`/`forwardOnly` 放行其它南下转直击敌车，有真实命中解时允许转头打一枪后继续赶路，普通无威胁车仍只走前向枪。回归 `tests/nn/rule-ai-g165-southmost.test.ts` 7 条。验收：g165 接管 `gameover k=2256 base=0 kills=15` → **`stageclear k=2620 base=120 kills=20/20`**；g217 负翻转单局 `gameover k=1375` → `stageclear k=7675 kills=20/20 baseAlive=true`；满池 2100 局 `--seed0 43895720`：**1840/2100**，与基线 `dfe1d680`/`2a1037b3` 持平（WL 50 / LW 50，净 0；`tmp/rule-hard-g165-final3.jsonl`）；`bun run check` 3524 pass / 9 skip / 0 fail、`bun run build` 绿；**未 commit/push**。 | 2026-12-22 g165 反馈 |

### g165 南端优先级：翻转归因与收窄记录

- 首版「无条件把最南端南下车提到队首」满池 **1830/2100（−10）**；`flips` 选 id=140（Outpost）逐 tick 定位：`southDeepStrikeThreat` 的深南补盲车也被计入，压过 g5-t2500 深南 HUNT 优先级 ⇒ 收窄为只认 `southStrikeThreat`，并把规则放在 R1/nearLead 之后（`tmp/rule-hard-g165a.jsonl`）。
- 第二轮翻转 id=217（Riverbed）：最南端只比当前第一南 1 行，且北车 lane='wall' 已压有效弹道 ⇒ 加「≥2 行」+「top lane≠wall/base」门；id=1665（同局另一处）最南端落在 general 层（剂量门漏标）才需要接管 ⇒ 加 general 例外。
- 第三轮翻转 id=1898（Twin Towers）两车都在 DEFEND 队列且 lane='ring'，旧威胁分更优 ⇒ DEFEND×DEFEND 不放行；id=1283（Labyrinth）北车一发即死、南车 lane='wall' ⇒ 加 one-shot 与 southmost lane≠wall 门（`tmp/rule-hard-g165-final2.jsonl` 仍 −4）。
- 第四轮翻转 id=1310（Crossroads）南车距底行 14 行、北车已直射环墙 ⇒ 中段南车不接管；g165 自身 k=1665 靠 general 例外保留。最终满池 **1840/2100（净 0）**，翻转 50/50 在噪声带内；不再继续叠窄门。
- 工具坑（已修）：`rule-pool-debug rerun` 曾在 AOT 独立可执行模式下直接复用 `tmp/aot/eval-course-ckpt.exe`，改 `src/` 后仍跑旧代码（本轮出现过一次「rerun 净 +20、满池 −13」的假阳性）。2026-12-22 起 `tools/lib/aot-default.ts::aotBinaryFresh` 在 spawn 前校验源码指纹，失活时自动经 `tools/aot-run.ts` 重编译；`NO_AOT=1` 逃生口保留。回归 `tests/aot-binary-freshness.test.ts`。


### hard-s19 回放三问题行为口径（2026-12-22，最终版）

- **用户口径**（`reports/replays/hard-s19-base-l3-t38-seed43895733.replay`）：① 所有敌人在上半区、基地无威胁时道具捡尽捡；DEFEND 期 8 格内高价值 pickup 优先级高于 defend（除非 defend 目标拆毁基地耗时 < 玩家拣到该道具耗时）。② `southStrikeThreat` 的 HUNT 优先级高于其它非 defend 目标。③ 紧急回防（底行 defend target 或距底行 ≤3 行 `southStrikeThreat`）时，对非 defend / 非近底 `southStrikeThreat` 不转弯开火；其它转弯开火必须按弹速+敌速确认能命中；赶路途中向非捷径转弯开火后停住，等转向冷却结束再转回原方向。
- **实现（最终）**：
  - `goals/goal-pickup.ts`：`nearestLowerHalfPickup` 增 `types` 过滤；`enemyBaseKillTicks(world, only?, accurate=false)` 增可选目标列表 + `accurate` 模式（计入 `freezeTimer`；`wall` 分支仅当炮口轴线与基地对齐——纵向车道在基地列 `BASE_POS.col±1`、横向车道在基地行 `BASE_POS.row..+1`——才按「一发破墙直击」，否则按曼哈顿接近估时；默认模式保持既有 `highPriorityPickupBeforeBaseBreak` 口径，改默认会让赛跑拾取过度触发，满池 −2）；新增 `pickupReachTicks`（4 个 2×2 顶点取最小：`breakBrick` A* 路径长度×CELL/速度 + 连续砖段×装填拍）。
  - `goals/goal-planner.ts`：`southWindow` 增 `!southDirectThreat && !quickReturn && !rushDash`；`southPick` 高价值（`HIGH_VALUE_PICKUPS_ALERT`）宽半径 `pickupWide`（16 格），其余仍 `min(pickupRadius,6)`；DEFEND/南下紧迫期 8 格内 `DEFEND_VALUE_PICKUPS` 与 defend 目标竞速：`enemyBaseKillTicks(world, raceTanks, true)` vs `pickupReachTicks`，竞速对象 = `defendList` → `allDefendList` → `rushThreat/quickTarget/best`；带迟滞门 `margin = max(4, ceil(pickTicks*5%))`（防边界逐拍 p1↔p-1 抖动：#509 kill=111 vs pick=112 来回折返）；**仅基地已实际受损（`baseHp < baseMaxHp`）才覆盖既有优先级**（满血 DEFEND 多属预防性标记，实测满血强推/强降净 −6，#81/#44 均满血）；守家更快时 `pickup.priority=-1`（排在 DEFEND/HUNT 后），拾取更快时 `priority=1`。
  - `goals/target-priority.ts`：`south_lane` tier 增 `southStrikeThreat && centerCell.row >= SOUTH_STRIKE_MIN_ROW(=9)`；不加 SHOOT 抑制、不改 `hunt.defend`。剂量门 9 vs 10：row9 走廊车偶抢主目标（#688），但 row10 整体更差（1838 vs 1848），取 9。
  - `exec/fire-control.ts`：`urgentReturn = defendTravel || trackedNearSouth`（`trackedNearSouth` 需 HUNT、南威胁 ≤3 行、尚未到站且守位在南侧）；`urgentAllowedTurn = isDefendThreat || (southStrikeThreat && 距底行 ≤3)`；紧急回防时非允许目标只准行进方向前向枪；其它转弯枪（exact frozen 兜底、loose）要求 live 预测命中（`strictTurnFire = urgentReturn || spatialGoal || inDefendPeriod`，普通 HUNT 对枪保留 frozen 兜底）；`committedShotCanHit` 仅收紧转弯（直行前向枪保留 g165 旧口径）；赶路非捷径转弯枪触发 `travelTurnFireDir/ReturnDir` 停住，用 `turnWillCommit` 等转向冷却真实结束后交还 drive，`travelTurnFireCd` 冷却期禁所有转弯枪；状态字段在 `controller-state.ts`/`controller.ts`/`goal-runtime.ts` 清理。
- **否决/回退记录**（本轮实测，不再重犯）：`southPick` 全类型去 6 格上限 1829（2093：22 格外 fence 拖走 30+ 秒）；`bestSouthStrike`/禁 SHOOT 1810（丢掉 SHOOT 站位秒杀）；`hunt.defend = isDefendThreat` 1836（非 defend 主目标丢守家语义）；G2 无满血门 1843；G2 无迟滞门 1843（#509 抖动）；`SOUTH_STRIKE_MIN_ROW=10` 1838；全局收紧转弯枪 −36。
- **验收**：新回归 `tests/nn/rule-ai-s19-replay-fixes.test.ts` 9 条 + 既有 5 个 Rule AI 测试文件共 121 条通过；回放 `--stage 18 --seed 43895733`：`stage_clear tick=5390 kills=20 lives=3 baseAlive=true damage=158 powerUps=6`（胜）。满池 2100 局 `--seed0 43895720`：**1848/2100**（基线 g165 1840，净 +8；翻转 负150/正158）；分项：仅规则3 执行层 `tmp/rule-hard-s19-exec-only.jsonl` = 1844（+4 vs 基线），规则1+2+3（G2 关）`tmp/rule-hard-s19-final4.jsonl` = 1849（+5 vs 规则3），G2 开/关 1848 vs 1849（负2/正1，−1 在噪声带内）；`tmp/rule-hard-s19-final7.jsonl` 为最终口径（与 final6 同分 1848）。`bun run check` 3556 pass / 10 skip / 5 fail（5 条均为并行 UI 改动遗留的 `new-powerups`/`guard-ally`/`super-powerups` 既有失败，Rule AI 相关 0 fail，`rule-ai 模块边界` 哨兵通过）；`bun run build` 绿（lint + typecheck + vite build）；未 commit/push。

### hard-s34 回放两问题行为口径（2026-12-22）

- **用户口径**（`reports/replays/hard-s34-base-l3-t43-seed43895764.replay`，Battlement / local=33 / seed=43895764）：
  ① s34 是中路无钢图，player 没有据守中路，被敌人从中路涌入。中路无钢图没有 DEFEND 或 PICKUP 目标时，player 应该在中路附近 SHOOT 或 HUNT，防止敌车凿穿中路。
  ② 0:21 时刻 player hunt 底行目标时从地图顶部绕行，后面回防中路路线复杂、回防不及时基地被毁。中路无钢图 player hunt 下半区两边的敌人时，需要在下半区寻路；没有现成通路就开墙清路，便于击杀该目标后及时回防中路。
- **实现**：
  - `goals/mid-lane.ts`：新增 `LOWER_HALF_HUNT_ROW=13`、`midLaneApproachThreat`（中心列 11..14 的最逼近基地敌车，不要求已朝下/已打穿环墙）、`midLanePostCell`、`midLaneLowerHalfHunt`。`midLanePostCell` 先要求全图有 ≥4 块砖（空场/测试 arena 不触发）且可走候选里最长向上弹道 ≥3 格（Steel Web 初始中路被砖封死最长 1 格 ⇒ 返回 null，交给普通 hunt/凿墙）；有中路逼近敌车时在中路肩带（top-left col 11..13）选「能打到它、尽量位于它与基地之间」的最近格，否则选正上方弹道最空的格（同分取更近玩家/更靠下/中列），复用 `walkDistField` 可走距离。
  - `exec/stance-selector.ts`：新增 `tryMidLanePost`（排在 g14 `tryMidLaneGuard` 之后、`soloDuel`/通用站位之前），仅在 `midLaneNoSteel` + 目标集无 DEFEND/PICKUP + **场上无敌车进入下半区** 时返回 `lastStrategy='mid-lane-post'`；结果按 6 拍 / 地形 revision 缓存避免每拍 `walkDistField`。有下半区敌车时让位给下半区 hunt（由规则②走下半区路线）。
  - `nav/navigation.ts`：`ReplanRequest` 增 `lowerHalfRoute?: boolean`；启用时把 top-left row < 12（中心行 <13）的格子加 `LOWER_HALF_ROUTE_PENALTY=4096` 并入威胁成本（复用缓冲），A* 会尽快进入下半区、之后只在下半区绕行/凿砖（`breakBrick` 沿既有 carve 链）。
  - `exec/drive.ts::replan`：HUNT/ATTACK 目标在下半区且 `midLaneNoSteel`（且非 detour）时置 `lowerHalfRoute:true`。
- **满池与分项评估**（基线 `tmp/rule-hard-s19-final7.jsonl` = 1848/2100，`--seed0 43895720`）：
  - 回放 id=1573：`gameover t=2593 k=5 base=0` → **`stage_clear t=5409 kills=20/20 lives=3 base=120`**（damage 216, powerUps 7）。
  - 首版满池（无 Steel Web 向上火线门）`tmp/rule-hard-s34.jsonl` = **1851/2100**（+3）；240 局分项：Rule2-only 187、Rule1-only 185、both 194（Steel Web Rule1 单独 −3，初始中路被砖封死却把玩家钉在墙下）。
  - 最终版（加 ≥3 格向上火线门）满池 `tmp/rule-hard-s34-v2.jsonl` = **1855/2100**（vs 基线 net +7，翻转 33 胜 / 26 负；其他 31 关逐局 ticks/outcome 0 差异），分关：Battlement 38→42、Steel Web 56→58、Riverbed 41→42、Checkers 56→56。
  - 被否决/收紧：Rule1 不检查下半区敌车/无砖/Steel Web 火线门时 1851 且 Steel Web −5（`tmp/rule-hard-s34.jsonl`）；只做 Rule2 240 局 187（Battlement −3）、只做 Rule1 240 局 185；两规则在 Battlement/Checkers 有 interplay，必须同时启用。
- **回归**：`tests/nn/rule-ai-s34-fixes.test.ts` 7 条（中路驻守格/带外拉回/DEFEND·PICKUP 让位/下半区让位/Steel Web 无火线门/`midLaneLowerHalfHunt`/Navigation+GoalController 下半区路径不绕顶）。**未 commit/push**。

### hard-s28-t69 回放三问题行为口径（2026-12-22）

- **用户口径**（`reports/replays/hard-s28-base-l2-t69-seed43895761.replay`，Thicket / local=27 / seed=43895761，eval pool id=1462）：
  ① 0:08 追击 `southStrikeThreat` 敌车：如身位落后于目标且横向距离 ≤2 格，应并道后背击。
  ② 0:41 freeze 期间对 hunt 目标比较行对齐 vs 列对齐耗时，选最快能打击到敌人的路线；仅隔 1–2 块普通砖墙时可先对齐再拆砖清出火线。
  ③ 任何时刻 player 都不应向自家环墙/基地开火。
- **实现**：
  - `goals/south-lane.ts::southBackstabPlan`：左列差门放宽到 `colDiff<=3`（2×2 车体横向 footprint 间隔 ≤2），但仅限**基地满血**且玩家中心在敌车中心北侧（落后）；基地已受损时 3 列背击让位底行回防，同列/≤2 列旧口径不变。
  - `predict/stance-eval.ts::freezeCarveShotFrom`：逐方向模拟 6px 弹带，忽略 1–2 层普通砖并记录拆砖层数；钢/基地/自家环墙砖直接阻断；`cost = bricks * shotIntervalTicks + hitTick`。`exec/stance-selector.ts::freezeStanceCell` 统一按 `walkDist*ticksPerCell + cost` 比较行/列对齐并排除与敌车车身重叠候选；`exec/drive.ts::freezeDrive` 到位后朝砖开火拆线，转向同拍开火避免原地抖动。
  - `core/grid.ts::ownBaseBlocked`：移动中的敌车仅在**沿弹道同轴移动**时才可阻挡朝环墙/基地的弹道；垂直/横向穿过弹带（s28-t69 1:00 仅 0.8px 擦过向下的 6px 弹带）不再算豁免。
- **回归归因（防重开）**：
  - 首版「所有移动敌车都不算挡弹」满池 1781/2100（−75），负翻转 id103/id1993 为底行追射同轴移动敌车被误禁；收紧为仅排除非同轴移动后恢复。
  - 3 列背击无基地满血门：Thicket id552（baseHp=20）在 1424 拍被背击抢走底行回防优先级导致 base_destroyed；加 `baseHp < baseMaxHp` 让位门后 552 恢复 stage_clear。
  - 试过把 3 列「落后」收紧为至少半格（8px），但延迟了 id1462 0:08 背击启动，目标局从 stage_clear 变 gameover，已否决。
- **验收**（基线 `tmp/rule-hard-s34-t98.jsonl` = **1856/2100**，`--seed0 43895720`）：
  - 目标局 id1462：`gameover t=4133 kills=11 lives=2 baseAlive=0` → **`stage_clear t=4538 kills=20 lives=3 baseAlive=1 damage=200 powerUps=5`**。
  - 翻转局 `rerun`（`tmp/rule-flips-s28-v5.jsonl`）：`fixed=100 still_lost=33 held_gain=42 regressed=16`，**net_vs_ref=+9**（newWins 142 vs refWins 133）。
  - 满池 2100 带 `--reuse-jsonl tmp/rule-flips-s28-v5.jsonl`：**1863/2100**（vs 基线净 +7；逐局翻转 +48 / −41；gameover 236（基线 243）；`tmp/rule-hard-s28-final.jsonl`）。
  - 回归 `tests/nn/rule-ai-s28-t69-fixes.test.ts` 7 条；15 个相关 Rule AI 测试文件 183 pass；`bun run build` 绿；`bun run check` 3580 pass / 9 skip / 6 fail（6 条为既有无关失败：5 条 super-item/guard + 5000 分掉落里程碑，来自工作树并行未提交改动）。**未 commit/push**。

---

## 2. 承重默认值及其理由

> **以代码为准**：`src/ai/rule/contracts/options.ts` 的 `DEFAULT_GOAL_OPTIONS` / `DEFAULT_GOAL_CONTROLLER_OPTIONS`
> 与 `tools/sim/human-replay/*-run.ts` 的 `defaultGameTask` 存在口径差，且多处缺省在后续条目里被反复调整
> （同一面板常出现 src 缺省与面板缺省不同档）。改动前先读代码，不要相信本表或旧条目的数值。
> 下表只列「改错会静默掉胜率」的承重项及其理由。

| 项 | 承重理由 / 反例 | 来源 |
|---|---|---|
| `shootStaleTicks` | 必须「有开枪证据」才续 SHOOT，否则目标层自锁（g77 1694 拍 1 发）；取值按「3 秒整 + 另两面板无回归」，不按单局最优（120/150 非单调说明时序混沌） | §67 |
| `shootEntryMinHp` / `shootPostDefMinHp` | 入口血量门是 last1000 197 的承重门；<200 回退到 191–194（低血 SHOOT 站桩被拆家），尾 2000 准入臂又把它改 0 | §111、§117 |
| `shootPickGateW` | 当前同线才开段；回 0.2 掉到 123–129 | §109 |
| `huntBlockBase` | 全局 12/4 均负；DEFEND 内按方向门控也负 | §117 |
| `baseShooterFirst`（2026-12-31 字段已物理删除：规则内零读取点，规则层退役） | 必须放在 `defending` 覆盖之后，否则防守段永不生效（历史约束） | §117 |
| `pickupValueBonus` | 炸弹/EMP/冻结按 `d-bonus` 计分；4 优于 8（137 vs 136） | §68 |
| `lowHpRetreat` | 残血回撤对保局面有价值；收太紧掉胜率 | §76 |
| `multiHunt` / `multiHuntBand` | 无界多槽负收益（弹槽 +28%）；只给「真正要拆家」车（dBase≤6）才有 +5 | §46、§47 |
| `shootExitDrainHorizon` / `shootExitPreBase` | 设为缺省会让 last1000 掉到 188–194，故历史上只作 opt-in | §109、§110 |
| `baseFlatFace` | >0 时躲弹层直接 return、站位不换目标（defend1 门控） | §24 |
| `huntStanceStick` | 贴位≤2 或敌车≤3 才粘；粘滞位下一拍挨实弹则不粘 | §76 |
| `threatStepWindow` | 入口门无损点；缺省曾是 5，`--entry-gate` 用 7 | E30 |

---

## 3. 已否决机制清单（防重开旋钮）

以下机制都做过确定性 A/B 且为负或不可分，**不要重新引入**；如要重做，必须先答「当初为什么负」。

| 机制 | 结论 | 一句话原因 | 来源 |
|---|---|---|---|
| ETA / 预测选位（`pickStanceEta`、`pickStanceByPath`） | 否决 | ETA 是瞬时量、抖动成本吃掉收益；预测与决策自激（反馈回路不稳定） | §21、§89 |
| `huntHoldCell`（原地等目标进列） | 否决 | 「目标轨迹会经过我的列」≠「那时我打得到」；上限 140 拍 hunt1 59.5% | §19 |
| `huntLocalCover` 深版（覆盖分代理） | 否决 | 只看「有解」不看「这一枪后还能维持几拍」；属策略层重写 | §16、§17 |
| `baseRescue`（队首插队） | 否决 | 打断清场节奏，完成率掉 1.7pp；必须做成主 HUNT+副 DEFEND 并发 | §17 |
| 无界 `multiHunt` | 否决 | 队列次要目标也要 setGoals 清路径，弹槽 +28% | §46 |
| `faceEta` + `wound` 加权 | 否决 | 打断站位换命中面，整局长程必亏（147→131–139） | §113 |
| 中心格对齐缺省（`cellOfTank`→`centerCell`） | 否决 | 规则守位几何按左上角标定，全局改中心格整局 −15~20 胜；口径对齐只用于离线分析 | §109 |
| `urgent`「不等掉血就插队」 | 否决并删除 | 路过射界抢主目标 ⇒ −3 胜、拆 +6 | §61 |
| `shootRoutePredict` / `shootRouteFace` | 否决 | 有解桶两臂已持平；缺口不在「不知道它会拐」 | §49 |
| `huntSpray`（就绪即扣扳机） | 否决 | 多出的 738 发全打在空走廊，击敌率 74.5%→45.9% | §67 |
| `defendFarFallback` | 否决 | 远回退改变站位但末 500 胜/拆不变、mean +56；救 g178 的是 SHOOT 不自锁 | §67 |
| 底行拦截位强插 `defendStanceCell` | 三轮否决 | 只修到个别局；主因是早期漂移/追远车离开基地带，强插造成 ±10 局重排；应走目标层 leash | §117 |
| `shootEntryClearBase` / `shootEntryDefendHold` | 否决 | 简单入口门会连带掐掉人类长 SHOOT 起手（召回 35%→1.4%） | §110 |
| `RULE_HUNT_LOOSE` / `RULE_DEF_HOLDNOW` / `huntLoose` / `defHoldNow` | 否决 | 整局阵亡 14→15~29 | §114 |
| `pickup breakBrick:false` | 否决 | PICKUP 规划穿墙属实，但改规划器整局 120→114；应本地放弃/重规划 | §58 |
| 「少打空枪」族（shootFireTiming/shootSpray 等） | 否决 | SHOOT 第一价值是持续有弹在空中 | §48 |
| `huntWalkStance` / `huntIntercept` / `huntLaneGate` / `muzzleAim` / `baseThreatLock` / `huntSideSwitch` 等 | 已退伍删除 | 2100 未开 + 缺省未开 + 不在架构清单 + 无专属单测 | §141 |

---

## 4. 诊断结论（缺口归因，避免重开已否证方向）

- **拾取数由击杀→掉落供应决定，不是拾取策略**：两臂「拾取/掉落」转化率相同（1.54 vs 1.60），防止把击杀差误读成「不去捡」（§69）。
- **HUNT 差距是机动不是瞄准**：距离分布完全相同，差别在跨格里程 2.13×、dirFlips 3.66×；站位旋钮已到边际（§16）。
- **命中序列差距是接敌几何**，不是选目标/开火优先级（§70、§71）。
- **丢线主因是「自己在动 / 换向」**（82.3%，换向率 3 倍于人类），敌车转向仅 0.9%（§71）。
- **翻转局共因运动层/击杀转化**（错位格开枪、伤害撒在多车），不是目标层；判决看两面板联合条件，不要为一帧过拟合（§75）。
- **终局基地被拆缺口在情境选择**（HUNT↔DEFEND 抖、守位不可达），规则层 10 个新臂全负（§25）。
- **SHOOT 占比低的瓶颈在「站多久、站哪」**，不是站着打得准不准（拍内质量已与人类一致）（§42）。
- **观测口径陷阱**：`stats.shots` 与引擎 `fireDone` 脱钩，不能据此断言「没开枪」（§88）。
- **2×2 体型「一步横移脱离火线」物理不成立**（仍压原火线）；开阔地等窗口反而挨打，复刻人类等待需可见性 / 掩体模型（§E8、§E9、§E10）。
- **车身挡弹是开火的副作用**，不是可主动利用的守家手段；守家半径调整无效，缺口在目标选择层（§E21、§E22、§E24）。（2026-12-19 更新：直击基地的在飞弹按 §1 用户口径必须主动拦截——先开枪对消，来不及则车身硬扛；本条旧结论仅指一般守家站位。）
- **受击额外伤害来自入口侧暴露**（aimed=0，移动中 12.2×），`huntEvade` 只治出口侧；入口门才是无损点（§E29、§E30）。
- **g106 底行威胁未切换是看门狗误弹槽，不是目标层漏标**：k=483 起 `inferGoals` 已把 16105 标为 defend；k=479 执行器把 HUNT:16105 误判 `unreachable` 是进展看门狗 240 拍窗口跨过了 k=461 兜底目标集切换，拿 k=239 旧采样格 (7,24) 与当前同格比较（期间有移动并回位）。修：`watchEpoch` 在 `setGoals`/`advanceGoal` 自增，看门狗按纪元重置；验收 g106 接管 `gameover k=622 base=0 kills=16/20` → `stageclear k=2297 clearK=1994 base=20 kills=20/20`，2100 局 **1701/2100**（基线 1699，+2；gameover 400→399，max_ticks 1→0）。

---

## 5. 工具与口径纪律

- **CLI 缺省必须与 `defaultGameTask` 同步**，否则整局读数静默错档（§98）。
- **跑台开关必须真实转发**：`score*` 臂漏传 `mode`、`hunt-gap` 漏传门控都曾静默空转；修后缺省臂应逐字节相同（§8、§12）。
- **逐帧工具必须逐项照抄配对跑台的构造参数**并用 `blockedShots` 对账（§18）。
- **`danger:check` 必须跑完整 174 段**，只跑 9 段会掩盖新增拆家（§25）。
- **标签口径**：v2.10 取代宽口径补丁；`NAV_MIN_TICKS=20` / `NAV_MAX_IDLE_FRAC=0.3` / `HUNT_MERGE_GAP=70`；HUNT 合并拍取**该拍实时最近活敌**（§11、§13、§14）。
- **人类目标回放 ≠ 策略**：跨面板相减会重复踩坑；整局参照只能是人类原始输入 175/185，标签注入臂 0/185、目标 oracle 108/185（§39）。
- **`--every` 是目标重算间隔不是 trace 粒度**；`|Δ|≤1 局`视为噪声（同一语义跨版本出现 133/134/135/136 读数）（§91）。
- **快照口径与闭环口径不可偷换**：`shoot-stance-eval` 的 95.5% 是快照口径，不是 back=200/20 的闭环同格率；back / `shootPickStay` 缺省变动必须连带更新面板读数（§103、§104）。
- **模块边界**：`contracts → core → predict → nav/survival → goals → exec` 单向；`planGoals`/`rankTargets`/`findPath`/`moveDir` 唯一入口（§140，已由 `tests/nn/rule-ai-module-boundaries.test.ts` 固化）。
- **退伍开关四条件**（物理删除判据）：① 2100 跑台未开 ② 现役缺省未开 ③ 不在架构保留清单 ④ 无专属单测；先产出受影响清单再统一过门禁（§141）。

---

## 6. 来源索引与检索

**迁移边界**：`DECISIONS.md` 行 15858–20886（2026-12-11 ～ 2026-12-19 的 `§2026-12-11-*` ～ `§2026-12-19-rule-ai-*`，共 175 条）
已整体迁出。2026-12-10 及更早的 goal-NN 训练 / 采样 / 面板条目不属于 Rule AI，未纳入本次清理。

**三类去向统计**：约 81 条由既有单元测试固化后删除；25 条本次补测后删除；约 69 条无法单测的口径 / 否决 /
诊断结论收敛到本文档 §1–§5。

**本次补测新增文件**（覆盖原先缺测试的条目）：

| 测试文件 | 覆盖的原条目 |
|---|---|
| `tests/nn/rule-ai-hunt-defaults.test.ts` | label-taxonomy-v210、hunt-solo-tune-default、hunt-pixel-align、stance-score-missed-weights |
| `tests/nn/rule-ai-hunt-gates.test.ts` | hunt-muzzle-evade-default、hunt-multi-cover-default、defend-hunt-shared-gate、goal-replay-verify（huntIceCommit） |
| `tests/nn/rule-ai-fire-contracts.test.ts` | hunt-definition（replan）、multihunt-band、opfire-hunt（firingCommit）、opfire-lateral、bullet-order（leadReachCheck / HOLD_REINJECT） |
| `tests/nn/rule-ai-drive-contracts.test.ts` | tail700（drive 反步护栏 / 拾取分档）、stance-stick-lowhp、unlock-step、hold-reinject |
| `tests/nn/rule-ai-edge-quality.test.ts` | edge-intercept、shoot-quality-gate、hunt-bandfire |
| `tests/nn/rule-ai-early-executor.test.ts` | turn-defer、tick-aligned-fire-step、hunt-parity-push、long-hunt（unblockStep）、entry-gate |

**如何查某条旧条目**：`DECISIONS.md` 里已无该条目；用 `git log -S '<条目 ID>' -- DECISIONS.md` 找到迁入前的提交，
或按机制名在 `tests/nn/` 检索（测试名直接对应机制/问题编号）。

<!-- cleanup-archive 2026-12-19 -->

## §90

## §178

## §223

## §2026-09-24-goalnn-halt-crash-vs-conservative
x20 闪避系列的熔断分两类：① **崩溃类**（`mean < 6.19` / `timeout > 5%` / `kl` 连 3 轮 ≥ 0.075）走
`gate-halt-mode=notify`（**只记录不自动停**）+ 人工盯盘；② **保守陷阱类**（`cellsVisited`/`move%`/`pass` ……

—— 全文（背景 / 备选与否决 / 代价 / 回收条件）→ `docs/nn/engineering.md` §20「决策正文归档」· 锚 `### §2026-09-24-goalnn-halt-crash-vs-conservative`

## §2026-12-10-executor-first-curriculum
**裁定**：暂停 `spatial-goal-set-policy` 的 S4（执行层 PPO on 冻结 P1d 头），改走
`plan/executor-first-curriculum.plan.md`（v1 待审查）：

0. **前置缺口**：① `dodge-l0` 接进 `GoalController`（现在**零调用**，61/68 死的直接原因）；
   ② 集合完成口径去 churn（顶掉单列，现 62% 目标被下次注入顶掉）；③ 人类目标回放器
   （121 局 tick 级 goal 标签 → 决策点目标流 + 失配判定）。
1. **Stage 1（规则，零训练）**：规则执行器在人类拆出的目标上对齐人类，产出**能力矩阵**
   `{goal_type × stage_archetype} → completion / mean_time / survival / failure_class`。
2. **Stage 2（PPO）**：规则执行器当环境训**目标头**（semi-MDP 承诺步 + `export-goal-rollout.ts`），
   rollout 在「规则 / 加噪规则 / 早期 NN（6:3:1）」上随机化，防过拟合执行器怪癖。
3. **Stage 3**：冻结 Stage 2 的目标头训 NN 执行层，主判 **≥ 规则执行器**（完成率/time-to-goal/
   死亡 ≤0.5/局），过此才谈超越人类（人类只报数，不进 DoD，AGENTS §0.2）。

**理由**（`docs/nn/experiments.md §264`，68 局 35×2×1×6000 带敌，同执行器只换目标来源）：
oracle 可达格 **88.2% / 203 拍 / 死 6**；P1d 预测 **77.9% / 3,307 拍 / 死 61**；不可达 6.2–10.7%；
62% 目标被顶掉；slot0 完成 9.9% / slot1 **3.2%** / slot2 0。⇒ **目标可达性不差（−10pp），
差在「内容 + 时序」；死亡 61/68 是执行层的账**。故：单目标执行可规则化，长局存活与多目标整合不可；
选择层当前**不可测**（churn 污染 + token 无代价/紧迫特征）。

**被否决**：① 继续 S4（冻结 41% 头训执行，等于把 41% 天花板焊死）；
② 直接开目标层 PPO 而不先修执行器与口径（奖励会被规则怪癖 hack，读数不可归因）；
③ 再跑逐拍 BC / DAgger / head-split 变体（§263 已判死）。

**证据**：`plan/executor-first-curriculum.plan.md`、`docs/nn/experiments.md §264`、
`tmp/goal-{oracle-real,layer-real,layer-pe12,layer-pe120}/floor.json`。

## §2026-12-22-hard-s34-t98-freeze-and-defend-priority
**来源**：`reports/replays/hard-s34-base-l3-t98-seed43895751.replay`（stage 33 Battlement / seed 43895751，eval pool id=1118）两处用户指认。

**问题①（0:33，战略道具 freeze 不捡）**：freeze 掉落在 player 北边 10+ 格外，基地无威胁、无 DEFEND 目标，player 却没捡。
**问题②（0:43，底行横向敌车 vs 上半区游荡敌车）**：底行有敌车横向移动，player 却向北边上半区横向移动的敌车开火。

**用户口径**：
1. **无 DEFEND 目标时 freeze 必须要捡**；有 DEFEND 目标时，只要「捡 freeze 耗时 < 敌人拆基地耗时」也必须要捡。
2. **DEFEND 目标的 HUNT 优先级远大于上半区游荡敌车**。

**实现**：
1. `goal-pickup.ts` 新增 `mandatoryFreezePickup(world, player, defendTanks, defending)`（并把 `pickupReachTicks` 的顶点/路径估算抽为内部 `bestPickupRoute`）：
   - `defending=false`：任何能赶在消失前拿到的 `freeze` 都必捡（不限 `pickupWide` / `pickupFirstRadius` / 基地安静门 / `rushDash`，不受火线路径安全拦）；
   - `defending=true`：只用真正的 defend 目标（`defendList`，空则 `allDefendList`）的 `enemyBaseKillTicks(..., accurate=true)` 做严格竞速（`pickupReachTicks < kill`，无迟滞 margin）；拆家更快则返回 `null` 让位守家。
   - `goal-planner.ts` 在拾取分支前计算 `freezeOverride`：绕过 `criticalBaseDuel` / `rushDash` / 常规守家/价值分支，强制 `PICKUP priority=1`（先于 DEFEND/HUNT/SHOOT）；无活敌/无 `best` 早退路径同样先查 freeze（`pickupRadius: 0` 仍关闭全部战斗期拾取，不破坏 A/B 开关）。
2. `target-priority.ts` 在所有排序后特例（R1/nearLead/southmost）之后加守卫：若队首是「非 defend、非 base_now、不威胁基地、上半区（中心行 < 13）」的游荡敌车，且队列中存在 defend 目标，则把第一个 defend 目标提回队首；下半区南下直击/底行横向（g165 0:36）仍保留最南端接管口径。

**回放诊断（重要）**：录像播放使用 `parseReplayFile` → `reconcileSnapshotStage` 把 `initialSnapshot.stageIndex` 设为 33（eval 录制实跑是 `loadStageData(stage, 0)`），分数缩放 `1.05^stageIndex` 改变 5000 分掉落里程碑，播放世界 0:33 掉的是 `freeze@25,1`，录制实跑同拍掉的是 `decoy@24,11`；0:43 播放世界底行 `#127 fast@18,25right` 是 defend 目标，而录制实跑世界 `#127@25,18up` 是普通目标。
- 回放是 open-loop 录制输入，Rule AI 改动无法改变看录像时的已录输入；闭环 eval `trace --id 1118` 改前/改后逐字节相同（`gameover ticks=5906 kills=15`）。
- 在播放世界接管验证：T1980 起 `goals=[PICKUP freeze p1 cell=49, SHOOT]`，player 一路北上，T2180 捡到 freeze（`frz=20000`）；T2570 起 `goals=[DEFEND, HUNT #127 defend]`、策略 `bottom-row-lane`，先向左移动/向左开火（不向北开火），T2670 击杀 `#127` 后按无 defend 规则转捡 freeze。

**验收**：
- 新回归 `tests/nn/rule-ai-s34-t98-fixes.test.ts` 6 条（0:33 实景/18 格外 freeze/defend 竞速胜/defend 竞速负/0:43 实景/rankTargets 上半区游荡车不得压 defend）；其中无 defend 强制 freeze 与 rankTargets 守卫先红后绿。
- 修订旧契约 `tests/nn/rule-ai-fire-contracts.test.ts` §46 规则 4：基地受威胁且无 DEFEND 目标时 freeze 由旧 `priority=0` 改为新口径 `priority=1`（并在测试名注明 2026-12-22 修订）。
- 相关 12 个 Rule AI 测试文件共 171 条全通过；`bun run build` 绿（lint + typecheck + vite build）。
- 满池 2100 局（`--seed0 43895720`，基线 `tmp/rule-hard-s34-v2.jsonl` 1855/2100）：**1856/2100**（净 +1；翻转 +17/-16；Battlement 42→43，Riverbed 42→44，Thicket 43→41 等；`tmp/rule-hard-s34-t98.jsonl`）；`rule-pool-debug rerun` 复核翻转：`fixed=0 still_lost=16 held_gain=17 regressed=0`。
- `bun run check`：格式/lint/typecheck 绿；测试 3569 pass / 9 skip / 6 fail，6 条均为既有无关失败（5 条 super-item/guard UI 用例 + `tests/simulation.test.ts` 5000 分掉落里程碑用例，不涉及 Rule AI；工作树仅有本任务 5 个文件变更）。
- **未 commit/push**。

## §2026-12-21-g183-freeze-blank-fire-and-defend-priority
**来源**：`reports/replays/g183-t2500-rule-takeoff.replay`（x222 第 183 局、tail=2500 接管）两处用户指认。

**问题①（0:36，冰冻期放空枪）**：玩家斜顶在敌车右上角（子弹从敌车顶缘上方 0.1px 擦过），
`drive.ts` 挡路分支的「朝路径方向盲开」每冷却一发，整个冰冻期 13 发全空、原地卡 591 拍
（`hasShotSolution=false`、侧向是砖，旧链既不开墙也不后撤）。
**问题②（1:23，DEFEND 期北行捡低价值 decoy）**：底行西侧两辆敌车处于直击位（DEFEND），
玩家却去 8 格外拿低价值 `decoy`；根因是 `bestPickup` 的通用近半径 `d <= near(8)` 兜底
对**任何类型**放行，`lowTypes` 只负责「添加」不负责「收口」。

**裁定（用户口径）**：
1. **瞄敌连续未中 ⇒ 更改对齐站位/目标**：新增 `tracking.trackAimMisses` 账本（纯函数、可单测）：
   真实开火（`world.fireDone` 增长）后若全场敌车命中计数没涨即记一发未中；
   **冰冻期**（`freezeTimer>0`）或**站定空放**（`!player.moving`）累计 `FREEZE_AIM_MISS_LIMIT=2` 发
   ⇒ 清空 `stanceCell/path` 并强制重规划（不弹槽换目标）。命中任意敌车即清零。
   回归 `tests/nn/rule-ai-g183-fixes.test.ts`（含纯函数用例）。
2. **顶死脱困**：`drive.ts` 挡路分支在「无射击解 + 侧移不可用 + 零进展 ≥ `TANK_PIN_STALL_TICKS=60`」
   时朝反方向后撤 `TANK_PIN_ESCAPE_TICKS=12` 拍再强制重规划；反方向也不可用且侧向紧邻砖
   ⇒ 朝侧墙开火开墙（`frontIsBrick` + 不朝基地 + 冷却就绪）。后撤锁存于 `ControllerState.tankPinDir/Run`。
3. **DEFEND 期低价值拾取收口**：`bestPickup` 中 `o.defending && LOW_VALUE && !HIGH_VALUE` 时，
   仅「贴身 ≤ `lowRadius`」或「落点在基地带 ≤8 格」才允许；其余（**含满血基地**）一律不捡。
   这收紧了 g61 的旧口径（旧测试 `pickup-crit-base-gate.test.ts` 的「满血 + DEFEND 同位置照旧可捡」
   一并更新为不捡并在该测试注明新口径来源）。

**验收（基线 `dfe1d680` = 1840/2100）**：
- g183 接管转胜：`timeout k=6098 base=56 kills=16` → **`stageclear` kills=19/20 base=120 lives=4**
  （`last100-cmp --tail 2500 --trace-game 183`）。
- 满池 2100（`--seed0 43895720`）：**1840/2100，净 0（6 负 / 6 胜）不倒退**；
  结果 `tmp/rule-hard-final2.jsonl`。
- `bun run check` 绿（3504 pass / 9 skip / 0 fail）、`bun run build` 绿。

**被否决（防重开）**：
- **直接抑制「打不中的挡路盲开火」**（命中预测门 / 仅擦边空枪门 / 加对消·崩砖豁免门都试过）：
  g183 能转胜，但满池分别 −28 ～ −48（被压掉的子弹含穿车命中、崩砖开线、对消敌弹等隐形价值；
  且 `firing` 意图参与走位耦合，简单置 false 会翻转 evade/转向语义）。用户口径本身允许
  「连续两发未中才换」，故改用机制①（两发未中 ⇒ 换对齐站位）达成同一目标，不再抑制开火。
- **脱困阈值 30/20（拍）**：可用但比 60/12 多 ~5 胜负；满池取 60/12（1840）。

## §2026-12-10-executor-first-params
**裁定**（接 `§2026-12-10-executor-first-curriculum`）：

| # | 问题 | 决定 |
|---|---|---|
| Q1 | Stage 2 目标承诺步 | **事件触发**（goal_done / goal_invalid / powerup_spawn / player_hit / base_threat / idle_timeout=60）；加事件走新预注册 |
| Q2 | Stage 2 是否动执行器 | **全冻结**，只做观测噪声/动作抖动；不引入改变能力上限的变体 |
| Q3 | Stage 1「接近人类」门槛 | **完成率 ≥80% · 耗时 ≤1.5×人类 · 被击中数 ≤1.5×人类**；失配率只报不判 |
| Q4 | Stage 3 用 God-AI 轨迹 | **完全不用**（无蒸馏、无数据增广、无奖励塑形） |
| Q5 | dodge 覆盖记账 | AI 定（AGENTS §6.2）：**视为环境动态**——策略只对覆盖前动作负责，采样记 `dodgeOverride=1`，不丢样本、不做重要性修正 |

**派生硬前置（G4 受击计量）**：Q3 的“被击中数”**当前不存在**——`Tank.hitCount` 是渲染装饰
（`SimulationCombat.ts:653` `Math.min(...,4)` 封顶），真实伤害走事件总线
（`player_hit` / `player_damage{damage}`）。必须在 Stage 0 增：面板侧计 `hitsTaken`/`damageTaken`
（跨复活累计），人类侧用 `tickHashes` 校验的确定性重放数同一指标。Stage 0 由 1–2 天改 **2–3 天**。

**风险记录**：Q2 全冻结 ⇒ 目标头过拟合规则执行器的不迁移风险上升（原计划用 6:3:1 执行器随机化缓解，
现改为纯噪声扰动）。缓解押在 Stage 3 主判「NN 执行层 ≥ 规则执行层」——回退即停，不进 P4。

**证据**：`plan/executor-first-curriculum.plan.md` v1.1 §10；`src/game/SimulationCombat.ts:648-653`；
`src/types.ts:311-317`。

## §2026-12-10-budget-1.5x-and-time-ratio
**口径**（用户 2026-12-10）：执行器允许比人类慢，默认 `--budget-mult 1.5`（人类 20 拍 → 执行器 30 拍内
完成算完成）。**耗时变化必须记录**：每个场景写 `humanBudget` / `doneTick` / `ratio=doneTick/humanBudget` /
`withinHuman`（严格 ≤ 人类预算）。报告同时给 `ok@1x`、`≤人类%`、`mean ratio`、ratio 分桶
（≤1 / 1–1.25 / 1.25–1.5 / >1.5）；`--budget-mult 1` 可回到严格口径。跑台上限 `--max-budget` 提到 3000
（人类预算封顶 1500 ⇒ 1.5× = 2250）。

**1.5× 基线**（x121，1,656 场景，8 workers ≈ 2s）：
| class | tier | ok@1.5x | ok@1x | ≤人类% | mean ratio |
|---|---|---:|---:|---:|---:|
| pickup | k03/k05/k07/k10 | 100 / 87.2 / 81.8 / 81.5% | 100 / 82.1 / 81.8 / 77.8% | 100 / 94.1 / 100 / 95.5 | 0.32 / 0.60 / 0.58 / 0.75 |
| navigate | d-near | 98.0% | 94.0% | 95.9 | 0.77 |
| carve | m01/m03/m06 | 93.4 / 76.5 / 62.5% | 87.6 / 58.8 / 43.8% | 93.8 / 76.9 / 70.0 | 0.60 / 0.89 / 0.97 |
| shoot | t012/t030/t090 | 49.5 / **53.8** / 60.0% | 43.3 / 39.5 / 51.4% | 87.4 / 73.5 / 85.7 | 0.83 / 0.96 / 0.70 |
| hunt | n01/n02/n03 | 58.3 / 33.3 / 10.6% | 41.7 / 26.7 / 3.5% | 71.4 / 80.0 / 33.3 | 0.78 / 0.93 / 0.98 |

**读法**：大多数成功局其实**不比人类慢**（mean ratio 0.6–0.97，`≤人类%` 73–100%）；1.5× 主要救回
「预算卡死」的档：SHOOT t030 +14.3pp、t090 +8.6pp、CARVE m03 +17.7pp / m06 +18.7pp。
HUNT n03 只 +7.1pp，且 `state_end` 24→42——预算变长 = 基地暴露更久，再次指向 DEFEND/HUNT 仲裁缺失。

---

### s36 九条规则行为口径（2026-12-22）

- **用户口径**：
  1. 多次 star 增益后可拆钢（`player.bulletPower >= 2`，即 3★/穿钢）时，钢铁与砖墙同等对待，可拆钢开路；例外：
     - 边路（地图东西两侧纵向路：西 cols 0..1 / 东 cols 24..25）与中路（基地两列 cols 12..13）最南端的钢铁不能拆：该纵向路从南（row 25）向北扫，第一行遇到的 steel 格受保护；不做连通性扩张（2026-12-23 用户澄清）；
     - 中路无钢图（基地两列 12/13 从顶到基地行之前无钢）时，中路（基地两列）下半区（row ≥ 13）的砖墙不能拆。
  2. 当 player 满血（`hp >= maxHp`）时，不捡 repair 道具（不主动绕路；最短路径 detour ≤ 0 的顺路经过保留）。
  3. 寻路时把 guard 道具召唤的己方守卫（`allegiance='ally'`、非诱饵、非自身）2×2 足迹当硬障碍（普通/冰期/noBrick A*）。
  4. 冰期必捡：任意地点 `freeze`；玩家中心 10 格内 `tank` / `star`；冰期最后 3 秒（`freezeTimer <= 3000ms`）地图上 `bomb/fence/emp/shield/tank/star/guard/frenzy/rewind/sacrifice` 都需要立即捡；去捡时可顺路开火（PICKUP 不哑火）。
  5. 清场 bonus time（`enemiesRemaining <= 0 && pickupWindowEntered`）拾取优先级：`tank ≥ star > guard ≥ frenzy > rewind > sacrifice > others`；同级取近。
- **实现**：
  - `core/breakable.ts`：`canBreakSteel`、`isProtectedSteelCell`（边路/中路最南第一行 steel，字面列范围、不做连通性扩张）、`isProtectedBrickCell`（中路无钢图 + 基地两列下半区，仅在可拆钢模式下生效）、`isCarveableCell`、`appendProtectedBreakCells`。
  - `utils/grid-search.ts` / `utils/pathfind.ts`：`isPassable` / `findPath` 增 `breakSteel`（与砖同代价穿越，受保护格由 `hardBlockedCells` 硬阻断）。
  - `core/grid.ts` / `nav/motion.ts` / `exec/drive.ts` / `predict/lead.ts` / `predict/stance-eval.ts` / `exec/fire-control.ts`：`stepStatus`、`frontIsBrick`、carve、`shootClassAt`、`firstFireBandBlock`、`breachWorthwhile`、`laneUse/laneWalkDist/stanceCandidateScore/freezeCarveShotFrom` 全链路统一「可拆钢 = 砖，受保护砖/钢 = 硬墙」。
  - `nav/navigation.ts`：`appendAllyGuardCells` 将己方守卫足迹并入 `hardBlockedCells`；普通 / freeze / noBrick 三条路径都避开守卫，诱饵不算。
  - `goals/pickup-policy.ts`：`pickupAllowedForTank`（满血 repair）、`BONUS_PICKUP_RANK/bonusPickupRank`、`enemyBaseKillTicks` 迁入（`goal-pickup.ts` 再导出保持旧 import）；`goals/goal-pickup.ts` 各拾取入口过滤满血 repair + `bonusPickup`。
  - `goals/freeze-goals.ts`：`isFreezeMandatoryPickup`（10 格内 tank/star、最后 3 秒列表）；`planFreezeGoals` 与 `freezeAllHuntGoals` 两条冰期编排均接入必捡，沿用 s34-t98 基地竞速安全门（`route * ROUTE_TICKS_PER_CELL >= enemyBaseKillTicks` 则让位守家，freeze 本身不受限）；`goal-planner.ts` bonus 分支改用 `bonusPickup`（bonus 档位优先于 freeze 强制拾取）。
  - `exec/fire-control.ts`：`opportunisticFire` 补冰期冻结目标精确命中解顺路枪（不改向、不停步）。
- **回归**：`tests/nn/rule-ai-s36-rules.test.ts` 11 条（9 条规则 + 顺路开火 + 2026-12-23 字面边路/最南钢口径）；更新旧契约测试：`tests/nn/goal-freeze.test.ts`（freeze 必捡覆盖旧开关；star 10 格内必捡，combat/detour 契约改用非必捡 `shield`）、`tests/nn/auto-goal.test.ts`（满血 repair off-path 不捡；顺路门用例改残血）、`tests/pickup-crit-base-gate.test.ts`（repair 用例改残血）。`tests/nn/rule-ai` 53 文件 374 pass；`bun run build` 绿；`bun run check` 3604 pass / 9 skip / 6 fail（6 条均为既有无关失败：5 条 super-item/guard UI + 1 条 5000 分掉落）。
- **满池与归因**（2100 局 `--seed0 43895720`，基线 `tmp/rule-hard-s28-final.jsonl` 1863）：
  - 最终口径 `tmp/rule-hard-s36m.jsonl`（与 `s36i`/`s36e` 同分 1858）= **1858/2100**（翻转 29 负 / 24 胜，净 −5；gameover 242，avgTicks 5103，clean600 1486）；commit 前用当前工作区复跑前 70 局与 `s36m` **逐字节一致**，确认读数对应本代码。**未达到「至少不倒退」**（用户已明确接受临时胜率倒退）。
  - 分项消融：关闭规则④（`tmp/rule-hard-s36g.jsonl`）**1864**（+1 vs 基线）；关闭规则⑦/⑧（`tmp/rule-hard-s36j.jsonl`）1859；关闭规则⑤ / ①②③ 均 1858；关闭 frozen 顺路枪 / 加 freeze-remaining 门均 1858（逐字节同）。⇒ −5 全部来自规则④「满血不绕路捡 repair」移除旧 `nearestPickup` 8 格 repair 绕路后的确定性轨迹漂移；on-path detour≤0 例外已把 strict 1855 拉回 +3。已试否决：on-way detour≤6 1854、基地竞速 ×2 1856、纯规则⑦/⑧（无竞速门）1851、freeze-remaining 门 1858、frozen 顺路枪 1858。
  - 结论：按用户口径保留规则④；若必须满池 ≥1863，需放宽规则④（允许满血 repair 作主拾取目标）或另做独立 Rule AI 调优，不混入本次规则实现。
- **freeze 门禁与守卫分控（2026-12-23 补充）**：提交预检发现 freeze gate 红于 `chaos idx28 seed17`——该局道具召唤的守卫（id 453）由 Rule AI 驾驶（c7c3d5aa 起），被本批规则（尤其冰期必捡）改变决策。逐组消融定位到 `goals/freeze-goals.ts`+`pickup-policy` 组合，并确认守卫大脑随玩家控制器分流后签名逐字节回到 `e963eb04` 纪元。按用户口径「God AI 局，召唤守卫使用 God AI 控制；Rule AI 局……缺省使用 Rule AI」实现分控（详见 DECISIONS §2026-12-23-guard-brain-follows-player），随后走新纪元三件套重钉 golden。
- **edge-steel-broken.replay 修复（2026-12-23，用户澄清字面口径）**：不用连通性！「边路」= 地图东西两侧纵向路（西 cols0..1 / 东 cols24..25），「中路」= 基地两列（cols12..13），「最南端」= 该纵向路从南（row25）向北扫到的第一行 steel；仅保护这一行 steel 格（同块上方格、对角钢块都不并入）。旧实现把车道按三等分（左 cols0..7）并保护最南 4 连通组件，漏掉 Checkers 西边路 `(0..1,20..21)`（用户报第 189 tick 被拆）。修：`core/breakable.ts` 三条纵向路改为字面列范围（0..1 / 12..13 / 24..25），`isProtectedSteelCell`/`appendProtectedBreakCells` 只取各 lane 最南一行，删除 BFS/连通逻辑；中路无钢图下半区砖保护不变。回归 `tests/nn/rule-ai-s36-rules.test.ts` 更新 2 条（三车道最南一行且不扩张；Checkers 左下阶梯只保护西边路 row21、对角块 cols2..3 与同块 row20 均不保护），对旧实现红。回放快照接管（`RuleAIInput` 闭环）：旧代码 t=180/220 拆 `(0..1,21)/(0..1,20)`；改后不碰西边路，拆非边路可拆钢 `(3,23)/(3,22)`，`stageclear t=5156 kills=60/60 base=120 lives=7`（原回放 `gameover`）。满池 2100：1858/2100（与 s36m 基线 1858 持平，flips 0 负/0 正；`tmp/rule-hard-s36-literal.jsonl`）；`bun run build` 绿；`bun run check` 3609 pass / 9 skip / 6 fail（6 条既有无关失败）。

### hard-s34 replay 三问题 = 回放 DESYNC（2026-12-23）

**来源**：`reports/replays/hard-s34-clear-l2-t108-seed43895740.replay`（stage 33 Battlement / hard / seed 43895740 / 录制 `stage_clear` 6501 ticks kills=20）。用户指认三处：t3317 敌车贴基地且玩家两格内却不追杀；t3452 旁一格有 EMP 却不捡；t3606 后乱开火不打敌车。

**结论**：三处都是 **replay 播放失步**（播放世界 ≠ 录制世界），不是 Rule AI 的 hunt/pickup/fire 缺陷。不据此改 Rule AI 优先级（方法论 §2：只对真实世界状态调参）。

**根因①（播放改写计分 stageIndex）**：`src/replay/file.ts::reconcileSnapshotStage` 把 `initialSnapshot.stageIndex` 从 0 改成 `metadata.stage`（33）。`--course` 导出故意用 `loadStageData(stage, 0)`（避免 `killScore` 的 `1.05^(stageIndex+1)` 缩放），改写后播放世界在 t700 起 hash 失步（`verify-replay`: `hash mismatch@t700 window [600,700)`，播放终局 gameover@4500 vs 录制 clear@6501）；t2570 播放世界多出 `decoy id454@17,15`，t3317 播放世界出现 `fast@11,21` 贴基地、玩家 `(13,19)`，t3452 存在 `emp@21,18`——对应用户看到的三处场景。
- 修：有 `tickHashes` 的回放 **永不改写** snapshot（哈希链是确定性契约）；legacy 无哈希回放保留原 reconcile 兼容。HUD/侧栏改在播放期显示 `metadata.stage`（`GameLoop.syncUI` → `PresentationLayer.updateUI` → `UIManager.update` → `HudView.syncWorld`/`ControlCenter.update` 增可选 `stageIndexOverride`），`world.stageIndex` 继续承载计分口径。

**根因②（录制器扰动 Rule AI 轨迹）**：`tools/sim/export-eval-game.ts::OpeningOverride` 未暴露 `peekMoveDirection/peekFiring`，`InputRecorder.recordFrame` 回退调用 `getMoveDirection()/isFiring()`，在 Simulation 不读输入的拍（死亡/出生保护）触发 `RuleAIInput`/`GoalController` 提前 refresh，改变后续决策：同一局带 `--replay` 得 `stage_clear@6501 kills=20 lives=2`，不带 replay 真实规则局为 `gameover@6241 kills=15 lives=0`（与满池 id733 基线一致）。
- 修：`OpeningOverride` 增加只读 `peekMoveDirection/peekFiring`（委托基座 peek，缺省回退旧行为；opening/moveOnly 分支与 get 同语义）。

**验收**：
- `verify-replay` 用户原录像：`OK`，`stageclear @6501/6501`，`hash=ok`；新 `export-eval-game --replay` 录像：`gameover @6241`，`hash=ok`，与无 replay 运行一致。
- 有效播放世界：t3317 `player(13,17)` / `armor@23,14`（不在基地旁、不在两格内）；t3452 场上无道具；t3606 `firing=false`。真实无 replay 规则局：t3317 `player(14,12)` / 敌 `(25,16),(23,17)`；t3452 道具仅 `fence@23,5`、`repair@9,19`（无 EMP）；t3606 `firing=false`。
- 回归：`tests/replay-file.test.ts` 新增「哈希链回放不改写 stageIndex」（先红后绿）；`tests/export-eval-game-replay.test.ts` 新增「rule 策略录制不改变轨迹」（修复前 kills 7 vs 6 红，修复后绿）与「course 导出 rule replay：端到端回放 tickHashes 全对且终局一致」。回放相关 7 文件 65 pass；`bun run build` 绿；`bun run check` 3611 pass / 9 skip / 6 fail（6 条既有无关失败：super-item/guard/rewind/5000 分掉落）。**未修改任何 Rule AI 文件，未 commit/push**。
- **防重犯入口（2026-12-23 追加）**：`docs/rule-ai-debugging-methodology.md §0.5` 新增回放可信度硬门（先 `verify-replay`，DESYNC 禁止据此调 AI）；`AGENTS.md §7` 加一行强制入口；`docs/agents.details.md §7.4` 记录完整预防规程。

### hard-s34-base-l4-t87 四问题与 snap 兜底转向收窄（2026-12-23）

**来源**：`reports/replays/hard-s34-base-l4-t87-seed43895766.replay`（stage 33 Battlement / hard / seed 43895766）。`verify-replay` 先验 `OK`（gameover @5201/5201，kills=14 lives=4 baseAlive=false，hash=ok，非 DESYNC）。

**根因与修复**：
- t4839 中路防守：`mid-lane-guard` 选位后在 col12 右缘（x=207.3）站定，向上炮口压 col14 砖 ⇒ `exec/drive.ts` 的像素对齐 `allowAlign` 增 `guardStance`（`mid-lane-guard` 豁免），对齐到守位格左上角 x=192 后对枪。
- t4780 东侧 armor：守家站定、对齐单辆非 power 敌车、来袭弹不躲会继续飞进环墙/基地 ⇒ `core/seal.ts::bulletAheadRingOrBase` + `predict/threat.ts::alignedDuelShotEnemy` + `survival/evade.ts::defendDuelHold`（冷却赶得及则站定对枪/对消，不横向闪避）。
- t2298 / t2476 无用转向：frozen 0.3 兜底转向枪会被 controller `committedShotCanHit` 取消开火（只剩预瞄），且转向/移动会把垂直轴 snap 到 16 倍数，snap 后 6px 弹带跨进相邻格砖墙（t2298 y307→304 被 row19 砖挡；t2476 x339→336 被 col21 砖挡）⇒ `exec/fire-control.ts` 在 `tryDirectFire` frozen 兜底分支收窄拦截：仅 `GOAL_HUNT` + `sticky`/`mid-lane-post` + 远距（frozen≥20 拍）fast + snap 后 frozen 解不存在且 `shootClassAt` 确为地形挡死（砖/钢/基地）时跳过该转向；其它预瞄转向保留（池子实测常是走位起点）。
- t2440 北向火线被砖挡：上述门只拦 snap 后无火线的转向；t2476 起不再转北卡住，继续向东对齐半格后 col22 有完整背击线。

**满池与消融（2100 局，`--seed0 43895720`，对比 commit 基线 `tmp/rule-hard-s36m.jsonl` 1858）**：
- 最终 `tmp/rule-hard-s34-final.jsonl`：**1859/2100**（翻转 12 负 / 13 胜，净 +1；相对仅 guard 版 `tmp/rule-hard-s34-guard.jsonl` 1858：10 负 / 11 胜，净 +1）。目标局 id1643：`stage_clear @4778 kills=20 lives=4`（原回放 gameover@5201；guard 版 stage_clear@6882）。
- 否决读数：frozen 回退转向全禁 1842（−16）；+拆墙例外 1827（−31）；fast-only 34 局子集净 −2；snap 后 frozen<0 全拦 1841（−17）；仅地形挡死全拦 1840（−18）；仅 sticky + hp≤damage（漏 t2298 hp150 且目标局输）1855（−3）；HUNT sticky/mid-lane-post 不加 far/fast 门 1845（−13）。最终加 `fast + frozen≥20` 后收窄到净 +1。
- 回归：`tests/nn/rule-ai-s34-t87-fixes.test.ts` 7 pass（四问题 + 对照保预瞄）；相关 6 文件 129 pass。
- 顺带修 `bun run check` 既有 6 条失败：提交 `81d74c71` 已把超级道具库存扣减移到调用方 `consumeSuperItem`、并新增 `dropMilestoneScore` 镜像，但 4 个旧测试仍按旧接口直接调 `activateGuard/activateFrenzy/activateRewind` / 只设 `world.score` ⇒ 更新 `tests/guard-ally.test.ts`、`tests/new-powerups.test.ts`、`tests/super-powerups.test.ts`、`tests/simulation.test.ts` 至现行契约。
- 门禁：`bun run check` 3635 pass / 9 skip / 0 fail；`bun run build` 绿。未 commit/push。

### hard-s34-base-l4-t58 t2161 底行错位侧射 → 先对齐弹道（2026-12-23）

**来源**：`reports/replays/hard-s34-base-l4-t58-seed43895748.replay`（stage 33 Battlement / hard / seed 43895748）。`verify-replay` 先验 `OK`（gameover @tick 3462/3462，score=1347 kills=8 lives=4 baseAlive=false，hash=ok，非 DESYNC）；满池 id1013（`stageLocal=33` / `seed=43895748`）。
**根因**：t2158 `bottom-row-lane` 站位移到封路格 (9,24)，玩家在 y=371.2（row23），敌 fast#206 在底行 y=384（row24）朝右直击基地。`tryDirectFire` 用转向前的错位 y 找到左向 frozen 命中解并 `forceMove(left)`（锁 13 拍），把车留在错位行；t2169 敌车开火，t2170 玩家被枪口/在飞弹规避拉向北，t2199 敌弹命中环墙砖 (11,25)。对齐窗口内松枪 / 顺路枪也会把冷却耗在无关方向。
**修复**：`goals/defend-threat.ts::bottomLaneAlignPending`（窄判据：HUNT 跟踪目标；敌车 `fast`、底行横车、`laneAhead` 为 `ring|base`、朝基地一侧推进、距边墙 ≤1 格；玩家卡在敌车与基地之间；敌车下一发还剩 1..12 拍；`laneAlignDir` 非空且玩家与敌车错开 ≤1 格）。窗口内：
- `exec/fire-control.ts::tryDirectFire` 禁非当前方向/非对齐方向的转向侧射；loose 枪门跳过松枪；
- `exec/controller.ts` 在无在飞直击基地横向敌弹时跳过 `southLaneShotWait` 顺路枪，保留用于对消的冷却（有真实在飞来袭弹仍照常走原逻辑）。
目标局不再从错位行转左开火；t2158 起下移对齐，后续敌弹打在玩家车身/被护住，未再拆环墙，最终 `stage_clear @6064 kills=20 lives=2 baseAlive=1 baseWallIntact=8/8`（原 gameover@3462 kills=8 lives=4 baseAlive=false）。
**满池与消融（2100 局，`--seed0 43895720`，对比 `tmp/rule-hard-s34-final.jsonl` 1859）**：
- 最终 `tmp/rule-hard-s34-t58-edge.jsonl`：**1860/2100**（净 +1：1 胜 / 0 负；唯一翻转 id1013 gameover@3462 k=8 → stage_clear@6064 k=20，其余 2099 局胜负不变）。
- 否决读数：初版全底行直击对齐（含 evade 豁免/松枪/顺路枪/南下压制）`1838/2100`（−21，27 胜 / 48 负）；逐步收窄到冷却窗 / `laneAhead` / 仅 `fast` / 仅贴边后子集与满池才转为仅目标 1 胜（中间 `tmp/rule-hard-s34-t58-rem.jsonl` 1858，−1；加 `fast` 子集净 0；加贴边收窄最终 +1）。
**回归/门禁**：新增 `tests/nn/rule-ai-s34-t58-fixes.test.ts` 3 条（错位先下移对齐不左射；对照离边墙 >1 格保留错位侧射；已对齐 y=384 照常左向开火）；相关 5 文件 43 pass；本任务文件 `bun fmt` 完成；`bun run build` 绿；根测试 `3652 pass / 9 skip / 0 fail`；`check-decisions`、`check-agents-budget` 绿。整树 `bun run check` 目前被工作区无关未跟踪文件 `src/game/AttractController.ts`（TS6133/TS2339）和 `src/game/attractPolicy.ts`（fmt）挡住（非本任务）。未 commit/push。

### hard-s19 Frozen Field 粘滞位装填期弹道安全门（2026-12-23）

**来源**：Frozen Field（stageId 2018，第 19 关）11 个命尽局录像 `reports/replays/frozen-field-lives/*.replay`（全部 `verify-replay hash=ok`）+ 逐拍 trace `tmp/ff-traces/trace-*.jsonl`。60 局中 45 clear / 11 lives0 / 4 baseDead；命尽率 18.3% vs 池均 2.6%，hits/1k 0.339（全 35 关最高）。
**共同缺陷**：① 33 死中 25 死发生在 `sticky` 站位对枪；78 次受击中 30 次（38%）处于 `closeAlignedDuelEnemy` 豁免态，该态受击率 19.9/1k vs 其它 1.27/1k。② 70/73 可归因受击在敌开火后 ≤30 拍、中位 6 拍命中（近距弹看到再躲已来不及）。③ `StanceSelector.trySticky` 粘滞位安全门只看 arrive+12 拍：玩家刚开过火、冷却还剩几十拍时，敌车下一发/第三方补枪在冷却期内落到粘滞格也判安全 ⇒ 站在炮口线上等枪。地形与兵种放大了问题：8 armor（350HP 非 power 全触发豁免）+ 4 power（128 伤 2 发带走）+ forest 124 格不挡子弹 + 中央开放长廊（全宽 row5/row16-17）。
**修复**：`exec/stance-selector.ts::trySticky` 在玩家装填期（`reloadTicks > 12`）把粘滞位 `cellWouldBeHit` 预测窗口从 arrive+12 扩到 `arrive + min(reloadTicks, STICKY_RELOAD_HAZARD_MAX_TICKS=20)`；期内会挨打就放弃粘滞位、重选站位。20 拍封顶是核心：覆盖近距对枪实弹到达窗口而不扰动守家/封路粘滞位。
**满池与消融（2100 局，`--seed0 43895720`，对比 `tmp/rule-hard-s34-t58-edge.jsonl` 1860）**：
- 最终 `tmp/rule-hard-s19-v18c20.jsonl`：**1861/2100**（净 +1：5 负 / 6 胜；Frozen Field 48/60，WL `[893,1173,1488]`、LW `[]`）。
- 否决读数：`evade.ts` 放宽 `closeAlignedDuelEnemy` 的多版（cand2 1829/cand3 1827/cand5 1824/v4 1838/v5 1847/v12 1850）虽改善 Frozen Field 但普遍破坏守家节奏，负翻转多为 `baseDead`；`stance-selector.ts` 装填期不封顶 V15 `1859/2100`（Frozen Field 49/60 +4，但满池 19 负 / 18 胜）；cap36 `1859`（13 负 / 12 胜）、cap28 `1859`（13 负 / 12 胜）、`dEnemy<=4` 窄门 V17 `1856`（18 负 / 14 胜）。仅 cap20 满池净 +1 且 Frozen Field +3 零负翻转。
**回归/门禁**：新增 `tests/nn/rule-ai-s19-frozen-fixes.test.ts` 3 条（冷却中+15 拍来袭弹放弃粘滞、枪就绪保留、20 拍封顶外不过早放弃；首条在 HEAD 基线为红）；相关 5 文件 75 pass；根测试 3670 pass / 10 skip / 0 fail；`bun lint` 0 问题、`bun fmt --check` 全绿、`check-decisions`/`check-agents-budget` 绿。整树 `bun check`/`build` 被工作区无关未跟踪 `tests/base-fallback-art.test.ts`（TS2741）挡住（非本任务）。未 commit/push。

### hard-s19 Frozen Field 最后一命保守间距（远距 armor 改走背/侧中距位，2026-12-23，未 commit）

**来源与方向**：延续上一条 dPlayerEnemy 双向环境（A 让位 1862 / B 最后一命保留粘滞 1862 / 组合 1863）。用户指出「最后一命偏保守」方向对，但**不应落在粘滞位上**；更好的应用是减少贴身缠斗、追求背/侧击、中远距离开火，给躲弹留时间。
**实现**：`src/ai/rule/exec/stance-selector.ts::selectStance` 新增 `lastLifeSpacing`：仅当 `world.lives <= 1`、`enemy.kind === 'armor'`、玩家与敌车起点格曼哈顿距离 ≥10、非 `inDefendPeriod`、非 `currentGoalDefend`、基地满血（`baseHp>=baseMaxHp`）、非护盾时启用。进入 `pickGeneralStance(..., spacingSafe)`：`nearPick=false`、`avoidThreat=true`、`flatFace=false`、`faceScale=max(huntFaceWeight,20)`、候选 3..6 格（`stanceMinDist=3`/`stanceMaxDist=6`）、`distWeight=8`、`duelAlign=false`、安全切入门覆盖背/侧位。`src/ai/rule/predict/aim.ts::pickStance` 新增可选 `minDist`（0=旧缺省）。不改 `trySticky` 保留逻辑；A 向低血远程粘滞让位保持 `lives>1` 门。
**满池与消融（2100 局，`--seed0 43895720`，基线 `721ed783` / `tmp/rule-hard-s19-v18c20.jsonl` 1861）**：
- 最终 `tmp/rule-hard-s19-armor-space.jsonl`：**1866/2100**（WL 47 / LW 52，净 **+5**；WL 30 baseDead / 17 playerDead）。
- Frozen Field 48→**53/60**：lives0 **11→7**（救回 `53`、`1348`、`1418`、`1558`），原 baseDead `2013` 转胜；Frozen Field 负翻转 **0**。剩余 lives0：`158,403,928,1033,1768,1873,1978`。
- 上一候选对照：全局 dPlayerEnemy 1818（−43，WL232/LW189）；A-only 1817（−44）；B-only 1853（−8）；comb2（A lowHP+B lives≤1）1863（+2，FF 52，lives0 8）；H1（A lowHP 单臂）1862（+1，FF 51，lives0 9）。
- 间距方向消融（FF60 口径）：最后一命全兵种/近距离放开会引入 FF 负翻转（`full_face` FF50，丢 123/1733；`life_min4max6_stick` FF52 救 7 个 lives0 但丢 123/263/333/2048；f20d8avoid 无 armor/距离门 FF52 多救 158/1348/1418/1978 但丢 123/263/1733）。只对 armor 且距离门筛选：D≥8 FF51（LW 53/403/1348/1418/2013，WL 1733/2048）；**D≥10 FF53（LW 53/1348/1418/1558/2013，WL 0）**；D≥12/15 FF52（LW 53/1348/1418/2013，WL 0）。另：hp<hurt 启动的 face-only 在 H1 上无额外救局（FF51 与 H1 同分），四分之一血阈值、lane 触发、sticky 关闭等均未过门。按用户提议试「需要≥2发击毙（`enemy.hp > player.damage`）替代 armor 类型」：FF60 52（救 53/1348/1418 + baseDead 2013，丢 1558 救局），满池 **1861（净 0，较 armor 版 −5，17 局相对翻转）**，否决；残血 armor 仍走背/侧正是 1558 保留的关键。按 kind 拆（只 basic/armor、排除 power/fast、armor+power）FF60 均 51–52 仍丢 1558。
**回归/门禁**：`tests/nn/rule-ai-s19-frozen-fixes.test.ts` 共 10 条（A 让位 3 条 + 最后一命远距 armor 4 条：背/侧选位、非最后命对照、非 armor 对照、<10 格对照；相关新断言在 HEAD 上为红，修复后全绿）；`bun lint --no-script --max-warnings=0` 0 问题、`bun fmt --check` 全绿、`bun tools/typecheck-gate.ts` 0 错、`check-decisions`/`check-agents-budget` 绿；根测试 `bun tools/run-root-tests.ts` 3689 pass / 9 skip / 0 fail。
**状态**：未 commit / 未 push；待用户确认后仅提交本任务文件（stance-selector.ts / aim.ts / 测试 / 本文档），并在提交后生成正式 `reports/html/rule-pool-<commit>.html`。

### x222 尾 2500 拍接管：道具拾取率对齐（2026-12-24）

**来源**：用户口径「对比 x222 人类录像集尾 2500 拍接管数据，Rule AI 的道具拾取率相比人类低了十几个百分点；参照方法论优化，让拾取率向人类看齐，进而提高满池胜率」。复现命令：`bun tools/sim/human-replay/last100-cmp.ts --games 222 --jobs 8 --tail 2500 --out tmp/last2500`；基线 220 局窗口内掉落 789 / 拾取 579 = **73.4%**（人类 960/825 = 85.9%），规则胜 206 / 人类胜 210。

**逐道具诊断**（`tmp/pickup-diag.ts` 复用面板快照逐道具追踪；与报告同口径核对：掉落 789、rWin 206 完全对齐）：未拾取的 151 个窗口内道具里，**从不选 65（平均掉落距离 15.1 格）**、**选了没主动 1**、**主动但没拿到 85**；0–2 格转化 100%、3–5 格 92%、6–8 格 88%，>12 格仅 ~54%。PICKUP active ticks 中 16.1% 零位移（最长连续 187 拍），其中「被车体挡住」44%、「无移动请求（hold/躲弹/等出生）」48%——长停滞是时间浪费但不是转化率主因。

**改动（`goals/goal-planner.ts` + `goals/goal-pickup.ts`）**：
1. 低价值（boat/repair/mine/decoy）基地安全且非 DEFEND/SHOOT/南下紧迫时的半径 **5→8**（`lowRadius: lowFree ? 8 : 4`）；
2. 中价值（star/tank/shield/frenzy/guard/rewind/sacrifice）半径 **10→12**（`mediumRadius: 12`）；
3. **tank 计入高价值**（新增 planner 局部 `HIGH_VALUE_PICKUPS_TANK` / `..._ALERT_TANK`，享受 `valueBonus` 距离折扣与 `highRadius` 放宽）；
4. 修 `bestPickup` 高/中价值重叠口径：`med` 绕路门只对**非高价值**生效（`med = mediumTypes.has(t) && !high`），否则同时属于两集的 tank 会被中价值绕路门提前 `continue` 踢掉，高价值分支永远轮不到。

**验收（面板 + 满池）**：
- x222 尾 2500 面板：窗口内 **73.4% → 75.2%（+1.8pp）**，tank 转化 **70%→83%**、boat 58%→72%、mine 53%→66%、repair 71%→76%；规则胜场 206→203（面板子集噪声，非验收门槛）。
- 满池 2100 局 `--seed0 43895720`：**1866/2100**，与基线 `9f2c4be5`（`tmp/rule-hard-s19-armor-space.jsonl` 1866）**逐局 0 翻转**（`tmp/rule-hard-pickpkg2.jsonl`）。
- 消融：单独 mediumRadius 12 或 lowRadius 8 均 1866 / 0 翻转；更激进的 low12+medium14 面板 −5 胜（否决）；wide18、mediumDetour 4、pickupFirstRadius 8 均为负/无增益（否决）。
- 回归：新增 `tests/nn/rule-ai-pickup-radius.test.ts` 3 条（先红后绿）；更新 `rule-ai-g24-t2500-pickup-fixes.test.ts` / `rule-ai-drive-contracts.test.ts` idx72 的旧 5/10 格口径断言；相关契约测试全绿。
**状态**：未 commit / 未 push（用户明确禁止自行 commit）。剩余差距主要是**掉落供给几何**（规则远距击杀更多 ⇒ 远距掉落占比更高）与窗口口径，不是近距选择/执行问题。

**续（2026-12-24，x222 尾 2500 拍「边打边捡」+ 锁存 + 终局保留）**：基线沿用上一轮 `tmp/last2500`（同口径：窗口内掉落 789 / 拾 579 → 73.4%，面板胜 203）。本轮机制：
1. `goal-pickup.ts`：低/中价值超出自身半径/绕路门时不再 `continue`，改走**顺路宽半径兜底**（`far=16`、绕路 `≤pickupDetour(6)`）——人类会边打边向道具靠拢，远掉落不代表战斗移动后仍远；修复后该分支不再被提前 `continue` 变成死代码。
2. `goal-planner.ts`：常规分支**PICKUP 锁存**上一拍 PICKUP 目标（道具仍存活、允许拾取、基地危险时只保留 8 格内/守家价值门），不再随 HUNT 目标移动逐拍丢弃；`endgameGoals` 对 `prev` 同 cell 的 PICKUP 与 `priority===1` PICKUP 不被严格顺路门剥掉（修 g94 shield 483 拍振荡）。
3. `nav/navigation.ts`：冰冻期 PICKUP 路径启用 `mergeBodyCosts`、冻结/出生闪烁敌车纳入 2×2 车体代价，车体占位按像素偏移扩为 4×4 顶点邻域（修 g108 freeze 墙角绕不过静止敌车）。
4. 其余：`tank` 计入高价值集的修正（上一轮遗留）、`mediumRadius=12`、低价值 `lowFree ? 8 : 4`。

**验收**：x222 尾 2500 面板 `tmp/last2500-final`：窗口拾取率 **75.19% → 76.17%**（拾取-库存 601/789；原始 83.52%），同窗口人类 85.94%（825/960，其库存 56）；规则胜 **203 → 205**。满池 2100 局 `--seed0 43895720`：**1867/2100**（基线 `tmp/rule-hard-pickpkg2.jsonl` 1866；WL 10 / LW 9，胜负翻转在噪声带内，无倒退；`tmp/rule-hard-pickfinal.jsonl`）。回放面板 `reports/replays` 导出 14 条 worse。
**被否决/回退**：`safeStep` 对已有在飞弹一律等弹不后撤（wait）：面板胜 204 / 拾 651，且 g189 由 3 拾取+胜变为 0 拾取+负（−7 拾取、−1 胜）；仅对 freeze 目标启用等弹仍为 204/653 且 g189 崩塌；已整体回退。另：`goal-pickup` 低/中价值宽半径对 `star/tank` 等提升有限，剩余主要差距是掉落供给 RNG（规则 789 drops vs 人类 960）与长距离 PICKUP 被评测 harness 150 拍切 token 后的执行损耗。
**回归**：`rule-ai-pickup-radius.test.ts`（3）、`rule-ai-pickup-latch.test.ts`（4，含终局 prev/priority1）、`rule-ai-freeze-pickup-route.test.ts`（3）、`rule-ai-drive-contracts.test.ts` idx72 契约更新、`goal-threat-step` 既有；相关 54 条全绿。限制：未运行浏览器/未看 UI；未 commit/push。


### 满池命尽局三类问题接手修复（2026-12-24，未 commit）

**背景**：上一版 v1 `tmp/rule-hard-lives-v1.jsonl` **1852/2100**（基线 `tmp/rule-hard-pickfinal.jsonl` 1867），翻转 166 负 / 151 胜（net −15）。按 317 翻转局重跑 + 满池消融逐条定位 v1 的逻辑问题：
1. **问题1（入口门/移动脱离）**：入口门放在 `firingCommit` 返回之前，射击提交拍也会被改向；且不分敌车是否即将开火，冷线也绕路；移动多火线强制脱离在满池单独 1861（−6，受击 1889→1891）无收益。入口门单独满池 1867（净 0）。
2. **问题2（背/侧对火线）**：v1 三处改动满池全部为负：rule4 仅面朝才对枪对齐（I2A）单独满池 **1819（−48，受击 1889→1930）**；`wrongFacingCover` 无站定限制绕过 firingCommit；枪口豁免加面朝/守家门。对枪对齐与单非 power 豁免本身在满池是正收益，不能一刀切取消。
3. **问题3（snap 飞弹门）**：snap 模拟单独满池 **1869（+2，受击 1889→1770）**，正向，保留。

**最终改动**：`predict/threat.ts` + `survival/evade.ts`
- 问题3：`existingBulletWouldHitStep` 传 `snapPerp=true`，已有敌弹按引擎垂直轴 snap 外推落点。
- 问题1：入口门移到 `firingCommit` 之后；只在非 DEFEND HUNT 移动且目标格会切入 **≥2 辆 24 拍内即将开火**敌车覆盖时改道（`stepEntersMultiLaneHot`），冷线不绕路；删除移动中多火线强制脱离。
- 问题2：只保留窄保命例外：非 DEFEND 站定、背/侧对唯一敌车火线、`hp<=100`（再中一发即死）、原地会被已有在飞弹命中时，不被 firingCommit 提前返回压掉躲弹；不改对枪对齐与枪口豁免。

**满池结果（2100 局，`--seed0 43895720`，`tmp/full-final.jsonl`）**：**1867/2100**（与基线持平，较 v1 +15；翻转 61 负 / 61 胜）。受击 1889→**1737**（−152）、玩家伤害 650812→619754、命尽负局（lives0）54→**44**（−10）、baseDead 178→188（+10）、gameover 233→232。消融否决：snap+无热入口 1866、hot32 1866（小翻转集 union3 显示 +7 但满池 −1，不按小集选参）、snap+entry+i2a 1842、snap+entry+i2b（广版）1864、move 1861、i2a 1819。

**回归/门禁**：`tests/nn/rule-ai-lives-fixes.test.ts` 3 条通过（问题1 热窗口、问题2 残血+在飞弹+侧对 firingCommit、问题3 snap）；`bun run check` 3701 pass / 9 skip / 0 fail；`bun run build` 绿；未 commit / 未 push。工作区并行改动（ControlCenter.ts/main.css 等）未触碰。

### 前 800 拍受击三处规则逻辑修复（含砖像素切出 + 不朝弹心回退 + 站定对消，2026-12-24，未 commit）

**口径与干净基线锚点**：`classic35` hard、lives 3、level 0、max_ticks 36000，games 2100、`seed0=43895720`（stageId=2000+id%35）。满池干净基线 `tmp/earlyfix/base-clean.jsonl`：**1867** 胜、`gameover` 232、`max_ticks` 1、全程受击 **1737**、承伤 **619754**、命尽 `lives<=0` **44**、拆家 `baseAlive=0` **188**。前 800 拍基线 `tmp/earlyfix/clean-base-ec.jsonl`：受击 **1421**、死亡 **105**、承伤 **128232**、有受击局 **937**（`s.tick<=800` 的 `player_hit`）。注意旧 `tmp/earlyfix/base-ec.jsonl`（1422）是 Arm 3 代码残留期产物，**不是基线**；JSONL 的 `baseAlive` 是数值 0/1，判拆家须用 `!r.baseAlive`。

**归因结论**：基线前 800 拍 1421 次受击中 **1390（97.8%）在敌弹开火时玩家已在弹带内**，92% 从进带到受击从未离开；1118 个可追踪样本中 887 个横向净位移 `<2px`，**0 个**曾达到 `|off|>=19px` 后再被拉回（大量峰值卡在 `off≈16–17`，差 1–2px 清出弹带）。主因不是「振荡后回带」，而是**进带后长期横移几乎为零或沿弹轴平行移动**。`stayHit` 且 `evDir=null` 的高频门因：16px `stepStatus` 判砖/障碍挡掉横移、`turnWillCommit`/`firingCommit`/`closeAligned` 早退，以及 `noInward` 前 `offAxisStep` 回退朝弹心侧找补。

**保留的三处最小修复**（`pixelStepBlocked`、`blocksTank` 既有契约不动）：
1. **含砖像素可走判定 `pixelMoveBlocked`**（`core/grid.ts` 纯新增导出，砖也挡车、带 `snapPerp`）：`survival/evade.ts` 在飞弹横移 `canStep` 与 `core/bullet-intercept.ts::lateralEscapeFeasible` 改用 `!pixelMoveBlocked(..., px)` + `turnWillCommit`（后者 `px=max(2, speed)`），不再用 16px `stepStatus` 整格探测。**契约边界**：`pixelStepBlocked` 走 `blocksTank`（只挡 steel/base/无船 water，故意不含砖供砖后微调），躲避切出弹带必须用含砖的 `pixelMoveBlocked`，否则会把车开向砖墙原地不动。
2. **不朝弹心回退 `noInward`**（`predict/threat.ts::evadeDir` 可选参数，**缺省 false**，保留 `goal-evade.test.ts` ② 底层 `offAxisStep` 回退旧契约）：`evade.ts` 在飞弹躲避传 `noInward: true`——远离弹心侧不可走即返回 `null`，不回退横穿弹心方向；`readyMuzzleDir` 仍走旧回退。
3. **站定对消窄接管**（`exec/controller.ts::applyPlayerBulletIntercept`）：`committedMoveDir === null` 时，仅当原地会被已有在飞弹命中（`existingBulletWouldHitStay`）且 `fireReady` 与 `turnWillCommit(plan.faceDir)` 均成立才继续对消流程（后段 `perpA/perpB` 不抢方向盘与 `stayHit` 门不变），不再一刀切 `return false`。

**验收（满池 2100 + 前 800 拍）**：前 800 拍受击 **1421→1346**（−75，−5.3%）、死亡 **105→94**（−11）、承伤 **128232→121904**、有受击局 **937→904**（改善 93 / 恶化 36 / 不变 1971）；满池胜率 **1867→1868**（W→L 84 / L→W 85，McNemar 精确双侧 p=1.0），`gameover` **232→232**，`max_ticks` 1→0，全程受击 **1737→1644**（−93）、全程承伤 **619754→589064**（−5.0%）。失败结构：命尽 **44→38**（−6）、拆家 **188→194**（+6），两者抵消使 `gameover` 总数持平。读数文件：`tmp/earlyfix/{full-pixM.jsonl,pixM-ec.jsonl}`。

**被满池否决的方向（机制教训，勿重试广豁免）**：去 `turnWillCommit`、放宽 `minTicks`/`needTicks` 一刀切（`b2` 单臂满池 1834，拆家 188→226）、取消或放宽 `closeAligned`/`firingCommit` 豁免（Arm 3 满池 1859；`combo-a` 1828、拆家 246；`combo-b` 1824、拆家 251）、砖盲 `pixelStepBlocked` 横移（`pixT` 1860、砖盲 `final-cand` 1865）。共性机制：**压低玩家受击/命尽的同时把玩家拉出射击与守家弹线或取消本拍开火**（`refresh` 尾段垂直改向使 `moveDir !== fireAimDir` 令 `firing=false`），推高 `baseDead`。基线失败主渠道是拆家（188）而非命尽（44），凡是显著增加 `baseDead` 的「玩家少挨打」改动均不可收。

**回归/门禁**：`tests/nn/rule-ai-early-hit-fixes.test.ts` 5 条（①–④ 在基线源码上确认红，⑤ 为冷却未好的负向护栏基线即绿，修复后 5 绿）；`bun run check` 退出码 0（3705 pass / 10 skip / 0 fail，typecheck/fmt/check-decisions 全过；其中一次运行曾遇 Bun worker `0xC0000005` 偶发原生崩溃假红，干净重跑全绿）、`bun run build` 绿。未 commit / 未 push；并行 UI 改动未触碰。

## 2026-12-24 S34 Battlement 拆家取证、midLaneNoSteel 尾部顺手凿砖修复与否决清单（未 commit）

**验收锚点与结果**：干净基线 = HEAD `c0525375` 满池 **1868/2100**（`baseDead` 194、`gameover` 232、S34 **38/60** 且 22 局败局全为拆家、命尽 0，`tmp/earlyfix/full-pixM.jsonl`）。本改动满池 AOT 2100（`tmp/s34-leashfix/gated-precarve-full-2100.jsonl`）= **1872/2100（+4，WL 23 / LW 27）**、`baseDead` **191（−3）**、`gameover` **227（−5）**；**S34 = 44/60（+6）**、`S34 baseDead` **16（−6）**、S34 击杀 **16.05→17.62**。逐关翻转：`midLaneNoSteel` 四关之外 **31 关 0 翻转**（`midLaneNoSteel` 只检 `steel`，砖不会变钢，故非命中关恒 false 逐字节不变）；命中关中 S34 WL6/LW12、S8 WL11/LW10（41→40，命尽 3→2 但拆家 16→18）、S21 WL4/LW3（55→54，含 id=1945 变 `max_ticks` 超时但基地满血/命 3）、S14 WL2/LW2（58→58 净 0）。

**保留的两处改动与机制**：
1. `exec/drive.ts`：`driveImpl` 末尾「顺手凿砖」只在 `!midLaneNoSteel(world)` 生效。**机制**：`step === 'brick'` 已先交给 `carvePlan` 清真正挡路砖；末尾这段多落在 `step === 'free'` 或路径方向 `dir` 与提交方向 `committed` 不一致的拍上，沿旧朝向/非挡路砖开枪白耗 ~50 拍玩家射速冷却。S34 W1（主凶手进威胁位→首发中基地）52 发里 **31 发来自 `tryDirectFire` 之外且 0 发中敌**（`drive:1316` 11 发全撞墙、南下压制 10 发全撞墙、`carvePlan` 8 发），而 `tryDirectFire` 21 发中 18 敌（86%）。单支半关（只关 `free` 步或只关旧朝向）在 S34 都无效（37/36），两支同关在 `midLaneNoSteel` 才净胜；全局关会让非 `midLaneNoSteel` 的 31 关合计 −16、全池 1864（−4）拆家 +10，故按 `midLaneNoSteel` 几何类收窄。凿砖仍完整保留给 `step === 'brick'` 的 `carvePlan`。
2. `exec/super-items.ts`：F5 守卫回防距离 `walkDistField` 索引改为 `*25`（25×25 步长 25，原误用 `GRID=26`）并夹 `0..24`。单独满池 **0/2100 翻转**（classic35 该分支不影响这些局），修「玩家 7 格可达却误按 F5」的逻辑错。

**诊断结论（Q1–Q3 口径，详见 `reports/html/s34-base-defense-20261224.html`）**：22 败局敌弹中基地 68 发：向左飞（敌在右）31、向右飞（敌在左）23、向下飞（敌在上）14（横向 79.4%）；首块环墙破口 20/22 在左右侧墙，破口到拆家中位 ~685 拍。识别层非瓶颈（W1 `defGoal` 99.6%、跟踪主凶手 76.1%）；玩家与凶手最近均值停在 ~8.6 格、`noTarget` 占就绪不开枪的 63.6%、`bodyOnLane` 仅 ~9.4%。打基地的 51 辆敌车在命中前窗口内平均只被玩家命中 **0.08 发/车**（对照组 197 辆未命中者 77.7% 在 120 拍内自行离开威胁位）——共性缺陷是守家站位重几何封路/粘滞，轻对持续停线射手的清剿与冷却保存。`bottom-row-lane` 本身强正收益（消融关掉满池 1840、S34 34），**禁全局拆**；`southLaneShotWait===0` 无弹压制属 g17 用户硬口径，**不得关闭**（`southNoBrickSuppress` S34 37）。

**已否决清单（满池读数，防重开）**：
- 底部顺手凿砖全局全关（不按 `midLaneNoSteel` 收窄）：1864（−4，WL95/LW91，拆家 204）。
- `bottomRowInterceptCell` 错侧过滤 / BFS 上限放宽（F1 1867、F1+F2 1868 净 0、F1b 1865）；`walkStance` DEFEND 步行距离替代曼哈顿：1855（−13）；去 `HUNT.defend` 保 `GOAL_DEFEND` token：快照接管 8/22 vs 3/22 但闭环 **1802（−66，拆家 255）**——**快照接管增益不得直接当满池结论**。
- `leashHold` 守位 NAVIGATE 自覆盖弹槽循环：旧基线 `c0525375` 上 L1/V2 两臂均 1866（−2）曾暂缓；按 2026-12-24 机制类 bug 新口径，已在 `14ff7307` 上以最小 L1 修复合入（单独满池 1872 净 0），详见同日机制补齐条目。
- `walkDistField` stride 另外两处（`stance-selector.ts`）：旧基线 `c0525375` 上 `edgeInterceptCell` 单独修 1866（−2）、`defend-fallback` 单独修 1862（−6，因裸修 stride 让只过 `isPassable` 不过 `cellCanHit` 的 `defendCell` 格覆盖 `pickStance` 射击格）、三处一起修 1859（−9）曾暂缓；按 2026-12-24 机制类 bug 新口径，在 `14ff7307` 上给 `defend-fallback` 同步加 `cellCanHit || sealsLaneAt` 门后两处一并修复，单独满池 **1887（+15）**，详见同日机制补齐条目。
- 砖代价/无砖路线：全局 `BRICK_ROUTE_COST=3` 满池 **1834（−34，拆家 +29）**（S34 单关 39 是陷阱）；`brickRouteCost` 1/2/8/12/20/40 在 S34 均 ≤38（bc1 24 灾难）；非冰期 HUNT 无砖绕行 `huntNoBrickDetourMax` 2/4/3/6 在 S34 得 37/33/38/34 全负。调高或调低砖代价均否。
- 其它 S34 筛查无正收益：`huntAnyTarget:false`（22 灾难）、`huntBaseFallback:false`（34）、`briShootW`（0 翻转）、`carvePlan` 末支假枪单关关（S34 0 翻转，因 HUNT 少走进末支）、`defNoColdHold`（37）。

**门禁与产物**：`tests/nn/rule-ai-s34-base-defense.test.ts` 3 条（C1、W3 基线确认红，C2 负对照基线即绿）；`bun run check` 3709 pass / 9 skip / 0 fail，`bun run build` 绿；报告 `reports/html/rule-pool-c0525375-s34-precarve.html` 与 `reports/html/s34-base-defense-20261224.html`；已提交 `14ff7307`（详见下条机制补齐）；并行 UI 4 文件未触碰。

## 2026-12-24 机制类 bug 补齐（leashHold 自弹空 + stance-selector 两处 stride）：用户新口径下全部修复，未 commit

**口径触发**：用户裁定「机制类 bug 严格论证确认后，就算胜率微降也要修；若满池降幅 >1%，深入分析原因并重新优化找补」。先在高红线 `14ff7307`（1872/2100）上写 `tests/nn/rule-ai-mechanism-fixes.test.ts` 5 条确定性测试（M1/M2/M4/M5 在修复前源码上确认红，M3 正例对照基线即绿），再逐条落地：

1. **`goals/goal-planner.ts::leashHold`**：跳过「守位格已被玩家当前 2×2 覆盖」的 `GOAL_NAVIGATE`（原仅冰冻期跳过）。修复后注入当拍不再 `completeGoal` 弹空槽、不进 23/24 拍 `goalCell=null` `runDodgeOnly` 停摆；玩家离开守位覆盖即恢复 NAVIGATE 拉回（M3 正例对照钉死）。S34 原实证 id=2098 连续停摆 132 拍、id=1258 连续 117 拍，M2 闭环 72/72 拍 `goalCell=null` → 修复后 ≤18。
2. **`exec/stance-selector.ts::edgeInterceptCell`**：`walkDistField` 25×25 行步长 `row * 25 + ec`（原误用 `GRID=26`）+ `ec` 0..24 边界守卫。
3. **`exec/stance-selector.ts::finalizeStance` `defend-fallback`**：`wf[alt.row * 25 + alt.col]` + `alt` 0..24 边界 + **`cellCanHit || sealsLaneAt` 门**（与 `defendStanceCell` 契约一致：兜底 `defendCell` 格必须能打到威胁或封住基地弹道，否则不覆盖 `pickStance` 已验证有射线的射击格；这正是旧基线裸修 stride 净 −6 的机制根因）。
4. **`tests/nn/auto-goal.test.ts`**：「基地带 leash」用例夹具从 `(10,20)` 改 `(7,20)`——旧夹具的 `bottomRowInterceptCell` 返回 `(11,20)` 已被 `(10,20)` 2×2 覆盖，意外钉死了自弹空 NAVIGATE 而非「赶去守位」，测试标题语义未变。

**满池 2100 验证（官方 AOT，seed0=43895720，对照 `14ff7307` 的 1872，并附对照最初 c0525375 的 1868）**：

| 臂 | 满池胜局 | WL/LW vs 1872 | baseDead | gameover | S34 | S34 拆家 |
|---|---|---|---|---|---|---|
| `14ff7307` 基线 | 1872 | — | 191 | 227 | 44/60 | 16 |
| 仅 `leashHold` 修复（消融 1） | 1872 | 4 / 4（净 0） | 191 | 227 | 44/60 | 16 |
| 仅 `stance-selector` 两处修复 + 门（消融 2） | **1887** | 58 / 73（净 +15） | 182 | 211 | **47/60** | **13** |
| **三处全收（最终工作树）** | **1886** | 58 / 72（净 **+14**） | **182（−9）** | **212（−15）** | **47/60** | **13（−3）** |

对照最早干净基线 `c0525375`（1868，S34 38/60、拆家 22、baseDead 194、gameover 232）：最终 **1886/2100（+18，WL 74 / LW 92）**、**S34 47/60（+9）**、S34 拆家 **13（−9）**、全池拆家 **182（−12）**、`gameover` **212（−20）**。S34 相对 `14ff7307` 为 WL 0 / LW 3（768、1223、1258——1258 正是原 leashHold 停摆受害者之一），**零新增 S34 负翻转**。诚实负项：`max_ticks` 从 1 增至 2（id=1741、1945，均基地存活、命 2/3、击杀 18/19，末敌未清超时非拆家）。

**机制结论**：旧基线 `c0525375` 上三处机制修复分别 −2/−6/−9 是与「尾部顺手凿砖」共存时的协同漂移，不是机制本身有害；`14ff7307` 移除尾部假枪后，`defend-fallback` 同步补上 `cellCanHit || sealsLaneAt` 门，使 stride 修复变成主正收益（+15）。新口径下无需 >1% 找补流程（实为净 +14/+18）。

**门禁与产物**：`tests/nn/rule-ai-mechanism-fixes.test.ts` 5 条（4 红 1 绿 → 5 绿）、`tests/nn/rule-ai-s34-base-defense.test.ts` 3 绿、`auto-goal.test.ts` 全绿；`bun run check` **3714 pass / 9 skip / 0 fail**、`bun run build` 绿；最终读数 `tmp/s34-mechanism/final-full-2100.jsonl`；工作树未 commit / 未 push，并行 UI 4 文件未触碰。


## 2026-12-24 位置型 SHOOT 自跑恢复（N11 版）：机制修复口径、否决清单与验收基线（用户指示先提交）

**任务与纪律**：x222 人类录像对齐口径下，SHOOT 目标 = 据守位置（`targetKind:1` 位置格），不是敌人，也不因击杀结束；切出只有四种：① 基地威胁 → DEFEND/HUNT，② 被炮口覆盖无对枪优势，③ 高价值道具（freeze/bomb/fence）安全可达，④ 预期枯竭/超时转场。机制类 bug 严格论证确认后必收；满池降幅 ≤1% 可直接收机制修复，>1% 必须找补。用户 2026-12-24 明确指示：N11 达到 ≤1% 后不继续在这一版等收敛，**先提交一版 N11，再继续做人类对齐寻求胜率突破**。

**自跑与守卫隔离口径（不变式）**：
- 玩家自跑（满池评估与游戏内玩家代驾）统一走 `src/ai/rule/exec/goal-feed.ts` 的 `GoalFeed`：节拍、`baseFallbackActive` 硬门、签名不变不注入与基线满池 runner 同构；为避免污染非 SHOOT 分支（`nearLeadStickyId` HUNT 粘滞、`prevPickup` 锁存），对 planner 传 `prev: undefined`，SHOOT 状态专用 `shootPrev` 回传；`lastShotFrame` / `lastHitFrame` 从开局帧起跟踪，命中用纯读 `enemyHitTotal` 统计，绝不 `consumeEvents`。
- 守卫（God 非玩家）走 legacy `planGoals` + `prev` + `PANEL_GUARD_GOAL_OPTIONS`（改前 `PANEL_GOAL_OPTIONS` 原样快照）。God `freeze:check` golden 必须保持 `e963eb044b72a7c275add0e635a409be86d6336964a934d6c601a62dc31d1f93`。

**本次确认的机制 bug 与修复口径**：
1. PANEL 旧缺省漏写 `shootStand`（落 false）且 `shootMode:'enemy'`、`shootAlignTakeoverOnly:true` 使自跑从不产生位置据守 SHOOT；位置型 `GOAL_SHOOT` 无行走路径且 240 拍零位移看门狗误弹站定位。现 PANEL 自跑走位置据守（`shootStand:true`、`shootMode:'spot'`、`shootAlignTakeoverOnly:false`），执行器位置 SHOOT 在途走 A* 到格并在站定时豁免零位移看门狗弹槽。
2. 选位与守位预期改用**真实可发射模型**（`pickLosStance` / `evalStanceLosAt`：候选格像素位的 `frozenSafe` 与匀速提前量解），不用 `expectAtCell` 的无限射线+BFS 纸面预期；预筛 `alignClear` 必须带方位对齐与砖墙遮挡检查。
3. 据守计时与反抖动：`stanceSince` 记本位段起点；`shootGraceTicks` 纯宽限与无开火 `shootStaleTicks`（自跑 `shootStaleByHit:false` 按开火帧，凿砖算活跃）解耦；`shootLowConfirmTicks` 预期低谷连续确认、`shootMuzzleExitTicks` 炮口连续确认（宽限未满不写冷却，只在 `muzzleExitNow` 真退出时由 `exitShoot` 写冷却）；`shootCooldownRadius` 封退出死位邻格防挪一格爬格重开；`pressureMax` 不杀在途/站定中的位置段（只拦开新段，且 `prevShootGate` 读 `shootPrev ?? prev`）。
4. Q1/Q2/Q3 契约：入口不强制 `anyInLine`（人类 48% SHOOT 起始无当前火线），`shootNoSouthPull` 防止往南拉去蹲点；Q3 内部 `shootRelocateWalk` 换到更高预期格并排除当前 2×2 与上一死位，找不到再交回 HUNT；高价值切出（`pickupFirstSafe` 或 `freezeOverride`）真切 `PICKUP(priority=1)` 主槽 + 原 SHOOT 位副槽并记 `coolCell` 回家位，**不写 SHOOT 退出冷却**；`postDef` 分支不抢已有 `prevShoot` 锁存；护盾期不因暂无火线退出（`shootShieldCampExit:false`）。
5. 执行器 `posShoot` 在途也调 `tryDirectFire`（有实弹解才截停赶路，`crossWait` 干等不截停）；站定无精确解时朝向走廊主向安静持火（北向隔砖且非基地/环墙方向凿砖），不走 `blindScoreFor` 四向低门槛盲射泼水；`posShoot` 隔离 HUNT 专属 `dead-end-reverse-duel` / `southLandingDuel`。
6. **前置预警退场（防 `HUNT_def` 基地掉血）**：`shootExitPreBase:24` 在敌车进入基地外圈进攻几何时提前退出 SHOOT 交回普通 HUNT 截杀（`shootQuietBase:16`），不等 `defend`/`baseThreatTank` 触发后让敌车架上炮位。

**否决清单（满池 2100 或机制实证否决，后续不得重踩）**：
- 用 `expectAtCell` 数值直接选位（`laneWalkDist` 种子为整条无穷射线，砖后/绕路车计入 0.5 权重 → 选出的鬼位站定仅 17.5% 拍有敌进直弹道，人类 46.7%）。
- `shootReentry` 裸发脚下 `pcIdx` token（不带 `stanceSince`/`exactCell`）绕过选位器；自跑 PANEL 中关闭（`shootReentry:false`）。
- `pickupFirstSafe` 推 `HUNT` 而不推 `PICKUP`（道具放跑 + 白写冷却）；炮口单拍 `spotMuzzled` 预写 `cooldownUntil`（架空炮口宽限并打断在途锁）。
- 全局 `shootStaleTicks` 从开局帧起算导致到位即超时爬格；`shootIdleExitTicks` 同时充当宽限期与 idle 超时阈值（一身二职导致宽限形同虚设）。

**验收基线与满池读数（classic35 hard 全池 2100，`seed0=43895720`，`--policy rule`，官方 AOT 本地池）**：
- 基线 HEAD `938a7420`：`1886/2100`（`gameover` 212、`baseDead` 182、`max_ticks` 2；基线位置 SHOOT 拍占比 **0.00%**，仅 `SHOOT_ent` 5.93%）。
- **N11 版**：满池 **1873/2100**（相对基线 **−13 局 / −0.62%**，≤1% 机制修复硬门内；位置 SHOOT 拍占比 **18.07%**、站定杀率 **0.34 杀/百拍**、位置 SHOOT 期间基地掉血 0）。将 N11 参数固化为默认 `PANEL_GOAL_OPTIONS` 直跑复测 **1872/2100**（与原 JSON 覆盖臂 2093/2100 逐局 outcome/ticks/kills 一致），相对基线 −14 局（−0.67%）。
- 后续人类对齐目标：**在 N11 基础上突破并超过 1886 基线**，不以「≤1% 微降」作为最终交付上限。


## 2026-12-25 SHOOT 人类对齐 V3 验收基线、站位审计口径与阶段②否决清单

**任务与边界**：交付默认 `PANEL_GOAL_OPTIONS` 暂保留 V3（`shootAlignV3: 1`、`shootExitPreBase: 0`），用户拍板在保留 V3 框架内继续攻坚胜率。满池口径 classic35 hard 2100（`seed0=43895720`，官方 AOT `eval-course-ckpt --policy rule`），任务参数未动（`lives: 3` 为 classic35 文件自带课程值，`max_ticks: 36000`）。Guard 不参与（`PANEL_GUARD_GOAL_OPTIONS` 不变，`freeze:check` golden `e963eb04…`）。

### 1. 当前基线实测（官方满池 2100，非 1050 抽样）

| 臂 | 满池胜局 | 拆家输 `baseDead` | 基地未破命尽输 | 配对 vs N11 |
|---|---|---|---|---|
| N11 基线（`shootAlignV3:0`、`shootExitPreBase:24`） | **1871/2100**（89.10%） | 206 | 23 | — |
| 当前工作树 V3 交付默认（含 hop 40 拍死锁限流、`v3NoGoal`） | **1819/2100**（86.62%） | 227 | **53** | WL 225 / LW 173，净 **−52**（McNemar z = **−2.61**） |

- 接手前报告写的「1806/2100」是 hop 40 拍死锁限流之前旧读数；当前工作树默认官方复测为 **1819**（`tmp/shoot-forensic/official-v3-clean-2100.jsonl`）。N11 相对 V3 的净缺口中，**+30 局来自基地未破的玩家命耗尽**（命尽输 23→53），+21 局来自拆家（206→227）。
- 人类 x222 录像按输入跑到终局：**209/222 = 94.1% 通关**（11 gameover、2 截止仍在 playing），场均击杀 19.57 —— 人类 SHOOT 打法本身能赢且高于 N11/V3，对齐与胜率在目标上不冲突。

### 2. SHOOT 人类对齐的统一度量口径（取代自造 `shV3` 合并口径）

- **禁止拿 `701 + 511hop` 合并的「`shV3` 段」去比人类 SHOOT 指标**：`511hop` 是 `GOAL_NAVIGATE` 走路令牌（V3 占拍 9.8%），合并后才凑出「占比 24%、p90 339」，而真实 `GOAL_SHOOT` token（`posAll`）在 1050 池只有 **14.27%**（N11 18.23%）、碎片 `<20` 拍 **29.4%**（N11 21.2%）。
- **统一口径 = 官方 v2.12 打标器 `runGame` 重放轨迹打标签**：把 Rule AI 实际输入录制为 replay（校验逐 checkpoint `worldTickHash` 一致后）交 `tools/nn/export-goal-labels-v2.ts` 的 `runGame` 打标；取 `shOnly = labels 含 type 6 且不含 type 3`（SHOOT 且非 DEFEND 标签）。
  - 标签器 SHOOT 定义本身 = 像素中心 **≤0.5px** 连续 **≥60 拍**、段内有非墙子弹，回填全段后剔除 DEFEND 标签拍（`tools/nn/export-goal-labels-v2.ts:1118-1157,121-126`）。执行器 `GOAL_SHOOT` token 段长与该口径**不可直接比较**。
- **比较人类 SHOOT 指标时必须剔除 `freezeTimer > 0`（冰冻期）拍并截断跨 freeze 段**（用户口径 2026-12-25：freeze 期 SHOOT 多在顶部、命中极高，站位和杀伤率不具参考意义）。
  - 去 freeze 后的人类 222 局基线（`shOnly`）：**占非 freeze 存活拍 23.2%**；段 p50/p90 = **97/356**；每百拍枪 **1.51**、中 **0.69**、向上枪 **1.31**；站位 `up` 朝向 **73%**。

### 3. 阶段②站位审计结论（去 freeze、未触发 `defendThreats` 窗口）

工具：`tmp/shoot-forensic/phase-pos-worker.ts` + `phase-pos-run.ts`（人类缓存 `phase-pos-human-cache.json`；「截住南下路径」= 敌车沿基地 BFS 场最短路径穿过玩家正北弹带两列上方走廊的比例）。

| 窗口与指标 | 人类（官方 `shOnly` 去 freeze） | N11 | 当前 V3 |
|---|---|---|---|
| **开局北敌窗**（`t<=1800`、≥50% 敌 `row<13`）SHOOT 占比 | **38.3%** | 7.2%（标签）/ 9.1%（pos 池） | **14.7%**（标签）/ **7.8%**（pos 池） |
| 开局站位平均行 / `玩家row − 敌均row` | **16.25 / +10.07** | ~12.0–12.5 / +6.4–6.8 | ~12.6–12.8 / +6.8–7.2 |
| 开局朝向 `up%` | **79%** | 61%（标签）/ 43%（pos） | 66%（标签）/ 56%（pos） |
| 开局截住南下最短路径敌比例 | **27.1%** | 12.8–18.6% | **14.6%**（pos） |
| 开局站位正北弹带全通 / 近前隔砖 | **61.4% / 7.3%** | 38% 全通（pos） | 49.5% 全通（pos）/ 14% 隔砖（标签） |
| 开局向上枪 / 全部 SHOOT 枪 | **1.42 / 1.45 ≈ 98%** | 0.87 / 1.43 ≈ **61%** | 0.79 / 1.25 ≈ **63%** |
| **中局非 DEFEND 窗**（敌均 `row∈[11,19]`）SHOOT 占比 | **18.2%** | 3.4%（标签）/ **1.5%**（pos） | 4.7%（标签）/ **1.0%**（pos） |
| 中局 `shOnly` 朝向 `up / left / right` | **43% / 32% / 20%**（左右合计 52%） | — | — |
| 中局站位 `row − 敌均row` / 截南下路径比 / LOS 价值 | **+5.62 / 22.3% / 0.58** | +3.6 / 10.6% / 0.45（pos） | +3.4 / 9.3% / 0.53（pos） |

- 执行器站定细节（200 局 V3）：位置 SHOOT 站定拍 `firing` 仅 **48.0%**（52% 干站）；干站中 46.3% 是朝 `up` 且北走廊已通的合理持火，另有 **15.1% 的干站拍（占站定拍 7.9%）朝 `up` 且正北弹道上 ≥22px 外有砖挡路却不凿**（`posShootTactical` 只凿 `frontIsBrick` 贴鼻尖 1 格砖，且提前 return 使 `drive.ts` 的 `posShootCarveDir` 对位置 SHOOT 成为不可达死代码）。
- hop 在途承伤：V3 `hop511` 承伤 **10.51 血/百拍**（N11 的 `GOAL_SHOOT` 在途 `sh701transit` 只有 **4.37**；站定 `sh701stand` 仅 **3.06**，且站定死亡极少：75 万拍仅 14 次死亡）。V3 站定本身极安全，掉血/掉命集中在在途 hop 与 HUNT。
- 人类进 SHOOT 的方式（≥60 拍非 freeze 段 1297 个）：段起点前 45 拍位置到站位点 **99.5% 曼哈顿 ≤4 格**、**96.8% 向南位移 ≤1 行** ⇒ `shootNoSouthPull` 与 `shootEntryWalk:4` **不是**挡住人类走位的门（实测否证）；人类是在已处于 `row≈15.7` 走廊带时就地停站，而 Rule AI 开局 HUNT 北上追敌追到 `row≈12`。
- 玩家死亡分布：N11/V3 都有 ~98% 掉命距上次掉命 ≥600 拍（无重生连送死）；`livesLost` 翻倍（13→27）是场均掉命从 0.72 升到 0.80（+11%）后的尾部放大。V3 站定虽安全，但全池 `livesLost` 净增 +30 主要来自 hop 在途与非站定时间的承伤增加。

### 4. 阶段②否决清单（本轮同代码受控实测，1050 池对照 N11=941、V3 当前默认=913；后续不得重踩）

- **上一任「`!defending` `safeValuePickup` 加基地 ≥70% 血门」方案：证伪否决**。代码上主证据 id 73 有 `DEF`（`defending=true` 不进该分支）；反事实上 N11 在基地掉血窗口捡道具时间（14.0%）远高于 V3（7.8%）；A/B 实测 V3 上 **914**（对照 913）、N11 上 **939**（对照 941），无效。
- **V3 段连续性修复（给 hop 补 muzzleSince 计时 / exitShoot 冷却 / postDef 认 hop / `v3NoGoal` 不强制重注入）**：e0 下 fix1/2/3/7 = 907/910/903/900；e24 下 fix2/10/11/14 = 891/900/907/903。全部 ≤913。
- **hop 超时预算（45/75/120 拍超时弃格写冷却）**：916 / 905 / 919，组合 muzzle 修复 905。无效。
- **hop 开火/走位节拍参数（原地停火上限 + 强制连续走 N 拍，及完全关 `tryDirectFire` 截停）**：1050 池 904 / 906 / 896 / 897，全部 <913。注：只停 `tryDirectFire` 返回值但留 `firing=true` 会被 `turnDefer` 卡转向，必须连 `tryDirectFire` 调用一起跳过才走得了（该实验旋钮未入交付代码）。
- **长短途分段（≤32/48/64px 用 hop、长途改发位置 `GOAL_SHOOT`）**：906 / 901 / 905（组合北墙清理 902），均 ≤913。
- **选位准入/压力放宽在 V3 上**：`shootPickMinExpect:0, shootExpectMin:0`（`exp0`）= **889**（-24，显著负；反事实能解锁 42% 开局零 LOS 选位状态，但实际执行转成更多 hop 后大亏）；`exp0+walk6` = 886；`shootPressureMax:0.5` = 902；组合 = 892。N11（V3 关）下 `shootPressureMax` 0/0.5/1/2 也全为 925–934（≤941）。
- **选位视界/北向权重**：`shootLosLeadTicks` 90 / 120(w0.5) / 150(w0.5) / 90+upW 在 V3 上 = 904 / 909 / 909 / 911；`shootUpLosW:2, shootSideLosW:0.5` = 916（对 913 属噪声级），`upW3` = 910。
- **北向非贴脸砖清理（`posCarveNorthFar`）**：TDD 机制成立（单测可凿开 3 格外砖），V3 1050 池单开 = **908**（对 913 噪声偏负），未收进默认；实验代码已撤回。
- **N11 非 hop 参数微调**：`shootExitPreBase` 16/22 = 911/903；`shootCooldown` 0/30/45 在 e24 下 = 918/922/923（短冷却丢胜率）；`shootHoldMin:0.5` 与 N11 轨迹 100% 相同（`expectOk` 非退出瓶颈）；`shootLowConfirmTicks:120` = 916；`shootLosLeadTicks:90` = 926；`shootStaleTicks:240` = 935；`posNearApproach` 24 在 e24/e0 = 931/914；执行器 `leadMinProb` 0.5/0.65 = 932/932（`leadMinProb` 只卡部分子分支，两者轨迹相同）；`crossWait:false` = 914。
- **门反事实测量法纪律**：在真实窗口状态上用 `planGoals` 单门反事实可定位「哪扇门没开」（开局 `minValue` 是唯一大门槛，且 `los.value` 在阈值附近呈二值 0 或 ≥1，0.3/0.5 档解锁为 0），但「planner 多输出 SHOOT」≠「满池胜率涨」，必须过满池 A/B 验证。

## 2026-12-25 HUNT/DEFEND 对齐第一批：V3 hop 在途闪避缺口修复（`hopEvade` 转正）与新验收基线、否决清单

- **机制缺陷与裁决**：V3 SHOOT 在途小挪把令牌类型从 `GOAL_SHOOT` 改为 `GOAL_NAVIGATE`（`stanceHop: true`）时，`drive.ts` 用 `hopShootFire` 补了在途射击，但 `survival/evade.ts` 的 `evadeProposal` 白名单只放行 `GOAL_HUNT` / `GOAL_SHOOT`（且 `dodge` 缺省关）⇒ hop 在途闪避被静默关闭。实测 V3 hop 占全部非冰期拍 **10.0%**，`evades/千拍 = 0`，非致命受击 **1.09/千拍**（各类目标槽中最高，贡献全游戏约 20% 非致命受击；站定 SHOOT 仅 0.41）。用户裁定保留 V3 目标层默认（`shootAlignV3: 1`、`shootExitPreBase: 0`）不动，在 `PANEL_EXECUTOR_OPTIONS` 增 `hopEvade: true`（仅对 `NAVIGATE`+`stanceHop` 槽按 SHOOT 同口径放行 `evadeProposal`）。回归 `tests/nn/rule-ai-hop-evade.test.ts`（先红后绿，含普通 NAVIGATE 与 `hopEvade:false` 窄门）。`stanceHop` 只在 `shootAlignV3` 或 `shootHop>0` 下产出，守卫快照两者皆无 ⇒ 守卫与 freeze golden 物理隔离。
- **新交付默认验收基线（官方 AOT 满池 classic35 hard 2100，`seed0=43895720`，交付默认直跑不带覆盖）**：**1839/2100（87.57%）**，原 V3 基线 1819/2100（同版配对 WL=119 / LW=99，净 +20，z=1.35；相对 N11 1871/1872 仍低约 33 局——N11 差在目标层 `shootAlignV3`/`shootExitPreBase`，本轮按用户拍板不撤回 V3）。玩家受击 `beHit` **1669 → 1427**（配对差均 −0.115/局，配对 t = −6.82），`playerDamageTaken` **588,198 → 545,630**（−7.2%），总命中率 **73.64% → 73.89%**（开枪数几乎不变、命中 +333），击杀 **39,399 → 39,596**，道具拾取 **12,369 → 12,585**。败局结构：命尽输 **53 → 31**（−42%）、超时 **1 → 0**、拆家输 227 → 230（+3）；总 `gameover` 280 → 261。纯 HUNT 段（官方标签 type 7 非 3、去 freeze、玩家存活，`runGame` 口径，同代码 300 局配对）：命中率 **72.94% → 73.82%**、受击/百拍 **0.107 → 0.101**、掉命/千拍 **0.232 → 0.193**（300 子集胜负 269→263 在噪声内，验收以满池 2100 为准）。
- **本轮满池验证否决（实验代码已撤，不重交）**：
  - **非 p1 `GOAL_PICKUP`（`priority=0`）转 HUNT 并行 `detour`（`setDetour`）**：2100 池 **1807**（对 1819 net −12，WL/LW 85/97，非拆家 gameover +13、击杀 −104、道具仅 +65）。关键反证：① `activeGoal=GOAL_PICKUP` 拍中 61.9% 是非 p1，其开火密度已达 **0.60 枪/百拍**（p1 为 0.70，与官方 PICKUP 标签人类 0.69 持平），`tryDirectFire` 在 `:584` 排除 PICKUP 并不是火力杀手；② 官方 PICKUP 标签拍上 AI 96% 本就在 `GOAL_PICKUP` 槽，低的是「朝道具移动」那段的移动中开火（0.325 枪/百拍 vs 人类 0.69）——人类 PICKUP 标签 79% 叠加 HUNT 标签，优势在走位与站位交火节奏而非停/走指令；③ 套上 HUNT `detour` 后赶路被 `crossWait`/`safeEntry` 截停且丢 `turnFire`（转头打非 tracked 敌），道具量几乎没涨反多输局。再读 `docs/nn/experiments.md §2026-12-10-pickup-per-tick-aim-analysis`（`--stop-fire` 受击 +172 已否）：**不要在 PICKUP 上用「多站住 / 硬停一枪 / 并行 detour 硬拽」换开火密度**。
  - **续粘重算 `stanceFace` 并同步 `stHazard`/`safetyMove` 门（`huntStickySyncFace`）**：虽单测证实 43.1% sticky 拍 `stanceFace` 陈旧，但 2100 池 **1806**（net −13，WL/LW 76/89），`beHit` **1669 → 1686（+17，受击不降反升）**。与 2026-12-24「多火线改向 / 局部躲弹增受击」同类：微调局部安全切入打断既有输出节奏，代价大于收益。
- **重申历史禁令（本轮查证源码与提交史确认，禁止换个名字重测）**：① 主目标最短保持期 / `stick` 数值粘滞 / `close` 滞回粘旧车（`docs/rule-ai.md:523`「给当前目标最短保持期负收益——目标抖动是对威胁正确反应的表象，粘住旧目标会让基地没人管」）；② `huntHoldCell` 原地守线候选、`huntStanceEta` ETA 选位（2026-12-12 `c7f9080d` 实测全负：「目标轨迹经过我的列 ≠ 打得到」，hunt1 掉到 59.5%/93.2%）；③ 全局非 DEFEND `huntBlockBase`（`options.ts:229` 已注「保持 0，勿开」）；④ `huntStanceLock` / `stanceHold` 盲目锁位。
- **诊断口径纪律（本轮踩坑后钉死，后续取证必须遵守）**：
  - `stanceSelector.state.lastStrategy` **不是每拍重置的字段**：离开 HUNT 或走未设它的分支（如 `stanceHold` 延续）会残留旧字符串。按 `lastStrategy` 归因必须同拍同时校验 `activeGoal.type === GOAL_HUNT` 且 `ctl.trackedId !== null`（并用 `standingAtGoal`/`moveDir`/`moveSrc`/`goalSeq` 等当拍字段交叉核对），否则会把 SHOOT 站定拍误算成 `sticky`。
  - 玩家事件分工：非致命 HP 扣血发 **`player_damage`**，护盾吸收/致命击发 **`player_hit`**（致命同拍另有 `tank_destroyed`）；只统计 `player_hit` 会漏光普通受击。玩家基础 HP 量级下一发普通敌弹即可致死/致残（死前 20 拍中 ≥2 发的死亡仅占 ~4%），因此「受击次数」与「死亡/胜率」高度同源，**任何「多站住对枪换枪数」的方案在 1 发致命尺度下极易变成送死**。
  - 官方 HUNT 标签的 `meta.matchKey` 打包了**当前格 `cell26`** 且同一颗子弹的 pre/hold 窗口共享同一目标 ⇒ 官方「标签目标实体切换率」（人类 ~3.0/千拍）是子弹轨迹回推的标签器属性，**不可直接与 planner `trackId` 切换率（连续纯 HUNT 拍 8.6/千拍，36 拍内 A→B→A 占 25%）对比**。
  - 败局主因与瓶颈定位口径：V3 原基线 281 败局中拆家 227（80.8%）、命尽 53（18.9%）；拆家终局前 240 拍 planner 已发 DEFEND 97.7%、射手已在 `defendThreats` 99.6% ⇒ **拆家瓶颈不在威胁识别层**（与 S34 结论一致）。V3 相对 N11 多出的掉命主要集中在 hop 在途 `NAVIGATE` 槽的受击累积而非纯 HUNT 对枪段（两者 HUNT 死亡数接近）——后续做 HUNT 纯段对齐时应按「纯 HUNT 段受击率/命中率/掉命 + 满池胜率与拆家数」双口径同步验收，防用非 HUNT 段收益掩盖 HUNT 退化。

## 2026-12-25 HUNT/DEFEND 对齐第二批：三机制（未来交汇位 / 内侧站位门 / 时间窗目标权衡）机制归因否决与 DEFEND 起点基线

- **基线不变**：当前交付默认仍为 commit `1cccd0ae`（`hopEvade` 开，`PANEL_GOAL_OPTIONS` V3 不变）满池 **1839/2100**（`gameover` 261、拆家输 230、命尽输 31、`beHit` 1427、`playerDamageTaken` 545,630、命中率 73.89%、拾取 12,585）。本轮基线无覆盖复跑与 `deliver-hopEvade-2100.jsonl` **0 翻转逐局一致**。
- **方法纪律（用户 2026-12-25 三条口径）**：问题 2 一律看 **DEFEND 开始时刻**（前 30 拍无 DEFEND、起点后 20 拍内 ≥15 拍持续的去闪烁同谓词 `defendThreats` 起点），禁止从拆家时刻倒推；问题 1 要求选「未来能打到敌车（含敌车走到底/撞墙转弯）且靠近道具 ≤3 格」的位置；问题 3 要求在近身 HUNT 目标与将入威胁位敌车之间做权衡。三条各自独立满池 A/B（不混臂），结果**全部 ≤1839 且机制已定位**，按 AGENTS §6.6 实验代码与合成布景测试全部撤回，**不换阈值换名重测**。

### 1. DEFEND 起点口径的已证实事实（只读测量，后续问题 2 取证基准）

同谓词 `defendThreats` 去闪烁起点：人类 **n=1347 段** vs Rule AI **n=1728 段**（满池抽样同口径脚本 `tmp/shoot-forensic/defOnset-run.ts`）：
- 起点玩家离主 defend target 曼哈顿距离：**人类 12.55 vs AI 12.60 格（相同）**（≥12 格占比 51.1% vs 52.3%）。
- 起点主目标已是主 defend target 比例：**AI 90.7%**（AI 目标层切得极早——对「30/60 拍后才入 DEFEND 的主威胁车 U」，非 DEFEND 时 AI 已在打它的比例 t−30 为 **45.5% vs 人类 28.6%**、t−60 为 **40.4% vs 人类 23.8%**；AI 追另一辆 ≤8 格近身车仅 8.2% vs 人类 14.8%）。**⇒「AI 不会提前识别/切换将入威胁位目标」被证伪，瓶颈不在目标切换时机。**
- 真正差距在 **DEFEND 前的站位深度与内外侧**：起点玩家 `dBase` **AI 13.38 vs 人类 11.07 格**（≥14 格占 **47.6% vs 28.8%**；DEFEND 前 30/90 拍 `dBase` 均 **13.56/13.61 vs 11.11/11.18**——差距在 DEFEND 开始前 90 拍就已稳定存在）；玩家站在主威胁车与基地内侧（`dBase(p) < dBase(dt)`）比例 **AI 54.6% vs 人类 68.6%**。
- 纯 HUNT 段道具上限事实（15 局自跑 2,848 个非 DEFEND HUNT 12 拍重规划点）：**70.2% 的 HUNT 重规划点场上没有活道具**（`powerUps` 为空）——HUNT 段本身大部分时间无道具可靠拢，且执行器 `GOAL_PICKUP` 主槽实测 **0.60–0.70 枪/百拍**并不哑火，「0.325」只是官方 PICKUP 标签「移动靠拢段」的口径低值。

### 2. 三机制满池读数与漏斗归因（全负已撤，禁止换阈值重交）

- **M1 未来交汇位站位（`huntItemRendezvous`：在道具中心曼哈顿 ≤3 格内找「玩家走到后能在未来某拍用 `predictHitTickAt` 打到含撞墙转弯轨迹的敌车」且绕路受限的 HUNT 站位格）**：
  - 满池 **1824**（LW=16/WL=31，net −15，`gameover` 276，拆家输 230→**246**，击杀 −114，`pu` 12,585→**12,579 未涨**）。
  - 机制漏斗（2,848 个非 DEFEND HUNT 重规划点）：场上无活道具 **70.2%**；有道具后 `pickupDetour ≤6`（相对移动中的通用站位 `baseCell`）砍掉约 **85%** 寿命合格候选格（`rejDetour` 7,742 格）；去掉绕路约束后「未来射击解」也只过 **51/513（9.9%）** 寿命合格样本（硬编码 160 拍轨迹缓冲把 `arriveTicks > 158` 的远候选直接截成 `fEnd < fStart`），全部条件后仅 **31/2848（1.09%）** 有解。
  - 执行链实测（92 局等距抽样配对 trace，`runRuleTraceOne`）：前置 `trySticky`（`huntStanceStick: true` 占非 DEFEND HUNT 拍 **43.2%**）与 `mid-lane-post`/`south-*` 先截走绝大多数拍，M1 直接成为 `goalCell` 仅 **123 拍 / 222,638 HUNT 拍（0.055%）**、含 sticky 续持共 160 拍；占用期间玩家距目标道具均 **6.57 格**（**100% 距道具 ≥2 格**，根本未走到，且站位距道具 ≤3 格本身也不是 AABB 拾取接触）。其满池 −15 只是短暂改 `goalCell` 触发 `goalSeq`/`replanTimer=0` 路径重启后的**混沌轨迹分叉噪声**（92 子集胜负 82→83、`pu` +10，方向都与全池相反）。
- **M2 内侧站位门（`huntInnerThreatStance`：存在 60 拍内将入威胁位敌车时，非 DEFEND `pickGeneralStance` 排除 `dBaseOfStanceCell > dBaseOf(enemy)+1` 的外侧候选格）**：
  - 满池 **1833**（LW=29/WL=35，net −6，z≈−0.75 噪声内偏负，`beHit` 1427→1437（t=+0.60），`dmg` 545,630→549,738（t=+1.16），拆家输 230→236）。
  - 机制归因：它只过滤敌车周围 1–5 格候选环上的「比敌车更靠外」的格，而玩家离基地深度由**目标敌车本身的位置**决定——实测非 DEFEND HUNT 玩家 `dBase` 仅 **17.27 → 17.19（−0.08 格**，对人类 ~13.6 的缺口几乎零改善），背击面 `face3` 占比反而 25.0%→26.2%（「M2 逼玩家站正面挨打」的猜想被数据否证），43.2%→44.5% 的拍仍由前置 `trySticky` 锁定旧位。要改玩家 `dBase` 必须改**目标/站位区域空间约束**而非 `pickStance` 环内过滤；而硬守线/ETA/全局 blockBase 均已在历史禁令清单内。
- **M3 三区间时间窗目标权衡（`huntThreatBudget`：非 DEFEND 时取 `kEnter` 最小 upcoming 威胁 `U`，仅当 `tReadyViaBest > kEnter && tGoDirectU <= kEnter` 且 `uItem.dBase < dBaseOf(best)` 时切主 HUNT 到 `U`）**：
  - 满池 **1832**（LW=20/WL=27，net −7，z≈−1.0 噪声内偏负，击杀 −66，`pu` −41，`gameover` 261→268）。
  - 机制归因（2,848 个非 DEFEND HUNT 重规划点）：有 upcoming 威胁（`findUpcomingDefendThreats` H=60）的仅 **183（6.4%）**；其中窄门 `uItem.dBase < dBaseOf(best)` 通过的仅 **15（8.2%）**——**其余 91.8% 场景里 `rankTargets` 选出的当前 `best` 本来就比 `U` 更靠近基地**（`rankTargets` 的 `dBase` 主导 `threatScore` + tier 序已在做「先打离家近的」）。最终 `huntThreatBudget` 只在 **0.1%–0.3%** 的非 DEFEND 重规划点改变主 HUNT 目标；若放宽门让它多切，就会在 91.8% 场景里为追更远目标而放弃更近基地的目标，与「避免孤军深入回防不及」相反。
- **流程教训（后续实验强制预检）**：合成布景 TDD 单测全绿**不能保证机制在真实自跑里有非平凡触达率**（本轮 M1/M2/M3 单测 9/9 绿，满池触达率却只有 0.055% / 被前置粘滞稀释 / 0.1%）。以后在跑 2100 满池前，**必须先在 ≥15 局真实自跑 trace 上测「机制实际改变行为的拍占比」与「目标物理量是否真按预期改变」**（如 M2 玩家 `dBase` 实测只动 0.08 格、M1 未走到道具），触达率过低或物理量没动就直接撤回，不烧满池、不把混沌分叉误当机制效应。

### 3. 走廊截击位置型 HUNT（`huntCorridorPost`，用户拍板试 M2 根因修复）——预检硬闸否决、未跑满池已撤

- **人类非 DEFEND 几何基准（90 人类录像 + 90 AI 自跑配对抽样，非 DEFEND 非 freeze 存活拍 n=334,110 / 319,430）**：
  - 玩家 `dBase` 均 **人类 12.47（p25/50/75 = 8/12/16）vs AI 15.50（11/16/20）**；离基地最近敌车 `E_near` 的 `dBase` 均 18.25 vs 19.47（即人类比 `E_near` 更靠基地 **5.78 格** vs AI 3.97 格）。
  - 玩家行 − `E_near` 中心行 `dr`：人类均 **+3.85**（在敌南 `dr>0` **71.5%**、在敌北 `dr<0` **23.4%**）vs AI 均 **+1.71**（在敌南 55.2%、在敌北 **39.3%**）；内侧占比（`dBase(p)<dBase(E_near)`）**79.4% vs 68.3%**；`|dCol|` 均 5.85 vs 6.40（横向偏移接近）。
  - 脚本：`tmp/shoot-forensic/human-hunt-geom-run.ts`。
- **位置型 HUNT 执行载体验证（单测 5/5 绿 + trace）**：`GOAL_HUNT targetKind=1`（无 `trackId`）在引擎侧确实**不弹空槽、不被 `reanchor` 覆盖 `goalCell`、`spatialGoal=false` 保留 HUNT 转向/直火口径、`huntAnyTarget` 下正常对射**（走廊段内实测 **1.19 枪/百拍**，高于非 DEFEND 均值 1.11；预检 24 局中位置 HUNT 空槽拍 0、`goalCell` 偏离 0）。该机制契约本身可用，否决的不是它。
- **走廊截击候选几何（实现后已撤）**：锚定 `E_near`（离基地最近落地活敌，非 `best`），候选格 `row ∈ [er+1, er+7]`、`|col-ec| ≤ 7`、`dBaseStance(C) < dBaseOf(E_near)`、BFS 可达且走到后能 `predictHitTickAt` 命中 `predictEnemyPath` 轨迹；新鲜候选按 `tArrive` 最小排序，持有条件为 `dBase(prev) < dBase(E_near)` + 仍可射击。planner 非 DEFEND 时把 `hunt` 改为 `targetKind: 1`（无 `trackId`），`GoalFeed.pickShootPrev` 仅在开关开时透传它以持有 `prevCell`。
- **预检结果（24 局等距抽样真实自跑配对，`runRuleTraceOne`，基线 trace 与官方 jsonl win 不一致 = 0；脚本 `tmp/shoot-forensic/corridor-precheck-run.ts`）**：
  - 事先写死的硬门槛：① 位置 HUNT 占非 DEFEND 拍 ≥15%；② 非 DEFEND 玩家 `dBase` 均值改善 ≥0.8 格；③ 内侧占比上升；④ 非 DEFEND 射速 ≥ 基线 90%；⑤ 非 DEFEND 受击事件率 ≤ 基线 115%；⑥ 位置 HUNT 无空槽/无重锚覆盖。
  - 实测：触达占比 **9.4%（FAIL①）**；`dBase` 均 **15.64 → 15.51（−0.13 格，FAIL②）**；内侧 62.0%→65.2%（PASS）、在敌北 43.7%→36.8%（向好）、在敌南 47.3%→52.6%（向好）；非 DEFEND 射速 1.11→1.04 枪/百拍（比值 **0.940**，PASS）；受击事件比值 **1.065**（PASS）；空槽/重锚覆盖 **0/0**（PASS）。24 局胜负参考 21→19（非门禁）。
  - **裁决（严格按用户拍板「预检不过立即撤回不跑满池」执行）**：**未跑 2100 满池**，实现与测试全部撤回（`src/` 与 `1cccd0ae` 逐字节一致，全门禁绿、golden 不变）。
- **否决机理（后续不得换 `tArrive`/排序小旋钮直接重交）**：
  1. **选格目标函数吸不到人类深度**：新鲜候选以「玩家走到耗时 `tArrive` 最小」排序，且约束仅 `dBase(C) < dBase(E_near)`（只需比敌车近 1 格）⇒ 总是挑离玩家当前位置最近、`row=er+1` 且横向偏离基地轴 ±7 列的浅南侧/侧向格；`prevCell` 持有又只绑 `dBase < dBase(E_near)` 不绑人类深度带 ⇒ 一旦沾上就在敌车侧后停住，内侧占比微升但 `dBase` 拉不下来。人类 `dBase` 均 12.47 来自**沿基地纵向深度锚定**（比 `E_near` 近约 5.8 `dBase` 格、`dr≈4` 行），不是横向环带。
  2. **上游目标优先级天然压低位置 HUNT 覆盖**：非 DEFEND 拍里 V3 SHOOT 互斥删除 HUNT（`normalizeGoals`）、`priority=1` PICKUP 先占主槽、`leashHold` 提前返回 NAVIGATE，把走廊位置 HUNT 压到只覆盖 9.4% 非 DEFEND 拍；若不越过 SHOOT/PICKUP 去硬抢主槽，任何只换 `hunt` 格的几何改动都会被稀释到全量 `dBase` 变化 <0.2 格。

### 4. 纯 HUNT 禁绕 target 北侧 + 原地等南行并道背击（`huntNoNorthWrap`，用户 2026-12-25 提议验证）——满池与 DEFEND 起点双口径否决

- **实现形态（已撤）**：纯 HUNT 无 DEFEND 窄门（`activeGoal` 为无 `defend` 的 HUNT、非 `currentGoalDefend()`/`inDefendPeriod()`、非护盾/冰期/侧翼）下：① `trySticky` 的 `'sticky'` 续粘与 `pickGeneralStance` 三处 `pickStance` 的 `avoidCell` 排除「`row < targetTopRow` 且不在玩家当前 2×2 内」的格（玩家本来站着的原地豁免），无南侧格时停 `pc`（`no-north-hold`）；② `trySticky` 后插 `findNoNorthFollowCell`：敌 `dir='down'` 且当前 `vy > 0` 真南行时，玩家当前格 `pc` 能在预测未来打 `'down'` 背击解则停原地等（`hunt-wait-south`），否则在 `row = pc.row`（同高横移不北迈步）找并入敌车道后方打背击格（`hunt-merge-backstab`）。TDD 6/6 绿（含窄门配对与 `GoalFeed` 集成，测后已随撤回清理）。
- **机制触达确认（60 局配对 trace + 40 局基线普查）**：基线纯 HUNT 非 DEFEND 拍里 `goalCell` 在 target 北侧占 25.1%（其中 `sticky` 来源占 66%、`pick-stance` 占 27%）；开启后禁北硬判据格（非当前位且在敌北）占比 **20.5% → 10.2%（减半）**，新策略真实触发 `hunt-merge-backstab` 3,234 拍、`hunt-wait-south` 287 拍、`no-north-hold` 689 拍（非稀有触发）。60 局 HUNT 枪数 1.19→1.21 枪/百拍、HUNT 受击事件 0.94→0.85/千拍。
- **满池 2100 官方 AOT（`--rule-exec-json {"huntNoNorthWrap":true}`）**：**1831/2100**（基线 1839，net **−8**，**LW=174 / WL=182**（356 局翻转！z = −0.42 纯噪声））；拆家输 **230 → 237（+7）**，命尽输 31 → 32，`gameover` 261 → 269；击杀 39,596→39,607、命中率 73.89%→73.96%、`dmg` 545,630→543,090（−0.47%）、`beHit` 1427→1432（全在噪声内）。
- **用户核心问题「DEFEND 起点离基地是否没那么远、是否更快回防」配对答案（300 局轻量自跑配对，基线循环胜负与官方 AOT 300/300 完全一致、零偏差）**：
  - **「纯 HUNT → DEFEND」起点子集**（前 1 拍 `activeGoal` 为纯 HUNT 无 `defend` 且尚无 `defendThreats`；段数 base 1,056 / arm 1,092）：
    - 起点玩家 `dBase` **13.70 → 13.70（一格没变近）**；起点前 1 拍 `dBase` 13.70 → 13.73（微远）；≤10 格占比 32.3% → 31.6%（微降）。
    - 起点后 60 拍 `dBase` **13.34 → 13.46（更远）**；回到 `dBase≤10` 拍数（240 截尾）**123.7 → 125.1（慢 1.4 拍）**；240 拍未回到比例 41.6%→40.7%（噪声）。
  - **全口径 DEFEND 起点**（同 `defOnset`：前 30 拍无 DEFEND + 后 20 拍 ≥15 拍持续、完整前后窗口；段数 base 2,036 / arm 2,052）：
    - 起点 `dBase` **14.90 → 15.19（更远 +0.29 格）**；DEFEND 前 30/90 拍 `dBase` 15.09/15.08 → 15.25/15.20（更远）；内侧占比 64.4% → 62.5%（更差）。
    - 起点后 30/60/120 拍玩家 `dBase` 全部更远（14.86/14.88/14.79 → 15.18/15.25/15.23）；回到 `dBase≤10` 拍数 **155.4 → 159.6（慢 4.2 拍）**。
- **否决机理（结构性，禁换数值重交）**：① **禁北只冻结了北向位移，不产生南向回拉力**：主力分支 `hunt-merge-backstab` 只沿玩家当前行 `pc.row` 横移，玩家原本在 `dBase≈15.8` 那行，禁北后仍停在那行横并 ⇒ 纯 HUNT 玩家 `dBase` 均 15.84→15.87 原地踏步，到 DEFEND 起点自然还是原来深度。② **原地停等吃掉了主动抢位的收益**：`hunt-wait-south` / `no-north-hold` 在敌车没按 `predictEnemyPath` 直线南行时停在原地干等，放弃本来能抢到的交火/截击位置 ⇒ 17% 对局轨迹翻转却净收益为 0（z=−0.42），拆家输 +7。要缩短 DEFEND 起点 `dBase` 必须显式产生「向基地侧/基地带收缩」的位置位移，而不是单纯禁止朝某个方向选格。

#### 4b. `WL=182` 翻转局与 HUNT→DEFEND 专项取证（用户指定细查；含 LW=174、WW=200 对照）

- **结局迁移矩阵（官方 2100 AOT `base.jsonl` vs `nnw-2100.jsonl` 按 `(stageId,seed)` 精确对齐）**：`WIN→BASE_DEAD` **156**、`WIN→LIFE_OUT` **26**（W→L 合计 182）；`BASE_DEAD→WIN` **149**、`LIFE_OUT→WIN` **25**（L→W 合计 174）；其余 `BASE_DEAD↔BASE_DEAD` 79、`WIN→WIN` 1,657。双向毛流量高度对称（拆家毛流入 156 vs 毛救回 149，净 +7 只是余额）——典型近临界局大双向分流。
- **逐拍双跑轨迹取证（轻量 `Simulation`+`GoalFeed` 双跑 182 WL + 174 LW + 200 WW，恢复同代码跑完再撤；复现官方结果：WL arm `misA=0`（182/182 输局全复现），LW 与 WW `misB=misA=0`（仅 WL base 有 1 局微差））**：
  - **第一处输入分叉**：`tMoveDiv` 中位 **488（WL）/ 546（LW）/ 684（WW）**（p25≈310–380），分叉当拍 **96% 处于纯 HUNT**；分叉当拍 arm `lastStrategy` 分布（WL）：`sticky` 31.3%（多为禁北打断原粘滞后新锁或延续）、`no-north-hold` 28.6%、`pick-stance` 16.5%（禁北过滤）、`hunt-merge-backstab` 13.2%、`hunt-wait-south` 10.4%——**直接新分支占 52.2%**，几乎全部由禁北/停等机制在开局 ~8 秒的纯 HUNT 直接触发。分叉后 300 拍内玩家掉命差几乎为 0（WL 均值 +0.022，176/182 局持平），说明不是「HUNT 停等立刻送命」。
  - **HUNT → DEFEND 指标变化（核心反直觉结论：起点离基地更远/回防慢不是翻输原因）**：
    | 指标（全起点 / 完整240窗） | WL（赢→输）base→arm | LW（输→赢）base→arm | WW（赢→赢对照）base→arm |
    |---|---|---|---|
    | 起点玩家 `dBase` | 12.46 → **11.90（更近 −0.56）** | 12.84 → 12.82 | 13.54 → 13.68 |
    | 起点到主威胁距离 | 12.83 → **12.54（更近）** | 12.87 → 12.58 | 11.95 → 12.00 |
    | 起点后 30 / 60 拍玩家 `dBase` | 12.32/12.25 → **11.72/11.52（更靠基地）** | 12.57/12.37 → 12.72/12.59 | 13.41/13.26 → 13.52/13.35 |
    | **非 DEFEND 期击杀效率（杀/千拍）** | **4.583 → 3.836（−16.3%）** | **3.868 → 4.482（+15.9%）** | 4.286 → 4.303（+0.4% 平） |
    | 每局 DEFEND 起点段数 | **7.81 → 6.57（少）** | **5.54 → 7.21（多）** | 5.90 → 5.92（平） |
    | 连续 DEFEND 段长 `segLen`（拍） | **133.4 → 154.7（变长 +16%）** | **163.5 → 135.8（变短 −17%）** | 121.9 → 122.4（平） |
    | 单位段长清敌（`killsPost240/segLen`） | **0.61 → 0.46（−25%）** | **0.45 → 0.67（+49%）** | 0.74 → 0.78（微升） |
    | 起点后 240 拍基地掉血（全起点/完整窗） | **1.73→5.69 / 1.70→3.76（翻倍）** | **6.19→1.58 / 3.94→1.62（大降）** | 1.04 → 0.94（平） |
    | 后 240 拍击杀 | 0.81 → 0.71（少） | 0.73 → 0.91（多） | 0.90 → 0.96 |
  - **剂量-反应排除「停等直接看丢家」**：WL 的 arm 起点中，起点前 30 拍**新策略 0 拍**的段占 **90.5%（1,082/1,195）**，而这些段的 `drop240` 反而最高（**6.11**），新策略 >15 拍的段 `drop240` 仅 **2.42**（LW 同向：0 拍段 1.62 vs 活跃段 2.4–2.7）——**紧邻 DEFEND 起点前并没有在用停等/并道**，指标恶化来自**更早的纯 HUNT 清怪节奏改变**，不是起点前 30 拍行为直接导致。
- **因果链定论（解释 WL/LW 对称双向翻）**：新规则在开局纯 HUNT 改写走位 → 改变 **非 DEFEND 期清怪效率**（在基线清怪已很高效的 WL 组 −16%，在基线清怪偏慢的 LW 组 +16%，WW 组不变）→ 决定敌车是「被分批清掉」还是「持续攒波压到环墙」：WL 因清怪变慢而 DEFEND 段更长（+16%）、单位段清敌效率 −25%，**玩家在 DEFEND 起点站得离基地更近（11.90 vs 12.46）却清不动人**（后 240 拍击杀更少 0.71 vs 0.81），基地掉血翻倍 → 拆家翻输 156 局；LW 因清怪加快而段变短、单位段清敌 +49%，每段掉血暴降 → 拆家被救回 149 局。**⇒ 以后评估 HUNT 段改动对 DEFEND/拆家的影响，首看「非 DEFEND 击杀效率（杀/千拍）→ 进 DEFEND 时活敌波次密度与段长 → 单位段清敌效率（killsPost240/segLen）」，不要用「DEFEND 起点 dBase」单独当回防能力代理——本例已证明起点 dBase 变近仍可因清不动敌而拆家。** 取证脚本：`tmp/shoot-forensic/nnw-flip-outcome.ts`、`nnw-wl-run.ts`（数据 `nnw-wl-trace.json`）、`nnw-dose-analysis.ts`。

#### 4c. 「按 WL/LW 特点做条件开关避开 WL 吃 LW」可行性检验（用户提议）——事前特征全不可分 + 样本内暴涨/样本外归零铁证

- **① 静态关卡与地形集中性检验（`wl-lw-feature-study.ts`，35 关各 60 局共 2100 局）**：全局 `WL/(WL+LW) = 182/356 = 51.1%`。
  - 中路无钢 vs 有钢：WL 占比 **52.0% vs 51.0%（z=0.13）**；有水域 vs 无水域：**49.2% vs 52.2%（z=−0.55）**；水域占比低/高半分：**z=−1.45（不显著）**；钢墙占比高低：**z=−0.18**；砖墙占比高低：**z=−0.02**。地形维度全部零信号。
  - 逐关分布：WL−LW 最负的关卡 Maze（WL4/LW13，净 +9）、Lattice（3/10，净 +7）；最正的 Maze 对面 Citadel（5/1）、Twin Spires（6/1）等。**35 关里仅 2/35 关 `|z|>2`**（纯随机二项期望 = 35×0.0455 ≈ **1.6–1.75 个**），完全符合随机噪声极值分布。
- **② 分叉源策略交叉表（`nnw-divstrat-cross.ts`）**：分叉当拍策略的 WL 占比——`no-north-hold` 54.7%（z=0.70）、`pick-stance` 56.6%（z=0.80）、`hunt-merge-backstab` 55.8%（z=0.62）、`hunt-wait-south` 59.4%（z=0.93）、`sticky` 43.8%（z=−1.66），全部噪声内。没有「专门产 WL」的坏部件可单独拆掉。
- **③ 分叉前基线状态检验（`pre-div-feature-run.ts`，只跑基线，取首处分叉前窗口）**：前 100/200 拍累计击杀 WL=0.00 vs LW=0.00；前 300 拍击杀 0.00 vs 0.01（Welch t=−1.0）；前 300 拍平均玩家 `dBase` **8.20 vs 8.28（t=−0.75）**；前 300 拍平均活敌 **2.20 vs 2.20**。**⇒ WL 与 LW 在分叉发生前是同一分布、事前不可区分**；上一轮 WL 4.58 / LW 3.87 的基线击杀率差是**分叉之后不同轨迹走出来的事后结果**，不能拿来做开关。
- **④ 铁证实验：事后关卡开关在 1 个样本内池 + 2 个独立 seed 样本外池的官方 AOT 实测**（临时恢复同代码跑 `B`/`C` 两池基线与全禁北 2100 全池，跑完已撤；用 `--ids` 重跑 R1 240 局校验基线与禁北臂均与全池行 **0 不一致**，按关合并与真实条件开关严格等价）：
  - 规则（全部由池 A 客观导出，不手挑）：R1 = 池 A 净 LW 前 4 关 `[4,6,10,11]`；R2 = 前 8 关 `[1,4,5,6,10,11,18,23]`；R3 = 池 A 净 WL 前 4 关（反向安慰剂）`[14,16,21,25]`；R4 = 伪随机 4 关 `[16,18,21,31]`。
  | 开关规则 | 池 A（原池样本内，基线 1839） | 池 B（新 seed `77312001`，基线 1864） | 池 C（新 seed `55193847`，基线 1821） | B+C 合并净收益 |
  |---|---|---|---|---|
  | 全关禁北全局臂 | 1831（−8） | 1829（−35，z=−1.85） | 1817（−4） | −39 |
  | **R1（池A净LW前4关）** | **1861（+22，z=+3.32）拆家−20** | **1858（−6，z=−0.90）** | 1825（+4，z=+0.60） | **−2（LW43/WL45）** |
  | R2（池A净LW前8关） | **1865（+26，z=+2.60）** | 1866（+2，z=+0.20） | 1815（−6） | −4 |
  | R3（反向安慰剂） | 1822（−17，z=−2.96） | 1862（−2） | 1829（+8，比 R1 还高！） | +6 |
  | R4（随机4关） | 1831（−8） | 1863（−1） | 1817（−4） | −5 |
  | **各池自己事后 Oracle 前4关** | 1861（+22）[4,6,10,11] | **1879（+15）[16,18,23,33]** | **1843（+22）[2,11,25,34]** | —（每池 Oracle 关都不同） |
- **通用禁令/纪律（防再次踩坑）**：**禁止在同一批池上按翻转局胜负（WL/LW 名单）反推「关卡/状态条件开关」再在该池报收益**——35 选 4 有 52,360 种组合、每关仅 60 局，事后挑 top-4 在任意 seed 池都能挤出 +15~+22（三个池各自的 Oracle 关完全不同：`[4,6,10,11]` vs `[16,18,23,33]` vs `[2,11,25,34]`），样本外合并净收益归零（R1 样本外 B+C = −2，与随机开关 R4 的 −5 无差）。真正的条件开关只允许两类依据：① 由物理/机制推导且**不参考翻转结果**事先写死的状态门，并在**独立 seed 池**上预注册验证；② 有可复现的当拍因果失配证据（本次禁北不存在此类可事前分离的特征）。本次三池基线对照读数亦记录：全禁北全局臂在三个池上 = 1831（−8）/ 1829（−35）/ 1817（−4），**无一为正**，再次确认 `huntNoNorthWrap` 全局机制无稳健增益，维持否决。脚本：`tmp/shoot-forensic/{wl-lw-feature-study,nnw-divstrat-cross,pre-div-feature-run,run-oos-pools,run-stage-switches}.ts`。

## 2026-12-25 hard-s08-base-l3 回放三问题：冰期 HUNT 优先于中低价值 pickup / 冰期左右极限环 bug / 中路直击位守位（未提交，待用户审查）

- **回放**：`reports/replays/hard-s08-base-l3-t45-seed43895720.replay`（Riverbed / stageIndex=7 / seed=43895720 / 满池 game id=7）。`verify-replay --verbose` → `OK`、`hash=ok`、`gameover@2670 kills=7 lives=3 baseAlive=false`，与满池基线 `tmp/shoot-forensic/deliver-hopEvade-2100.jsonl` 的 id=7 逐字段一致。
- **问题 1（tick 1211，freeze 期）**：`freezeAllHuntGoals` 的 `onWay`（`pickOnWayItem`）用「玩家→主目标敌车车身格」的 `freezePath` 步数算绕路，把跨河低价值 `repair@9,3` 判成顺路（extra=0），并以 `priority=1` 压过全部 HUNT（`freezeHuntAllGoals` 把 keep 放 HUNT 前）；`normal` 里的中低价值 PICKUP 也原样进 keep。实际 HUNT 站位 `(12,8)` 距玩家仅 0–1 格、可隔河直击冻住的 #114。
  - **修复（用户口径：freeze 期间 hunt 优先级高于中低价值 pickup；freeze 快结束时才去捡中价值 pickup）**：`pickup-policy.ts` 集中 `LOW_VALUE_PICKUPS`/`MEDIUM_VALUE_PICKUPS` 并新增 `isMediumOrLowValuePickup`（`goal-pickup.ts` 重导出保持单一来源、避免 `freeze-goals ↔ goal-pickup` 循环依赖）；`freeze-goals.ts`：① `pickOnWayItem` 增加 `onlyType`，`freezeAllHuntGoals` 只允许顺路 `freeze`（延长冰窗）插前；② `normal` 的中低价值 PICKUP：最后 3 秒清单内（`FREEZE_LAST3_TYPES`，已实现的冰末必捡）→ `priority=1` 放行，其余有 HUNT 目标时不注入、无敌时兜底保留；`freeze`/`bomb`/`fence`/`emp` 口径不变；③ `isFreezeMandatoryPickup` 撤销 s36「非冰末 10 格内 tank/star 立即必捡」（中价值统一由最后 3 秒 `FREEZE_LAST3_TYPES` 必捡，`FREEZE_NEAR_PICKUP_CELLS` 删除）。旧契约测试 `rule-ai-s36-rules.test.ts`（10 格 tank/star、冰期拾取顺路开火改用最后 3 秒）与 `rule-ai-freeze-plan.test.ts`（顺路 star 不再挂 HUNT 前）按新口径更新。
- **问题 2（tick 1366–1745，freeze 期左右摇摆 ~380 拍）**：程序 bug 定位——`freezePath` 的 brick=5 代价最优路径**步数**在玩家 `from.col` 19↔20（像素 x=320 一线）从 43 跳到 20（(19,8)→(12,0) cost 51/43 步 vs (20,8)→(12,0) cost 52/20 步），`extra = route + rest - direct` 在 0↔24 跳变跨过 `FREEZE_ONWAY_DETOUR_CELLS=2` ⇒ `onWay` 的 `PICKUP(p1)` 每 13 拍进出目标集一次，触发 `GoalFeed.setGoals` 清路径，玩家在 `(320,128)↔(308,128)` 之间 left/right 极限环。修复后中低价值不再参与 `onWay`/主槽竞争（见问题1），且 `normal` 中低价值有 HUNT 时完全不注入（目标签名稳定）。
  - 验证：`tmp/replay-takeover-s08.ts --frame 1365` 接管（录制精确世界状态）300 拍：`H#114` 全程主槽、left 单调走到 `(192,128)` 后驻守对枪，`lrFlips=0`（基线 200 拍 16 次翻转），击杀 5→6；新回归测试同夹具闭环 200 拍 `lrFlips≤4`、HUNT 拍 ≥180、冻住北敌掉血/击杀。
- **问题 3（tick 2059–2066，freeze 刚结束）**：`goal-planner.ts` 在 `pickupValueBonus=0` 时走 `nearestPickup/nearestPickupOnWay` 兜底，**不查 `defending`**：t2060 玩家 x 从 192→190.98 跨 `centerCell` 列 13→12 边界，`nearestPickupOnWay` 的绕路 `9+4−7=6 ≤ pickupDetour(6)` 放行低价值 `repair@9,3`（`priority=0`）；`normalizeGoals` 按 `canonicalRank`（PICKUP 在 HUNT 前）把 p0 PICKUP 排到 defend HUNT 前当主槽执行，玩家放弃中路 #162（lane='ring'、defendThreats 成员）横穿全图去追 repair，基地被 #162 四发拆毁（t2349/2478/2579/2669 弹 x=205，base_destroyed:fast）。
  - **修复（用户口径：player 必须挡在直击位敌车与基地之间，对消或挡枪）**：`mid-lane.ts` 新增位置口径 `directBaseLaneThreat`（已落地敌车朝下 6px 弹带覆盖基地列；弹带内无钢、无非环墙砖；至少一条基地列从炮口到基地完全无砖/钢——即「中路已凿穿、环墙顶至少破一列」；不随敌车转头 down↔up 闪烁；双环墙砖完好/钢墙挡路/非环墙砖未凿穿均不认，保持 g14 契约）与 `directLaneGuardCell`（与 `midLaneGuardCell` 共用基地两列纵带扫描：col=12 覆盖 12/13，优先 `cellCanHit` 对枪，否则车身挡枪）。`goal-planner.ts`：`directBaseLaneThreat` 在场时中低价值拾取直接丢弃，未获 p1 的拾取显式 `priority=-1` 压到 HUNT 后。`stance-selector.ts::tryMidLaneGuard`：`midLaneDirectThreat` 为空时回退 `directBaseLaneThreat`（要求敌车 `dir==='down'`，避免覆盖 g41 pin-wait / §91 侧翼拦截等既有分支），站位走 `directLaneGuardCell`。
  - 验证：`--frame 2060` 接管：`inferGoals` = `DEF H#162:D`（无 repair），`strat=mid-lane-guard gc=(12,8)`，玩家在 `(192,128)` 占住基地列 12 对枪/挡枪，~54 拍击杀 #162（kills 6→7），baseHp 120 / playerHp 135 全程无损；#162 死后才恢复 repair 拾取。新回归测试含直击位几何口径（转头仍认、双环墙砖/钢墙/非环墙砖不认）与闭环 240 拍守位断言。
- **验证读数**：
  - 新增 `tests/nn/rule-ai-s08-base-fixes.test.ts` 9 条（先红后绿：基线 6 红 2 正例绿 1 夹具绿，修复后 9/9 绿）；相关契约子集 191 pass；`bun run check` **3774 pass / 10 skip / 0 fail**；`bun run build` 绿。
  - **回放整局自跑（game id=7）**：基线 `gameover@2670 kills=7 baseAlive=false` → 修复后 `stage_clear@5332 kills=20/20 lives=2 baseAlive=true damage=442 powerUps=9`（`tmp/trace-s08-final.jsonl`）。
  - **满池 2100 官方 AOT**（`--seed0 43895720`，`tmp/rule-hard-s08-fix.jsonl` vs 基线 `tmp/shoot-forensic/deliver-hopEvade-2100.jsonl`）：**1850/2100（+11，WL 30 / LW 41，WW 1809 / LL 220）**；`gameover` 261→250、`max_ticks` 0；击杀 39,596→39,684；承伤 545,630→539,374；`beHit` 1427→1432（+5，噪声内）；道具拾取 12,585→12,329（−256，冰期中低价值不再抢 HUNT 的预期口径代价）；分关 Riverbed −1（W5/L4，含 id=7 由负转胜），Battlement +4、Thicket +3、Frozen Field/Fortress/Brick Maze +2/+2/+3。
- **未提交**：按用户提交纪律改动留在工作区，待用户审查同意后再 commit；`docs/rule-ai-decisions.md` 本轮追加在原有未提交「HUNT/DEFEND 对齐第二批」之后。


## 2026-12-25 hard-s08-base-l2 回放三问题：非基地危亡积极躲火线 / 转弯前炮口障碍校验 / 中路凿穿后优先守中路（未提交，待用户审查）

- **回放与基线**：`reports/replays/hard-s08-base-l2-t35-seed43895739.replay`（Riverbed / stageIndex=7 / seed=43895739 / 满池 game id=672）。`verify-replay --verbose` → `OK`、`hash=ok`、`gameover@2112 kills=5 lives=2 baseAlive=false`。该局在 1839 基线（`tmp/shoot-forensic/deliver-hopEvade-2100.jsonl`）是 `stage_clear@8617 kills=20 lives=1`，在上一轮提交 `e2e3c236`（1850 满池 `tmp/rule-hard-s08-fix.jsonl`）翻成 `gameover@2112` ⇒ **上一轮引入的回归局**。
- **问题 1（tick 649）**：SHOOT 站定 `(64,240)` 朝左，西边错一格 basic `#22` 沿 row14 右行、开火就绪，6px 弹带 y=237..243 覆盖玩家顶 3px。t638 `evadeProposal` 的 `huntEvadeMuzzle` 触发 `down` 仅 1px（`hold=4`/`cd=45`），下一拍 SHOOT 的 `tryDirectFire` 立刻 `forceMove('left')` 覆写 `heldDir`，引擎因 200ms 转向冷却把车钉在 `y=241.05` 火线内 12 拍，t650 转向时 y snap 回 240，t651 中弹 −100hp。
  - **修复（用户口径：非基地危亡期积极躲避敌人火线，横向脱离或对齐对枪）**：`predict/threat.ts::readyMuzzleDir` 新增 `requireBox`，只在玩家当前足迹或换轴 snap 后足迹真正与 6px 弹带命中框重叠时触发（过滤 19..31px 擦边假警报，不再用 32px 预瞄余量）；`survival/evade.ts` 对站定 `GOAL_SHOOT` 增加脱离 latch（`SurvivalState.muzzleEvadeDir/muzzleEvadeUntil`，`MUZZLE_EVADE_LATCH_TICKS=30`）：触发后按住同一脱离方向，直到 `muzzleEscapeStillNeeded` 判定当前+snap 后足迹都不再被同轴敌车弹带覆盖（≈24px snap-safe），之后释放并恢复 45 拍冷却。hop 令牌仍走基线 cd45/hold4 口径（不 latch）。
  - **深层根因复盘（2026-12-25 复审，胜率下降的由来）**：上一版对 `isShoot = GOAL_SHOOT || hop` 无限免 `muzzleEvadeAt` 冷却并按住 32px 净空，把「站定 SHOOT 被 forceMove 覆写 + 转向 snap 回弹带」的机制 bug 修成了全时段连续横移 + cancelFire：SHOOT/hop 每拍横移并取消开火 7–15 拍，满池 `beHit` −11.8%、拆家负翻转 133 局、胜负 1841（−9）。更关键的是 V3 在途 `hop` 本来就是移动/对齐令牌，持续 latch 只会额外取消开火（如 id=1524：t843 因 hop 多躲 8 拍到 y=137.1 输掉基地；收窄为仅站定 SHOOT latch 后该局 `stage_clear@7343`，id=672 也以 `stage_clear@4433 damage=0` 收回）。真正需要 latch 的只有站定 SHOOT 且只在真实命中框/snap-safe 区间内。
- **问题 2（tick 798）**：残血 63 追 `repair@7,11`，玩家在 `(64,175.8)` 朝上按路径转东；路径格点按 row10 判右步可走，但引擎换轴 snap 到 `y=176`（row11）后右前砖 `(6,12)` 同时挡住 2×2 足迹与转向东的炮口弹带（y=189..195），`carvePlan` 用未 snap 的 `cell` 看不到这块砖、返回 false，`drive` 仍提交 `setMove('right')`；`heldDir=right` 锁 13 拍顶墙，power `#43` 在 `(163,160)` 朝左错半格，其弹带 y=173..179 命中玩家致死；且 PICKUP 目标不在 `evadeProposal` 覆盖范围，对在飞弹与就绪枪口均无反应。
  - **修复（用户口径：转弯前算转弯后炮口是否被障碍阻挡；无火力优势避免正面对枪，等其横向经过侧击）**：① `exec/drive.ts` 删除上一版新增的宽触发 `turnMuzzleBlockedByCover`（hp≤100 + HUNT/SHOOT/PICKUP 统一 slideAlongWall，测试 1/2 并不依赖它且满池为负）；改为在 `step==='brick'` 分支按 `dir` 传与 `stepStatus` 同一 `snapPerp` 口径的 `carveCell` 给 `carvePlan`（t798 y=175.8→row11 看到砖 `(6,12)`，不再顶着墙 13 拍且炮口可开火凿砖），并加 `turnWillCommit(world, player, dir)` 门（转向冷却/保持闸不让转向时不得沿旧朝向开火——g19 k=1831 契约，snap 口径让 3 列足迹首步砖首次真正被 carvePlan 看到后暴露）；② `survival/evade.ts` 扩展 `evadeProposal` 到非 DEFEND 的 PICKUP 目标（在飞弹 `evadeDir` + 就绪枪口 `readyMuzzleDir`（同样用 `requireBox` 精确触发）；规则 4/5 与 firingCommit 门仍限 HUNT/SHOOT，普通 NAVIGATE 与 `hopEvade` 开关契约不变）。
- **问题 3（tick 1518）**：中路无钢关，中路砖 `(12,19)/(13,19)` 已被 `#106` 凿穿（环墙顶 `(12,23)/(13,23)` 仍在），`#106 fast` 沿中路 `(192,13)` 朝下压向基地；玩家却被 `priority=0` 的远处 `decoy@(13,4)` 拾取拉到西侧 `(32.7,160)` 顶住 `#225` 空推。既有 `directBaseLaneThreat` 要求至少一条基地列完全裸奔（环墙顶已破），环墙顶砖仍在时不认；`tryMidLanePost` 遇到 DEFEND/PICKUP 标记即退出。
  - **修复（用户口径：中路无钢关尽量据守中路；中路被凿穿后中路敌人是 DEFEND 目标优先处理）**：`goals/mid-lane.ts` 新增 `midLaneBreached`（基地两列 row8..BASE_POS.row-3 无砖/钢 = 走廊已凿穿，环墙顶可仍在）与 `midLaneBreachThreat`（朝下 6px 弹带**整体**落在基地两列内的中路敌车，排除肩部擦边路过车；含回头闪烁期）。`goal-planner.ts` 把 `directBaseLaneThreat || midLaneBreachThreat` 统一为 `midLaneGuardActive`：中低价值拾取丢弃、未提权拾取 `priority=-1` 压到 defend HUNT 后；`exec/stance-selector.ts::tryMidLanePost` 在 `midLaneBreached` 时不被 DEFEND/PICKUP 标记掐断，`tryMidLaneGuard` 回退 `midLaneBreachThreat`（dir='down'）走 `directLaneGuardCell` 挡在敌车与基地之间。
- **验证与 A/B 归因**：
  - 新增 `tests/nn/rule-ai-s08-l2-fixes.test.ts` 3 条（按 F638/F788/F1486 真实地形重建，未改源码前 3/3 红：t649 中弹 −100、t798 被 power 弹击毙、decoy PICKUP 排在 defend HUNT 前；修复后 3/3 绿）；相关生存/防守/走位契约子集 89 pass；`bun run check` **3778 pass / 9 skip / 0 fail**（3787 tests / 423 files）；`bun run build` 绿。
  - **整局 id=672**：基线 `gameover@2112 kills=5 lives=2 baseAlive=false damage=200` → 修复后 `stage_clear@7811 kills=20/20 lives=5 baseAlive=true damage=364 powerUps=5`（`tmp/trace-672-candD.jsonl`），优于 1839 基线（`stage_clear@8617 lives=1 damage=448`）。
  - **满池 2100 官方 AOT**（`--seed0 43895720`，`tmp/rule-hard-s08-l2-fix5.jsonl` vs 1850 基线 `tmp/rule-hard-s08-fix.jsonl`）：**1855/2100（+5，WL 159 / LW 164，WW 1691 / LL 86）**，胜率回到基线之上；`gameover` 250→**245（−5）**、`playerDead` 31→**22（−9）**、`baseDead` 219→223（+4）、`baseAlive` 1881→1877（−4）、`beHit` 96969→97794（+0.85%）、承伤 539,374→**517,654（−4.0%）**、击杀 39,684→**39,854（+170）**、道具 12,329→12,270（−59）。
  - **调优轨迹 / 归因**：上一版 `tmp/rule-hard-s08-l2-fix.jsonl` 1841（WL144/LW135）→ 精确命中框 + 站定+hop latch `tmp/rule-hard-s08-l2-fix3.jsonl` 1849（−1，WL185/LW184）→ 收窄 latch 到仅站定 `GOAL_SHOOT`（hop 保持基线 cd45/hold4）`tmp/rule-hard-s08-l2-fix4.jsonl` 1859（+9，但 g19 契约红：snap carveCell 让转向冷却中旧朝向开火暴露）→ 加 `turnWillCommit` 门后 `tmp/rule-hard-s08-l2-fix5.jsonl` **1855（+5）**（4 局差异属翻转噪声，契约必须保留）。早期单臂（上一版形状）：关 PICKUP 躲火线 1828（−13，保留）；关中路凿穿守位 1839（−2，保留）。保留 `requireBox` 精确触发（snap 命中框）与 `carveCell` snap 对齐修正（id=187 在 t613 起 carve 时机不同即由此修正引起，属同类根因）。
- **未提交**：按用户提交纪律改动留在工作区，待用户审查同意后再 commit。

### 2026-12-25 hard-s20-base-l3-t30 回放：停步起步保持闸锁死路径转弯（t1264）

- **录像**：`reports/replays/hard-s20-base-l3-t30-seed43895732.replay`（stageIndex=19 / stageId=2019 Bastion / seed=43895732 / 满池 id=439）；`verify-replay` = `OK`、`hash=ok`、`gameover@1808 kills=3 lives=3 baseAlive=false`。
- **现象与定位（tick 1264）**：西侧 basic #2 南下触发 `southStrikeThreat`，目标层已正确切为 `t8:id2`（`goalCell={9,24}`，策略 `south-rush-block`），drive 路径首步 `down`、草稿 `draftDir=down`；但玩家停射后在 row9 刚右移 2px（`heldDir=right / heldTicks=2`），`applyHoldGate` 在 `turnDefer=true` 时仍用 `heldTicks < TURN_HOLD_TICKS(13)` 把方向锁回 `right`，冲过拐角 10+px；重规划要 `left` 又被锁 13 拍，于是 `right→left` 来回晃到 t1808 基地被拆。引擎换向冷却 `lastTurnMs=19583`、当时 `frame*TICK_MS≈21067` 早已过 200ms，`deferTurn` 本身已放行 `down`，是保持闸叠了第二道锁。
- **修复**：`src/ai/rule/survival/survival.ts::applyHoldGate` —— `turnDefer=true` 且 `heldTicks ≤ 2`（停步/清空 `heldDir` 后刚起步）时，放行垂直路径转弯（`reversing = OPPOSITE[heldDir]===dir` 排除）；相反方向急回头、已连续行走后的保持闸、以及 `turnDefer=false` 的旧 13 拍契约全部保留。
- **否决臂 / 满池归因（`--seed0 43895720`，基线 `tmp/rule-hard-s08-l2-fix5.jsonl` 1855）**：
  - `turnDefer=true` 全量绕过保持闸 + `controller.ts` draftPreview 同步：**1834（−21，WL214/LW193）**；仅绕过保持闸（不改 preview）：**1842（−13，WL196/LW183）**。
  - 仅放行垂直转弯（不限刚起步）：**1849（−6）**，但 `tests/nn/rule-ai-g93-fixes.test.ts` 红（提前转左后到 col5 向下开枪，测试 sawDownShot）；保留已连续行走保持闸后 g93 绿。
  - 最终「刚起步 ≤2 拍 + 垂直转弯」：**1855/2100（净 0，WL107/LW107；`tmp/rule-hard-s20-fresh.jsonl`）**；id=439 由 `gameover@1808 k3 lives3` → `stage_clear@6357 k20 lives3 baseAlive=true damage=172 powerUps=7`，`tmp/trace-s20-fresh.jsonl` 同读数。
- **回归**：`tests/nn/rule-ai-s20-base-fixes.test.ts` 3 条（改前 HEAD 工作树 2 fail/1 pass 复现，修复后 3/3 绿）；覆盖冷却已过刚起步垂直转弯放行、相反/已连续行走/冷却中仍锁、`turnDefer=false` 旧契约、t1264 Bastion 几何（清砖表 + 残留 `heldDir=right/heldTicks=2`）下目标为 HUNT #2 且立即下底拦截。`bun run check` = 3781 pass / 9 skip / 0 fail；`bun run build` 绿。
- **提交**：改动仅 `src/ai/rule/survival/survival.ts` + `tests/nn/rule-ai-s20-base-fixes.test.ts` + 本文档条目；已提交，未 push。


### 2026-12-25 hard-s28-base-l4-t38 回放两问题修复（未提交）

- **录像**：`reports/replays/hard-s28-base-l4-t38-seed43895779.replay`（stageIndex=27 / stageId=2027 Thicket / seed=43895779 / 满池 id=2092）；`verify-replay` = `OK`、`hash=ok`，改前 `gameover@2287 kills=4 lives=4 baseAlive=false damage=200`（`tmp/trace-s28-before.jsonl`）。
- **问题1（t1787）根因**：默认 `pickupValueBonus=0` 走 `nearestPickup`，DEFEND 期仍选中半径内低价值 `repair@3,23`（p0），而 `canonicalRank(PICKUP) < canonicalRank(HUNT)` 把拾取排到 defend/southStrike HUNT 之前；东侧 `southStrikeThreat` 南下时 player 向西捡 repair，最终基地被拆。
- **问题2（t1832）根因**：目标层 tier 虽规定 `defend > south_lane`，但 `target-priority.ts` 的 `southmost` 等排序后特例可把非 defend 的南下车插到队首，压过真 defend 候选，player 在底行西部左右摇摆。
- **修复**：
  - `goal-planner.ts`：新增零分配 `southStrikeGuardActive`（任意存活敌方 `southStrikeThreat`）；若选中的拾取属于中低价值（`isMediumOrLowValuePickup`，repair/star 等），将 `pickup.priority` 降为 `-1`（排在 HUNT 之后，仍可顺路/清敌后执行）；高价值 freeze/bomb/fence/emp 保持原口径。
  - `target-priority.ts`：`rankTargets` 末尾加护栏——队首为非 defend（且非 base_now）的 `southStrikeThreat` 时，把第一个真 defend 候选（`tier==='defend'` 且 `threatensBase || spawnTimer>0`）提到队首；g165 夹具里非威胁横向路过 defend 不触发（保留其多南下车最南端优先契约）。
- **行为证据**：新 trace `tmp/trace-s28-cand7.jsonl`：t1787 为高价值 fence（`t3:5,23:p1`，允许）后 t1795 切回 `t8:id2:p0:D` 回防；t1832 active `t8:id2:p0:D`、goalCell `{20,24}` 向右推进，不再左右摇摆；终局 `stage_clear@6362 kills=20/20 lives=2 baseAlive=true damage=400 powerUps=3`。
- **调优/对照臂**：cand1/cand2（仅拾取降级）单局 `gameover@5864 k16 lives1`；全量 `tier==='defend'` 提权 cand3/cand4 单局 `stage_clear@6361` 但 g165 测试 1 红（非威胁横向 defend 被提权）；仅 `threatensBase` 门 cand5 `gameover@5864`；最终 `threatensBase || spawnTimer>0` `stage_clear@6362` 且 g165 绿。
- **满池 2100 AOT**（`--seed0 43895720`，`tmp/rule-hard-s28.jsonl` vs 基线 `tmp/rule-hard-s20-fresh.jsonl`）：**1855/2100（净 0，WL 111 / LW 111，WW 1744 / LL 134）**；`gameover` 245→245、kills 39,868→39,936（+68）、`playerDamageTaken` 529,348→529,200（−148）；id=2092 由 `gameover@2287 k4` 转为 `stage_clear@6362 k20`。
- **测试/门禁**：新增 `tests/nn/rule-ai-s28-base-fixes.test.ts` 4 条（HEAD worktree 3 fail / 1 pass 高价值 fence 正例对照；修复后 4/4 绿）；g165 8 条绿；`bun run check` **3785 pass / 9 skip / 0 fail**（3794 tests / 425 files）；`bun run build` 绿；`bun fmt` 过；未 commit/push。

### 2026-12-26 hard-s28-base-l1-t53-seed43895761 回放四问题（未提交）

**来源**：`reports/replays/hard-s28-base-l1-t53-seed43895761.replay`（stage 27 Thicket / hard / seed 43895761 / 满池 id=1462）。`verify-replay` = `OK`、`hash=ok`；基线 HEAD `a7c13bee` 逐局复现 `gameover@3190 kills=7 lives=1 baseAlive=false damage=400`（非 DESYNC）。

**根因与修复**：
- **① t351 暴露炮口下不闪避**：HUNT 被敌炮口弹带盖住时，旧枪口脱离只触发一拍（`hold=4`）并立即进 45 拍冷却，实挪 1~2px 仍留弹带；且 `muzzlePocketEscapeDir` 轴向过滤写反（纵向炮口应横向逃），已到安全口袋后的护栏只认热炮口、不认敌车刚开火冷却重置后仍在飞的弹带。修复：新增 `predict/duel-timing.ts` 纯几何（按实际覆盖数找最短行程 0 覆盖口袋、轴向修正、热炮口/在飞弹护栏）；`survival/evade.ts` 对 HUNT 使用口袋逃逸 latch（`clearHeld=true` 不留保持尾，`muzzleSafeUntil` 护栏叠加 `existingBulletWouldHitStep`，敌车开火冷却重置也拦住回踩）；`proposal.ts` 增 `muzzleSafeUntil`。
- **② t516 追击 southStrikeThreat 转向开空枪**：目标是南下移动车（`southStrikeThreat`），子弹飞到已经走出 6px 弹带、无匀速解，却在 frozen 兜底分支白耗一拍且打断追击。修复：`exec/fire-control.ts` 在 frozen 兜底门内跳过 `GOAL_HUNT + dir===player.dir + 跟踪目标本身 + southStrikeThreat + !frozenSafe + live<0` 这一枪。`dir===player.dir` 必须保留：试过去掉该限制（b39 满池 1871/+16），但会误拦 s34-t87「开阔地 snap 后仍有 frozen 火线 ⇒ 保留预瞄转向」对照测试；恢复后 t516 仍不空枪（trace t515-517 f=false），满池 1867/+12。
- **③ t1710 冰面转向过早错半格**：旧思路 P3A「让位提前开火」反而在 t1709 提前开火命中敌车边缘但未取消来弹、耗掉冷却，t1722 仍中弹（hp 63）。根因是冰面横向滑行（vx≈1.08）后车体弹带与来袭弹带差 0.2px 未对齐；整格对齐位赶到时已来不及。修复：`core/base-intercept.ts` 增像素级判定 `shotBandOverlapPx>=0.2` 与 `pixelAlignPlan`（沿垂直轴滑到最近重叠像素点、到达拍 ≤ blockTick-2、冰面要求朝该方向全速滑行且不把加速估成瞬时；清除 `pixelMoveBlocked` 地形阻挡）；`survival/base-intercept.ts` 按像素落点 `stepToward(...,0.05)` 滑行；到点由 `controller.applyBaseIntercept` 转向开火对消。
- **④ t2938 北面南下威胁下横向摇摆**：基线 t2953-2964 已向右横移闪避，但 t2965 转向冷却结束后规则 4 `duelAlignDir` 强行向左对齐炮口，抢占在飞弹闪避并形成左右横摆，t2980 被击毙。旧宽 P4 用「有对消窗口就冻结横移」使大量本可横移的局变差（满池 1848，−7）。修复（P4C）：`survival/evade.ts` 规则 4 先算 `activeEvade`，有在飞弹可横向切出时让位闪避；`core/bullet-intercept.ts::planDuelShotCancel` 内置 `lateralEscapeFeasible` 过滤（横向切得出就返回 null），只在无闪躲位置时算出等待/到点开火对消计划；`controller.applyDuelShotCancel` 在 HUNT 非 DEFEND 下保持弹带位置并在到点/可开火时转向撞弹，豁免「转向射击须命中」门。

**行为证据（单臂 trace）**：
- P1：`tmp/wt-exp/tmp/new-1462-b1.jsonl` t357-358 左移 2px 到 x=140.8 清掉敌弹带，t367-375 护栏挡住回踩，不再出现基线 t368 的 `player_damage`。
- P2：`tmp/wt-exp/tmp/tr-1462-b2-dir.jsonl`（带 `dir===player.dir` 门）t515-517 沿 right 继续且 f=false，无 `bullet_fired:P`；终局 `stage_clear@5546`。
- P3：`tmp/wt-exp/tmp/new2-1462-b4.jsonl` t1709-1720 沿冰面滑到 x=202.30，t1721 转向 up 开火触发 `bullet_fired:P#1` + `bullet_cancelled:260/254`，hp 保持 163。
- P4C：`tmp/wt-exp/tmp/tr-1462-b32.jsonl`（P4C 单臂）t2953-2977 持续右移，t2980 来弹越过且无 `player_damage`（基线同一时刻被击毙）；旧宽 P4 会把 id=1068/27 冻结或按停致负翻转，P4C 已恢复。
- 定稿组合（P1+P2+P3+P4C）id=1462 轨迹在 t351 后提前分叉（`tmp/main-1462-final2.jsonl`）：终局 `gameover@3667 kills=12 lives=3`（基线 `@3190 kills=7 lives=1`），四机制由单臂 trace 与 11 条回归测试覆盖。

**满池 2100 AOT 与消融**（`--seed0 43895720`，基线 `tmp/rule-hard-s28.jsonl` 1855）：
- P1 单独 1863（+8）；P2 单独 1861（+6）；P3 单独 1855（0）；旧宽 P4 1848（−7）；旧 P4B 叠加后全旧收 1843（−12）；P1+P2+P3 1869（+14）；P4 收紧后全旧 1858（+3）。
- P4C 试验臂（P2 未加 `dir===player.dir`）：1871/2100（+16，`tmp/wt-exp/tmp/rule-s28-b39.jsonl`）；恢复 P2 方向门后 **定稿主仓库：1867/2100（+12，`tmp/rule-hard-s28-l1-final.jsonl`；负翻转 118 / 正翻转 130）**。定稿指标：kills 39,858（基线 39,936）、beHit 1,214（基线 1,424）、承伤 484,982（基线 529,200）、shots 132,756（基线 133,583）。

**否决/回退方案**：
- 旧 P3A「有提交开火解时让位」：让 t1709 提前开枪命中边缘但不取消来弹且耗冷却，满池无收益；已删。
- 旧宽 P4「有对消窗口就冻结横移 + Rule4 让位 fireAimDir」：误伤 id=1068（远距水平弹冻结 6 拍）、id=27（P4B noTurnCdAway 停住）等，满池 1848/1858；已被 P4C 取代（规则 4 让位 activeEvade + 仅无横向切出时对消）。
- P1 旧版同拍防重 `muzzleEvadeSetFrame` 已去掉：HUNT 改为口袋 latch 后同拍重复调用应保持同一脱离方向（不是重新选向）；更新 hunt-gates idx22 契约。

**测试/门禁**：新增 `tests/nn/rule-ai-s28-l1-fixes.test.ts` 11 条（P1 轴向/口袋护栏/在飞弹护栏；P2 必空枪+对照；P3 像素对齐/到点 alignedNow/冰面方向；P4C 可切出返回 null/不可切出给计划/规则4 让位闪避）；`tests/nn/rule-ai-hunt-gates.test.ts` idx22 更新为新 HUNT latch 契约；`tests/nn/rule-ai-g36-fixes.test.ts` / `rule-ai-s34-t87-fixes.test.ts` 原期望均通过；`bun run check` **3817 pass / 16 skip / 0 fail**（431 files）；`bun run build` 绿；未 commit/push。

### 2026-12-26 hard-s34-base-l2-t47 回放两问题（近距对齐弹道 / 南下 power 切出火线）（未提交）

- **录像**：`reports/replays/hard-s34-base-l2-t47-seed43895734.replay`（stage 33 Battlement / hard / seed 43895734 / 满池 id=523）；`verify-replay` = `OK`、`hash=ok`；基线 HEAD `60e17d51` 逐局复现 `gameover@2826 kills=7 lives=2 baseAlive=false`（`tmp/trace-s34-t47-before.jsonl`），伤害事件 t509:72（fast#6）、t716:128（power#81）。
- **问题1（t485）根因与修复**：玩家在 HUNT 目标 fast#6 近距（≤5 格）侧上方、准备转北开火时 x 与敌车错开 16px，敌车朝下弹带（6px）压住玩家右缘；玩家转向后引擎换向冷却挡住横移，与敌车交换伤害。修复：
  - `predict/threat.ts::closeDuelAlignDir`：近距（≤5 格）非 power 敌车、其弹带压住玩家车体时给出垂直轴对齐方向；按转向/沿轴移动的 16px snap 落位复核（snap 后已对齐或已离开弹带 ⇒ 不需对齐，避免误伤「转向本来就会对齐」的局）。
  - `exec/fire-control.ts::tryDirectFire` P1：仅当 `standingAtGoal`、非 hop 在途、非守家期、且 `enemyNextFireTicks ≤ 12`（`predict/duel-timing.ts::enemyNextFireTicks` 读真实 `aiState.fireTimer`，替代旧 `lastFire` 推算）时，延迟转向开火、先 `forceMove(alignDir)` 对齐；`exec/drive.ts` 保留 hop 刚开火时的强制对齐移动。
- **问题2（t642）根因与修复**：中路南下 power 沿火线压近，玩家 HUNT 口袋逃脱只横移 3px 到「0 覆盖但转向 snap 后仍回到火线」的位置，护栏过期后又回火线摇摆对枪。修复：
  - `predict/duel-timing.ts`：新增 power 专用 6px 弹带/覆盖/最短安全口袋（clearance）与 `stepEntersPowerLane`，仅对南下 power（`e.dir === 'down'`）生效；`survival/evade.ts` HUNT 口袋块用 `huntEvadeClearance` 按住 `left` 直到 x≤160 清出火线，`muzzlePowerHold` 护栏在 power 仍在前方时禁止 baseMove 走回火线，守家期 `defendPeriod` 关闭该专用改向；`survival/proposal.ts` + `exec/controller.ts` 增加/重置 `muzzlePowerHold`。
- **单局验证（id=523，`tmp/trace-523-t4.jsonl`）**：`stage_clear@6684 kills=20/20 lives=3 baseAlive=true damage=372 powerUps=4`；基线 t509/t716 两次交换伤害消失（改后最早受击在 t2729）。
- **调优轨迹（满池 2100 AOT `--seed0 43895720`，基线 1867 `tmp/rule-hard-s28-l1-final.jsonl`）**：v1（两修无门）1852 → p2only 1862 → v2（+fireTimer≤24/守家门）1855 → t1（真实 fireTimer≤12+hop 排除）1850 → t2（南下 power 限定+守家门）1857 → t3（+standingAtGoal）1857 → t4（+snap 落位复核）**1861/2100（−6，−0.32%；负翻转 17 / 正翻转 11；`tmp/rule-hard-s34-t47-t4.jsonl`）**；kills 39825（基线 39858）、beHit 1208（基线 1214）、承伤 484,878（基线 484,982）。−6 在机制修复 ≤1% 容差内；剩余负翻转（如 id=1099 t1125 对齐 3 拍后遇阻回退）为单局混沌分叉，未再叠加特判。
- **测试/门禁**：新增 `tests/nn/rule-ai-s34-t47-fixes.test.ts` 7 条（5 条版本在基线 worktree 3 fail / 2 pass 正例对照；修复后 7/7 绿，含「敌车下一发 >12 拍不对齐」「snap 后本来同 x 不对齐」两条对照）；`bun run check` **3831 pass / 9 skip / 0 fail**（432 files）；`bun run build` 绿；`bun fmt` 过。**未 commit / 未 push**。


### 2026-12-26 hard-s34-base-l3-t84 天降神兵守卫潜入底行对齐弹道（未提交）

- **录像**：`reports/replays/hard-s34-base-l3-t84-seed43895743.replay`（stage 33 Battlement / hard / seed 43895743 / 满池 id=838）；`verify-replay` = `OK`、`hash=ok`；基线 HEAD `b5e87e3c` 复现 `gameover@5046 base_destroyed`（kills=17 lives=3 baseAlive=0）。
- **根因（t4893）**：天降神兵守卫 `G#622:basic`（allegiance=ally，Rule AI）在 x=128,y=312.7 沿 col7/8 下落，底行 armor `#519` 沿 row24 右行经过其下方。旧 `bottomRowInterceptCell` 按「威胁-基地之间」选移动中的候选格（stance (9,24)），守卫到 y=351.5 被敌车车身挡住；无射击解后 `sidestepAround` 追着换列右移（x→144/160），随后 `defend-fallback`/粘滞吊在 row22，从未进入底行 row24；power `#602` 的底行致命弹 t5045 拆家。
- **修复（所有 Rule AI 坦克，含玩家与守卫；按用户口径移除 ally 限制）**：
  - `goals/goal-defend.ts::bottomRowInterceptCell`：底行上方（距底行 ≤5 格）被**移动中的**底行横车威胁时，在威胁所在一侧、环墙外候选列中选离自己列最近、且按当前威胁速度在到达前至少提前一个车长清格的安全列（`walkDistField` ETA + 威胁位移预测），否则退回最近可站列；敌车经过时目标列不随其前进跳列。静止敌车保留旧选位（g5/g17 测试不变）。①c 底行保底只在本侧（同 side 口径、环墙外）找可达底行格，避免跨侧被环墙挡火线（修复 player 停在环墙左侧看底行右侧敌车拆家）。
  - `exec/drive.ts` blocker 分支：`lastStrategy==='bottom-row-lane'`、下步 `down` 被跟踪底行敌车挡住且在底行上方时，先横移到目标列（`stepStatus==='free'` 且无车挡/可转向才走），已对齐则 `setMove(null)` 原地等敌车开过，不再 `sidestepAround`；等待期间 `tryDirectFire` 仍会在炮口对准经过车体时向下开火（对枪），车过后直下进入底行同一弹丸行（挡枪/对枪）。无法横向对齐时交回旧 blocker 逻辑，不硬等。
- **调参记录（全坦克放宽后掉 221 胜的根因逐项修）**：无条件全列安全格 → 1642/2100（玩家在基地另一侧/后方选位、在底行边界抖动）；改为威胁侧 + 环墙外候选 + ≤5 格门 → 1844；①c 不限侧导致玩家被环墙挡死 → 1849；①c 限侧 + 无法横移不硬等 → **1859/2100**。
- **单局验证（id=838）**：`gameover@5046 kills=17 baseAlive=0` → `stage_clear@6707 kills=21 lives=3 baseAlive=1`（`tmp/rule-hard-s34-all4.jsonl`）。
- **满池 2100 AOT**（`--seed0 43895720`，基线 1861 `tmp/rule-hard-s34-t47-t4.jsonl`）：**1859/2100（−2，WL 77 / LW 75；`tmp/rule-hard-s34-all4.jsonl`）**；仅 ally 范围时为 1863（+2，`tmp/rule-hard-s34-guard-fix.jsonl`），全坦克口径按用户要求覆盖玩家，净差在 ±0.1% 波动内。
- **测试/门禁**：`tests/nn/rule-ai-s34-guard-bottom-lane.test.ts` 3 条（守卫选位安全列 + 玩家同样生效 + 闭环进底行同弹丸行对枪掉血）；基线 worktree（`b5e87e3c`）2 fail，修复后 3 pass；`bun run check` **3834 pass / 9 skip / 0 fail**（433 files）；`bun run build` 绿；未 commit / 未 push。

## 2026-12-26 hard-s24-base-l2-t51-seed43895740 回放两问题：东向空枪凿砖 / 西行钻环墙受阻（未提交）

- **录像与基线**：`reports/replays/hard-s24-base-l2-t51-seed43895740.replay`（stage 23 Labyrinth / hard / seed 43895740 / 满池 id=723，即当前 HEAD 满池自跑录制）；`verify-replay` = `OK`、`hash=ok`；基线 HEAD `55fdaebb` 逐局复现 `gameover@3073 kills=7 lives=2 baseAlive=false`（`tmp/trace-723-before.jsonl`）；满池基线 1859/2100（`tmp/rule-hard-s34-all4.jsonl`）。
- **问题1（t353–355 东向空枪）根因（同一「后置门抹 moveDir」机制缺陷的两个形态）**：
  1. **形态 A（录像 t353 `drive.ts` 尾凿分支）**：玩家在冰面 `(112,176)` 顶北侧 `(7,10)/(8,10)` 砖等冷却（武器冷却约 812ms≈49 拍），被 power `#8` 弹触发 `evade` 转向 `right`；t353 路径首步回 `left`，但 `drive.ts:1510–1527` 尾凿分支外层只看 `frontIsBrick(dir='left')`，内层对 `committed='right'` 放行条件写了 `shootClassAt(...) === 'carve'`——`shootClassAt` 只要整条 26 格射线上任意远处有砖（此处东向 145px / 9 格外的 `(18,11)` 砖）就返回 `'carve'`，而该方向 `frontIsBrick=false`、`shotAlongHasEnemy=false`、四向 `predictHitTick` 全 `-1`。随后 `refresh` 反步护栏（`controller.ts:386`）把 `moveDir` 置 `null`，使最终开火一致性检查（`controller.ts:506` `this.moveDir !== null` 前置条件）被跳过，`moveDir=null` 让引擎沿 `player.dir='right'` 向东发出 `bullet #31`（飞到 `x≈272` 未中任何敌车）。代码注释契约原文是「旧朝向自己前缘也有砖时才允许顺手凿砖」。
  2. **形态 B（首轮修后同轨迹 t361 暴露的 `carvePlan` 同类漏洞）**：`nav/motion.ts::carvePlan` 三处 `io.firing = true` 从不写 `fireAimDir`（`MotionIO` 原本无此字段），导致凿砖枪在后续被 `applyExistingBulletGate`（在飞弹硬门置 `moveDir=null`）或 survival 改向后，`controller.ts:449` 一致性门因 `fireAimDir===null` 跳过、`controller.ts:506` 命中门又因 `moveDir===null` 跳过，沿 `player.dir` 错向放枪（首轮 t361 向东把 `(18,11)` 砖打掉、耗时 32 拍在飞冷却）。
  - **修复1（`drive.ts` + `nav/motion.ts`）**：① `drive.ts` 尾凿 `committed !== dir` 分支把 `shootClassAt==='carve'` 收紧为 `frontIsBrick(world, player, committed)`（严格按注释「committed 自己前缘也有砖」；保留 `committed===dir` 与 `shotAlongHasEnemy`）；② `MotionIO` 增可选 `fireAimDir?: Direction | null`，`carvePlan` 三处开火点同步写 `io.fireAimDir = dir`，由既有 `controller.ts:449` 门保证只沿凿砖方向出膛、后置改向/停步即取消错向枪。
- **问题2（t1490 fast 在北约两车外，玩家西行装进环墙下被阻碍开火）**：
  - **用户问题「该刻 defend target 是基地西边的 power 吗」的事实回答**：t1490 `activeGoal` 确实是 `t8:id119:p1`（HUNT 基地西侧 `#119 power`，当时在 `(122,368)` 向东贴基地侧），但它不是 planner 注入的版本，而是执行器 `maybeBaseFallback`（`goal-runtime.ts`）在 **t1442** 用 `priority=1`、`defend` 未置位（无 `:D`）插队覆盖的兜底 HUNT，并设 `baseFallbackAt = frame+120` 触发 `GoalFeed` 的 `!ctl.baseFallbackActive` 门 **锁死外部目标注入 120 拍**。planner 自己在 t1452–1530 也把 `#119` 判为 defend 目标（`feed.lastGoals` 输出 `8:119:D:p0`），但在 t1536 已放弃 `#119` 后，`ctl.goals` 仍被兜底锁在 `#119` 直到 t1562。而北侧 fast `#3`（t1490 在 `(240,290)`，`dir=up` 向北远离基地）planner 正确地不列为 defend 目标（t1434 起已从 `planGoals` 移除）。
  - **真正导致「装环墙 + 阻碍开火」的执行链三处机制 bug**：
    1. **`survival/ice-commit.ts` 轴锁已赢仍长锁横向 `force`**：`iceCommitDir='left'` 在 t1457 登记（`HUNT_ICE_COMMIT_TICKS=180`），设计本意是赢过冰面轴锁期（防垂直纠偏把横向未建起的 `vx` 清零翻回 y 轴）；但释放条件只有 `pc-goal.col<=1`（目标列还随 `pick-stance` 在 6→8 间漂移）、到时、0.5px 阻挡。引擎物理（`integrateVelocity`：`ICE_ACCEL_TRACTION=0.35`、`ICE_DECEL_TRACTION=0.05`，y 轴占优时每拍清 `vx=0`）决定了轴锁翻转后只需约 2 拍（`|vx|≥speed*0.35/0.95`）即可扛住一次垂直按向；实际 t1462 起 `vx=-1.10, vy=0` 早已满速横滑，仍被 `gate='force'` 强推 `left` 共 45 拍直到撞基地东侧 `pixelStepBlocked`（无视 `path0` 自 t1464 已变 `up`）。
    2. **`exec/controller.ts::commitSurvival` 提前跑输掉的 `driveGate` 污染共享 `heldDir`/`heldTicks`**：原代码在分支判断前对所有 `driveGate` 调用有副作用的 `applyHoldGateRule`。后果有二：① `gate==='hold'` 分支内再调一次 → `heldTicks` 一拍累加两次；② `ice-commit`（`gate='force'` 且 `preserveIceHeld` 想保留 `heldDir` 不动）期间，`heldDir` 被输掉的草稿改写成 `'up'`、`heldTicks=4` 后冻结 29 拍，`ice-commit` 一结束就劫持 `applyHoldGateRule` 把 `path0='right'` 压成 `moveDir='up'` 顶进环墙砖 `(14,23)`（t1505–1516）。
    3. **`exec/fire-control.ts::tryDirectFire` HUNT 尾段在 `!turnWillCommit` 时仍 `forceMove+firing`**：上方注释承诺「这里先确认转向能提交：不能提交就只请求转向（走 setMove 的 deferTurn），把这一枪留到下一拍」（`27050ce6` 原本有 `huntTurnGate` 块，但该块因「只转向不开火截停丢节拍」A/B 负于 `7dfc5504` 删除时只删代码留下注释）。t1520–1528 武器已就绪（`ready=true`）但刚转向 `right` 换向冷却未过，`forceMove('up')` 使引擎 `applyTurnCooldown` 回退 `dir='right'`、清 `moving=false` 并 `fireBlockedTurn` 拒射 → 连续 9 拍原地不转不射不走。
  - **修复2（三处最小机制修复，均非「停拍只转向」旧否决形态）**：
    - `ice-commit.ts`：当 `baseMove.dir` 与 `d` 垂直且 `vAlong*(1-ICE_DECEL_TRACTION) >= player.speed*ICE_ACCEL_TRACTION`（纯积分物理判据，无新魔数，横向锁赢且扛得住垂直按向）时清 `iceCommitDir` 并直接 `return` 交回 `baseMove`；保留 `HUNT_ICE_COMMIT_TICKS=180` 常量与 `vx=0` 未建速时的原 latch 行为（`rule-ai-hunt-gates` 契约不变）。
    - `commitSurvival`：只在真正采用 `else if (driveGate)` 分支时才计算 `driveGated = applyHoldGateRule(...)`，消除 `hold` 双计 `heldTicks` 与 `ice-commit` 的 `heldDir` 副作用污染。
    - `tryDirectFire`：仅对 `GOAL_HUNT`/`GOAL_ATTACK` 在 `player.dir !== bestDir && !turnWillCommit(...)` 时改为 `ctl.setMove(bestDir)`（走 `deferTurn` 沿当前可提交朝向继续走，**不丢机动节拍**，区别于被否 `huntTurnGate` 的 `forceMove`/强制转向截停）、`firing=false`、`fireAimDir=null` 并 `return true`；`GOAL_SHOOT` 保持原「冷却没好也保持瞄准」语义不变。
- **回放与接管验证**：
  - **闭环自跑（满池同入口 `rule-pool-debug trace --id 723`）**：`gameover@3073 k7 lives2 base0` → **`stage_clear@4011 kills=20/20 lives=4 baseAlive=true damage=100 powerUps=6`**（`tmp/trace-723-fix2.jsonl`）；t345–372 窗口零东向子弹（t350–359 为 `GOAL_SHOOT` 武器冷却持枪预瞄，非 HUNT 乱放）。
  - **同口径 t1440 `RuleAIInput` 接管**（真实 `.replay` 播到 t1440 后接管 200 拍，`rule.endFrame()` 逐拍对齐 `GameLoop.endFrameInputs()`；基线用 `git archive HEAD` 解出的干净 `src` 同脚本跑）：
    - 基线：复现原症状——滑到 `y=384` 西进至 `(224,384)` 顶环墙砖 `(14,23)` 25 拍，f1521–1529 连续 `blockedTurn` 共 **9 拍 `fireBlockedTurn`** 僵住，首枪拖到 **f=1530**，fast `#3` 约 f=1565 才击杀。
    - 修复后：不钻底行环墙口袋，**f=1475**（提前 55 拍）转北开火，约 **f=1487**（提前 ~78 拍）击杀 fast `#3`，全程 **`fireBlockedTurn=0`**，随后走环墙北侧走廊（`y=336` row 21）向基地西侧 power `#119` 推进，终窗 `baseHp=120 lives=3`。
- **满池 2100 AOT**（`--seed0 43895720 --games 2100`，基线 `tmp/rule-hard-s34-all4.jsonl` 1859）：**1878/2100（+19 净胜，WL 148 / LW 167，`tmp/rule-hard-s24-full1.jsonl`）**；`gameover` 242→221、`baseDead`（拆家负局）224→209、`kills` 39859→40085、`playerDamageTaken` 486148→484150、`playerShots` 132396→132289、`powerUps` 11755→11891；分关 S24 **39→47（+8）**、S26 +5、S34 +4。诚实负项：`max_ticks` 0→1（`id=20` S21 19/20 杀超时：末敌 `#488 armor` 在 col24 `x=384` 上下巡逻 3 万余拍，玩家被既有 `mid-lane-post` 钉在中路 `(192,336)`，属守中路策略对远角孤敌缺释放的旧边界，非本次机制引入，留作后续候选）；S20 46→41（−5）、S8/S9/S29 各 −3。
- **测试与门禁**：
  - 新增 `tests/nn/rule-ai-s24-base-fixes.test.ts` **11 条**（未改源码 **8 红 / 3 正例对照绿**，修后 **11/11 绿**）。
  - 旧契约 `tests/nn/rule-ai-g93-fixes.test.ts` 第 3 例更新宽代理：原断言「40 拍内无任何 down 弹 + enemy 不死」实际依赖基线 `heldDir` 卡死后在 `(80,153.9)` 原地僵站 16 拍错窗的被动结果；现按测试标题机械契约钉「零互卡 + 先向上脱离（`minY<154.9`）+ **无 6px 弹带压住钢墙列 col6 的 down 弹** + 钢墙完好」（实测新分支换位到 `x≈64` 后发出的 down 弹带 `x=80.7..86.7` 离钢墙左缘 `x=96` 差 9px、直飞命中敌车、全程零互卡）。
  - 门禁：`bun run check` **3845 pass / 9 skip / 0 fail**、`bun run build` 绿（`bun lint` 0 warn）、`bun fmt --check` 绿；`freeze:check` 用 Git Bash（`C:\Program Files\Git\bin\bash.exe`，因 PATH 上 `bash` 是 WSL 且 WSL 内无 `bun` PATH）跑 **FROZEN-SIGNATURE OK（`e963eb04…` 逐字不变，God AI 零扰动）**。未 commit / 未 push。

## 2026-12-26 hard-s28-base-l3-t35-seed43895771 回放两问题：西侧晃荡失基地 / EMP 反复掉头（未 commit）

- **录像与基线**：`reports/replays/hard-s28-base-l3-t35-seed43895771.replay`（stage 27 Thicket / hard / seed 43895771 / 满池 `id=1812`）；`verify-replay` = `OK`、`hash=ok`；基线 commit `c4ac3c0b`（用户已提交上一轮），基线满池 **1878/2100**（`tmp/rule-hard-s24-full1.jsonl`）；目标局基线 `gameover@2107 kills=2 lives=3 baseAlive=false powerUps=0`（`tmp/trace-1812-before.jsonl`）。
- **问题 2「为什么改过好几次仍反复」——四处历史机制根因（逐条代码实证）**：
  1. **强制竞速写死 `freeze`**：`mandatoryFreezePickup`（`goal-pickup.ts:756` `pu.type !== 'freeze'`）只认 freeze，`emp/bomb/fence` 被排除在「赶路耗时 < 敌车击毁基地耗时必捡」之外。
  2. **「PICKUP 锁存」是死代码**：2026-12-24 加的锁存（`goal-planner.ts` 读 `opts.prev?.find(g => g.type === GOAL_PICKUP)`）要求 `opts.prev` 非空，但自跑与玩家代驾共用的 `GoalFeed.step` **每次传 `prev: undefined`** → 锁存在生产自跑/代驾里从未执行！只剩每 12 拍重算的 `defendPick`/`d<=8` 窄门。
  3. **非精确全坦克 `kill` 低估 + 精确 `kill` 两大物理错 + 窄门负优先级跳变**：
     - `highPriorityPickupBeforeBaseBreak` 用 `enemyBaseKillTicks` 非精确模式（全坦克、墙分支 `approach=0`），远端侧向打墙车即可把 `baseKill` 压到远低于捡道具耗时否决竞速；且 `d<=8 && baseHp<maxHp` 竞速块在迟滞带回落 `defendPick` 的 `p1`，`d<=8` 外（如玩家撤出后 `d` 从 8 涨到 11）又回落 `defendPick` 的 `p1`。
     - 原录像 t2006 实锤：`#2` 在 `(384,368)` 右边缘把朝向从 `right` 原地掉头为 `left`（车 0 位移），因东侧环墙 `(14,23)/(14,24)/(13,23)` 早已破洞，旧 `kill` 从 **260 瞬崩到 48**，触发旧 `d<=8` 块 `kill+margin<pickTicks` 把 EMP 从 `p1` 打成 **`p-1`**（`priority` 唯一给 `-1` 的分支）逼玩家南撤 58 拍退回 `y=335`；随后 `d` 涨出 `<=8` 且 `sdp` 复现又翻回 **`p1`** 再掉头北上。
     - 旧 `enemyBaseKillTicks`（含 `accurate=true`）两处物理错：① `shots = ceil(baseHp / e.damage)` 误用坦克对坦克 `e.damage=100` 当对基地火力（真实对基地火力是 `resolveProfile(e.kind,0).firepower=50` 与引擎 `bulletFirePower` 同源 ⇒ `baseHp=70` 需 **2 发**，旧式算成 1 发只算 ~36 拍飞行、漏掉 ~53 拍换弹，低估真实拆家耗时近一半）；② `approachTicks` 绑死当前 `e.dir` 的 `laneAhead`（背向 `dir='right'` 时按曼哈顿行程收 ~180–200 拍，而原地转向只需 `turnCooldownMs` ≈12 拍即可射基），产生 260↔48 朝向锯齿。
  4. **自跑 `baseFallbackPriority=2` 从未接线**：`1cccd0ae` 加了 `baseFallbackPriority` 参数、注释（`options.ts`/`goal-runtime.ts`「自跑设 2 防同 priority 1 的 PICKUP 按 canonicalRank 抢在急救 HUNT 前」）和测试（`rule-ai-base-fallback-prio.test.ts` 名「自跑口径设 2」），但**生产代码一处都没设过 2**（`PANEL_EXECUTOR_OPTIONS` 未含、缺省 1）。本录像 t2066 基地 `70→20` 触发急救 HUNT（p1）与旧 PICKUP（p1）同 priority，`canonicalRank(PICKUP)<HUNT` ⇒ 旧 PICKUP 仍占槽位 0，同时 `baseFallbackAt` 锁死 `GoalFeed` 120 拍不注入 planner 在 t2082 已改出的 `DEFEND+HUNT` 目标，玩家顶着「急救中」走向 EMP 看基地 `20→0`。
- **问题 1（t1524 西侧晃荡）**：`activeGoal` 虽跟踪东侧 `#2`（`x=240+`），站位选择受「玩家当前 BFS 距离 `wd`/`pd` 主导 + 瞬时 `cellCanHit`（敌车 y 移 3px 跨弹带边沿即翻转）+ `southLanePriorityThreat` 朝向门」驱动在 `bottom-row-priority`（返回西侧脚边格 `(5,20)/(5,21)`）与 `defend-fallback`（`maxWalk` 半径内西侧 `(9,21)`）/`defend-hold` 间反复切换；每次 `goalCell` 切换触发 `heldDir` 反转闸 + `controller.ts` 反步护栏把 `moveDir` 抹 `null` 站 5–7 拍，叠加冰面惯性滑偏，玩家在基地西侧（`x=80→112→144` 全程在基地 `x=192` 左侧）空转 400+ 拍且全程 `fire=false`，东侧 `#2` 在 row23 向西从容射破东侧环墙（t1722/1761/1805）并于 t2065/t2106 拆家。
  - 矩阵消融实测：真正在回放接管上治好问题 1 的是**统一高价值竞速**（玩家在竞速赢时义无反顾去拿 EMP 等价值道具，顺势脱离西侧站位死循环转北向东清敌），而非改 `bottom-row-priority` 退化格（见否决臂 `bottomRowLaneOnly`）。
- **交付的最小机制修复（守卫全部隔离在旧口径，`freeze:check` golden `e963eb04…` 逐字不变）**：
  1. **`pickup-policy.ts` 新增独立 `enemyDefendKillTicks(world, only)`**：① `shots` 用 `resolveProfile(e.kind,0).firepower`（含 `firepower` 差的多发装填间隔）并加破墙弹；② 四向取最小 ETA，当前向直达/朝基地直达只算 `turnTicks`（`turnCooldownMs`）原地转向代价而非背向曼哈顿行程；含 `freezeTimer`。**原 `enemyBaseKillTicks` 逐字不改**（隔离初版直接改共用函数导致 `mandatoryFreezePickup` 变化、`g101` 测试转红的副作用——分函数后 `g101` 恢复绿）。
  2. **`goal-pickup.ts` 新增 `selectDefendHighValueRace`**：覆盖全部 `DEFEND_VALUE_PICKUPS`（freeze/bomb/fence/emp），`kill = enemyDefendKillTicks`（真正守家 `raceTanks = freezeDefendTanks`）；**Acquire** 严格 `route.ticks < kill`（允许拆砖 A* 路程估算 `bestPickupRoute`）且 `route.ticks < lifeTicks`（道具过期前能到）；**Latch** 在 `prevRace.untilFrame` 承诺窗口内（`commitTicks = ceil(ticks*1.15)+15`）沿用原 `cell` 与原 `untilFrame`，道具仍存活且仍赶得及过期 ⇒ 同格同 `priority=1` 重发（`feedSig` 不变 ⇒ `GoalFeed` 不调 `setGoals` ⇒ 路径不清、不掉头）；窗口到期且未捡到才重新竞速评估。
  3. **`goal-planner.ts` / `panel.ts`（`PANEL_GOAL_OPTIONS.defendHighRace: true`）**：`defending` 且开关开启时高价值道具只由 `highRace` 给 `priority=1`（`highRace=null` 竞速未赢时不让旧 `defendPick`/`racePickup` 另起半截高价值行程，杜绝 `p1→p-1` 二次切换）；非 `defending` 保持纯叠加不改基线 `racePickup`。
     - **关键契约纪律（防再犯）**：承诺窗口 **`untilFrame` 绝不写进对外 `goals` 数组的 PICKUP token**！因为 `GoalFeed` 的 `pickShootPrev` 把任何非 SHOOT token 的 `untilFrame>0` 转压成 SHOOT 冷却 token（`GoalTokenLike` 契约「非 SHOOT 上 untilFrame = SHOOT 退出冷却期」）——中途曾因此污染 SHOOT 状态机禁射 200+ 拍（负翻转 `id=1475` t1826 放弃该进的 SHOOT 去追 HUNT 命尽）。现改为 **`untilFrame` 只放 `GoalPlan.racePickup` 元数据**，由 `GoalFeed` 私有字段 `lastRacePickup` 单独回传 `opts.prevRacePickup`（`inferGoals` 出口也剥离 PICKUP `untilFrame`），`goals` 完全无 `untilFrame`，`pickShootPrev` 零扰动。修后 `id=1475` 立即恢复 `stage_clear`。
  4. **自跑玩家 `baseFallbackPriority: 2` 接线**：`buildRuleController`（`export-eval-game.ts`）与 `RuleAIInput` 玩家分支（`playerSelf`：`tank===undefined` 或非函数的 `world.player/world.player2`）显式设 2；守卫分支（`controlledTank` 函数解析器）显式保持 1、`GoalController` 缺省保持 1（`PANEL_EXECUTOR_OPTIONS` 不动，`rule-ai-base-fallback-prio.test.ts` 守卫锚点绿），目标层开关只进 `PANEL_GOAL_OPTIONS` 不进 `PANEL_GUARD_GOAL_OPTIONS`。
- **验证结果**：
  - **目标局闭环自跑（`rule-pool-debug trace --id 1812`）**：基线 `gameover@2107 k2 lives3 base0 PU0` → 终稿 **`stage_clear@5392 kills=20/20 lives=3 baseAlive=true damage=0 powerUps=6`（满杀通关、零受击、满命、基地完好、6 拾取）**（`tmp/trace-1812-final.jsonl`）。
  - **同世界回放 `RuleAIInput` 接管**（`git archive HEAD` 干净基线跑同一脚本，`rule.endFrame()` 对齐 `GameLoop.endFrameInputs`；生产默认 `baseFallbackPriority=2`）：
    - **t0=1450（问题 1 前）接管 1200 拍**：基线 `gameover@2107 baseHp 70→20@2066→0@2107 kills=2 xRange[80,208] westWhileEastTarget=308`；终稿 **`state=playing @2650，baseHp=70（全程未掉血）、lives=3、kills=5、collected=[emp@1677, freeze@1978]、up→down 掉头 0 次、东目标西晃 0 拍`**（`fb=1`/`fb=2` 结果一致）。
    - **t0=1950（t2006 掉头前）接管 900 拍**：基线 `t≈2011 p1→p-1 南掉头至 y=335、t2066 又北掉头，基地 t2066 70→20、t2107 20→0 败北，collected=[]`；终稿 **`state=playing @2850，baseHp=70（全程未掉血）、lives=3、kills=6、collected=[freeze@2137, emp@2406]、up→down 掉头 0 次`**（`fb=1`/`fb=2` 结果一致）。
  - **终稿满池 2100 AOT**（`--seed0 43895720`，读数 `tmp/rule-hard-s28-final.jsonl`）：**1878/2100（净 0，WW1854/LL198/WL24/LW24）**；`gameover` 221→221、`baseDead`（拆家负局）**209→206（−3）**、`max_ticks` 1→1（不变）、`kills` 40085→40152、`powerUps` 11891→11992；S28（本关 stageLocal 27）40→41（+1）。按机制修复/用户硬口径口径（满池未倒退、拆家负局减少）验收通过。
- **否决/中间实验读数记录（防重开）**：
  - `bottomRowLaneOnly`（`tryBottomRowPriority` 跳 `bottomRowInterceptCell` ②退化 `pickInBand`）：单独开 `w1only` 满池 **1879（+1）且 s28 40→39（−1）**（其它 s28 局如 id=1007/1112 早拆家）；矩阵接管证实问题 1 改善不依赖它 ⇒ 已从代码与测试彻底移除（不留休眠开关）。
  - 把承诺 `untilFrame` 直接写在 `goals` 的 PICKUP token 上：触发 `pickShootPrev` 当 SHOOT 冷却禁射 ⇒ 被否（污染契约，已改 `GoalPlan.racePickup` 独立元数据并加防再犯单测）。
  - 全局改 `enemyBaseKillTicks` 共用估算：连带改变旧 `mandatoryFreezePickup` 行为使 `g101` 「敌车更近不赛跑」测试转红 ⇒ 改为独立 `enemyDefendKillTicks` 仅给新竞速用，原函数逐字不动。
  - 各中间臂满池留档：早期全套（`cand`）1880、`scoped` 1880、`w2only`（含旧 `untilFrame` 污染）1881（但 SHOOT 被污染、非干净口径）、`overlay-only` 1877、`overlay-fb2` 1879（`max_ticks` 1→2）、干净元数据+统一出口 `clean-fb1` 1877、最终选定 **`clean-fb2` 1878**。
- **测试与门禁**：
  - 新增 `tests/nn/rule-ai-s28-l3-fixes.test.ts` **8 条**（只 import 基线已有符号走公开行为断言）：在 `git archive HEAD` 干净源码导出上实测 **6 红 / 2 正例与边界对照绿**（非 vacuous），修后 **8/8 绿**。另跑模块边界与 13 个拾取/守家契约文件 **167 pass / 0 fail**。
  - 终稿在干净机器串行验收：`bun run check` **退出码 0（3866 pass / 9 skip / 0 fail，436 files，含用户并行已暂存的 UI replay 测试全过）**、`bun run build` **退出码 0**、`freeze:check`（Git Bash）**`FROZEN-SIGNATURE OK`（`e963eb04…` 逐字不变）**。
  - **未 commit / 未 push / 未 git add**（用户工作区另有并行会话已暂存的 `GameReplay`/`presentation`/`replay-seek` 等 UI 改动，本次完全不触碰、不混入）。

## 2026-12-26 hard-s28-base-l2-t106-seed43895739 回放两问题：基地旁冰面振荡 / 未到底行左转换血被击毙（未 commit）

- **录像与基线**：`reports/replays/hard-s28-base-l2-t106-seed43895739.replay`（stage 27 Thicket / stageId 2027 / hard / seed 43895739 / 满池 `id = 19*35 + 27 = 692`）；`verify-replay` = `OK`、`hash=ok`；基线为用户已提交的 HEAD `aa36d43f`（用户已把上一轮 s28-l3 修复合入），基线满池 **1878/2100**（`tmp/rule-hard-s28-final.jsonl`），目标局基线闭环 `gameover@6337 kills=18 lives=2 baseAlive=false`（`tmp/trace-692-before.jsonl`）。
- **问题 1（t2921–3176 玩家 `x=240` 钉死约 284 拍、`y` 在 330↔352 往复振荡）根因链（按引擎 `SimulationCombat` 逐拍方程实证）**：
  1. **冰面轴锁 `vx` 不累积**：`integrateVelocity` 每拍先以 `ICE_ACCEL_TRACTION=0.35` 加横向速度、以 `ICE_DECEL_TRACTION=0.05` 衰减垂直 `vy`，随后轴锁把较小分量**直接清零**（`|vy| > |vx|` 时 `vx=0`）。故单拍横向增量只有 `0.35*speed≈0.37`，必须连续按住横向约 **21 拍**让 `0.35*speed ≥ 0.95*|vy|` 才能翻轴；翻轴那一拍 `vy` 才归零。
  2. **换轴瞬间 `y` 被 snap 到 16 整倍且撞砖弹回**：轴锁翻成 `x` 的那拍先执行 `y = round(y/16)*16` 再 `attemptMove`。本图 row 23 col 11–14（`x=176..240`）是基地护墙砖、玩家 `x=240` 恰好贴在砖右边界（车体占 cols 15–16）：`y ≤ 336` 时向左走廊（rows 20–21 全冰）一路通畅，而 `y ∈ (344,360]` 会 snap 到 `352`（车体底 `384` 压 row 23 砖），横移立刻撞 `(14,23)` 砖使 `vx=0`、`x` 弹回 `240`。
  3. **执行器每十余拍切回纵向给 `vy` 重新加速**：`TURN_HOLD_TICKS=13` 保持闸远短于 21 拍换轴周期——`left` 持满 13 拍 `vy` 只从 1.0 降到 ~0.51，随后 `heldDir` 释放给纵向 `draftDir` 或 A* 首步；且漂入 `y<336`（cell row 20）时 A* 因 `ALL_DIRS=['up','down','left','right']` 同 `f` 平局先扩 `down` 给 `[down, left…]`（尽管 row 20 本身横移完全通），漂入 `y≥352`（row 22）时 A* 因 row 22 左被环墙挡给 `up`。两者叠加让 `y` 周期性越过 336/352，`vy` 反复被拉回 `±1.04`，形成约 52.8 拍周期的自激极限环（实测 `t2933/2985/3037/3093/3145` 完全周期重复，`baseHp` 120→70）。既有 `huntIceCommit`（`ice-commit.ts`）要求 `ctx.baseFallbackActive===true` 且 180 拍强推横向（无门版历史满池曾拆 g139/g108 被否），本局 `fb=false` 完全不介入。
- **问题 2（t3332–3336 未到底行左转开火被换血击毙）根因链**：
  1. **弹带错位永不抵消**：玩家 `t=3335` 停在 `py=370.56`（车体 `370.56..402.56`），底行敌车 `#290/#565` 在 `ey=384`（车左转贴左墙后于 t3335 掉头向右朝基地推进）。玩家左转开枪 `tryDirectFire` 的 `predictHitTick` 判「能擦中敌车上沿」即从 `by = py+13 = 383.56`（弹带 `383.56..389.56`）出膛并 `forceMove('left')`，随后 `y` snap 到 `368`；而敌方炮口弹带在 `ey+13=397`（`397..403`）。两弹带相差 >7px **永不相撞**；玩家 `hp=63`（`player.hp <= enemy.damage`，挨一发即死），自己一发打 105 伤（敌 250hp 需 3 发、我方冷却约 49 拍）——必然被换血击毙。
  2. **既有三套「对齐/对消」机制全部被门排除**：`applyDuelShotCancel` 有 `inDefendPeriod()` 直接 return，且只处理已在飞敌弹；`closeDuelAlignDir` 也有 `inDefendPeriod()` 拦截 + `maxGapCells=5`（80px，本局双方中心距 144px）+ `standingAtGoal`；`planPlayerBulletIntercept` 跳过 `isBaseBoundBullet`（该弹穿过玩家后直指无环墙砖遮挡的基地 `x=192`）。
  3. **下游 `southLaneShotWait` 压枪耗掉关键冷却**：即使在中途先把车拉回对齐，只要对齐方向为 `down` 且 `player.dir==='down'`、玩家列在底行敌车与基地之间且场上无横向直击基地在飞弹，`southLaneShotWait` 就返回 `0` 强制 `firing=true` 沿 `down` 打一发压枪（原 `bottomLaneAligning` 豁免要求 `enemy.kind==='fast'` 且 `lastFire` 冷却剩 1..12 拍，本局 basic 不满足）。这一发把约 49 拍冷却耗在空地上，等 t3345 真实敌弹 `E(43,397)` 出来时枪在冷却，车空手走向敌弹被打死。
- **交付的最小机制修复（无新增跨调用模块可变状态；实例字段均在 `reset()` 与每拍 `refresh`/`tryDirectFire` 入口清理）**：
  1. **W1 冰面横向走廊换轴（`nav/ice-corridor.ts` 新文件 `iceCorridorStep` + `drive.ts` 锁存接线 + 实例字段 `iceLaneCommitDir/Until/GoalSeq/GoalIdx`）**：
     - `iceCorridorStep(world, player, wantH, goal)`：用与引擎 `applyTurnCooldown` + `integrateVelocity` + 轴锁 + `snap` + `attemptMove`（含 `rectHitsTerrain` 与 `tankHitsTank` 车体阻挡）逐拍同构的短视模拟，评估「先按垂直预对齐 `up/down` 共 s 拍（0≤s≤16）、再连续按横向 `wantH`」能否在模拟视界内真正发生横向位移且 snap 落点横向跑道净空（`needPx` 按到目标列距离夹在 14..48px，跑道每 3px 采样）。先算快路径 `s=0`（纯 `wantH` 直接可换轴则立即返回 `wantH`），否则取到达净空横移总拍数最少者（同分偏好更小 s）返回本拍预对齐方向。一旦进入 `s=0` 纯横向段，后缀性质保证每拍继续选 `s=0` 直到换轴成功（数学上不会中途翻回垂直向）。
     - 启动门（在 `driveImpl` 路径 shift/replan 簿记之后）：仅 `world.isTankOnIce(player)` 且 A* 首步 `path[0]` 本身是 `left/right`、目标列仍在前方 ≥6px，且满足三态「受阻」之一：`|vy| > |vx|`（轴锁压着横向速度）、`heldDir` 为垂直且 `heldTicks < TURN_HOLD_TICKS`（保持闸对抗横向路径）、或 `stepStatus(path0) !== 'free'`（像素偏移撞砖）。同时跳过 `carveCell/CARVE/SHOOT/exactCell/turnFireDir/landingDuelMove`。健康平滑横移完全不接管。
     - 锁存与安全纪律：锁存绑 `goalSeq` + `goalIdx` 且上限 80 拍；到目标列方向余量 ≤8px、离冰、目标/槽位变更、超时或无可行横向方案立即释放交回原 A*/凿砖。**拟提交的 `iceDir` 还必须过冰面物理火线门**：若会踏入敌车当前前进火线（`stepEntersEnemyFireLane`）或预测滑行轨迹会被命中（`stepWouldBeHit`）则不提交、释放锁存并落回原 `safetyMove`/`threatStep` 避火线分支（g174 ②/⑤ 冰面避火线契约不被走廊换轴绕过）。走位经 `forceMove` 写 `baseMove` 后**外部生存仲裁（evade/dodge/base-seal/applyExistingBulletGate/applySnappedGate）照常运行**，并保留与路径段同口径的前向 `opportunisticFire`。
  2. **W2 火力优势对枪预对齐与转向时机（`predict/duel-timing.ts` 新函数 `planLaneDuelAlign` + `fire-control.ts` 门 + `drive.ts` `pendingLaneAlignDir` 簿记后执行）**：
     - 触发门（全为与条件）：`bestDir` 水平左右、`bestDir !== player.dir`、非 SHOOT（`tryDirectFire` 已限 HUNT/ATTACK/SHOOT，本门再排 SHOOT）、无 `carveCell`/`turnFireDir`/`exactCell`、`fireReady` 与 `turnWillCommit(faceDir)`；目标非 power、未出生、非护盾、玩家非护盾非冰面、非 freeze/EMP；`soloDuelAdvantage`（用户「火力优势」口径）为 true；`enemy.dir === OPPOSITE[faceDir]`（敌车已正对玩家这条车道）；当前弹带重叠 `< LANE_DUEL_ALIGN_MIN_OVERLAP (2px)`；**致命换血门 `player.hp <= enemy.damage`**（只有挨一发就死才放弃当前命中解去对齐对消；血量扛得住的常规对射不打断节奏，实测这是从早期宽门单局偏离收敛到满池 +8 的关键门）。
     - 逐拍同构双方弹丸模拟（`simLaneDuelShot`）：复刻引擎拍内顺序（玩家输入/`tryFire` 转向冷却裁决，冷却拒转则计划判不可行 → 敌 AI 预测开火 `efTick` → 玩家地面移动 → `updateBullets` 按槽位创建顺序逐个「移动 → 地形(含 6×6 盒与基地禁中判否) → 坦克命中 → 弹弹对消」），跟踪场上最近的在飞敌弹（≤14 颗）与 `enemyNextFireTicks` 预测的下一发。先评估「现在就开并沿 `bestDir` 行进」：若模拟视界（≥60 拍）内玩家不挨打则**不干预**（自然放过一击必杀/本已安全的好枪）。
     - 对齐方案搜索：枚举 `a ∈ 1..16` 拍 `alignDir`（朝目标弹带中心行的方向）移动 + `d ∈ 0..8` 拍原地等对消，只在「tFire 拍转向可提交、开火位置弹带重叠 ≥2px、全程玩家未中弹、且我方弹实际对消了敌弹或击杀了目标」中选 `tFire=a+d` 最小者。选中后 `tryDirectFire` 把方向写 `pendingLaneAlignDir` 并**返回 false**（不提前截停 `driveImpl`），`driveImpl` 在 L928–990 `enteredNewCell` shift / `replanTimer` / `mustReplan` **照常跑完后**取 `pendingLaneAlignDir` 做 `forceMove`、置 `laneDuelAlignStep=true`、`firing=false` 并返回。一旦对齐重叠达标，`planLaneDuelAlign` 立即返回 null，由原 `tryDirectFire` 当拍转向开火对消（无独立「持火等待」状态机，无死锁）。
     - 保护对消冷却：`controller.ts` `refresh` 在 `laneDuelAlignStep` 为 true 时跳过 `southLaneShotWait` 压枪，避免对齐途中朝脚下空放一发耗掉 ~49 拍冷却。
- **同世界固定拍 `RuleAIInput` 接管（同一脚本在 `git archive HEAD` 干净导出树与修复树上跑，原始回放世界）**：
  - **W1 窗口 `t0=2920` 接管 300 拍（观察窗 2921–3176）**：基线 `x` 全程钉死 **`240.0→240.0`（`xMin=xMax=240`）**、垂直 `up/down` 翻转 **8 次**、`baseHp` **120→20（最低 20，掉 100 血）**；修复后 **`xMin=140.9`（西进 99px 脱离卡死点）、窗口末到达底行 `(140.9, 384)`**、垂直翻转仅 1 次（正常换向）、**`baseHp` 120→120（`baseMin=120` 零掉血）**、`playerHits=0`、`deaths=0`。
  - **W2 窗口 `t0=3250` 接管 300 拍（观察窗 3330–3400）**：基线首枪 `t3336` 从错位弹带 `by=383.6` 左转开（敌弹带 397），`cancels=0`，玩家被该敌弹击中 `playerHits=1` 并于 t3365 被打死 `deaths=1`（命数 3→2，`baseHp=20`）；修复后 t3335–3342 先 `down` 对齐至弹带重叠（中间零空枪），**`t3344` 才左转开火**（`by≈391.9`，与敌方弹带有正重叠），**`t≈3355` 在敌前方中场 `bullet_cancelled` 对消掉直击基地的敌弹**（`cancels=1`），全程 **`playerHits=0`、`deaths=0`（命数 3 不变）、`baseHp` 20→20 不掉血**。
  - **闭环自跑 `rule-pool-debug trace --id 692`（如实记录）**：终稿代码因 `t446` 附近一次合理受阻介入改变了 `t2900` 前的整局轨迹（蝴蝶效应），单局闭环落到 `gameover@3042 kills=9`（`tmp/trace-692-candC.jsonl`）；早期未加火线否决的中间变体同局闭环曾为 `stage_clear` 20/20 杀。按方法论「回放是复现器不是判决器」，本问题的定案证据是**上面同世界固定拍接管双窗口症状完全消除** + **满池 2100 净正**，不以单局闭环混沌翻转做买卖。
- **满池 2100 AOT（`--seed0 43895720 --games 2100`，A/B 同脚本同池；消融均在终稿代码上单独关断另一臂测得，跑完哈希逐字节复原）**：
  - 基线 `1878/2100`（`tmp/rule-hard-s28-final.jsonl`）：`baseDead` 206、`max_ticks` 1、`gameover` 221、`kills` 40152。
  - **W1-only 1886/2100（+8）**（`tmp/rule-hard-s28-t106-w1only-C.jsonl`）；**W2-only 1886/2100（+8，LW12/WL4，`baseDead` 206→202）**（`tmp/rule-hard-s28-t106-w2only.jsonl`）：两臂独立为正。
  - **终稿 W1+W2 1894/2100（+16，LW39/WL23，`tmp/rule-hard-s28-t106-candC.jsonl`）**：**`baseDead` 206→195（−11 拆家负局）**、`gameover` **221→206（−15）**、`max_ticks` **1→1（不变）**、`kills` 40152→40207；消融呈精确可加（+8 与 +8 合成 +16）。分关增量：S23 +6、S0/S5/S15/S16/S31 各 +2 或 +1（S0 +2、S5 +2、S15 +2、S16 +2、S31 +1、S6 +1、S25 +1），本关 S27 41→40（−1），全池净 +16。
- **中间实验 / 否决臂记录（防重犯）**：
  - 仅抑制非顺向进格的 `replanTimer=0`（初版 `icePerpSkid`）：能把闭环 `id=692` 带成 `stage_clear`，但 `t2895–3085` 仍周期振荡约 190 拍，且单独在 `t=429` 抑制了垂直步横漂的正常重规划改变 `pathLen` ⇒ **未采用，已从代码移除**，由完整物理换轴规划取代。
  - 顺手给 `carvePlan` 与尾凿加 `!baseOrRingInLine` 禁拆环墙：导致环墙砖该清未清、A* 路线在 `t450` 就变（`p0` 不同），`id=692` 闭环反在 t3042 早拆家 ⇒ **撤回**，保持 A* 原有拆墙语义不变（W1 用物理走廊绕开而非改凿砖规则）。
  - W1 不设「受阻」门、允许按 `goal.col` 方向横向改道（无锁存或自由 `wantH`）：在 `t=78`/`t=446` 抢正常垂直选位/健康横移路径，虽单局可能因轨迹蝴蝶变胜但扰动过宽 ⇒ 收紧为「`path[0]` 横向 + 三态受阻」窄启动 + 有界锁存。
  - W1 宽锁存跨目标切换（只判 `goalSeq` 不判 `goalIdx`）：在目标槽内切换时锁存与 A* 新路径错位 ⇒ 加绑 `goalIdx` 并在 `reset()` 清理。
  - W2 无 `player.hp <= enemy.damage` 致命换血门（只凭 `soloDuelAdvantage` + `fireNow` 模拟预测受击）：在 `hp=163` 可承受换血的普通对峙（如 `id=692` 基线轨迹 `t4267`）拉偏 `pick-stance` 走位去对齐 ⇒ 加上 `player.hp <= enemy.damage` 后窄化成真正「会被换血击毙」的场景，W2-only 满池 +8。
  - W2 对齐步在 `tryDirectFire` 里 `forceMove` 并 `return true`：导致 `driveImpl` 在 L578 早退、跳过 L928–990 路径 shift 与 `replan` 簿记（`t429` 起 `pathLen` 停更变脏） ⇒ 改为写 `pendingLaneAlignDir` 返回 false，在 `mustReplan` 之后统一提交。另发现 `southLaneShotWait` 会在对齐 `down` 时打一发压枪耗掉冷却（第一版因此仍被击杀）⇒ 用 `laneDuelAlignStep` 标记豁免压枪后解决。
  - W1 块放在 L1042 但**不加** `iceDir` 的 `stepEntersEnemyFireLane`/`stepWouldBeHit` 火线否决：满池虽达 **1899（+21）**，但绕过了 `driveImpl` 后段的 `safetyMove` 避火线门，导致既有硬契约 `rule-ai-g174-fixes.test.ts` ②⑤ 红（`bun run check` 红）⇒ **否决**，补上 `iceDir` 物理火线/轨迹命中否决（候选 C），满池仍净 +16 且 `g174` 全绿。
  - W1 块改放在 `safetyMove` 之后并用 `safetyDiverged` 释放锁存：满池 **1891（+13，LW42/WL29，`baseDead` 198）** 虽也通过 `g174`，但逊于候选 C 的 1894（+16，LW39/WL23，`baseDead` 195），故选候选 C。
- **测试与门禁**：
  - 新增 `tests/nn/rule-ai-s28-t106-fixes.test.ts` **5 条**（只 import 基线已有符号，`Simulation`+`RuleAIInput` 闭环行为断言，无新导出函数 import）：在 `git archive HEAD`（`aa36d43f`）干净导出树上实测 **2 红（W1 `minX=240`、W2 `playerHits=1`）/ 3 正例对照绿（已对齐立即开火、平滑横移不拐头、一枪可击杀不拖延）**；修后 **5/5 绿**。`rule-ai-g174-fixes.test.ts` **5/5 绿**。
  - 终稿串行无并发验收：`bun run check` **exit 0（3871 pass / 9 skip / 0 fail，147135 expect()，437 文件）**、`bun run build` **exit 0**（`bun lint` 0 warning / 0 error、`bun check` 0 type errors、vite build 过）、`freeze:check`（Git Bash `tools/probe-det-baseline.sh --golden`）**`FROZEN-SIGNATURE OK`（`e963eb04…` 逐字不变）**。
  - **未 commit / 未 push / 未 git add**（工作区原本存在的未跟踪 `plan/*shelved*.plan.md` 保持原样不触碰）。

## 2026-12-26 hard-s28-base-l3-t19-seed43895747 追击 southStrikeThreat 两次无谓东转 + 多次停顿拆家：机制根因链修复（未 commit）

- **录像与身份映射**：`reports/replays/hard-s28-base-l3-t19-seed43895747.replay`（stage 27 Thicket / hard / seed `43895747`，满池 `stageLocal=27, id=27*35+27=972`；文件名 `t19` = 19 秒非 tick 19）；`verify-replay` = `OK`、`hash=ok`。纯播放与当时 HEAD（`bd9bcb4d`）`runRuleTraceOne` 闭环逐拍一致（`gameover@1141 kills=3 lives=3 baseAlive=0`）。浏览器长会话 `genId` 计数器偏移 `+2099`（并行提交 `3988e43f` 独立实证）：用户报的 **`#2146`（南下威胁）= 本进程 `#47`**、`#2113`（底行右行连射拆家车）= 本进程 `#14`。会话起点代码 `bd9bcb4d`；收尾时并行会话提交 `3988e43f`（仅回放 `idCounterAtStart` 记录与回放抬升，`peekNextId` 纯只读，闭环零扰动——终稿满池 `tmp/rule-hard-s28-t19-final.jsonl` 与 `bd9bcb4d` 上的 `cand1` **逐字节一致**）。
- **原始逐拍症状区间（`trace` tick，`frame = tick+1`）**：
  - 东转/转向搅动：`t873–884 right`（冰面 `x=144` 零横移）→ `t885–893 down` → `t894–908 right`（用户窗口 901 落在第二次东转里；`t909` 才转 `down` 开枪）；
  - 停顿①（最大）：`t911–987` **连续 77 拍 `move=null`（`st=defend-hold`）**，玩家在冰上缓滑 `y:190→205` 几乎不动，目标 `#47` 从 `(160,291)` 南下逃到底行附近才被击杀（t987）；
  - 停顿②：`t1092–1117` **26 拍 `move=null`（`st=defend-hold`）**，覆盖正在底行 `y=384` 右行的 `#14`，期间基地 `70→20`（f1102）；`t1134–1140` 再进 `defend-hold` 7 拍至基地 `20→0`（f1141）；
  - 全程玩家从未进到底行 `y=384`（最南仅到 `y=344.94`），基地三发被拆：`120→70@f1061`（`#14`）、`70→20@f1102`（`#14`）、`20→0@f1141`（`#14`）。

### 为什么反复改反复犯：四处机制缺陷 + 两处历史契约被违反（逐拍/调用栈铁证）

1. **`southBackstabPlan` 的 `guideCol` 跨率相等开关振荡**（`src/ai/rule/goals/south-lane.ts:703–720`）：
   - 原代码在 `pr === r && safeBehind` 时给 `guideCol = ec`，否则给 `guideCol = best.stageCol`（origin 方案 `stageCol = pc`）。`pr=floor(player.y/16)` 随玩家冰面滑行推进，`r=best.row` 随敌车 `y` 逐拍重算且按 `|r*16-oy|` 最小在相邻整格线间跳动，两者速率不同反复交叉：实测 `pr=10,r=10` → `pr=10,r=11` → `pr=11,r=11` → `pr=11,r=12`，使 `guideCol` 在 `10 ↔ 9` 来回跳（16px 横向往返）。
   - 且 `pr === r` 是整数行号相等：玩家 `y=177.94` 时 `pr=11` 被判「已到 `r=11`」，而引导目标 `y = r*16 = 176` 其实在玩家**北侧 1.94px**。
2. **冰面 `trySouthBackstab` 套用了普通地面恒速模型**（`backstabTryOrigin` `south-lane.ts:454–563` + `stance-selector.ts:998`）：
   - `tv=|endY-oy|/ps`、`th=|endX-ox|/ps` 假设瞬时变速。引擎冰面（`SimulationCombat.integrateVelocity`）每拍先把较小速度分量清零、横向只以 `0.35*speed≈0.385` 起步而残余 `vy` 只按 `0.05` 衰减 ⇒ 从满速纵滑换横轴需连续 **~21–33 拍同向输入**，期间纵向减速滑行。恒速模型给的并道行程与引导行在冰上不可达，把玩家从 col 9 一路拉东到 `x=176`（col 11，**正压自家基地环墙北侧禁射走廊**），后续 77 拍沿 `x=176` 直下时炮口对自家环墙/基地 `baseOrRingInLine` 禁射。
3. **`tryDirectFire` 非开火早退让 `driveImpl` 跳过路径账本，且冰面 `deferTurn` 把南向输入扭成东向 `right`**（`drive.ts` 原 `:577–584` + `:933–984`，`fire-control.ts:1143–1153`）：
   - 用户窗口 **`f900–f909`（tick 899–908）调用栈实证**：`path[0]='down'`、`tryDirectFire` `bestDir='down'`、`setMove('down')` 参数也是 `'down'`，但 `fire-control.ts:1150` 的 `setMove(bestDir)` 内部 `deferTurn('down')` 因 200ms（12 拍）转向冷却返回 `committed = prevMoveDir = 'right'`，`commitSurvival` 里 `applyHoldGateRule` 再调一次 `deferTurn` 并锁 `heldDir='right'` ⇒ 连续 10 拍引擎收到 `'right'` 并在冰上给横向 `vx` 加速，随后还要 ~16 拍才能把 `vx` 衰减完恢复纵向移动。
   - 同时 `drive.ts` 原 `:582–584` 拿到 `tryDirectFire===true` 直接 `return`，**跳过路径 shift/`replanTimer`/`mustReplan`（原 `:933–984`）并跳过 `iceCorridor` 锁存维护/释放**：`t903` `gc` 已变 `(9,12)`，`path` 仍停在旧 `[right]`、`iceLaneCommitDir` 残留 `'right'`。这与本仓库已修过两次的早退脏账本问题同类（`hopFireStall` 注释 `drive.ts:558–565`、W2 `pendingLaneAlignDir` 注释 `fire-control.ts:1089–1090`），但只修了那两处没修 `tryDirectFire` 尾段。
4. **`defend-hold` 把「短期站位锁」做成无限自续，且威胁判据与足迹锚点双双错位**（`stance-selector.ts` `tryDefendHold` / `holdDefendShotCell`）：
   - **自续锁**：`tryDefendHold` 每拍命中都把 `stanceLockUntil = frame + 24`、`stanceTick = 0` 重置 ⇒ trace 里 `lock` 恒为 24 永不倒数，名义「24 拍站位锁」实际 **77 拍自续不停**；返回 `tankCell(player)` 使 `path=[]`、`standingAtGoal` ⇒ 直接早退停在原地。
   - **跳过 tracked 威胁自身 + 漏认 `southStrikeThreat`**：`holdDefendShotCell` 对其他敌车循环跳过 `t.id === enemy.id`，只查 `laneAhead base/ring / cellShootsBase / bottomRowLaneThreat`（不含 `southStrikeThreat`）；而 `tryDefendHold` 仅有的门又只认 `baseHp<=70 && southLanePriorityThreat`。结果：
     - `baseHp=120` 满血时追 `#47`（`southStrikeThreat=true`、玩家在敌北侧后方 `pdRows=13`）不受门控，连停 77 拍；
     - `t1092` 目标 `#14` 自己就 `bottomRowLaneThreat=true, laneAhead='base', cellShootsBase=true, sst=true`（若它是「别的敌车」早就被判不可守位），却因被排除循环而压过了 `tryBottomRowLane`——**直接违反 `tryBottomRowLane` 自身注释（原 `:1353`「必须排在站位粘滞/锁之前：旧守位缓存会把玩家钉在基地上方格，永远下不到底行」）和 `docs/rule-ai.md:1176–1183` 已写明的教训「被挡就停/侧移会钉死；HUNT 停拍=丢节拍」**。`g24b` 当年只把残血 `baseHp<=70` 加门，满血用例「hold 保持」反而把半扇门钉死；但 `g24b` 满血正例玩家在敌车**南侧**（已在敌车与基地之间，`p.y=304 > e.y=288`），与本次玩家在敌北侧后方追击完全不同。
   - **足迹锚点恒差一整格**（`stance-selector.ts:511`）：`centerCell`（`floor((x+16)/16)`）对任意 `x` 恒等于 `tankCell+(1,1)`，`footprintCells` 收左上角格，旧写法 `footprintCells(centerCell(player))` 检查的 2×2 恒为 `{cols c+1,c+2}×{rows r+1,r+2}`，返回的却是 `tankCell(player)`（`{cols c,c+1}×{rows r,r+1}`）——**漏查左列、多查无关右列**，把暴露在敌火线里的站位判成安全。
5. **`bottom-row-lane` 下潜被整格探针提前 16px 判挡，打断冰面换轴极限环**（`drive.ts:1444–1449` 原 `tankBlockingStep`）：
   - `tankBlockingStep` 探 `+CELL`（16px）前方，玩家 `y=336` 时 `y+16+32=384` 恰好压到 `y=384` 底行敌车顶（真实车底 `368` 距敌车顶还差 **16px**，够自由下走 ~14 拍）⇒ 每次到 `y=336` 就被判挡路触发 `setMove(null)`（`drive.ts` 原 `:1455` 等待分支）/ `sidestepAround` 横移（`applyHoldGate` `heldDir` 又扣 13 拍），把冰面上需要 ~21 拍连续 `down` 的换轴打断，`y` 反复 snap 回 `336`，`mv` 在 `left`/`down`/`null` 间循环 60+ 拍看敌车拆家。这是 `t106` 修 `x=240` 横向钉死时没覆盖到的**纵向 `bottom-row-lane` 下潜**同款轴锁问题。

### 交付的最小机制修复（共 4 个 `src/ai/rule` 文件，无跨调用模块可变状态）

1. **`goals/south-lane.ts:703–720`（`guideCol` 去 `pr===r` 开关）**：纵向先行腿只在目标并道行明显高于玩家（`pr - r >= 2`，保留 `g151` `pr=9→r=7` 先北移契约）时取 `stageCol`；side 阶段只在 `pc !== sideCol` 时走 `sideCol`；其余直接给计划已验证并道格 `ec`（`guideCol = ec` 恒定不再横向跳格），`pc === ec` 跟随段 `guideRow` 对 `pr` 单调不减。
2. **`exec/stance-selector.ts:1009–1012`（`trySouthBackstab` 冰面模型门）**：`world.isTankOnIce(player)` 时不采用普通地面恒速背击计划，交回南下回防/常规追击（纯几何函数 `southBackstabPlan` 本身不动）。
3. **`exec/drive.ts`（`runPathLedger` 抽出共用 + 冰面非开火 defer 走纵向）**：
   - 原 `:933–984` 路径账本抽成模块内函数 `runPathLedger`（`drive.ts:361`），主流程原位调用（`:1003`），语义逐字不变；
   - `tryDirectFire` 返回 true 但 `!ctl.firing` 的非开火截停分支（`:637–651`）：先 `runPathLedger` 推进路径/重规划账本、清 `iceLaneCommitDir`，且在 `world.isTankOnIce(player)` 时 `forceMove(ctl.path[0] ?? ctl.draftDir)`——冰面上冷却内引擎 `moving=false` 只滑行残余速度、不泵旧轴 `vx`，冷却一到立即转纵向（`s24` 普通地面 `tryDirectFire` 单元契约不动）。
4. **`exec/stance-selector.ts`（`defend-hold` 足迹与南下车门）**：
   - `holdDefendShotCell`（`:511`）足迹改 `footprintCells(tankCell(player))`，与返回守位格同一 2×2 锚点；
   - `tryDefendHold`（`:1206–1216`）保留原 `baseHp<=70 && southLanePriorityThreat` 门不动，**新增并集**：玩家在 `southStrikeThreat` 敌车北侧（`tankCell(player).row < tankCell(enemy).row`）或目标为底行横车（`bottomRowLaneThreat`）且玩家未到底行（`southRowsToBottom(player) > 0`）时不守位，放行 `bottom-row-*` 封路逻辑。`g24b` 满血正例（玩家在敌南侧）继续走 `defend-hold`，未改旧测试。
5. **`exec/drive.ts:1444–1450` + `core/grid.ts::tankBlockingStep`（可选 `px = CELL`）**：`tankBlockingStep` 增可选第四参 `px`（**缺省 `CELL` 保持全部其它调用方与 `goal-blocker-geometry.test.ts` 契约逐字节不变**）；仅在 `bottom-row-lane` 且 `dir==='down'` 且 `cell.row < GRID-2` 的下潜段传 `px = max(player.speed, |player.vy|)`（本拍真实位移），不被 16px 外的底行车身提前叫停打断换轴。

### 验证读数

- **§5.1 机制类 bug 三门槛**：① 机械/自身契约铁证（`centerCell ≡ tankCell+(1,1)` 恒等式锚点错位、跳过 tracked 威胁自身导致压过 `tryBottomRowLane` 注释契约、24 拍锁每拍自续成无限、早退跳路径账本违反 `hopFireStall`/W2 已立契约、`pr===r` 跨率开关、冰面套用地面恒速行程）；② 逐拍/调用栈确定性证据（上文 tick 区间与 `setMove`/`deferTurn` 栈）；③ 先红测试 `tests/nn/rule-ai-s28-t19-fixes.test.ts` **10 条**（只 import 基线已有符号）：在 `git archive HEAD`（`3988e43f`）干净树上 **7 红（全部机制行为断言）/ 3 正例对照绿**，终稿树 **10/10 绿**。
- **同世界固定帧 `RuleAIInput` 接管（同一脚本在 `git archive bd9bcb4d` 干净树与终稿树跑同一 `.replay`，`rule.endFrame()` 对齐）**：
  - **t0=901（用户窗口起点，600 拍视界至 `frame=1501`）**：基线 `eastTurns(901..1080)=1`（`right` 持续到 909）、停止输入 `move=null` **74 拍（最长连续 74）**、首次到底行 **从未**、t1102 基地 `70→20`、**`gameover@1141`（只撑 240 拍、总击杀 3）**；终稿 `eastTurns(901..1080)=0`（实际零 `right`）、停止输入 **0 拍（最长 0）**、**t=1088 首次到达底行 `y=384`**、基地 f1061 掉到 70 后稳定保持、满 600 拍结束仍 **`playing`（`base=70, lives=3`）**。
  - **长窗 2500 拍接管（同脚本）**：基线 t0∈{895,900,901} 全部 `gameover@1141 base=0 killCount=3`；终稿 **t0=895 满 2500 拍仍 `playing@3395`、基地直到 f2844 才首次掉血（此前 120 满血）、killCount=10、end base=70**；终稿 **t0=900 与 t0=901 撑到 `gameover@3222`（比基线多活 2081 拍 ≈ 34.7 秒）、`killCount=9`、基地 f1061–f3164 一直稳在 70**。t0=880 接管 600 拍窗 `baseMin=120` 零掉血、`killCount` 较接管起点 +6、`firstBottom=1101`、`eastTurns(901..1080)=0`、`maxNullRun=1`。
  - **单局闭环自跑 `id=972`（如实记录，不作判案依据）**：`gameover@1141 k3` → `gameover@1146 k2`（早期轨迹蝴蝶效应，闭环未在本例转胜；按方法论与上一轮 `s28-t106` 既定口径，本修复以同世界固定拍接管症状消除 + §5.1 机制 bug 满池条款定案）。
- **满池 2100 AOT（`--seed0 43895720 --games 2100`，基线 `tmp/rule-hard-s28-t106-candC.jsonl` 1894 已核 2100 行不重复跑）**：
  - 终稿 `tmp/rule-hard-s28-t19-final.jsonl`：**1890/2100**（**净 −4 / −0.19%**，WL 122 / LW 118，WW 1772 / LL 88）——按 §5.1 用户裁定机制类 bug 微降 ≤1%（21 局）照收，−4 远低于深挖线。
  - 配对指标：`!baseAlive`（基地被毁）**196→196（不变）**、`gameover` 206→209（+3）、`max_ticks` 1→1（不变）、**本关 S28（`stageLocal 27`）40→41（+1）**；玩家受击次数 `beHit` 1251→1239（−12）、承伤 `playerDamageTaken` 488,944→483,832（−5,112）、击杀 40,207→40,097（−110）、道具拾取 12,009→12,031（+22）。

### 已否决 / 中间臂记录（防重开；临时环境开关已全部移除，源码零残留）

- **去掉 `tryDefendHold` 新门（`OFF_DEFHOLD`）**：满池翻转子集上看似 +30、闭环 `id=972` 能 `stage_clear@5421 k20`，但接管 `t0=900/901` 立刻回到 74–75 拍 `defend-hold` 空路径停顿并 `gameover@1141` ⇒ **否决，该门必须保留**。
- **把新门按敌车距底行行数收窄（`southRowsToBottom(enemy) <= N`）**：`N=5` 接管用 `t913` 起步 `rowB=6` 漏门、随后连停 56–75 拍 ⇒ 接管复败；`N=6`（Combo A）接管虽全过，但满池实测 **1885（−9）** 比宽门 `cand1`（1890）差（非翻转集扰动更大）⇒ 否决阈值收窄。教训再次验证：**240 翻转子集净胜不能外推满池 2100**（`N=6` 子集 −3 满池 −9；`brp=0` 子集 +8 满池反而 −5 vs cand1），终稿放行只认满池。
- **`defend-hold` 有界守位上限（CAP∈{24,36,40} 拍 + 释放窗口）**：`tryDefendHold` 放行后 `trySticky` 接住未清的 `stanceCell` 继续 `mv=null`（如 `t937–953` 连续 17 拍 `NULL|sticky`），且中间 1 拍换策略就把 `lastStrategy!=='defend-hold'` 计数器清零 ⇒ 三档接管 `maxNullRun` 仍 51–75 拍、效果几乎不随 CAP 变 ⇒ 撤掉不留残码。
- **只禁轴锁态（`|vy|>|vx|`）冰面背击（`NARROW_ICEBB`）**：24 组合网格中无法像全冰禁那样通过 t0=880 等接管窗（`DH_ROWS=6` 下 `t0=880` 需宽 `iceBB` 才能 600 拍基地满血/早进底行）⇒ 保留 `isTankOnIce(player)` 门，并用 `trySouthBackstab` 单点测试钉住。
- **去掉 `bottomLaneDescent` 1 拍探针（`brp=0`）**：接管结果与 `cand1` 逐拍一致，但满池实测 **1885（−9）**，比保留它的 1890（−4）多丢 5 胜且 `gameover` 更多（215 vs 209）⇒ 保留 `brp`（真实数据否决了「少改一处更好」的先验假设）。
- **24 组合全网格结论**：`DH_WIDE × ICEBB{off, narrow, blanket} × BRPROBE × ICE_DEFER` 共 24 种组合中，只有 `DH=on + ICEBB=blanket + ICE_DEFER=on` 的两档（`BRPROBE` 开/关）能同时满足四个接管窗（t0=880/895/900/901）`eastTurns(901..1080)=0、maxNullRun≤5、进底行、baseMin≥70 且 600 拍存活`；满池取其中更高的 1890 档。

### 门禁与交付状态

- `bun run check` **exit 0（3886 pass / 9 skip / 0 fail，439 文件）**；`bun run build` **exit 0**（`bun lint --max-warnings=0` 0 warning/1738 文件、`bun check` 0 type errors/1075 文件、vite build 过）；`bun fmt --no-script` 过；`bun run freeze:check` **`FROZEN-SIGNATURE OK`（`e963eb044b72…` 逐字不变，God AI 零扰动）**。
- 未 commit / 未 push / 未 `git add`；未改 `DECISIONS.md`（按 AGENTS §6.3 Rule AI 例外）。`tmp/` 主要诊断脚本：`tmp/deep-trace-43895747.ts`（内部方法栈埋点）、`tmp/stack-right-901.ts`（f899–914 逐拍写入栈）、`tmp/takeover-t19-diag.ts`（接管区间与掉血归因）、`tmp/t19-takeover-metrics.ts`（可移植前后对比指标脚本）、`tmp/run-t19-grid.ts`（24 组合接管网格）。

---

## 2026-12-26 hard-s28-base-l3-t16（tick 897 盲射封锁 + tick 914 西转放任底行敌车拆家）根因与最小机制修复

> 录像 `reports/replays/hard-s28-base-l3-t16-seed43895748.replay`（stage 27 Thicket / seed 43895748 / `idCounterAtStart=2` / `verify-replay` OK `hash=ok`；对应满池 `id=1007`，stageLocal 27）。回放内底行敌车 `#7`（basic，40 HP，弹伤/血量口径下玩家单发 `damage=105` 可一炮击杀）在底行 `y=384` 向右（朝基地侧）移动并水平向右发射 `y=397` 弹丸（基地 `BASE_POS={col:12,row:24}`）。本条只涉及 Rule AI，不进 `DECISIONS.md`。

### 现象与真实机制根因（逐拍 + 调用栈证据；修正「躲北边远车 #594 炮口火线」的初始猜测）

- **问题1（tick 895/897 盲射空耗冷却）**：`#7` 在 t887（`lastFire≈14800ms`）刚发射第一发横弹 `B125`（`y=397, dir=right`），下一发冷却（`nextFireInterval≈850ms≈51拍`）还剩 ~43 拍；玩家在 `x≈96`（南向弹带 `x≈109..115`）向下射出的 `P#127`（t895）下落至 `y=397` 需 ~9 拍，而 `B125` 以 ~4.1px/拍在第 895 拍已到达 `x=111`、随即越过玩家弹带直飞基地——`southLaneShotWait` 在 `bullets.length===0` 或无对消解时返回 `0` 强制 `firing=true` 盲射封锁（g17 旧「持续压制」口径），白白消耗满膛冷却，使后续 `#7` 驶入下方时玩家无弹可打。且 `B125` 于 **t914** 就命中基地（基地 70→20），玩家距底行落点尚有 ~50 拍行程，物理上不可能靠下底行身体拦住这一发。
- **问题2（tick 904–960 玩家持续向西逃、背对 `#7`，基地 t966 被第二炮拆掉）**：逐拍埋点证明 **t904 的西转不是 `evade` 远炮口规避**（该段 `survivalProposals` 全为 `triggered=false`，`props=[]`），真实链条是两段叠加：
  1. **源头选格（`goals/goal-defend.ts:83–132` `bottomRowInterceptCell` 的「敌车先过去再落位」分支）**：对移动底行横车用 `eta = wd*CELL/player.speed`（本例正南列 `wd=4` 算得 `eta=64` 拍）与 `eta-margin`（48 拍）两点做 `blockedAt` 矩形重叠排除。结果玩家正南迎击列 `col=6`（第 48 拍敌车在 x≈105、第 64 拍 x≈121 擦边 0.8px）与东侧所有下游封路列 `col 7/8/9` 全部被 `blockedAt` 判「占据」，候选只剩西侧敌后尾随列 `col=5`；玩家往西挪一步后 `pcol` 变小，`chosen` 又从 5 退到 4、再退到 3（**向西追尾的正反馈**），把 `stanceCell` 一路往西拖。
  2. **执行放大器（`exec/drive.ts:1083–1153` `iceCorridor` + `:1245` `safetyMove`）**：A* 去西侧 `stanceCell` 首步为 `left`（`lddd`），冰面轴锁 `|vy|>|vx|` 触发横向走廊锁存（`iceLaneCommitUntil = frame + 80`），t904–t924 每拍 `forceMove('left')`（栈：`drive.ts:1137`）提前 return，把车头拧向西、在冰面往西推进到 x≈57；随后 `safetyMove`（`pickSafeEntryDir`）续给 `left`，玩家炮口朝西背对 `#7`，f945 冷却转好也打不到已东移到 x=105+ 的 `#7`。`#7` 于 f955 射出第二发 `B136`，f966 打爆基地（残血 20）。

### 交付的最小机制修复（5 个 `src/ai/rule` 文件，diff 极小、无跨模块可变状态）

1. **`goals/south-lane.ts:1047`（`southLaneShotWait`，问题1 口径修订）**：只在场上有真实来袭弹能算对消窗口时返回 `0`（到拍开火）或 `>0`（等 N 拍）；无来袭弹（`bullets.length===0`）或算不出可对消窗口（`!haveBullet` / `bestWait===Infinity`）一律返回 `-1` 交回正常开火逻辑，不再强置盲射压制。旧「持续压制」口径经用户 2026-12-26 明确覆盖（同步更新 `exec/controller.ts` 调用点注释与 `tests/nn/rule-ai-g17-fixes.test.ts` 问题1b 断言）。
2. **`goals/goal-defend.ts:112–119`（`holdColumn`，问题2 选格源头修复）**：在移动底行横车「等车先过」选格循环里，仅当**威胁可被玩家一炮击杀（`player.damage >= threat.hp`）且玩家列 `pcol∈[lo,hi]`** 时，排除逆敌车行进方向退到玩家后方的尾随列（`evx>0` 时不取 `col<pcol`，`evx<0` 对称不取 `col>pcol`）。`near` 不查 `blockedAt`，前方安全格全被占据时自然落回正南同列 `col=pcol`（本例 `(6,24)`），A* 首步直接为 `down`、不再触发横向换轴。厚血非一炮可杀目标（如 s34-t84 350 HP armor）保持旧尾随列选位与契约完全不变。
3. **`survival/evade.ts:52–92, 254–257`（用户方案② 精确落地：DEFEND 非致命守位不闪）**：在 `evadeDir` 给出闪避方向 `d` 后，仅当四条件同时满足才 `return` 放弃本次闪避：① `ctx.defendPeriod`；② `d!==null`（本次确为在飞弹闪避）；③ `canOneShotDirectThreatOnFacing`：当前站位沿**当前朝向 `player.dir`**（不转身）对某直击基地敌车（`laneAhead==='base'` 或 `cellShootsBase`）有 `predictHitTick>=0` 射击解且 `player.damage>=t.hp`（一炮可击杀）；④ 未来 48 拍内会撞上当前站位的敌弹**单发最大伤害** `>0` 且 `<player.hp`（非一击毙命；单发口径，不把多弹累计当一击毙命）。直击威胁一清除条件立即失效、恢复正常闪避。只 import `core/*`，模块边界合规，未给 `SurvivalContext` 加跨层字段。
4. **`exec/drive.ts:647–649`（防空崩溃修复）**：`runPathLedger` 重规划后 `path` 合法为空时 `iceWant = ctl.path[0] ?? ctl.draftDir` 可能为 `undefined`，旧 `if (iceWant !== null)` 对 `undefined` 为真会把 `committedMoveDir` 写成 `undefined` 并在 `moveBlocksBaseShot` 触发 `v.dx` TypeError（满池实测崩溃复现）；改为 `if (iceWant != null)` 同时挡 `null`/`undefined`（`iceWant` 顺序保持 HEAD 的 `path[0] ?? draftDir`，避免引入额外行为差）。

### 验证读数

- **先红后绿（§7 硬门）**：`tests/nn/rule-ai-s28-t16-fixes.test.ts` **10 条**（纯手工固定 seed 布景、零 `Math.random()`、不依赖本地未跟踪录像）+ `rule-ai-g17-fixes.test.ts` 更新 1 条。在 `git archive HEAD`（`1def3cf9`）干净树（拷入测试文件）跑：**6 红 10 正例对照绿**（红的 6 条恰为问题1 两条 + g17 一条 + ②a 选格两条 + ②b 守位一条；10 个正例对照全绿——含 350 HP 厚血仍走尾随列、对称向左、**一击毙命 hp=90 照闪**、非 DEFEND 照闪、敌 hp=250 一炮打不死照闪、有可对消弹仍等到对消拍，证明测试非 vacuous）。工作树 **16/16 全绿**。
- **同世界固定帧接管（每起点独立 bun 子进程跑，规避进程级 `genId()` 计数器污染——重要坑：同一进程第二次 `restoreWorld` 后新生成敌车 id 不再从 2 起，找 `id===7` 会假死）**：
  - 接管起点 `t0 ∈ {875,880,885,890,895,897,900}`、1200 拍视界：**7/7 全部 `end=playing` 且基地 `baseEnd=20, baseMin=20`（零额外掉血）**；875–895 起点 `#7` 于 **f918** 被秒杀（P1 保留的冷却在 f916 经 `tryDirectFire` 打出，栈 `fire-control.ts:1155`），897/900 起点（历史 f895 空炮已打出）`#7` 于 **f947** 被秒杀（方案②在 f942–f946 按住非致命左闪 `B131`，玩家停 `(96,351.2)` 朝南待冷却转好开火；`#7` 死后 f948 起 `evade` 恢复，玩家成功闪开 `B131` 未再中弹）。对比基线/P1-only 在 t0=897 接管均为 f904 西逃 54 拍、`#7` 不死、`gameover@967 base=0`。
- **闭环目标局 `id=1007`（满池内同源）**：提交基线 `gameover@967 k=2 baseAlive=0` → 终稿 **`stage_clear@4508 k=20 baseAlive=1`**（比 P1-only 的 `stage_clear@6195` 还提前 1687 拍通关）。
- **满池 2100 AOT（`--seed0 43895720 --games 2100`，AOT 本地池）**：
  - 提交基线（`tmp/rule-hard-s28-t19-final.jsonl`）**1890/2100** → 终稿（`tmp/rule-hard-s28-t16-fix.jsonl`）**1908/2100（净 +18 / +0.86%）**；相对仅问题1 单臂 `tmp/rule-hard-s28-t16-p1only.jsonl`（1905）亦 **净 +3**（WL 17 / LW 20），未吃掉问题1 收益。
  - 配对指标（vs 提交基线）：`gameover` **209→191（−18）**、玩家受击 `playerHits/beHit` **1239→1188（−51）**、击杀 40,097→40,381（+284）；翻转 WL 83 / LW 101。问题1 单臂本身为 1890→1905（净 +15、`gameover` 209→194）。

### 已否决 / 实测无效的字面执行臂（临时开关 `T16_ABLATION` 等全部移除，源码零残留）

- **把问题2 三条用户字面猜想各自写成独立规则叠加初版**：满池一度崩到 **1787/2100**（`gameover` 194→313，205 局 W→L），头号原因是 `bottom-row-lane` 强覆盖 `dir='down'`（`dirForce`）与 A* 绕行 `up` 在冰面 `id=1485` 造成 `y=368↔382`、周期恰为 13 拍（= `TURN_HOLD_TICKS`）的上下极限环空转 220+ 拍零开火拆家。5 因子（`farMuzzle, nonLethalHold, eastDodge, iceSkip, dirForce`）32 组合全交叉隔离证实：
  - `dirForce` 是唯一让旧 t0=897 接管不死的开关，但所有含 `dirForce` 组合 8 个闭环探针局仅赢 0–1/8，**毒源确认，否决**。
  - `iceSkip`（底行下潜跳过 `iceCorridor`）不解决西移源头（t0=897 仍 `gameover@967`），且与 `farMuzzle` 同开时探针闭环 7/8（1520 翻负），**否决**。
  - `farMuzzle`（DEFEND 提前躲枪口只限弹 ETA ≤24 拍）：在旧轨迹上对 t0=897 西移 `L`（54 拍）**毫无影响**（证明西移本非远炮口规避引起），反使探针闭环从 8/8 掉 7/8，**否决**。
  - 旧版 `nonLethalHold` / `eastDodge`（宽判据四向可击中即算守位 + 强制换向）：在 32 组合中对结果**完全无影响**（被 `iceCorridor` 压在 x=57 的位置本就不满足守位条件，且旧 `eastDodge` 有穿弹风险）；终稿用精确「一炮可杀 + 当前朝向有解 + 单发非致命」方案②在正确的 `holdColumn` 位置上触发，实现真实收益。

### 门禁与交付状态

- `bun run check` **exit 0（3901 pass / 9 skip / 0 fail，441 文件；含 lint/fmt/decisions/agents budget）**；`bun run build` **exit 0**（lint 0 warning、typecheck、vite build 全过）；`bun run freeze:check` **`FROZEN-SIGNATURE OK`（`e963eb04…` 不变）**；`verify-replay` OK。相关旧测试（s34-guard-bottom-lane、s34-t58、g19、auto-goal、mechanism、g106、s19、module-boundaries 等 131 条）全绿。
- 未 commit / 未 push / 未 `git add`；未改 `DECISIONS.md`。

---

## 2026-12-27 hard-s28-base-l3-t19-seed43895720（t589 起放任 `#13` 南下发呆 + 路上多次转弯 + 未封底行被拆家）根因与最小修复

> 录像 `reports/replays/hard-s28-base-l3-t19-seed43895720.replay`（stage 27 Thicket / seed 43895720 / `verify-replay` OK `hash=ok` `gameover@1117 k=2 lives=3 baseAlive=false`）。与满池 `id=27`（stageLocal 27、seed 43895720）**逐字节同一局**：在提交基线 `544a3ef0`（满池 1908）中记录正是 `gameover@1117 k2 lives3 baseAlive0`；它是任务2（1908）相对任务1（1890，该局曾 `stage_clear@6539`）的负翻转局之一。本条按 `docs/rule-ai-debugging-methodology.md` 与 `§6.6` 查机制，不回退任务2 的正收益修复；不 commit、不进 `DECISIONS.md`。

### 拆家者与完整事件链（`damageBase` 运行时钩子 + `runRuleTraceOne`/`GoalController` 原型栈埋点实证）

- **拆家者就是 `#13`（basic 250 HP）**：在左上角出生后在顶行游荡，t≈480 起沿 `x=32`（左上角 `col=2`）一路正南直行：f589 `(32,128)`、f698 `(32,236)`、**f850 下到底行 `y=384` 并转 `right`（朝基地方向东进）**，随后底行横向开炮命中基地（f973 120→70、f1020 70→20、f1117 拆爆基地）。
- **① 玩家原地不动约 210 拍（f490–f700），远长于用户看到的 589–698，分三段独立原因**：
  1. **f458–f555（有 defend 目标期）**：`defIds=[7]`（`#7` 是 defend 目标，但 `#7` 一路向东远离基地到 `(16,10)`），玩家被 `defend-hold` 钉在守格 `(6,10)` 不动。
  2. **f556–f677（无 defend 目标 `defIds=[]` 的 SHOOT 段，共 118 拍）**：目标变成玩家脚下格的位置型 `GOAL_SHOOT`（`cell=256`），玩家面朝北 `up` 原地扫射。**为什么 `southStrikeThreat` 拦不住 SHOOT**：`goal-planner.ts` 的禁 SHOOT 门 `southDirectThreat` 在满血基地（`baseHp=120`）下依赖 `southUrgentStrikeTarget` → `southReturnUrgent`（要求敌距底行 ≤4 行或 `pd >= 2*ed`），而本段玩家与 `#13` 同在中段并肩南下（玩家 `pd≈14`、`#13` `ed≈14`）不满足 `pd>=2*ed`；同时 `normalizeGoals`（`goal-normalize.ts:27–37`）`hasShoot` 时无条件删除所有 `GOAL_HUNT`（「SHOOT 赢删 HUNT」），即便 HUNT 候选有 `#13` 也被删光。
  3. **f678–f710（已切 `HUNT #13` 却仍停 33 拍）**：`crossWait`（`fire-control.ts`）无站定门，按玩家残留的朝北朝向 `up` 计算北边横穿敌车，`best.dir===player.dir` 时 `setDraftMoveDir(null)` 原地站住等北边车进线（直等到 f710 开出一枪、f711 才往南走）。**注：该 `crossWait` 赶路站定门在后续满池消融中为负（见否决节），未纳入终稿。**
- **② 路上多次转弯与磨蹭（t711–t985，275 拍才从 `y=158` 挪到 `y=384`）**：
  - 前段 `sticky`/`pick-stance` 与 `sc` 切换（`stanceCell` 在 `t589–1117` 间跳变 **21 次**，策略切换 **11 次**：`defend-hold→sticky→pick-stance→south-rush-block→defend-fallback→bottom-row-lane`）。
  - f751 切入 `south-rush-block` 把落点定到东侧底行 `(9,24)`（`#13` 与基地之间的大方向，但距当时玩家甚远且路经冰带），`stanceLock` 锁住长达 **97 拍**。
  - **侧向开火强转 + 引擎 200ms 转向冷却横推**：f848 `tryDirectFire` 侧向开火 `forceMove('left')` 使玩家换向进入 12 拍冷却，随后 f849–859 `deferTurn('down')` 因冷却未过返回 `prevMoveDir='left'`，玩家继续往西被推 11 拍（不是 `heldDir` 本身扣 24 拍，而是引擎 `turnCooldownMs` 内 `deferTurn` 只能沿旧方向走）。f747–764 还有 `evade` 给 `up` 北退与 `dir=null` 按停。
  - **冰面 `iceCorridor` 锁存违反自身契约强横推/回拉**：玩家途经冰面时 `iceCorridor` 锁存 `iceLaneCommitDir='right'`（期限 `frame+80`），锁存条件只看 `goalSeq/goalIdx` 与超时、**不看 `ctl.path[0]` 是否已变回纵向**——f873–893 在 A* 路径首步已为 `down`（`path=ddrr`）的情况下仍每拍 `forceMove('right')`（栈 `drive.ts:1128`）强推玩家往东 21 拍；f995 在底行 `y=384` 还用 `iceCorridorStep` 预对齐步 `forceMove('up')` 把车往离底行方向拉。
- **③ 到底行却落在敌车屁股后且不杀 40 HP 残血 `#13`**：玩家磨蹭到底行 `y=384` 时 `#13` 已东移到 `x≈160`；`bottom-row-lane` 在 f894 把 `stanceCell` 设为玩家当时正南 `(6,24)`（落在 `#13` 西侧后方），落底行后 `bottomRowInterceptCell` 通用 ① 分支（`goal-defend.ts:139–152`）随敌车折返与玩家位移每 10–30 拍在 col 6/7/9/10 重选最优列（零承诺），叠加上面的冰面走廊与冷却横推，玩家在底行 `x≈80–110` 来回打转，`#13` 在东侧 40–60px 只剩 40 HP（玩家单发 105 可一炮秒杀）却未被收掉，反被持续开火拆家。
- **对照控制实验（只固定目标为 `HUNT #13` 排除目标摇摆）**：从同一 t0=589 世界出发，每拍只注入追踪 `#13` 的 `GOAL_HUNT` 后，执行器走 `south-backstab` 贴身背击，**在半路 `y≈291`（`#13` 尚未到底行）就击杀 `#13`，左右翻转 `lrFlips=0`，基地满血 120**——证明执行器本身具备半路拦截能力，失败主因是目标/策略层没让它持续追 `#13` 并在路上叠加了冰面横向锁存越权。

### 交付的最小修复（仅 2 个 `src/ai/rule` 文件，+20 / −1 行）

1. **`goals/goal-planner.ts:1398–1409, 1420, 1651`（用户 2026-12-27 拍板硬指令：有 `southStrikeThreat` 立即中止 SHOOT）**：
   - 新增纯局部零分配扫描 `hasSouthStrikeThreat`（逐辆调 `southStrikeThreat(world, t)` 判定，与该函数自身的存活/阵营口径完全一致）。
   - 加入 `SHOOT` 仅有的两个入口（`:1420` 的 postDef SHOOT 块与 `:1651` 的 SHOOT 总入口，覆盖全部 5 处 `GOAL_SHOOT` token 生成点，含 prevShoot 保持态）：有 `southStrikeThreat` 时立即跳过 SHOOT 落到函数尾部 `goals.push(hunt)`。
   - `hunt` 来自既有 `rankTargets` 首选 `best`（无 defend 目标时 `southStrikeThreat` 所在 `south_lane` tier 高于 `passer/close/general` 非 defend 候选），因此自动满足「无 defend 目标时 `southStrikeThreat` 为最高 HUNT 优先级处理」，不另造排序事实源。
   - `GoalFeed` 每拍重算 `planGoals`、签名一变立即 `setGoals` ⇒ **下一拍（≤1 拍）立即中止执行中的 SHOOT**，不受 `untilFrame`/`shootHoldHorizon` 承诺期限制。`goal-runtime.ts` 不生成/锁存 SHOOT，无旁路。
   - **不改 `southDirectThreat`**（它还管拾取与冲刺门），不动 `SOUTH_LANE_MIN_ROW=10` 剂量门（该门有防北端车抢主目标的满池教训）。
2. **`exec/drive.ts:1086–1097`（`iceCorridor` 锁存期兑现自身契约：A* 首步变纵向立即释放）**：
   - 在 `iceLaneCommitDir` 锁存延续条件里加 `p0ForLock !== 'up' && p0ForLock !== 'down'`（`p0ForLock = ctl.path[0]`）。
   - 锁存期内一旦 A* 首步变纵向（横向对齐完成或绕路改纵向），立即清 `iceLaneCommitDir` 走 `else` 分支交回原 A* 路径段，不再盲锁 80 拍横推/回拉；A* 首步仍为横向时保持原锁存与换轴保护（`s28-t106` W1 契约不动）。

### 测试与旧测试夹具兼容（`§7` 先红后绿）

- 新测试 `tests/nn/rule-ai-s28-t20-fixes.test.ts` **5 条**（纯手工固定 seed 布景、无 `Math.random()`、不读本地未跟踪录像）：
  - ① 3 条：SHOOT 态下出现非 defend 的 `southStrikeThreat` ⇒ `planGoals` 立刻无 `GOAL_SHOOT` 且 HUNT `trackId` 为该威胁；控制器已注入 SHOOT 后再现 `southStrikeThreat` ⇒ 下一次规划 `setGoals` 立即脱离 SHOOT 到 HUNT；正例（同一几何敌车转 `up` 非 `southStrikeThreat`）⇒ 位置型 `GOAL_SHOOT` 照常生成。
  - ② 2 条：冰面锁存 `right` 且 `path[0]='down'`（用 `GOAL_NAVIGATE` 绕开 `tryDirectFire` 非开火早退清锁存分支隔离变量，`runPathLedger` 5 条件防重规划）⇒ 锁存释放且沿 `down`；正例 `path[0]='right'` ⇒ 锁存保持 `right` 并沿 `right` 推进。
  - **验证**：`git archive HEAD`（`544a3ef0`）干净树 **3 红 2 正例绿**（非 vacuous），终稿工作树 **5/5 绿**。
- **4 条旧 SHOOT 契约测试夹具隔离（不改任何原断言强度）**：`rule-ai-shoot-hold-stability.test.ts` 3 条（测 `shootMuzzleExitTicks` 炮口覆盖宽限）与 `rule-ai-shoot-los-pick.test.ts` 1 条（测 `shootLosMinCross` 入口）原夹具在空地/走廊列放 `dir='down'` 敌车顺带满足了 `southStrikeThreat`，被新硬指令立即中止而红。处理：
  - hold-stability：保留 `(6,10)down` 炮口仍覆盖玩家盒，在玩家车底以南的 `row 21, col 6` 放一格 `'steel'` 使 `downLaneFiringThreat=false`（`southStrikeThreat=false`），原断言 `muzzledBox===true`、`defendThreats===0` 及全部驻留宽限断言原样通过。
  - los-pick：`placeEnemy(w, 6, 5, 'basic', 'down')` 的 `dir` 改 `'up'`（`createTank` 后 `vx/vy=0`、位置不变，`predictHitTickAt` LOS 解不变，仅炮口不朝南使 `southStrikeThreat=false`），原断言全过。

### 验证读数

- **满池 2100 AOT（`--seed0 43895720 --games 2100`）**：提交基线 `544a3ef0` **1908/2100**（`tmp/rule-hard-s28-t16-fix.jsonl`）→ **终稿（SHOOT 中止门 + E1）1918/2100（净 +10 / +0.48%）**（`tmp/rule-hard-s28t20-se1.jsonl`）。`gameover` **191→182（−9）**、`max_ticks` **1→0**、击杀 40,381→**40,527（+146）**、`beHit` 1188→1192（+4，基本持平）、`avgTicks` 5417→5315（−102）。任务2 目标局 `id=1007` 保持 `stage_clear@4662 20/20 baseAlive=1` 不变。
- **目标局 `id=27` 满池内闭环**：基线 `gameover@967..@1117`（`@1117 k=2 lives=3 baseAlive=0`）→ **终稿 `stage_clear@4768 k=20 lives=3 baseAlive=1`**（20/20 全杀、满命 3、基地满活通关）。
- **同世界固定帧接管（`RuleAIInput` 接管原录像世界，独立子进程逐起点跑避开 `genId` 污染；指标只统计 t0 到 `#13` 死亡/逃远的处理窗口）**：
  - **t0=589（用户指定窗口起点）**：基线 `#13` 耗时 **+674 拍**才死、期间**下到了底行 row24**、停步 43 拍、**左右翻转 6 次 / 上下折返 7 次**、基地 `baseMin=120`；终稿 **+171 拍即击杀 `#13`**、`#13` 最深只到 **row 18（根本没进底行）**、停步 14 拍、**左右翻转 0 次（lrFlips=0）、上下折返仅 1 次**、**基地满血 `baseMin=120`**。
  - **t0=610（`southStrikeThreat` 刚成立点）**：终稿 `#13` 最深 row22 未进底行、基地 `baseMin=120` 满血（停步较基线下降）。

### 已消融否决臂（数字 + 机制，防重开；临时代码已全部剥离，`src` 零残留）

- **E3：普通南下追车 `southHuntTravel` 扩用 `travelTurnFireDir`「原地停住等转回」latch**（叠在 SHOOT 门上）：
  - 满池 **1913/2100**（比 SHOOT-only 1912 只 +1），但 **`beHit` 1180→1285（+105，+8.9%）、承伤 +22,262、击杀 −61**；固定世界接管 t0=589 停步 50→178、最长连停 76 拍。
  - 机制：它把「转向冷却内沿错误横向推 12px」换成「原地停住挨弹 12 拍」，位置偏移变成原地挨打。**否决，不保留。**
- **E2：HUNT 赶路 `crossWait` 加 `standingAtGoal` 站定门**（叠在 SHOOT+E1 上）：
  - 消融对比较：SHOOT+E1（无 E2）满池 **1918**；SHOOT+E1+E2 满池 **1917（−1，WL 136 / LW 141 波动大）**，且 `beHit` 1192→1251（+59）、击杀 40,527→40,375（−152）。E2 还改变了非威胁场景的正常 HUNT 站停对枪节奏，启发式收窄净效应为负 ⇒ **按 §5 否决剥离**（`fire-control.ts` 已还原 HEAD）。
  - 教训：赶路中侧向/横穿相关的顺手枪与停等涉及历史 −36 全局收紧教训（`fire-control.ts:607`），不能靠一刀切禁转向枪或一律原地停等来消除视觉横推；消除横推应走「让敌车早死、减少进入被动追击」与「释放违反契约的越权锁存」。

### 边界与需用户知晓的不确定点（如实标注，未擅自扩定义）

- 用户描述「第 589 tick `#13` 是 southStrikeThreat」与代码 `southStrikeThreat()` 真值有一个阈值时间差：`#13` 在 `col 2`（中心列 `cc≈3`，不在走廊 `[7,18]`），需 `southLanePriorityThreat` 的中心行 `cr >= SOUTH_LANE_MIN_ROW(10)`（像素 `y≈144+16` 中心行到 10）才成立——**代码真值在 f610 起为 `true`**，f589 时仍为 `false`。
- 按字面「有 `southStrikeThreat` 立即中止 SHOOT」门：在原录像连续轨迹中于 **f610 下一拍（f611）即生效**（而非等到 f678）；t0=589 固定世界接管下新驾驶员也在 +30 拍内锁定 `HUNT #13`、+171 拍将其半路击杀。
- **未擅自把 `SOUTH_LANE_MIN_ROW` 从 10 降到 9 或扩大走廊宽度**：那会改变所有 `southStrikeThreat` 消费者（目标优先级、fire-control、stance-selector 等）的口径并触发北端车抢目标旧风险。若希望连 f589–609 这 ~20 拍也按 `southStrikeThreat` 对待，需要单独拍板调整判据并满池扫档。

### 门禁与交付状态

- `bun run check` **exit 0（3906 pass / 9 skip / 0 fail，442 文件）**；`bun run build` **exit 0**；`bun run freeze:check` **`FROZEN-SIGNATURE OK`（`e963eb04…` 不变）**；`verify-replay` OK；改动文件 `bun fmt --no-script` 已跑。
- 未 commit / 未 push / 未 `git add`；未改 `DECISIONS.md`。并行会话两个未跟踪 `plan/*-shelved.plan.md` 未动。

---

## 2026-12-27 hard-s34-base-l3-t50-seed43895748（t2517 西侧南下车漏认 southStrikeThreat，抵底行后联手拆家）补充判据

> 录像 `reports/replays/hard-s34-base-l3-t50-seed43895748.replay`（stage 33 Battlement / seed 43895748 / `verify-replay` OK `hash=ok` `gameover@2982 k=12 lives=3 baseAlive=false`）。与满池 `id=1013`（stageLocal 33、seed 43895748）同一局（基线 jsonl 中 `id=1013` 记录正是 `gameover@2982 k12 lives3 baseAlive0`）。
> **实体 id 跨会话口径（重要，避免下次查错车）**：用户在 UI 看到的 `#369` 是因为 UI 页面进程的模块级 `genId()` 已高于录制起点基线（`reserveNextId` 单调只升不降），同一辆车在纯净 `restoreWorld`+`reserveNextId(idCounterAtStart-1)` 播放进程里的录制 id 是 **`#354`**，在满池 `runRuleTraceOne` 进程里是 **`#353`**——三者位置与轨迹逐拍一致（t2517 `x=0, y≈172.8, dir=down` 的 fast 车）。本条按 Rule AI 例外进本文档，不进 `DECISIONS.md`。

### 根因与物理证据（`CombatSystem.damageBase` 钩子 + 原录像逐拍地形）

- **t2517 现场**：`#354`（用户视角 `#369`，fast，残血 45 HP，speed 1.2）在 `x=0`（左上角 `col=0`，32px 车宽覆盖 `col 0–1`）朝 `dir='down'` 南下；下方 `col 0`、`col 1` 从当前行到 `row 25` **全部 `empty`**（一路无阻直达底行 `y=384`）。玩家 `P(191,64)` 在地图北端。
  - 当时三条件真值：南下可顺利抵达底行 **是**；底行落点 `(col 0–1)` 与左环墙 `col 11` 之间的 `row 24`（`col 2..10`）**只有 `col 4` 一格 `brick`（1 块墙 ≤ 2）**（`col 11` 本身是环墙保护区边界，不计入「之间」）；纵坐标 `y=172.8`：`< H/2(208)` 但 **`≥ 2*player.y(128)`**（满足 OR 一支）。
- **为什么旧 `southStrikeThreat` 判 false**：`southStrikeThreat`（`src/ai/rule/goals/south-lane.ts`）在底行上方先要求 `downLaneFiringThreat(world, t)`；后者底行扫描循环把 `if (tile === 'steel') return false` 放在 `isBaseRingCell` 判断**之前**——底行 `row 24` 的左环墙 `col 11` 是 `'steel'`（`row24: ... 4:brick ... 11:steel 12:base 13:base 14:steel`），于是`#354` 被直接判为 `dlf=false`，`southStrikeThreat` 连带 false。它直到 f2760（进底行后东移到 `x≈79`）才因 `bottomRowLaneThreat` 被识别，玩家 f2717 起才切 HUNT 已晚。
- **钢环墙并未挡住它的子弹（引擎碰撞实现事实）**：`SimulationCombat` 弹丸撞地形内层循环按 `c = c0..c1` 顺序遍历弹体覆盖的格，撞 `'steel'` 时只置 `hit = true` **不立即 `return`**，继续遍历到 `'base'` 格照样 `damageBase`。因此 6px 宽水平弹（弹速较快）跨进 col 11/12 边界（如实测伤基地弹 `x=190, dir=right`，弹体覆盖 `190..196` 同压 col 11 与 col 12）能**越过 1 格钢环墙直接轰基地**。
- **实际拆家链**：`#354` 于 f≈2690 抵达底行 `y=384` 向右东进开炮，其炮弹在 **t2927（基地 84→48）与 t2962（48→12）** 连续命中；另一辆晚 3 秒从 `(0,0)` 沿同一西侧通道南下的 fast 车 `#374`（满池 `#373`）在 **t2898（120→84）与 t2981（12→0）** 开火——两辆西线同通道快车联手把 120 血基地拆掉。期间玩家一直在北边 `y≈64` 磨蹭到 t2720 后才往南追，落位底行后又未能阻止。

### 交付的最小实现（仅改 1 个 `src` 文件，`src/ai/rule/goals/south-lane.ts:42–104`，OR 补充不改旧路径）

- 在 `southStrikeThreat` 中把 `downLaneFiringThreat(world, t)` 收进旧分支内部：满足 `dlf` 的旧分支（`southLanePriorityThreat` / `cc∈[7,18]` 走廊）逐字保持原返回值；原返回 `false` 的非底行车追加私有纯函数 `southClearDescentStrike(world, t)` 的 OR 判定（已到底行的 `bottomRowLaneThreat` 分支不动）。签名与所有 20+ 调用点完全不变，零新 import、热路径零分配且 `walls>2` 早退。
- `southClearDescentStrike` 严格按用户三条件公式落地：
  1. **南下可顺利抵达底行**：要求当前 `t.dir === 'down'`（南下中），且左上角列 `col = tankGridCol(t)` 的 2×2 车体从当前行下一行到 `BASE_POS.row(24)`（落点占 row 24–25）每一行 `isPassable(tileMap, col, r, false)` 都为 true（无砖/钢/水物理阻挡，可干净直落底行）。
  2. **底行落点与基地/环墙间 ≤ 两堵墙**：底行弹丸行 `row 24` 上，基地与两侧环墙保护区列为 `[BASE_POS.col-1, BASE_POS.col+2]`（col 11..14，含左右环墙列与基地）；落点在左侧时「之间」区间取 `col+2 .. BASE_POS.col-2`、在右侧对称取 `BASE_POS.col+3 .. col-1`，区间内 `brick`/`steel` 墙格（与仓库 `ringBricksLeft` 的墙格口径一致）总数 **≤ 2**（环墙边界格本身属保护区不计入「之间」）。
  3. **纵坐标条件**：`t.y >= (GRID * CELL) / 2 || (world.player !== null && world.player.alive && t.y >= world.player.y * 2)`（先做 O(1) 短路判断）。
  - 一经识别，既有 `rankTargets` 的 `south_lane` tier（要求 `tr >= SOUTH_STRIKE_MIN_ROW=9`）以及上一轮已交付的「有 `southStrikeThreat` 立即中止 SHOOT」门自动协同生效，无需另改目标层/执行器。

### 验证读数

- **先红后绿与非 vacuous**：新测试 `tests/nn/rule-ai-s34-t50-fixes.test.ts` **6 条**（纯手工固定 seed、不读本地录像、只 import 基线已有符号 `southStrikeThreat` / `downLaneFiringThreat`）：完整正例（t2517 同几何且自证 `downLaneFiringThreat===false`）、条件①挡墙反例、条件②精确 **2 块砖过 / 3 块砖拒** 边界、条件③ `y>=H/2` 与 `y>=2*py` 两支各自独立正例与双失败反例、`dir='right'` 反例、旧走廊分支回归。在 `git archive HEAD`（`e9b5ce6f`）干净树 **3 红 3 绿**（红的 3 条恰为「新条件应触发识别」的正向断言，其对应负向门控断言与终稿内同条前半句自证非 vacuous）；终稿工作树 **6/6 绿**。所有引用 `southStrikeThreat` 的 12 个既有测试文件 **90/90 全绿**（含上一轮 SHOOT 契约，无撞车）。
- **满池 2100 AOT（`--seed0 43895720 --games 2100`）**：提交基线 `e9b5ce6f` **1918/2100**（`tmp/rule-hard-s28t20-se1.jsonl`）→ **终稿 1923/2100（净 +5 / +0.24%）**（`tmp/rule-hard-s34t50-st.jsonl`）。**翻转面极窄**：WL 仅 **18** / LW **23**（全池仅 41 局翻转），`gameover` **182→177（−5）**、击杀 40,527→40,542（+15）、受击 `beHit` **1192→1190（−2）**。
- **目标局 `id=1013` 满池内闭环**：基线 `gameover@2982 k=12 lives=3 baseAlive=0` → 终稿 **`stage_clear@5210 k=20 lives=5 baseAlive=1`**（20/20 全杀通关、基地存活）；历史目标局 `id=1007` 亦保持胜且由 `stage_clear@4662` 提前至 `stage_clear@4319`。

### 口径说明与边界（如实写明）

- **「墙」的计数口径**：采用**格数**（区间内每格 `brick`/`steel` 计 1，上限 2）而非连续段数，与仓库 `ringBricksLeft` 把 `brick/steel` 计作墙格的做法一致；本例区间为 1 块 `brick`。若未来希望把「2 格厚连续砖算一堵墙」改成按连续段计数，属另一口径，需另行拍板与满池验证。
- **条件①「可顺利抵达底行」采用不凿砖的物理可通行口径**（`isPassable` 默认 `breakBrick=false`）：南下纵队本身需能无墙直落底行，只有**横向底行落点与环墙/基地之间**允许隔 ≤2 堵墙——这正对应「南下可顺利抵达底行」与「落点与基地/环墙间墙数」两句主谓分属的位置。

### 门禁与交付状态

- `bun run check` **exit 0（3912 pass / 9 skip / 0 fail，443 文件）**；`bun run build` **exit 0**；`bun run freeze:check` **`FROZEN-SIGNATURE OK`（`e963eb04…` 不变）**；改动文件已 `bun fmt --no-script`。
- 未 commit / 未 push / 未 `git add`；未改 `DECISIONS.md`。

---

## 2026-12-27 hard-s28-base-l1-t89-seed43895721 回放两问题（贴钢顶角 3px 侧悬弹不闪 / 冰面 HUNT 擦 3px 弹带北上换血被擦中）

> 录像 `reports/replays/hard-s28-base-l1-t89-seed43895721.replay`（stage 27 Thicket / seed 43895721 / 满池 `id=62`）：`verify-replay` **OK / `hash=ok`**（录制终局 `gameover@5357 kills=18 lives=1 baseAlive=false`）。用 `GoalController`（`PANEL_EXECUTOR_OPTIONS` + `baseFallbackPriority:2`）+ `GoalFeed` 从 `initialSnapshot` 闭环自跑与录制逐拍位置完全一致、终局同为 `gameover@5357`。基线 HEAD `25e29606`（满池 **1923/2100**，`tmp/rule-hard-s34t50-st.jsonl`）。本条按 Rule AI 例外归档本文，不进 `DECISIONS.md`。

### 机械根因与弹道/引擎物理证据

1. **问题①（用户报 t1799 站立被北来南行弹击中，实际受击帧 f1825，hp 163→63）**：
   - 几何：玩家 `(142.914, 368)`（车体 `x∈[142.91,174.91], y∈[368,400]`），右侧相邻钢环墙 `col11,row23` 起点 `x=176,y=368`。在飞敌弹 `B274`（owner `#234` basic）`x=173`、`w=6`（弹带 `[173,179]`，速度 4.06675 px/拍）沿 `x=173` 南下：左缘 3px 落在 col10，右缘 3px 越过钢墙左界 176；车体右缘 174.91 与弹带重叠 **1.91px**。
   - **引擎地形 `-1px` 与坦克 AABB 全宽的相位差**（`SimulationCombat.bulletHitsTerrain` 用 `b.x+b.w-1`、`b.y+b.h-1`，而 `bulletHitsTank` 用严格不等号 `b.y+b.h > tank.y`）：弹底 y 从 358.91 进到 **362.974** 时 `y+h-1=367.974 < 368`（还算 row22 不碰钢），但弹盒底 `y+h=368.974 > 368` 已与玩家顶边相交；引擎同拍先地形（未碰）后坦克 ⇒ **子弹在打中钢墙前 1 拍先擦中玩家**。
   - **预测器口径分裂**：`simulatedHit` 只查弹左上角 `(bx,by)` 所在格 `(173,·)=col10`，`existingBulletWouldHitStay` 在 f1800 已正确返回 `true`；但 `evadeDir` 调用的 `axisBlocked` 用**弹心单点** `(bcx=176,·)` 探墙，`176` 恰好落在钢格 `col11` 内 ⇒ 判“这发会撞钢墙打不到我”返回 `null`，`evadeProposal` 全程不触发，玩家停在 sticky 位挨打。实测从 t1799 原地/向左/向右/向南/向上输入 45 拍：原地、向右、向上受击；**向左（清 2px）与向南一行到 `(144,384)` 均 0 伤避开**。
2. **问题②（用户报 t2661 站 fast 敌车 `#412` 火线，先北开火再闪躲闪不及，实际受击 f2699，hp 263→191 掉 72）**：
   - `#412`（fast，150hp，伤害 72）位于 `x=96` 南下，炮口弹带 `x∈[109,115)`；玩家在冰面 `(x=112, y≈305→298)` 沿纵向以 `vy≈-1.07` 北上，车体 `[112,144)` 与弹带右缘仅重叠 **3px**，HUNT 站位 `pick-stance` 选 `(6,8)/(6,9)`，路径首步 `up` 继续压线北上。
   - 逐拍链条（以 `sim.tick` 内部 `currentBaseMove`/`commitSurvival` 钩子为准；外部手动 `getMoveDirection` 与 tick 内刷新存在帧相位差，不能混作决策证据）：
     - 帧 2655：`baseMove.dir=null`（`tryDirectFire` 想原地转北开火）使规则 4 `atStance = standingAtGoal || baseMove.dir===null` 误判站定，且规则 4 排在 `firingCommit` 之前 ⇒ `duelAlignDir` 输出 **`left`**（向 `#412` 列 x=96 对齐），把 `dir` 从左未转过改成 `left` 并写入 13 拍保持闸，消耗 200ms 转向冷却；随后 controller 因提交向 `left≠fireAimDir(up)` 取消开火（第一枪未出）。冰面 `integrateVelocity` 每拍把非主轴 `vx` 清零（轴锁期横向速度不能累积），左转那拍 `x` 仍是 112。
     - 帧 2656：转向冷却使 `turnWillCommit('right')` 为 false，而东口袋 0 覆盖只需右移 ~3.2px、西口袋需 ~35px ⇒ 口袋候选退到远侧 `left`。紧接着 `#412` 在敌 AI 阶段开出一弹（弹带 109..115，距玩家 ~225px），下一拍 `enemyFireReadyLeft≈48` 使 `hotMuzzleCoverCountAt` 归零（**HUNT 口袋触发只看热炮口**）；同时弹距超出 `evadeDir` 的 `EVADE_MAX_CELLS=12`（192px） ⇒ **热炮转冷与在飞弹进入 192px 之间出现约 15–20 拍无任何闪避接管的空窗**。期间冰面 `driveImpl:649` 又反复 `forceMove('up')` 催玩家沿弹带继续北上。
     - 后期左右横移在冰面轴锁期 `x` 被 `snap(x,16)` 钉回 112，直到 f2696 左右才换轴，敌弹已到眼前（进入 `minTicks=8` 以内）⇒ f2699 被 3px 擦中。实测从该阶段各起点持续输出 `right` 90 拍均 **0 受击**。

### 最小交付实现（2 个 `src` 文件，纯函数/只读 World、零 RNG、热路径无新增对象分配）

1. **`src/ai/rule/predict/threat.ts`（`evadeDir` 弹心探墙误判修正，窄门收窄版）**：新增模块私有纯函数 `bulletHitsBoxBeforeTerrain(world, b, player)`（逐拍按 `b.speed` 推进：越界 → 按引擎 `[b.x,b.x+w-1]×[b.y,b.y+h-1]` 覆盖格先判砖/钢/基地 → 再判 6px 弹盒与玩家盒 AABB 重叠，返回是否在撞地形前先打中当前站位盒）。`evadeDir` 仅对 `bulletHitsBoxBeforeTerrain === true` 的弹跳过旧 `axisBlocked`；**打不中玩家当前盒的 32px 净空近擦弹完全沿用旧 `axisBlocked` 口径**。旧 `axisBlocked` 与 `readyMuzzleDir` 保持不变。
2. **`src/ai/rule/survival/evade.ts`（冰面非守家 HUNT 热炮/来袭弹口袋逃生提前仲裁）**：把原 HUNT 口袋内联块原样抽为模块函数 `runHuntMuzzlePocket`（非冰面在原位置、原 `muzzleAllowed` 条件下调用，输出逐字节不变）。冰面非守家 HUNT（`!defendPeriod && world.isTankOnIce(player) && huntEvadeMuzzle && !freezeFarFromThaw`）满足 `(d===null || muzzleEvadeDir!==null)` 时提前调用一次该口袋函数：射程取与规则 4 一致的 `THREAT_LANE_MAX_CELLS(14)`（默认 `huntEvadeMuzzleCells=8` 够不到 15.9 格外已能开火的 `#412`），新触发条件在原热炮口之外补 `withIncomingBullets`（`existingBulletWouldHitStay(world, player, 60)` 覆盖敌弹已出膛 `hot=0` 的窗口），latch 存在时持续按住不被 `d` 距离阈值抖动打断；一旦触发即提前返回，先于规则 4 横向对齐与冰面 `forceMove('up')` 抢占。`planDuelShotCancel` 对消优先级仍在本块之前保留。

### 测试、负翻转诊断与消融/收窄记录（`AGENTS §6.6 / §7`、方法论 §5）

- **先红后绿与非 vacuous**：`tests/nn/rule-ai-s28-t89-fixes.test.ts` **6 条**（手工固定地形/像素夹具，不读本地录像文件，只 import 基线已有导出符号）：问题①引擎空输入对账原地必掉 100hp 且钢格仍在（自证非 vacuous）+ `evadeDir`/`evadeProposal` 安全闪避；问题② t2655 精确仲裁现场东口袋 `right` + latch + `clearHeld`；t2661 敌弹已出膛（`hot=0`、弹距 >12 格但 <60 拍）横向口袋。另 3 条正例对照（弹完全在钢列内玩家在其下一行不闪 / 非冰面保留规则 4 左对齐 / 弹带外 0 覆盖不强触发 + t2661 无在飞弹不触发）。
  - 干净 HEAD worktree 实测 **3 fail（恰好 3 条机制正向断言）/ 3 pass（正例对照）**；修复后 **6 pass / 0 fail**。
- **首版宽 P1 满池为负 → 诊断三问 → 收窄转正**：
  - 宽 P1（`evadeDir` 对所有近弹直接用盒地形遮挡替代 `axisBlocked`）+ P2 combo 满池 **1917/2100（vs 1923 净 −6，WL51/LW45）**，51 个负翻转**全部是基地被拆**。最大负翻转 `id=121`（基线 `stage_clear@8337` → 宽版 `gameover@1846 base=0`）：P1-only 单独同样 `gameover@1846`（首处分叉 **t864**，P1 新判墙口径让一发弹带未重叠玩家盒的近擦弹在 32px 净空内触发轻推，玩家 `mv=null` 偏离原路），P2-only 同局与基线前段位置零差异且跑到 `9791` 拍基地满血。
  - **机制归因**：`evadeDir` 的 `clearancePx=32` 含有意保留的近擦轻推；把全部弹的遮挡判断改精确后，连“打不中当前盒的近擦弹”也不再被旧 `axisBlocked` 过滤，新激活了大量路线干扰 ⇒ 用 `bulletHitsBoxBeforeTerrain` 把触发收窄到“真正会先打中当前站位盒”的弹，机制修完仍为负的宽版否决，不收留。
- **消融满池读数（`--seed0 43895720`）**：宽 P1-only `1918`（`tmp/rule-hard-s28-t89-p1only.jsonl`）、P2-only `1919`（`tmp/rule-hard-s28-t89-p2only.jsonl`）、宽 P1+P2 `1917`（`tmp/rule-hard-s28-t89-cand1.jsonl`）。
- **终稿（收窄 P1 + P2）三级验收**：
  - 翻转子集门 B：combo 96 个翻转局子集上基线胜 51、宽版胜 45、终稿胜 **55（`net_vs_base +4`，`tmp/rule-s28-t89-narrow-flips.jsonl`）**。
  - 满池门 C（带 `--reuse-jsonl tmp/rule-s28-t89-narrow-flips.jsonl` 复用 96 局）：**1924/2100（vs 基线 1923 净 +1，WL9 / LW10，WW1914 / LL167）**（`tmp/rule-hard-s28-t89-narrow-full.jsonl`）。`gameover` **177→176（−1）**、`max_ticks` **1→1**、`beHit` 1190→1191（+1）、玩家承伤 **486,608→485,544（−1,064）**。
  - 目标局满池内 `id=62`：基线 `gameover@5357 kills=18 lives=1 baseAlive=0` → 终稿 **`stage_clear@5581 kills=20 lives=2 baseAlive=1`**。
  - 回放整局闭环（`tmp/run-s28-t89-gate.ts`）：`gameover@5357 base=0 k18 lives1` → **`stage_clear@5581 base=120 kills=20/20 lives=2`**（t1825 与 t2699 受击均消失，伤害事件仅剩 973/2297/3034/3126 等其他时段）。
  - 精确固定帧接管（新 `GoalController`+`GoalFeed` 自原录像世界 t0 接管 120 拍）：`t0=1795, 1799, 2653, 2656, 2661` **五个起点均 `dmgEvents=0`、基地 `baseHp=120` 不变**。

### 门禁与交付状态

- `bun run check` **exit 0（3921 pass / 9 skip / 0 fail，444 文件）**；`bun run build` **exit 0**；`bun run freeze:check` **`FROZEN-SIGNATURE OK`（`e963eb04…` 不变）**；`verify-replay` **OK / `hash=ok`**；改动文件 lint/typecheck/fmt 全过。临时消融 worktrees 已全部 `git worktree remove`。
- 未 commit / 未 push / 未 `git add`；未改 `DECISIONS.md`。工作区原有的 `src/game/ids.ts`、`PlaybackController.ts`、`WorldSerializer.ts`、`tests/replay-id-baseline.test.ts` 未提交改动保持原样未动。
- **调试环境坑备查**：Bun 1.5 `bun test <非绝对路径>` 会把参数当子串过滤器，匹配到 `tmp/wt-*/tests/nn/...` 旧工作树同名测试造成假红；验证主仓测试文件一律传 `D:/github/battle2/tests/...` 绝对路径（或用官方 `bun tools/run-root-tests.ts`）。

## 2026-12-27 hard-s28-base-l3-t29-seed43895759（t1609 多车同时直击基地就近处理）（未 commit）

- **回放**：`reports/replays/hard-s28-base-l3-t29-seed43895759.replay`（stage 27 Thicket / hard / seed 43895759，满池 id=1392）；`verify-replay` OK / `hash=ok`；改前 `gameover@1744 kills=5 lives=3 baseAlive=false damage=200`。
- **问题与用户口径**：t1609 基地两侧底行各有一辆敌车直击基地——西侧旧目标 #74（离基地更近，dBase 5）与东侧刚转头回来的 #18（同侧、玩家步行更近）。旧 `rankTargets` 同 tier（`base_now`）只按 `threatScore`（离基地距离 + 裸奔/直射/近底加权）排序，主目标一直是 #74；玩家在基地东侧却向西绕基地追 #74，t1617 吃 #74 旧弹、t1731 吃 #18 弹，基地被拆。用户方案：**多辆敌车同时直击基地时，player 应就近处理**。
- **实现**（仅 `src/ai/rule/goals/target-priority.ts`）：
  - 新增 `directBaseStriker(world, t)` = 当前炮口弹道直击基地（`laneAhead==='base'`）**或** 贴脸底行（`centerRow >= GRID-2`、`dBase <= 2`）且所站格可直射基地（`cellShootsBase`，即使此刻朝向未对正，一步转向即可开火）；不把远处仅「站在可直射格上但背向/远离基地」的底行横车算进来（否则会过早抽走守位）。
  - `rankTargets` 末尾（`baseNow !== false` 的常规路径）：`out` 中 `directBaseStriker` ≥2 辆时，用 `walkDistField(tileMap, tankCell(player), 24)` 按玩家**实际步行距离**（基地挡在玩家与远侧目标之间时绕行代价计入）选最近直击车提到队首；步行距离相等/不可达保持原威胁分顺序（确定性）。`walkDistField` 只在触发时调用且有 memo，不破坏热路径。
  - 不重排 `defendList` / 不改 `extraHunts`（曾试过无条件重排，负翻转 id=93/id=640 因旧 `best!=defendList[0]` 路径的副目标顺序被改而翻转，已撤回；只保留 rankTargets 主目标就近接管）。
- **调优/消融轨迹**（单局 id=1392）：仅 `laneAhead==='base'` 口径 `gameover@5250 kills=19`（t1650 #74 转上后失去直击资格，主目标回跳 #74）；改用 `baseShooterNow`（含远处 cellShootsBase）会从 t1564 过早抽走守位 `gameover@2590 kills=9`；贴脸门限 `dBase<=2` + 底行限制 → **`stage_clear@6460 kills=20 lives=2 baseAlive=true damage=500 powerUps=7`**（t1606 起 activeGoal=#18、goalCell=(15,24) 东侧；t1650 #74 贴脸转上仍计入同时直击，不再回跳）。`dBase<=1` 会丢失 id=688/686 的收益。
- **测试**：新增 `tests/nn/rule-ai-s28-l3-t29-fixes.test.ts` 3 条（两侧底行直击车同在选同侧近车 / planner 主 HUNT 同步选同侧近车 / 仅一辆直击时正例对照不触发）；干净 HEAD 上 2 fail（机制正向）+ 1 pass（对照）→ 修后 3 pass。`auto-goal` 的 DEFEND 全威胁排队用例保持绿（底行限制避免误把 row21 纵射位算成贴脸）。
- **满池验收**（`--seed0 43895720 --games 2100`，`tmp/rule-hard-s28-l3-t29-final.jsonl`）：**1927/2100（vs 基线 `tmp/rule-hard-s28-t89-narrow-full.jsonl` 1924，净 +3；翻转 gained 4 / lost 1）**；`gameover` 176→173、`baseDead` 159→156、`kills` 40524→40567、`beHit` 1191→1190、承伤 485544→485774、`max_ticks` 1→1。目标局 id=1392 由 `gameover@1744 k5` 转 **`stage_clear@6460 k20 lives2 baseAlive`**；另获 id=400/688/686 三局转胜。
- **唯一负翻转 id=93（Labyrinth）机制**：t1219–1220 东侧 #2（laneAhead base）与西侧贴脸 #61（底行 dBase 2、转上贴环墙）同时满足直击口径，规则按步行距离选更近的 #2（旧代码按 threatScore 转选 #61），后续轨迹分叉成 `gameover@4450`（基线 `stage_clear@5311`）；属新口径的预期权衡，净胜 +3 且拆家/胜负/击杀均改善，按 §5.1 不因单个混沌负翻转回退机制。未 commit/push。


---

## 2026-12-27 hard-s24-base-l2-t74-seed43895722 回放三问题修复（含上一 agent 半成品批判接手与④⑤误粘贴核实；未 commit）

> **录像与基线**：`reports/replays/hard-s24-base-l2-t74-seed43895722.replay`（`metadata.stage=23` Labyrinth / hard / `seed=43895722` / 满池 **`id=93`**，即 `stageLocal=23, seed=43895720+floor(93/35)`；`verify-replay` **OK / `hash=ok`**，录制终局 `gameover@4450 score=1925 kills=10 lives=2 baseAlive=false playerAlive=true`）。当前 HEAD = `fd2f79b2`；满池基线 **1927/2100**（`tmp/rule-hard-s28-l3-t29-final.jsonl`，`r.win` 口径；`a4270b16`→`fd2f79b2` 之间 `3609c56a` 只新增回放隔离 `resetIdCounter` 与原逻辑等价的 `maxIdInSnapshot` 抽取、`fd2f79b2` 只改 `GameReplay.ts` UI 空格键，均不进满池仿真路径；逐拍核对 `runRuleTraceOne` 闭环与开环回放玩家坐标全 4450 拍 `maxDiff=0`）。本条按 Rule AI 例外归档本文，不进 `DECISIONS.md`。

### ④(t1710)、⑤(t2938) 核实为旧任务条目误粘贴（本录像对应拍 0 受击，不编造改动）

- 开环逐拍重放（`ReplayInput` + `input.advance()`）统计全片玩家受伤/阵亡事件：**只有 `t353`（`player_damage` 128，弹主 `#10`）、`t405`（128，`#10`）、`t935`（`player_hit` 击毙，`#61`）、`t1230`（100，`#2`）** 四次；基地受击只有 t≈968（120→70）、t≈3340（70→20）、t4449（20→0，`base_destroyed`）。
- **t1710 现场**：玩家 `(257.0, 384.0)` 朝 `right` 原地站定（格内为 `empty` 非冰面），`#2` 在 `(304,314)` `dir=down` 南下但弹带（x≈317）打不到玩家；玩家直到 **t1752** 才向右开火并在 **t1763** 击杀 `#2`，期间玩家无任何伤害。
- **t2938 现场**：玩家在 `(144, ~378.8)` 附近做 `up`/`down` 纵向微调，北面近处无同列直射威胁命中它，玩家全程 0 受击。
- **文案铁证**：用户 ④「第 1710 tick…转向过早错开了半格…对齐弹道以对枪抵消伤害！雪地有滑动惯性…」与 ⑤「第 2938 tick…southStrikeThreat，却横向摇摆…无闪躲位置时…对齐弹道以对枪抵消伤害！」的 tick 数与方案措辞与本文档 2026-12-26 `hard-s28-base-l1-t53-seed43895761` 条目 **③（t1710 冰面转向过早错半格）/ ④（t2938 北面南下威胁下横向摇摆）** 完全同源。那两项修复（`core/base-intercept.ts::pixelAlignPlan` 像素级对消对齐、`core/bullet-intercept.ts` `lateralEscapeFeasible` + `planDuelShotCancel` + 规则 4 让位 `activeEvade`、以及后续 `planLaneDuelAlign`）**已经在当前 HEAD 内**；对应回归（`rule-ai-s28-l1-fixes.test.ts` / `rule-ai-s28-t106-fixes.test.ts`）本次全部通过。故不为不存在的 1710/2938 受击重复改机制。

### 批判接手上一 agent 未提交半成品（原 3 个 `src` 脏文件已清理剥离，原稿备份在 `tmp/prev-agent-*.leftover.ts`）

- 上一 agent 只做了 P1/P2/P3（没写④⑤代码、没写测试文件、未记决策文档）。其 `tmp/arm-s24.sh` 用裸 `python` 做字符串开关，且 **P2=0 只关掉 `urgentDefendReturn` 字符串，漏关同批加在非 DEFEND `entersHotMulti` 里的 `stepEntersHotMuzzle` 改动** ⇒ 其 `p2` 等消融读数被混杂，不可直接采信。
- **P1（原版 `safeHold`）单独满池 = 1916/2100（−11，WL56/LW67，123 翻转，62/67 负翻转为拆家）**（`tmp/rule-s24-ablate-p1orig.jsonl`）：`trySafeHold` 每拍重设 `stanceLockUntil=now+LOCK`、`stanceTick=0` 自我续锁、`gap` 上限 96px 使玩家一蹲 30–55 拍（如 `id=1722` 在 t591–645 连站 55 拍），让其它车拆家（`gameover` 173→183）。但它降低了全池受击（`beHit` 1190→1146、承伤 −15,942），且在 ① 固定世界 `t0=328` 接管中 **0 受击** 并命中两车——方向可用、须收紧长站与自续锁。
- **P2（旧口径 `urgentDefendReturn`）**：非守家 `entersHotMulti` 扩展是多余改动（去掉后纯 P2 单独满池也是 **1931**，但旧宽口径会压掉基地 70 血在飞弹闪避并波及 AI 守卫 ⇒ 撞红既有 `s28-t16` ②b 与 `s34-guard-bottom-lane` 契约测试，见下方门禁兼容段）。它在非 P1 分叉的 `id93` 闭环里没修掉 t353/t405（玩家 t452 早死一次），也不是 ① 的修复。
- **上一 agent 的 P3 是死代码**：`tryRetreatBackstab` 放在 `tryBottomRowLane` 之后且要求 `isDefendThreat`，而 `bottom-row-lane` 靠 `lastHorizFrame` 100 拍记忆在敌车已转北后仍抢先返回；等它返回 null 时 `D` 已掉、`isDefendThreat=false`。实测其 `p123` 轨迹 `retreat-backstab` 策略触发 **0 拍**，`p12` == `p12b` == `p123` **逐字节相同**（③ 症状的消失只是 P1+P2 在 t328 提前分叉、走不到 t1230 的混沌掩盖，不是 ③ 机制修好）。上一 agent 留下的 `cand1` 满池 1945（+18）伴随 `WL149/LW131` 共 280 翻转的剧烈混沌，不作交付。

### 本次最小交付实现（4 个 `src` 文件，纯读 `World`、零 RNG、零模块级可变玩法状态）

1. **① 非 DEFEND 原地安全等线收紧版**（`src/ai/rule/exec/stance-selector.ts`）：模块纯函数 `enemyApproachingSideLine` + `trySafeHold`（排在 `bottom-row-lane` 之后、`trySticky` 之前）。全为与条件：非 flank/非 soloDuel/非末命保守间距、当前槽 `GOAL_HUNT`、`!currentGoalDefend() && !inDefendPeriod()`、未护盾、`laneAhead(enemy)` 非 `base/ring`、当前位置 `muzzleCoverCountAt(14格)===0` 且 `!existingBulletWouldHitStay(...,20)`、敌车沿主轴运动（`|v|≥0.05`）前向间隙 `gap∈[-2px,80px]`、侧向偏移 `|perp|∈[16px,96px]`、朝敌侧 `muzzleOf` 射线 `shootClassAt==='shoot'`。保持进入时的 `stanceCell` 稳定，**最长保持 24 拍、结束后冷却 36 拍**（`safeHoldSince/safeHoldCooldownUntil` 存 `StanceState`）。
2. **② 玩家行进回防路上无视炮口威胁、基地残血不躲弹（窄门兼容版）**（`src/ai/rule/survival/evade.ts`）：
   `urgentDefendReturn = player.isPlayer && baseMove.dir !== null && isCombat && !isShoot && ctx.defendPeriod === true && !ctx.standingAtGoal`；`muzzleAllowed` 加 `!urgentDefendReturn`（不做炮口脱离/口袋防回踩停步）；尾部 `if (!d || (urgentDefendReturn && baseLow)) return`（`baseLow` = 既有口径 `0<baseHp≤70 且 <baseMaxHp`，非残血仍走 `evadeDir` 闪已发出在飞弹）。**不加**非 DEFEND `entersHotMulti` 改动。
   - **既有契约兼容（关键收窄理由）**：初版未加 `player.isPlayer && baseMove.dir !== null` 时（满池曾测得 1931/+4，但撞红既有测试，不收）会：① 对 AI 守卫（`isPlayer=false`）也关闭枪口闪避，破坏 `rule-ai-s34-guard-bottom-lane.test.ts` 闭环；② 在 `baseMove.dir===null` 站定守位射击且基地 70 血时关掉在飞弹闪避，撞红 `rule-ai-s28-t16-fixes.test.ts` ②b 两条「一击毙命仍闪 / 一炮打不死则闪」正例。收窄为「玩家本人行进中回防（`baseMove.dir !== null`）」后，这两组既有契约测试 **13/13 全绿**，无需改任何旧测试断言。
3. **③ 近身撤退敌车紧盯 + 后方背击**（`defend-threat.ts` / `stance-selector.ts` / `target-priority.ts`）：
   - 纯谓词 `isNearRetreatingBaseEnemy(t, player)`：存活非出生闪烁、`dir==='up' && vy<-0.05`、中心行 `cRow≥17`、`dBase=|cCol-BASE_POS.col|+|cRow-BASE_POS.row| ≤14`；有存活玩家时要求玩家中心行 `pRow≥14` 且曼哈顿格距 `≤8`。
   - `tryRetreatBackstab`（排在 `bottom-row-lane` 之前，且 `currentGoalDefend() || dBaseOf(enemy)≤12`）：只在 `row ∈ [floor(敌中心y/16), GRID-2]` 的**后方半带/底行带**与中心列 ±窗口内找 `isPassable` 且朝上 `predictHitTickAt≥0` 的格（先安全格 pass），按玩家格距+北上惩罚打分，已有 `retreat-backstab` 有效格 ±2 分内粘滞沿用；`stanceFace=0`（朝上）。玩家留在基地一侧后方半带朝上打背身，不并行北上。
   - `rankTargets` 末尾窄护栏：仅当队首 `tier ∈ {close, general}` 且 `!defend`（`ctx.baseNow !== false`），存在近身撤退车且其 `walkDistField` 步行距离严格小于队首（或队首不可达）时提为队首；不压 `base_now/defend/base_ahead/south_lane/passer`。

### 先红测试与回归（AGENTS §7）

- 新增 `tests/nn/rule-ai-s24-t74-fixes.test.ts` **11 条**（5 机制正向 + 6 正例对照；固定 seed、零 `Math.random()`、不读本地录像文件、**只 import 基线已有导出符号**，经 `ctl.chooseStance` / `rankTargets` / `evadeProposal` 断言）。
- 干净 HEAD（`fd2f79b2`）worktree 实测 **5 fail / 6 pass**：红的恰为 5 条机制断言（① `safe-hold` ② `urgentDefendReturn` 枪口抑制 ②c 行进回防残血不躲/未残血躲+站定仍躲 ③ `rankTargets` 近身锁定 ③ `retreat-backstab` 站位）；6 条正例对照（有在飞弹不 hold / defend 不 hold / 非 DEFEND 照常枪口闪 / 守卫不受玩家抑制照常枪口闪 / 真 defend 队首不被压 / 敌南下不背击）在干净 HEAD 全绿 ⇒ 非 vacuous。终稿 **11 pass / 0 fail**。

### 门 A（整局闭环 + 对应问题固定世界接管）与诚实边界

- **整局闭环**（`initialSnapshot` 起 `GoalController(PANEL_EXECUTOR_OPTIONS+baseFallbackPriority:2)`+`GoalFeed`）：基线 `gameover@4450 k=10 lives=2 base=0` → **终稿 `stage_clear@5417 kills=20/20 lives=4 baseHp=120`**（20 全杀、4 命、基地满血；t353/405/935/1230 受击与 t968 起基地受击全消失，全片只剩 t900、t4413 两次非致命 100 伤害）。满池内 `id=93` 同为 `stage_clear@5417`。
- **① 固定世界接管 `t0=328`（120 拍）**：基线 `dmgN=1 (128, +26)`、hp 263→135 → 终稿 **`dmgN=0`、hp 263 满血**，并命中 `#10`（200→95）与 `#2`（285→180）（不是被动空等）。
- **③ 固定世界接管 `t0=1235` / `t0=1252`（150 拍）**：基线 `#2` 以 75 HP 北逃至 `y≈254/234`、玩家转追远车 `#61` 北移 → 终稿两窗口 **`#2` 均被击毙（死亡离场，`k` 比基线多 1）**，玩家 0 受击、基地 70→70 不掉血（`1252` 窗 `dirFlips` 8→5、`lrFlips` 1→0）。
- **② 诚实边界**：② 以机制单测（行进回防关闭枪口脱离、未残血仍闪在飞弹、残血不躲、站定/守卫不受波及）+ 原轨迹闭环与池内 `id93`（t935 被 #61 击毙与 t968 基地受击消失）+ 满池门验收；对**已处于残血绝境中途的固定世界接管**（`t0=845/860/880/907`），本窄口径下仍与基线一样随后被 `#61` 击杀（不谎称修好了绝境固定拍接管）。它的效果是回防途中不回头为炮口折返振荡，在真实连续轨迹里不走入该绝境。

### 门 B / 门 C 满池验收（2100 AOT `--seed0 43895720 --jobs 8`，`r.win` 口径）

- 单臂/消融轨迹（相对基线 1927）：P1 原版 1916（−11）→ P1-tight 1928（+1，WL55/LW54，`beHit` 1190→1158）；P2 旧全量版 1931（+4，但撞红旧契约测试已否）→ P2 仅 `player.isPlayer` 无 `baseLow` 版在组合里满池 1924（−3）；P3 宽门 1910（−17，压过 `south_lane` 所致）→ 收紧 `rankTargets` 到 `close/general` 后③接管不变。
- **门 B（翻转子集 `rerun`）**：基线 `tmp/rule-hard-s28-l3-t29-final.jsonl` 对 V-A 候选满池 `tmp/rule-hard-s24-t74-vA.jsonl`，215 个翻转局全重跑缓存 `tmp/rule-flips-s24-t74-va.jsonl`：`held_gain=108 / still_lost=107 / regressed=0`，**`net_vs_ref = 108−107 = +1 > 0`（`VERDICT: NET WIN`）**。
- **门 C（满池 `--reuse-jsonl` 正式口径 + 独立全量重跑对账）**：
  - `--reuse-jsonl tmp/rule-flips-s24-t74-va.jsonl` 满池（`tmp/rule-hard-s24-t74-reuse.jsonl`）：**1928/2100 vs 基线 1927 ⇒ 净 +1（≥ 基线，通过）**；与全量全新重跑 `tmp/rule-hard-s24-t74-vA.jsonl`（1928/2100）逐局 `win/ticks/kills/playerDamageTaken` **diff = 0**。
  - 配对：`WW=1820 / LL=65 / WL(gain)=108 / LW(lost)=107`；`gameover` **173→172（−1）**、`max_ticks`（非胜非 gameover）**1→0**、`playerHits` 1190→1319（+129，② 少躲枪口带来更多受击交换）、`kills` 40,567→40,528（−39）、承伤 485,774→500,920。
  - 目标局池内 `id=93`：`gameover@4450` → **`stage_clear@5417 k20 lives4 baseAlive=1`**。
  - 备参：不含③机制的组合 A（P1-tight+P2 旧口径）曾测 1941（+14），但③固定世界接管没修且②旧口径撞红既有测试，不作交付；本条③机制已独立在固定世界接管验证生效。

### 门禁与交付状态

- `verify-replay` OK/`hash=ok`；`bun run check` **exit 0（3935 pass / 9 skip / 0 fail，446 文件，148,197 expect）**；`bun run build` **exit 0**；`bun run freeze:check` **`FROZEN-SIGNATURE OK`（`e963eb04…` 不变）**；改动文件 `bun fmt --no-script` 已跑。
- **未 commit / 未 push / 未 `git add`**（用户本次未要求 commit）；未改 `DECISIONS.md`。并行会话原有的两个未跟踪 `plan/rule-ai-*-shelved.plan.md` 保持原样未动。本次创建的 4 个临时 worktree 已全部移除。

---

## 2026-12-27 hard-s20-base-l3-t48-seed43895726 回放三问题修复（多 ST 就近/滞回、上半区 ST 中断、SHOOT/自由 HUNT 火线进入守卫；未 commit）

- **录像与基线**：`reports/replays/hard-s20-base-l3-t48-seed43895726.replay`（stage 19 Bastion / hard / `seed=43895726` / 满池 `id=229`）；`verify-replay` **OK / `hash=ok`**；改前满池 `gameover@2909 kills=6 lives=3 baseAlive=false damage=86`。终稿闭环探针（原录像 snapshot 接管）：**`stage_clear@6023 kills=20/20 lives=3 baseHp=120`**（powerUps=4）。
- **问题与口径**：
  1. **t2774 多辆 `southStrikeThreat` 同时在场**：东西两侧 #290/#318 同处 `south_lane`（row19/18），玩家在基地西侧却按旧威胁分/最南端盯东侧 #290，来回跑被 #318 拆家。口径：多辆有效 ST 同时在场 ⇒ 用 `walkDistField` 按玩家实际步行距离就近；`prevHuntId` 滞回（上一份主 HUNT 仍在场且步行距离 ≤ 最近车 +2 格就保持），不来回振荡。
  2. **t2249 上半区作战被南下 ST 偷家**：#207 南下成为 `southStrikeThreat`，玩家却在上半区打 #290（`defend` 标记、row7）。口径：ST 中断 SHOOT 和上半区 HUNT（含上半区 defend 标记目标）。
  3. **t2114 SHOOT/自由 HUNT 进入敌车火线**：玩家据守安全路口，路径下一步 `up` 会进入 #290 横向炮口火线被击伤。口径：SHOOT / 自由 HUNT 移动期间不进入敌车当前炮口火线，改走安全方向，无解则原地短暂等待（等敌车经过侧击）。
- **实现**（5 个 `src/ai/rule` 文件 + 回归测试；纯只读 World、零 RNG、无模块级可变玩法状态）：
  - `goals/target-priority.ts`：`TargetContext.prevHuntId`；多 ST 就近块替换旧最南端逻辑，并做三道收窄——① 威胁基地/出生闪烁的真切 `defend` 队首（含非 ST）保留优先，仅滞回锚有效时 t2824 可跨过；② 玩家仍在上半区（中心行 `< ceil(GRID/2)`）时只在距底行最靠前车 `≤2` 行的紧迫带内就近（避免 row11 侧翼 ST 抢走 row20 近底 ST，id1717 回归）；③ 玩家在下半区/基地一侧时纯步行距离就近。上半区中断块：队首为上半区非 ST 目标（中心行 `< ceil(GRID/2)-1`）且非 `south_lane`（不抢已排队的将南下目标）、非 `base_now` 时，把最高有效 ST 候选提到队首。
  - `goals/south-lane.ts`：删除已无调用者的 `southMultiStrikeSouthmost`。
  - `goals/goal-planner.ts`：`rankTargets` 传 `prevHuntId: nearLeadStickyId`。
  - `exec/drive.ts` + `exec/controller-state.ts`：`safetyMove` 后新增 `laneEntryGuard`（`safeEntry && !landingDuelMove && !southDash && !southChase && !southBackstab && !carveCell && !turnFireDir && !shielded && freezeTimer<=0 && (GOAL_SHOOT || (GOAL_HUNT && tracked 非 ST))`），用 `stepEntersEnemyFireLane` 判断路径步，切入则 `pickSafeEntryDir` 改向并重置重规划；无安全方向用新增 `laneEntryHoldRun` 原地等上限 24 拍（保留机会开火）。
  - 测试：新增 `tests/nn/rule-ai-s20-base-t48-fixes.test.ts` 6 条（问题①就近 / t2824 滞回 / ≤2 格滞回；问题②上半区 defend 不得压过 ST 且 `inferGoals` 无 SHOOT；问题③ HUNT/SHOOT 路径进入火线改走安全方向），固定 seed、零 `Math.random()`、不读录像文件；`tests/nn/rule-ai-g165-southmost.test.ts` 旧「最南端优先」契约同步改为就近优先（g165 既有夹具保持通过）；`tests/nn/rule-ai-g24b-fixes.test.ts` 的 nearLead 分层对照固定 `baseNow:false` 以隔离新上半区 ST 中断（默认开启时 ST 先接管）。聚焦 8 文件 **57 pass / 0 fail**。
- **调参/翻转轨迹（满池 `--games 2100 --seed0 43895720 --jobs 8`，基线 `tmp/rule-hard-s24-t74-reuse.jsonl` = 1928/2100）**：
  - 首版三机制全开：`1926/2100`（净 −2，翻转 128 胜 / 130 负，新增 1 局 `max_ticks`）；仅目标规则（关 lane guard）`1915/2100`（净 −13）⇒ lane guard 净贡献 +11；加真切 defend 护栏后仍 `1926/2100`。
  - 用 `rule-pool-debug flips/trace` 追负翻转 id1717：多 ST 块按就近选了 row11 侧翼 ST 而放走 row20 近底 ST；上半区 ST 块又抢了已在 `south_lane` 的 row11 目标。加「上半区玩家紧迫带」+「不抢 `south_lane` 队首」两处机制收窄后：**`1936/2100`（净 +8；翻转 127 胜 / 119 负；`gameover` 172→165；`max_ticks` 1→0；kills 40,528→40,622；承伤 500,920→440,040）**，`tmp/rule-hard-s20-tweak2.jsonl`；目标局 id229 `gameover@2909` → **`stage_clear@6023 k20 lives3 baseAlive=1`**。
- **门禁与交付状态**：
  - `bun run check` **exit 0（3934 pass / 16 skip / 0 fail，447 文件，148,120 expect）**；`bun run build` **exit 0**；`bun run freeze:check` **`FROZEN-SIGNATURE OK`（`e963eb04…` 不变）**；聚焦 8 文件 **57 pass / 0 fail**；改动文件 `bun fmt --no-script` 已过。
  - 未 commit / 未 push / 未 `git add`；未改 `DECISIONS.md`；`tmp/` 探针与消融临时文件未入库。

---

## 2026-12-27 hard-s34-base-l3-t75-seed43895742 回放：ST≥1 / 下半区 ≥2 时高价值防守道具竞速优先拾取（未 commit）

- **录像与基线**：`reports/replays/hard-s34-base-l3-t75-seed43895742.replay`（stage 33 Battlement / hard / seed=43895742 / 满池 `id=803`）；`verify-replay` **OK / hash=ok**；改前满池 `gameover@4514 kills=11 lives=3 baseAlive=false`。HEAD `14ba5503`；基线 `tmp/rule-hard-s20-tweak2.jsonl` **1936/2100**。
- **问题与口径（用户 2026-12-27）**：t4334 西侧有 `southStrikeThreat`（#508/#656/#730）、东侧有 fence#729，player 不捡。口径：有 ≥2 辆敌车在下半区（中心行 ≥13）或 `southStrikeThreat ≥1` 时，player 应优先拾取高价值防守道具（freeze/bomb/fence/emp）。**用户追问补充**：与 DEFEND 阶段一样必须先评估「拿道具耗时 vs 敌车拆家耗时」，能安全拿到才值得拿；不是无条件抢捡。
- **根因**：
  1. 拆家耗时低估多层砖墙：t4334 #656（power，下）炮线到基地前实际有 3 层砖（(12,20)/(12,21)/环墙 row23），旧 `enemyDefendKillTicks` / `accurate` 模式 `enemyBaseKillTicks` 的 `wallShot` 只加 1 发，把 ~174 拍估成 78 拍；拾取 fence 需 ~148 拍 ⇒ `selectDefendHighValueRace` 误判竞速未赢返回 null，`defendHighRace` 分支把 `safeDefendPickup` 选到的 fence 清空，PICKUP 消失。
  2. 首版无条件紧急提权（urgent 跳过竞速并强制 priority=1）会把基地残血/裸奔时来不及拿的远道具也强推，满池 −2（8 个负翻转全为拆家）。
  3. 接管验证发现：玩家走向东侧 fence 时，`sealsLane` 在底行只判“在敌车行驶方向前方 + 弹带重叠”，未判“仍在敌车与基地之间”；玩家越过基地到基地东侧仍被判封路 ⇒ `isCriticalBaseDuel` 在 f4415 瞬闪为 true，PICKUP 掉一拍后折返（y353↔369 振荡），400 拍内捡不到 fence。
- **实现**（3 个 src 文件，只读 World、零 RNG）：
  - `goals/pickup-policy.ts`：新增 `laneWallShots(world, enemy, dir)`——沿 6px 弹丸矩形弹道数到基地前的真实砖层数（每层一次开火清掉；遇钢按 1 层计并终止）；`enemyDefendKillTicks` 与 `accurate` 模式 `enemyBaseKillTicks` 用真实层数计拆家发数（t4334 拆家 78→174 拍）。
  - `goals/goal-planner.ts`：统计存活敌车 `lowerHalfEnemyCount`（`centerRow(t) >= LOWER_HALF_ROW`），`defendValueUrgent = southStrikeGuardActive || lowerHalfEnemyCount >= 2`；竞速门提前：紧急局面也按 `kill > pickTicks + margin` 判定，未赢则清空高价值目标、不抢捡（交给守家）；赢则 `urgentDefendPickup` 置 `priority=1`；`highRace` 仍优先。
  - `core/seal.ts`：`sealsLane` 增加 `beforeBase` 约束（竖直/水平双向：玩家 2×2 足迹必须在基地朝向的一侧），修正“越过基地仍算封路”的几何误判。
- **门 A（回放接管）**：改前 t4334 接管 400 拍 `END 4734 playing base 5 kills 11 lives 3`（fence 未捡）；改后同接管 **t4448 `powerup_collected:fence`**，400 拍 `END 4734 playing base 48 kills 11 lives 3`；t4334 估算 `kill=174`、`pickReach=148`、`highRace=fence`。
- **门 B（翻转局 rerun）**：`--ref tmp/rule-hard-s20-tweak2.jsonl`（1936）vs 首版 `tmp/rule-hard-s34-t75.jsonl`（1934）的 14 个翻转局重跑：`fixed=5 still_lost=3 held_gain=6 regressed=0`，**net_vs_ref=+3**。
- **门 C（满池 2100，`--seed0 43895720 --jobs 8`，复用翻转缓存）**：`tmp/rule-hard-s34-t75-race.jsonl` **1939/2100（净 +3 vs 基线 1936；WL 16 / LW 19）**；`gameover` 165→161；目标 `id=803` 由 `gameover@4514 k11` 转 `stage_clear@6452 k20 lives3 baseAlive`。
- **测试**：新增 `tests/nn/rule-ai-s34-t75-fixes.test.ts` 8 条（4 类高价值道具 ST≥1 竞速可赢 + ST≥1 竞速不可赢不抢捡 + 下半区≥2 无 ST 竞速可赢 + 仅 1 辆无 ST 负例 + 集合成员）；`tests/nn/rule-ai-s19-replay-fixes.test.ts` 旧竞速夹具改为钢墙挡下非 ST 单辆压家（拆家 73 < 拾取）；`tests/nn/auto-goal.test.ts` 两个旧 DEFEND 竞速夹具同样钢墙挡下非 ST；`tests/nn/goal-seal.test.ts` 新增底行横车越过基地不算封路用例。聚焦 s34/s19/s28-l3/s34-t98/auto-goal/goal-seal 6 文件 **611 pass / 0 fail**。
- **门禁**：`bun run check` **exit 0（3950 pass / 9 skip / 0 fail，448 files，148270 expect）**；`bun run build` **exit 0**；`bun run freeze:check` **FROZEN-SIGNATURE OK（e963eb04…）**。未 commit / 未 push / 未 git add；未改 `DECISIONS.md`。

---

## 2026-12-27 hard-s34-base-l3-t76-seed43895779 回放：路径转向按转向后 snap 位置判火线，先东移半格再转南（未 commit）

- **录像与基线**：`reports/replays/hard-s34-base-l3-t76-seed43895779.replay`（stage 33 Battlement / hard / seed=43895779 / 满池 `id=2098`）；`verify-replay` OK / `hash=ok`；改前满池 `gameover@4566 kills=16 lives=3 baseAlive=false`。HEAD `e5e76d15`；满池基线 `tmp/rule-hard-s34-t75-race.jsonl` **1939/2100**。
- **问题与口径（用户 2026-12-27）**：t4446 玩家沿 row8 东行至 x=157.1，A* 路径首步 down，但转向南后引擎把 x snap 到 160，炮口带压 col10 row11 砖，永远打不到 col12 x=192 的南下敌车 #748。用户口径：**转弯前不能用当前车身中心/炮口位置判能否命中，要按转弯后的火线与前方障碍判断；此局应继续向东走半格到 x≥168（snap→176）再转南背击**；且此类转弯计算 bug 反复出现，要机制层解决而非单局补丁。
- **根因**：A* 按 `tankCell`（floor）规划，引擎 `SimulationCombat.updateMovement` 在换轴转向时把垂直轴 snap 到 16 倍数；旧 `drive` 直接消费路径首步 `down`，未检查转向后 snap 位的实际弹道遮挡。
- **实现**（3 个 src 文件，只读 World、零 RNG、零分配）：
  - `src/ai/rule/core/grid.ts`：新增共享标量原语 `snappedDirX/snappedDirY`，统一引擎换轴转向后的 snap 坐标口径。
  - `src/ai/rule/predict/aim.ts`：新增无分配 `shotCanHitFrom(world, player, enemy, dir, x, y, bv)`，用统一弹道模型判假想站位是否有真实命中解（frozen 安全或 live 解，含 lead 概率门槛）。
  - `src/ai/rule/exec/drive.ts`：新增 `shouldWaitForTurnLane` 路径转向门，在 `dir = ctl.path[0]!` 后接线：仅 HUNT/ATTACK、跟踪目标存活且 `isDefendThreat`（基地威胁）、换轴转向、目标位于转向方向前方、当前冻结/冰面不触发、未 carve/turnFire；转向后 snap 位无命中解、但沿当前方向走到下一 snap 位有命中解且旧方向下一步可行（像素/敌车/友车均不挡）时，本拍继续沿旧方向走半格，不提前转南。下一 snap 也无解时不拦，避免无解时拖死路径。
  - **负结果与回退**：曾同时把 `fire-control.ts::tryDirectFire` 的转向预测改 post-snap + 转向拍不点火门；单局可胜（5938）但满池 **1906/2100（−33，WL150/LW117）**，大量早期转向决策分叉导致混沌翻负。按方法论「先找触发过宽机制再收紧」，已把 `fire-control.ts` 完整回退到 HEAD：引擎先开火后移动，转向拍炮弹从转向**前**实际位置射出，旧预测对即时枪本身正确；真正错的是路径转向决策未看转向后位置。仅保留路径转向门后目标局仍胜且满池回到基线。
- **门 A（单局）**：`bun tools/sim/rule-pool-debug.ts trace --id 2098 --from 0 --to 1`：基线 `gameover@4566 kills=16` → 终稿 **`stage_clear@6457 kills=20 lives=3 baseAlive=true damage=72 powerUps=7`**（t4446 几何路径转向门延迟后东移到 snap 可命中位再转南）。
- **门 C（满池 2100，`--seed0 43895720 --jobs 8`）**：`tmp/rule-hard-s34-t76-turn2.jsonl` **1939/2100（与基线 1939 持平，net 0；WL 46 / LW 46）**；`gameover` 161→161；`kills` 40660→40597（−63，轻微）。满池胜局数 ≥ 基线，目标 id=2098 由 gameover 转胜；46/46 翻转来自防守转向延迟的时序分叉。
- **测试**：新增 `tests/nn/rule-ai-s34-t76-turn-snap.test.ts` 5 条（几何 x160 无解/x176 有解；x157 路径 down 应继续 right；x168 允许 down；下一 snap 也无解不拦对照；`shotCanHitFrom` 与 x176 tryDirectFire 命中）；在原代码确认红（驱动门两条红）→ 终稿 5 pass；与 `tests/nn/rule-ai-s34-t87-fixes.test.ts` 合跑 47 pass / 0 fail。
- **门禁**：`bun run check` **exit 0（3955 pass / 9 skip / 0 fail，449 files，148286 expect）**；`bun run build` **exit 0**；`bun run freeze:check` **`FROZEN-SIGNATURE OK`（e963eb04… 不变）**。未 commit / 未 push / 未 `git add`；未改 `DECISIONS.md`。

### 2026-12-28 hard-s34-base-l3-t76 追加：收紧路径转向门，胜率净增（未 commit）

- **为何收紧**：首版转向门仅靠 `isDefendThreat` 触发，满池 `1939`（=基线，WL46/LW46）；负翻转分析发现过宽：46 个负翻转均为 `gameover`（44 个 baseAlive=0），共 2136 拍触发，76% 触发时目标横向移动，策略覆盖 sticky/defend-fallback/bottom-row-lane/pick-stance 等；用旧方向 1px 检查忽略砖块，导致顶砖原地拖死（id=810 连续 356 拍、id=390 193 拍）。
- **终稿收紧**（仍只改 `drive.ts` 路径转向门 + `grid.ts` snap 原语；`aim.ts` 已回退 HEAD，移除临时 `shotCanHitFrom`）：
  1. 火线判断改为仅静态冻结解 `predictHitTickAt(..., frozen=true)`，不用移动目标 far-live 提前量；当前 snap 位已有解不拦，转向 snap 无解而下一 snap 有解才拦。
  2. 目标须沿新火线轴向运动（或静止），排除横向穿越目标在下一 snap 反复制造/丢失解。
  3. 只保留核心守家策略 `sticky` / `mid-lane-guard`。
  4. 目标须位于火线前方 `36..60px` 的近中距离带且总距离 `≤80px`（排除点对点与远距目标）。
  5. 旧方向用 `pixelMoveBlocked`（含砖）扫到下一次 snap 生效点（`CELL/2`），顶砖不再拦转向。
- **收紧迭代读数**（满池 2100，`--seed0 43895720 --jobs 8`）：
  - 首版全开：`tmp/rule-hard-s34-t76-turn2.jsonl` **1939/2100（net 0）**；
  - 仅静态 frozen + 轴向 + 砖扫：`tmp/rule-hard-s34-t76-tight.jsonl` **1935/2100（net −4）**；
  - + 策略 sticky/mid-lane-guard + 80px：`tmp/rule-hard-s34-t76-tight2.jsonl` **1939/2100（net 0，WL10/LW10）**；
  - + 火线沿向 36..60px 带（终稿）：`tmp/rule-hard-s34-t76-final.jsonl` **1942/2100（净 +3 vs 基线 1939；WL2/LW5，WW1937/LL156；gameover 161→158，kills 40660→40670）**。终稿负翻转仅 id=806/530；正翻转 id=1913/657/1902/2098/1258。目标 `id=2098` 保持 `stage_clear@6457 k20 lives3 baseAlive=true`。
- **测试**：`tests/nn/rule-ai-s34-t76-turn-snap.test.ts` 10 条（原 5 条几何/路径 + 收紧 5 条：横穿目标、旧方向砖挡、pick-stance、火线>60px、目标>80px）全绿。

### 2026-12-28 hard-s03-base-l3-t91 回放修正：自由 HUNT 火线守门 + 跟踪 ST 弱火力对齐对枪 + 南下波回守下半区（未 commit）

- **回放与基线**：`reports/replays/hard-s03-base-l3-t91-seed43895746.replay`（stage 2 Steel Fortress / hard / seed 43895746，满池 id=912）。基线 `tmp/rule-hard-s34-t76-final.jsonl` = **1942/2100**；基线单局 `gameover@5478 k18 lives3`。`verify-replay` 原录像 `[OK] gameover @5478/5478 kills=18 hash=ok`（仅验证原录像，不改录像）。
- **问题与用户口径**：
  1. t2170/t2230 自由 HUNT tracking southStrikeThreat 时旧 `laneEntryGuard` 被整段豁免，横向进入 #194/#326 纵向火线交换伤害；t2172 转身时引擎先 snap 垂直轴进弹带。口径：SHOOT/自由 HUNT 移动不进入敌车当前炮口火线，等敌人经过侧击。
  2. 修正（用户 2026-12-28，同日再次修正判据「比开火频率而非伤害强度」）：自由 HUNT 且跟踪目标为 `southStrikeThreat`，目标开火频率不高于玩家（`Tank.fireCooldown >= player.fireCooldown`，基础间隔不短于玩家；相同间隔视为不慢于玩家）且能安全切入（本步不被在飞弹/下一发命中）时，允许进入目标火线，但必须对齐弹道以对枪（垂直切入朝对齐方向、平行切入已对齐）；错开半格/不安全/目标更快仍拦截，其它车火线照常拦截。已在目标火线内弹道错开且即将对枪（fireReady + 目标下一发≤12 拍 + bestEnemy=tracked + 非 DEFEND/回防）时，先对齐禁火。
  3. t2155 ≥2 辆敌车朝下且可顺畅进入下半区、player 在分界线上 0..2 行带时仍在上半区战斗：提前回下半区据守（横射位优先，北射错位+障碍 fallback；`SOUTH_WAVE_MIN_ENEMIES=2`，守卫带中心行 11..12，`southWaveReturn` 收窄到同带）。
- **消融与根因（满池 2100，`--seed0 43895720 --jobs 16`）**：
  - 首版全开 `tmp/rule-hard-s03-t91.jsonl` 1887；收窄下半区触发 `-g3` 1898；仅火线守卫（关下半区守卫和 ST 修正）`-laneonly` 1889（−53）→ 主回退来自火线守卫改动。
  - A 翻转集 257 局：恢复早期 `laneCoverCountOnBox(player)>0 return false`（逐敌车提前返回）+ 加 ST 跟踪 DEFEND/回防豁免 → 169 vs ref 155；全池 `laneonly2` = 1909。
  - 再拆出全局 snap 拖累：A_fixed 219 翻转集 nosnap=136 / scopedSnap=124 / ref=126；将 snap 收窄到自由 HUNT ST 且仅换轴转向拍后，全池 `-laneonly3` = **1926/2100（−16）**。
  - 恢复下半区守卫（B）与 ST 弱火力对齐对枪修正（C/D，含 fireReady/下一发≤12/非 DEFEND 门，去掉误触）后 `tmp/rule-hard-s03-t91-fix5-full.jsonl` = **1936/2100**（基线下 −6，降幅 0.31% ≤1%；WL112/LW106，WW1830/LL52；gameover 164 vs 基线158）。全量 check 发现新对齐门抢在既有 `s34-t47` 转向近距对齐门前（3 条旧测试红）；将新门限定为 `bestDir === player.dir`（已朝目标方向的错位直射；转向对枪交还原有门）后 fix6 `tmp/rule-hard-s03-t91-fix6-full.jsonl` = **1936/2100**（同 WL112/LW106，WW1830/LL52；gameover 164 vs 158），目标 id=912 保持 `stage_clear@5958`。
  - 先前在旧上下文消融：fire gate 无 fireReady 时 fix2 翻转集 112 vs 有 fireReady 160，因此 fireReady 必留；修正项整体在 fix3 相对 nocorr 仅 −2（中性）。
- **终稿（6 个源文件 + 1 个新测试文件，未 commit）**：
  - `predict/threat.ts`：`stepEntersEnemyFireLane(..., duelTarget, snapPerp=false)` 与 `fillLinearTrack(..., snapPerp)`，按需 snap；`laneAlignedAt`；`stepEnters...` 保留早期 `laneCoverCountOnBox(player)>0 return false`；用户弱火力对枪 `duelTarget` 分支（对齐方向/已对齐/不安全仍拦）。
     - `exec/drive.ts`：`laneEntryGuard` 仅对自由 HUNT tracking ST（非 DEFEND/回防）守门，其它保持 HEAD 豁免；`southDefenseLaneExempt` 保留；`stDuelTarget` 需 ST tracking、非 DEFEND/回防、`goal.col` 距目标列 ≤1、目标开火频率不高于玩家（`tracked.fireCooldown >= player.fireCooldown`）、`stepWouldBeHit(...,40)` 为假；换轴转向拍才启用 snap 判火线。
   - `exec/fire-control.ts`：`lowerHalfGuardStrat` 时关 `southChaseNoTurn`；ST 开火频率对齐门仅 `bestDir===player.dir`，含 `bestEnemy.id===tracked.id`、非 DEFEND/回防、`fireReady`、`enemyNextFireTicks<=12`、`enemyLaneCoversBox`、`laneAlignDir`/`pendingLaneAlignDir` 对齐或禁火。
  - `goals/south-lane.ts`：`SOUTH_WAVE_MIN_ENEMIES=2`、`SOUTH_WAVE_LOWER_HALF_ROW=13`、`atSouthWaveGuardBand`、`isSouthboundLowerHalfEnemy`、`southboundLowerHalfWaveCount`、`lowerHalfGuardCell`（横射位优先，北射错位+障碍 fallback）。
  - `exec/stance-selector.ts`：`tryLowerHalfGuard`（缓存 6 拍/地形 revision，发起带 atSouthWaveGuardBand 中心行 11..12，active 后持续；接在 tryBottomRowLane 后、trySafeHold 前；2026-12-28 追加 `inDefendPeriod()` 直接让位，不抢现有回防链——满池归因 id=517 守家时被拉去下半区据守格放空当前 defend 威胁）。
  - `goals/goal-planner.ts`：`southWaveReturn` 收窄到 `atSouthWaveGuardBand(player)`。
- **门 A（单局）**：`bun tools/sim/rule-pool-debug.ts trace --id 912` 终稿 `stage_clear@5958 kills=20 lives=3 baseAlive=true damage=200 powerUps=4`（基线 `gameover@5478 kills=18`；fix1/2/3 亦为 stage_clear@5958）。
- **门 C（满池）**：终稿 fix6 **1936/2100**（`tmp/rule-hard-s03-t91-fix6-full.jsonl`，`--seed0 43895720 --jobs 16`，139.9s；基线 1942，净 −6 / 0.31%；WL112/LW106，WW1830/LL52）。
- **测试**：`tests/nn/rule-ai-s03-t91-lower-guard.test.ts` 11 条（原 6 条 + ①b 5 条：目标弱于玩家且对齐允许切入、错位方向拦截、power 不弱拦截、不安全切入拦截、已在火线错开16px 先对齐禁火）全绿；`tests/nn/rule-ai-s34-t47-fixes.test.ts` + 本测试合跑 18 pass/0 fail（`--path-ignore-patterns='tmp/**'`）；`tests/nn/rule-ai-g174-fixes.test.ts` 30 pass/0 fail（6 files）。
- **门禁**：`bun run check` **exit 0（3964 pass / 16 skip / 0 fail，450 files，148252 expect）**；`bun run build` **exit 0**（lint No problems 1749 files，typecheck ok，vite built 1.16s）；`bun run freeze:check` **`FROZEN-SIGNATURE OK (e963eb04…)`**（21 runs / 109305 lines / 75998ms）。未 commit / 未 push / 未 `git add`；未改 `DECISIONS.md`。

### 2026-12-28 hard-s03-base-l3-t91 追加修正：开火频率判据 + DEFEND 期不触发下半区守卫（满池 1942/2100，未 commit）

- **用户修正**：允许进入目标火线的判据不是伤害强度（`Tank.damage`），而是**开火频率**——目标基础射击间隔 `fireCooldown` 不短于玩家（`tracked.fireCooldown >= player.fireCooldown`；相同间隔视为不慢于玩家，对齐对枪时玩家先手可取消敌弹），且 `stepWouldBeHit(...,40)` 为假（安全切入）才允许沿对齐弹道进入目标火线；错开半格/不安全/目标开火更快仍拦截，其它敌车火线照常拦截。fire-control 的错位对齐门同步改用该判据。
- **胜率恢复**：`>` 严格版满池 `tmp/rule-hard-s03-t91-firefreq-full.jsonl` = **1921/2100**（较 fix6 1936 再 −15，较基线 1942 −21）；逐局对比 `fix6→firefreq`（LW23/WL8）与 `base→firefreq`（WL126/LW105）定位到两处：
  1. `tryLowerHalfGuard` 在 DEFEND 期也触发（id=517 守家时被拉去下半区据守格 `(2,12)`，放空当前 defend 威胁 #109）⇒ 加 `this.deps.inDefendPeriod()` 直接让位。strict `>` + 该门 `tmp/rule-hard-s03-t91-v2.jsonl` = **1932/2100**（+11）。
  2. `fireCooldown` 判据改成「不慢于玩家」`>=`（等频不拦；玩家 0 星 vs fast、1 星 vs power 等频）后 `tmp/rule-hard-s03-t91-v1.jsonl` = **1942/2100**（+10，净 0 vs 基线；WL109/LW109；gameover 157 vs 158；avgTicks 5385）。用户「胜率下降不可接受」解除。
- **门 A（单局）**：id=912 终稿 `stage_clear@5958 kills=20 lives=3 baseAlive=true damage=200 powerUps=4`（基线 `gameover@5478 kills=18`；不变）。
- **测试**：`tests/nn/rule-ai-s03-t91-lower-guard.test.ts` 增至 14 条（新增：伤害更高但开火更慢仍允许、伤害更低但开火更快拦截、等频允许；原 5 条断言改 `fireCooldown`）；与 `rule-ai-s34-t47-fixes` 合跑 21 pass / 0 fail。

### 2026-12-28 hard-s03-base-l3-t91 收口：全局「对枪优势」判据统一改为比开火频率（满池不变 1942，未 commit）

- **用户口径**：任何对枪时比较「火力优势」/ damage 的逻辑，一律改为比较开火频率——对枪时双方弹丸对消，damage 差多少不改变交换成立与否；真正决定压制的是射速（power / 高 level fast 精英）与炮口数量。等频视为可对枪（对齐后玩家先手可取消敌弹）。
- **审计结果**：`soloDuelAdvantage` / `duelOkAtCell` / `duelAdvantage` / `closeAlignedDuelEnemy` / `alignedDuelShotEnemy` 五个「对枪优势」判据此前只看炮口数与 kind（power 排除），不看射速；damage/hp 只出现在「一发可杀」的选枪权重与拦截选列启发式（非对枪交换判据，保留）。
- **修改**：新增 `stance-eval.ts::fireRateNotSlower(player,target)`（`target.fireCooldown >= player.fireCooldown`，防 0/NaN）；`soloDuelAdvantage` 与 `duelOkAtCell` 引入之；`goal-shoot.ts::duelAdvantage` 引用同一 helper；`threat.ts::closeAlignedDuelEnemy` / `alignedDuelShotEnemy` 内联同式。power 仍先行排除，等频通过。
- **验证**：新增 `tests/nn/rule-ai-fire-rate-duel.test.ts` 5 条（先红：撤掉四处判据时 4 fail / 1 helper 正例绿；修复后 5/5）。满池 `tmp/rule-hard-s03-t91-firerate-full.jsonl` = **1942/2100**，与上一候选 `v1` **逐局零翻转**（本改动在当前 classic35/hard 下无行为差异：power 已排除、fast 与 0 星玩家等频、basic/armor 更慢），对基线 1942 净 0；目标局 id=912 仍 `stage_clear@5958 k20 lives3 baseAlive=true`。
- **门禁**：`bun run check` exit 0（3979 pass / 9 skip / 0 fail）、`bun run build` exit 0、`freeze:check` `FROZEN-SIGNATURE OK`（`e963eb04…`）。未 commit/push/add。

### 2026-12-28 Rule AI：对枪判据全面去 kind 化——power 类型判断改为开火频率比较（满池 1942 不变，未 commit）

- **用户口径（为 mod 铺路）**：以后可能新增敌车类型或调整 power 数值，所有「对枪/火力优势」判据不得再写死 `kind === 'power'`，一律用 `fireCooldown` 比较（目标间隔不短于玩家才可对枪）。power 只是当前射速最快的那类，不是特权语义。
- **改动**：`soloDuelAdvantage`、`duelOkAtCell`、站位评分 `muzAllow===0` 分支（stance-eval）、`singleNonPowerLaneCover(Tank)`、`duelAlignDir`、`closeAlignedDuelEnemy`、`alignedDuelShotEnemy`、`closeDuelAlignDir`（threat）、`duelAdvantage`/`pickShootTarget`/`duelBlocked`（goal-shoot）、`uncoveredMuzzles`（shoot-stance）、`southLandingDuelCell`（south-lane）、`powerLaneBandAt`/`powerLaneCoversAt`/`stepEntersPowerLane`/`planLaneDuelAlign`（duel-timing）、`deadEndReverse` 伏击位（stance-selector）共 15+ 处；统一语义 = 「敌车开火比玩家快 ⇒ 不对枪/不压制错」。对基地伤害估算等物理量仍按 kind 的 `resolveProfile(...).firepower`（那是基础数值，不是决策判据）。
- **测试**：`rule-ai-fire-rate-duel.test.ts` 增「power 调慢仍可对枪 / basic 调快不可对枪」mod 场景；`g24-fixes 问题4` 由 `armor.kind='power'` 改为 `armor.fireCooldown = p.fireCooldown - 100`。全绿。
- **验证**：目标局 id=912 仍 `stage_clear@5958 k20 lives3 baseAlive=true`；满池 `tmp/rule-hard-s03-t91-nokind-full.jsonl` = **1942/2100**，对上一版逐局 10 负 / 10 正、净 0（差异来自高星玩家已压过 power 的基础间隔、部分精英 fast 更快），对 HEAD 基线 1942 净 0。门禁：check 3980 pass/0 fail、build exit 0、freeze `FROZEN-SIGNATURE OK`。

### 2026-12-28 hard-s34-base-l3-t25-seed43895768（满池 id=1713）回防南向走廊（未 commit）

- **用户口径**：第 908 tick player 要截击西侧南下敌车 `#13`，却钻进中路死胡同再开墙，随后被 `#13` 在底行击破砖墙、环墙、基地；从上半区回防应找最快捷的南下通道，不乱开墙——本场景向西走约三格即有已打通的南向走廊可达底行截击 `#13`。
- **回放基线**：`verify-replay` OK / `hash=ok`；基线闭环 `gameover@1523 k4 lives3 baseAlive=false`（`tmp/trace-s34-t25-base.jsonl`）。t886 目标已切 `HUNT id13`，但 `southReturnWorthy` 因满血基地+非 urgent 判 false，站位落入 `mid-lane-post` 的 `(12,13)` 死胡同；t937 后 `sticky` 朝 `(0,10)` 开砖 `(11,12)/(11,13)`，#13 到底行拆家。
- **交付（4 个源文件）**：
  1. `exec/stance-selector.ts::trySouthRushBlock`：仅在 `midLanePostMapEligible`（中路无钢 + 全图 ≥4 砖，空场 arena 不触发）且目标为 `southStrikeThreat`、玩家在上半区或已在 `south-rush-block` 回防途中时，立即去底行封路格（不等基地掉血/冲刺距离门）；回防承诺持续到抵达底行；当前目标为中路 ST 无侧向封路格时，回退选全场最紧迫（`southRowsToBottom` 最小）且有合法封路格的 ST，不被刚出生中路 ST 拉走。
  2. `goals/mid-lane.ts`：抽出 `midLanePostMapEligible(world)` 与 `midLanePostCell` 共用同一地图门槛。
  3. `exec/drive.ts::replan`：`south-rush-block` 回防期间关掉 `lowerHalfRoute`（避免「少走上半区格」的 4096 偏置逼玩家凿砖直下，交回普通 A* 砖代价 5 选已打通走廊）；`driveImpl` 转向 snap 对齐从冰冻期扩展到 `south-rush-block`（西行到格边界不提前转南 snap 回砖列）。
  4. `goals/target-priority.ts`：多 ST 就近竞争排除中心行 `< SOUTH_STRIKE_MIN_ROW` 的北端新 ST（与 tier 入口同门），防刚出生 ST 抢走已逼近底行的主 ST。
- **门 A（回放接管）**：`tmp/takeover-replay.ts <replay> 885`（按录制输入重放到 885 拍再交 Rule AI）由 `gameover@1523 k4 base0` 转 `stageclear@5802 k20 lives3 base120`；满池闭环 id=1713 `stage_clear@6620 k20 lives3 baseAlive=true`，t886–1139 全程 `south-rush-block` 沿西向走廊南下、0 次玩家凿砖，随后 DEFEND 底行截断 #13。
- **门 B/C（满池 2100 AOT，`--seed0 43895720 --jobs 8`）**：基线 `tmp/rule-hard-s03-t91-nokind-full.jsonl` **1942/2100** → `tmp/rule-hard-s34-t25.jsonl` **1952/2100（净 +10；WL46 / LW36；WW1906 / LL112）**；`gameover` 157→147、玩家承伤 420604→416758、beHit 914→890；S34（Battlement）43→45/60。
- **测试/门禁**：新增 `tests/nn/rule-ai-s34-t25-fixes.test.ts` 4 条（干净 HEAD 4 红 → 终稿 4 绿，45 expect）；`bun run check` 3983 pass / 10 skip / 0 fail；`bun run build` exit 0；未 commit/push/add。

---

## 2026-12-28 hard-s03-base-l1-t45-seed43895733（问题1 t374 错半格换血 6 版满池全负否决归档 + 问题2 t1679 底行截击竞速捡道具）

> 录像 `reports/replays/hard-s03-base-l1-t45-seed43895733.replay`（stage 2 Steel Fortress / seed 43895733 / `verify-replay` OK `hash=ok` `gameover@2682 k=4 lives=1 baseAlive=false`）。与满池 `id=457`（stageLocal 2、seed 43895733）逐字节同局。当前基线 HEAD `a823e97f`（满池 **1952/2100**，`tmp/rule-hard-s34-t25.jsonl`）。本条 Rule AI 口径进本文档，不进 `DECISIONS.md`。

### 一、问题1（t374 附近「安全位往西挪半格进 #13 火线，错半格换血被击伤」）诊断与 6 版实现否决记录（§5 启发式负臂否决，防第 7 次重开）

#### 精确根因链（逐拍像素 + 写入调用栈实证，非猜测）

- **起点确实安全**：玩家位于 `x=128.0, y≈194`（整格线对齐），`laneCoverCountOnBox(player)=0`（无敌人火线覆盖）；敌车 `#13` 在 `x=96.0` 朝 `down`，炮口弹线在 `x≈109..115`（弹体 6px）。
- **为何向西挪 16px（半格）**：玩家正在执行 SHOOT `alignV3` 的 hop 目标（token 为 `GOAL_NAVIGATE` + `stanceHop:true` + `exactCell:true`），其 `goalCell=(6,13)` 像素左上角 `x=6*16=96` 与 `#13` 同列，且**该目标格 2×2 车体矩形本身已被 `#13` 炮口火线覆盖（`enemyLaneCoversBox=true`）**。A* 路径首步为 `left`，`drive.ts` 路径段 `setMove('left')` 把玩家从 f363–f374 一路拉到 `x=114.8`。
- **为什么此前多轮修法拦不住**：
  - `shouldWaitForTurnLane`（上次 `d5d4ff24` 修改）第一句限 `goalType===GOAL_HUNT || GOAL_ATTACK`（排除 SHOOT 与 hop 的 `GOAL_NAVIGATE`），且只管「垂直↔水平转向」不管同轴横移；`iceLaneGuard` 只管冰面；`safetyMove` 只管特定 HUNT——普通地面 SHOOT hop 的横移步完全无火线进入门。
  - 上游选位层 `pickLosStance` 用 `duelOkAtCell`（`predict/stance-eval.ts:78`）过滤火线：只要单炮口 `fireRateNotSlower(player, e)`（射速不短于玩家）且 `cellCanHit`（能命中敌车 32px 车体）就允许选入——**未检查弹带对齐（`laneAlignedAt` ≤2px）**，弹带错开 16px 时子弹能蹭中车体却撞不上敌弹（无法对消）。
- **致命一击（f387–f390）**：玩家 f375 开第一枪（打中 `#13` 105 伤）后进入约 48 拍枪膛冷却；转向 `up` 使引擎把 `x` snap 到 `112` 卡进弹线内；冷却期 `tryDirectFire` 仍反复 `setDraftMoveDir(null)`/`forceMove('up')` 让玩家原地按住预瞄对枪（实际一发也打不出）；f387 `evade` 给出的向右脱离被转向冷却/`forceMove` 打断，f390 被 `#13` 弹擦中左边缘扣 100 血（hp 263→163）。

#### 6 版实现的实验与满池裁决矩阵（判腿只认满池 2100 AOT，基线 1952）

| 版本 | 机制落点与做法 | 固定帧接管 / 单局闭环 | 满池 2100 净胜 | `gameover` 变化 | 机制性失败原因（已定位） |
|---|---|---|---|---|---|
| V1 路径单步拦停 | `drive.ts` 路径段对 SHOOT（含 hop）/自由 HUNT 调 `stepEntersEnemyFireLane(dir)` 为 true 时 `setMove(null)` | t355/360 接管 0 掉血、目标局转胜 | **1902（−50，WL162/LW112）** | **+51**（147→198） | 目标格本身在火线上，A* 下拍仍指同一路径 ⇒ 原地罚站死锁：全池 `stop` 均值 1705→**2092（+388 拍）**，虽受击 `beHit` 890→869 减少但敌车趁玩家停住绕路拆家（+51） |
| V2 源头拒 hop 改原位 token | `shootOrHopTok` 检测落点在火线时改返回 `makeShootTok(pcIdx)`（伪造当前格原位 token） | t355/360 接管 `maxLeftRun=1`、0 掉血 | **组合 1922（−30）**，相对同期 P2 单独贡献约 **−25** | **178（+26）** | 发出的 token.cell 与 planner 局部 `spotCell` 不一致，污染 SHOOT 锁存/预期状态机（且手动替换绕过原换位的冷却语义） |
| V3 `duelOkAtCell` 弹带对齐门 | 火线选位候选额外要求与敌车弹带差 ≤2px（`laneAlignedAt` 口径） | — | **组合 1945（−7；较同期 P2-only 1950 为 −5）** | **154（+7）** | 缩窄了 `fireRateNotSlower` 允许的对枪位供给，正常对枪清理窗口减少（击倒数、拆家上升） |
| V4 `tryDirectFire` 冷却期不站定 | `!ready` + 在目标火线 + 弹带未对齐时 `return false` 交回原路径 | **t355/360 接管仍掉血 100**（交回 A* 后继续往西走到 x≈64 深入火线） | 未达满池（接管未消症） | — | 不拦路径时 A* 依然把玩家往弹线格拉，消不了症状 |
| V5 扩用停转 latch 等变体 | 追车途中的「停住等转回」类保护 | 接管停步拍数与翻转次数上升 | — | — | 把位移代价换成原地停等挨打 |
| V6 原生 `exitShoot()` 退出转 HUNT | `emitShootHold` 落点在火线时走原生 `exitShoot()`（带 `shootCooldown`）+ 发 `hunt` | 目标局闭环转胜；t355/360 接管 0 掉血（t0=374 接管掉 100） | **组合 1931（净 −21，WL61/LW40）** | **169（+22）** | 原生退出虽消除了 V2 状态错位与 V1 罚站，但「退出 SHOOT 转 HUNT」在满池尺度上让大量应站守清理的局放弃火力窗口，基地暴露（`gameover` +22、击杀 −128） |

**否决结论（硬规则 §5 / §6.6）**：六版覆盖了「路径拦步停等、改 token 落点、选位源头过滤、对枪提交门、原生退出转 HUNT」全部机制层，**无一例外在满池增加 `gameover`（+7～+51）且胜率净负**。这证明在 `d5d4ff24` 确立的 `fireRateNotSlower` 对枪生态下，「SHOOT / 自由 HUNT 安全位不进入敌车火线」作为通用规则与 SHOOT 清敌守基地能力存在结构性冲突——单局/接管看起来消症是以全池拆家为代价换来的。**P1 代码已全部从 `src/` 剥离，不交付。** 后续再开此题必须先与用户重新对齐一个**不作用于 SHOOT 常规对枪/选位层**的新边界，禁止第 7 次重开上述三类宽门（禁火线选位 / 半路拦停 / 退出 SHOOT）。

---

### 二、问题2（t1679 底行等待截击 southStrikeThreat 时竞速应捡尽捡）实现与验收读数

#### 根因与现场数值

- **现场（t1679）**：玩家 `P(272,384)` 在底行（`southRowsToBottom=0`）、`moving=false` 原地截击等待，策略 `bottom-row-priority`（触发于 `baseHp=20≤70` 且 `southLanePriorityThreat`），注入目标只有 `HUNT #22`。
- **道具 `#271` 与目标距离**：道具是 `frenzy`（狂暴，中价值 `MEDIUM_VALUE_PICKUPS`）在 `(336,384)`（玩家正东 64px、同一行），BFS 单程仅 **3 格**，纯走往返约 **88 拍**；目标敌车 `#22` 在 `y=175`（`speed≈0.98`）南下潜入底行（`y=384`）还需 **~212 拍**——**往返 88 拍远小于到底行 212 拍**。
- **为何不动**：`DEFEND_VALUE_PICKUPS`（`goal-pickup.ts:160`）只有 `freeze/bomb/fence/emp`，不含 `frenzy`；常规 `safeDefendPickup`/`bestPickup` 在威胁/受损基地分支不选它，且 `southStrikeDemote` 会把中低价值 PICKUP 降为 `priority=-1` 压到 HUNT 之后 ⇒ 目标层没有发出让 AI 去捡的 PICKUP，站位器一直把它钉在守格上（基线接管要到 **+368 拍**才去捡）。

#### 交付的最小实现（2 个 `src` 文件）

1. **`src/ai/rule/goals/goal-pickup.ts`**（`bottomWaitRacePickup(world, player, threat)`）：
   - 玩家门槛：存活且在底行（`southRowsToBottom(player) <= 0`），且当前 2×2 站位不被敌车火线覆盖（`laneCoverCountOnBox === 0`）；
   - 目标门槛：`threat` 存活、`dir==='down'`（正南下潜入）、`southStrikeThreat(world, threat)` 且未到底行；deadline = `(BASE_POS.row*CELL - threat.y) / max(0.3, threat.speed)`（目标敌车潜入底行时间）；
   - 道具门槛：存活、`pickupAllowedForTank`、**排除低价值 `LOW_VALUE_PICKUPS`（`boat/repair/mine/decoy`，不为雷/船离开截击位）**、像素中心距 ≤8 格内 BFS `wd≤8` 可达、去程最短路经现有 `pathSafeToPickup` 验证安全、单程耗时用现有 `pickupReachTicks`；
   - 竞速不等式严格按用户公式：**`roundTrip = 2*pickupReachTicks <= reachBottomTicks`** 取耗时最小者返回 `PickupTarget`。
   - **自锁无状态**：`2*pickupReachTicks` 随玩家向道具走近单调减小，故发出去后下一拍仍满足不等式不会中途折返；道具捡到后 `pu.alive=false` 立即返回 `null` 自动切回 HUNT 截击——零 latch、零模块状态。
2. **`src/ai/rule/goals/goal-planner.ts`**：在 PICKUP 块末尾、**仅当常规分支 `pickup === null`**（原规划没给玩家安排任何拾取，玩家确实在干等）时，用 `bottomWaitRacePickup(world, player, best)`（`best` 即当前主 HUNT 目标敌车）补发 `priority: 1` 的 `GOAL_PICKUP`：不被 `southStrikeDemote` 降级，排在主槽先捡；不覆盖已有 PICKUP 决策。

#### 验收读数与待用户裁定项（如实报告：满池净 −2，未达双门净 ≥0）

- **先红后绿与非 vacuous**：`tests/nn/rule-ai-s03-t45-fixes.test.ts` **3 条**（纯手工固定 seed 布景、不读本地录像）：正例 `frenzy` 同构发 `priority=1` PICKUP（基线**红**）+ 时间不够不捡（基线**绿**）+ 低价值 `decoy` 不强捡（基线**绿**）。干净 HEAD 树 **1 红 2 正例绿**，工作树 **3/3 绿**。
- **同世界固定帧接管（t0=1679，`RuleAIInput` 接管）**：终稿 **+29 拍即捡到 `frenzy` 道具并回到守位**，`base` 期间不掉血、700 拍内存活；基线前 160 拍原地不动、拖到 **+368 拍**才去捡。
- **目标局 `id=457` 满池闭环**：在满池 jsonl 中由负转胜（在 gained 列表里）。
- **满池 2100 AOT（`--seed0 43895720 --games 2100`）**：`tmp/rule-hard-s03-t45-p2-v3clean.jsonl` 为 **1950/2100（净 −2 / −0.095%，WL 4 / LW 2，全池仅 6 局翻转）**；`gameover` 147→149（+2），**玩家受击 `beHit` 890→890（完全不变）**，击杀 40,668→40,678（+10）。负翻转仅 `352,1430,1482,1549` 4 局，正翻转 2 局。
- **收窄轨迹记录**：初版不限道具类型满池 1947（−5，WL11/LW6，gameover +5，含捡 `mine/boat/decoy` 负翻转）；去低价值后为 1950（−2）；进一步收窄 `maxWalk=3` 会把正翻转 `LW` 也压成 0（连 `id=457` 都失去转胜）已否决还原。当前代码与 `p2-v3clean.jsonl` 逐字节对应。
- **交付边界说明**：按 §5 严格启发式双门，P2 满池为 −2（−0.095%，统计噪声级但非净正）——它是用户指定战术规则且完全治好了目标场景症状（接管与目标局均验证），故**代码留在工作树由用户拍板是否接受这 −2 换该行为（或要求继续收窄/撤下）**，不隐瞒为「满池无倒退」。门禁已全绿：`bun run check` **3988 pass / 0 fail**，`build`、`freeze:check`（`e963eb04`）均过。未 commit / push / add。

#### P2 负翻转收口终稿（2026-12-28 追加，用户指令「先收问题2 的负翻转。后面再专题才处理问题1」）

- **4 个负翻转的精确机制**（官方 `rule-pool-debug trace` 干净基线树 vs `p2-v3clean` 逐拍对齐，6 个翻转局 trace 长度/outcome 与满池 jsonl 100% 一致）：
  - 全部 6 局都在注入后 **9–44 拍内干净捡到目标道具**，且捡取窗口内基地血量未掉——`352/1430/1482/1549` 的败局来自**捡完回位后的站位/目标序列扰动**在数百拍后的放大，而非「捡道具当场基地挨弹」。
  - 类型分布：3 个负翻转来自非火力中价值道具（`1430`/`1482` = `tank`，`1549` = `guard`），它们在宽口径下 **0 正翻转**；第 4 个负翻转 `352`（`frenzy`）首次触发时目标到底行估计行程 `reach=103.7`（其基线轨迹全部 73 个触发点的 `reach` 上限即 **103.7**），处于已逼近底行的临界截击窗口。
- **收窄方法（可证明的精确子集预言机 + 官方满池复核）**：`bottomRacePick` 是纯函数补位、零副作用；在干净基线树上只加只读日志跑满池（2100 行与基线 1952 逐行 0 差异），得到基线轨迹上全部宽口径触发局 **仅 17 局（T_base）**。纯合取收窄在非 T_base 局轨迹必与基线逐字节相同 ⇒ 用 `--ids T_base` 重跑并合并基线行即可秒级精确评估候选（先用未改代码验证精确复现 `p2-v3clean` 的 1950 与 WL4/LW2），最终再跑官方完整 2100 满池确认。
- **终稿两道窄门**（叠加在原 `pickup === null` + `dir==='down'` + 排除低价值 + 安全最短路 + `roundTrip ≤ reachBottomTicks` 之上）：
  1. `BOTTOM_RACE_PICKUPS = {'frenzy','star'}`（`goal-pickup.ts`）：只抢直接火力增益道具（射速/升星火力直接服务截击与清场），不为 `tank`/`guard` 等非火力增益离开截击位。数学保证原 `tank`/`guard` 专属触发局 `{1430,1482,1549,...}` 零触发回基线。
  2. `reachBottomTicks >= 120`（`goal-pickup.ts`，2 秒从容窗口）：目标估计到底行行程 <120 拍时不再为道具离开守位。保证 `352`（上限 103.7）在基线轨迹零触发回到基线胜局；而 `457`（首触发 318.7，第 33 拍捡到）、`908`（基线最低 136.8，第 29 拍捡到）与目标录像 `t1679`（212–233）触发后轨迹与宽口径完全一致。
  - 排查中排除的伪窄门：`stCount===1`（目标录像 t1679 本身就有 **2** 个 `southStrikeThreat`：`id3 srb15 / id23 srb14`，加此门会杀掉目标场景，未采用）。
- **官方完整满池结果**：`tmp/rule-hard-s03-t45-p2-final.jsonl` = **1954/2100（较基线 1952 净 +2，WL=0 / LW=2，负翻转清零）**；`lost ids` 空，`gained ids = 457, 908`（`id=457` `stage_clear@6418`）；`gameover` 147→145（−2）、击杀 40668→40690（+22）、玩家受击 `beHit` 890→888（−2）。`t0=1679` 接管仍 **+29 拍**捡到 `frenzy`、基地血量 20 全程不掉。
- **测试与门禁**：`tests/nn/rule-ai-s03-t45-fixes.test.ts` 扩至 **6 条**（新增 `star` 正例、`tank` 非火力排除、`reach≈102.6<120` 临界窗口排除）：干净 HEAD 树 **2 红（两个正例）/ 4 绿（全部负向对照）**，工作树 **6 pass / 0 fail**。门禁：`bun run build` exit 0、`bun run check` **3991 pass / 0 fail**、`bun run freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`。问题1 维持否决剥离、不在 `src/` 中。未 commit / push / add。

---

## 2026-12-28 s03-t45 问题1 专题：用户重开 P1 并给三条明确口径（终稿满池 1957，净 +3，未 commit）

> P2 已先行提交 `bacd359a`（满池基线 **1954/2100**，`tmp/rule-hard-s03-t45-p2-final.jsonl`）。用户在 P2 之后明确重开问题1，给出三条新口径（覆盖上文 P1 否决节中「不再重开」的旧备忘）：
> R1「shoot 选位原则上不应该在敌车的前进方向上」；
> R2「仅当 player `fireRateNotSlower` 且能算出敌车 cooldown，切入不会受伤时，允许 HUNT/SHOOT 切入敌车火线」；
> R3「≥2辆敌车同时南下且它们所在列能进入下半区时，不应尝试北向 shoot，可在下半区找合适位置等敌车进入火线时横向 shoot」。
> 回放 `verify-replay` 复核 `[OK]` `hash=ok` `gameover@2682`。

### 交付代码（6 个 `src` 文件，未 commit）

1. **R1 选位源头过滤**：`predict/stance-eval.ts::inEnemyAdvancePath`（候选 2×2 左上坐标与敌车行进轴对齐偏差 ≤4px、且候选中心严格在敌车当前 heading 前方的直线走廊；贴边擦碰 1px 的侧翼位不算）。接入 `goals/shoot-stance.ts` 三个 SHOOT 选位器（`pickStanceCell` / `pickSnipeStance` / `pickLosStance`）的 `duelOkAtCell` 过滤之后（不动通用 `duelOkAtCell` 本体，避免破坏 `fire-rate-duel` 契约）。**R1 单独满池 `tmp/rule-p1-armA2.jsonl` = 1956（净 +2）**。
2. **R2 火线切入许可**：`predict/duel-timing.ts` 新增 `enemyCooldownComputable(e)`（AI `fireTimer` 有限，或 `nextFireInterval>0` 且 `lastFire` 有限，否则判为不可算拒绝切入）与 `laneEntryDuelAllowed(world,player,e,dir)`（`fireRateNotSlower` + cooldown 可算 + `!stepWouldBeHit(dir,40)`）；`predict/threat.ts::stepEntersEnemyFireLane` 增加可选第 7 参 `allowLaneEntry` 回调（许可车走对齐块，其余按普通火线拦截）；`exec/drive.ts` 在原有 `laneEntryGuard` 的 `GOAL_SHOOT` 分支把许可切到 `laneEntryDuelAllowed`（HUNT 保持原 `stDuelTarget` 口径）。
3. **R3 纯横向据守**：`goals/south-lane.ts::lowerHalfGuardCell` 删除「北向 shoot 位（错半格 + 障碍挡敌火）」fallback ② 及私有函数 `southWaveNorthShotOk`，`lower-half-guard` 只在下半区选安全横向射界位，无横向位返回 null（交回原策略链）。旧 `tests/nn/rule-ai-s03-t91-lower-guard.test.ts` 的「北向 fallback」用例被用户 R3 新口径覆盖，改写为断言无横向射界时不选北向位。

### 满池裁决矩阵（全部满池 2100 AOT，对 P2 基线 1954）

| 版本 | 机制范围 | 满池净胜 | `gameover` | 玩家受击 | 裁决/读数 |
|---|---|---|---|---|---|
| R1 宽走廊重叠（1px 擦边也算） | `shoot-stance` 过滤横向盒重叠 | **1938（−16）** | 145→162 | 873 | 误杀贴边侧射位，收窄为 ±4px 对齐线后转正 |
| R2 宽 laneEntryGuard 拦路径（去南下豁免） | drive 路径步 HUNT/SHOOT 拦入 | **1886（−68）** | 213 | 784 | 玩家少挨弹但拦截窗口被停步断掉，拆家 +68，否决 |
| R3 全局禁 `'up'` 枪 + 北向位删除 | `tryDirectFire` wave≥2 全局禁 up | **1902（−52）** | 198 | 1014 | 禁令无横向落点配套且在途即时枪被误杀，否决 |
| 仅新对枪许可放宽（含非 ST）无 hop | `laneEntryDuelAllowed` 覆盖 HUNT 非 ST | **1927（−27）** | 172 | 972 | 放行非跟踪车火线使玩家多挨 84 弹，否决 |
| 仅 `hopShootFire` 纳入原 laneEntryGuard | drive hop 路径步拦入 | **1933（−21）** | 165 | 824 | 少挨 64 弹但 hop 拦步/锁存活锁拆家 +20，否决 |
| 干净 R3（无 band 放宽、`lowerHalfGuard` 内禁 up） | `lowerHalfGuardCell` 纯横向 + 策略内禁 up | **1944（−10）** | 155 | 925 | 单独 −10；后续发现禁 up 在在途段误杀即时枪 |
| **N1 = R1b（±4px）+ R3c（纯横向位，不动 fire-control）** | R1 + R3 | **1957（+3，WL45/LW48）** | 142 | 882 | **净正底座**（`tmp/rule-p1-n1.jsonl`） |
| `laneTiming` A* 火线格成本 4 / 8 / 16（叠 N1） | `--rule-exec-json` 零改码三档 | 1924 / 1923 / 1907（−30/−31/−47） | +31/+32/+47 | — | A* 绕开热火线格加长回防路径同样净负，否决 |
| R2e：`tryDirectFire` 选完 `bestDir` 后遇火线弃权返回 false | 后置拒枪 | **1934（−20）** | 166 | 900 | 整枪不开丢 DPS 放敌拆家，否决 |
| M1 / 单变量 `prevHopMuzzled` planner 在途 hop 解锁 | `goal-planner` 不再锁存弹带内 hop 格 | 1922（−32）/ **1937（−17）** | 178 / 163 | 814 / 852 | 虽在 t0=360 接管消症（0 掉血杀 #13），满池仍因丢掉 SHOOT 清理窗口拆家否决 |

### 终稿验收与如实边界

- **终稿 = N1 + R2d（`laneEntryGuard` 的 `GOAL_SHOOT` 三条件许可）**：官方完整满池 `tmp/rule-hard-s03-t45-p1-final.jsonl` = **1957/2100（较 1954 净 +3，WL 45 / LW 48）**；`gameover` 145→142、击杀 40690→40687、玩家受击 888→883。`t0=1679` P2 接管不受影响（仍 +29 拍捡 `frenzy`）。
- **必须明示的边界（不隐瞒）**：
  1. 终稿里 R2 的 SHOOT 许可分支在 2100 满池中**相对 N1 只改变了 2 局的 ticks、0 局胜负**（终稿 +3 全部来自 R1 + R3）；HUNT 的 `laneEntryGuard` 许可仍是基线 `stDuelTarget` 逻辑（其中本已含 `fireRateNotSlower` 与 `stepWouldBeHit` 检查，未额外加 `enemyCooldownComputable`）。
  2. 固定帧接管 `t0=360`（从录像安全点接管）在终稿下仍会往西进 `#13` 弹线掉血 100（`minX≈109.8`）；`laneEntryGuard` 扩到 `stanceHop` 或 planner 在途解锁虽能在接管中做到 `0` 掉血并反杀 `#13`，但满池净负 −17～−32（见上表）。三种机制层在现有 `fireRateNotSlower` 对枪生态下都呈现「玩家保命、基地失守」的结构冲突。
- **测试与门禁**：新增 `tests/nn/rule-ai-s03-t45-p1-rules.test.ts` **11 条**（干净 HEAD **5 红 / 6 正例对照绿**，工作树 **11/11 绿**）；同步更新 `tests/nn/rule-ai-s03-t91-lower-guard.test.ts` 北向 fallback 用例。`bun run build` exit 0、`bun run check` **4002 pass / 0 fail**、`bun run freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`。未 commit / push / add（留工作树待用户拍板方向）。

### 收口裁定（用户 2026-12-28 拍板：「只保留 R1+R3 并提交，R2 留后」）

- 上文 N1+R2d 中的 **R2 代码已全部撤出**：`exec/drive.ts`、`predict/duel-timing.ts`、`predict/threat.ts` 均已还原到 HEAD，零 `laneEntryDuelAllowed` / `allowLaneEntry` / `enemyCooldownComputable` 残留（避免交付一个满池只碰 1–2 局的近空转规则壳）。R2 及其 12+ 版强拦尝试（`gameover` 全部 +10～+68、玩家保命但基地失守）保留在上表与本文档中作为**后续 R2 专题的否决防重开基线**；后续 R2 若再攻，候选新线索是 `exec/controller.ts:411–412` `firing` 期间 `draftPreview !== fireAimDir` 时 `setDraftMoveDir(fireAimDir)` 的预瞄位移通道。
- **最终交付 = 纯 R1 + R3**（与已验证满池 1957 的 `tmp/rule-p1-n1.jsonl` 逐字节同源代码）：仅改 `src/ai/rule/predict/stance-eval.ts`（`inEnemyAdvancePath`）、`src/ai/rule/goals/shoot-stance.ts`（三选位器过滤前进线格）、`src/ai/rule/goals/south-lane.ts`（`lowerHalfGuardCell` 去北向 fallback），外加 `tests/nn/rule-ai-s03-t91-lower-guard.test.ts`（按 R3 改写北向 fallback 用例）与 `tests/nn/rule-ai-s03-t45-p1-rules.test.ts`。
- **测试契约**：`rule-ai-s03-t45-p1-rules.test.ts` 收束为 **5 条**（R1×2 + R3×3）：干净 HEAD **3 红（全部正向规则断言）/ 2 绿（R3 横向正例对照）**，终稿 **5 pass / 0 fail**。
- **提交前终稿实测复核**：官方完整满池 2100 AOT `tmp/rule-hard-s03-t45-p1-r1r3.jsonl` = **1957/2100（较 1954 净 +3，WL 45 / LW 48，gameover 145→142、击杀 −3、玩家受击 888→882）**，与先前 N1 池 2100 行 `ticks/win` **0 行差异**；`bun run build` exit 0、`bun run check` **3996 pass / 0 fail**、`bun run freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`、`tools/check-decisions.ts` OK。R2 代码 0 残留。

## 2026-12-29 hard-s34-base-l2-t49-seed43895747（stage 33 Battlement / hard / seed 43895747 / 池内 id=978）

- **录像**：`reports/replays/hard-s34-base-l2-t49-seed43895747.replay`（verify-replay OK/hash=ok）。基线（`bec7b97c`）`gameover@2937 k=4 lives=2 base=0`；终稿 `stage_clear@6152 kills=20 lives=5 baseAlive=true damage=306 powerUps=7`。
- **问题①（t1955 赶往 defend 目标 #6 进入 #7 火线，停 7 拍 → 被击中 → 上下摇摆）**：
  - 根因：`applyPlayerBulletIntercept` 在转向/开火冷却未好时仍无条件写 `committedMoveDir=plan.faceDir`（t1972–1978 原地停 7 拍）；旧 `urgentDefendReturn` 只在基地残血（≤70）时才关在飞弹闪避，满血时仍触发横移，t1979 被在飞弹命中。
  - 用户口径（2026-12-29）：赶往 defend 路上，没有安全路径就一路猛冲，不要考虑闪躲；仅在敌车炮弹还远、来得及转弯开火对消时开一枪，开火后马上继续赶去防守。
  - 修复（终稿）：玩家 `defendTravelMove`（`player && currentGoalDefend && !standingAtGoal`）且**无安全横移路径**（`plan && !plan.escape`）时，`evadeProposal`/`dodgeProposal` 不进入任何闪避（仍存在安全横移路径时保留旧避弹，守卫保持旧契约）；`applyPlayerBulletIntercept` 在该段只在 `fireReady && turnWillCommit && plan.fireTick>0 && plan.hitTick-plan.fireTick>=2` 时进入旧守卫并开一次对消枪，并登记 `travelTurnFireDir/ReturnDir` 交给现有 `travelTurnFire` 原语；不能开火/余量不足时直接返回、不改写朝向不刹停。非 defend 上下文保持原语义。
  - 目标录像实测：t1972–1978 保持向右赶路（不再停 7 拍），t1979 向左开一枪对消，t1980–1990 等转向冷却，t1991 起继续向右；不再被 #7 炮弹命中。
- **问题②（t2090 起重生后在出生点原地发呆直到基地被拆）**：
  - 根因：t2029 战场（Battlement 已毁砖）敌车位于基地右侧底行、玩家在左侧出生点；`bottomRowInterceptCell(..., 24, true)` 在 24 格走位半径内找不到威胁侧底行拦截格，② 退化返回玩家脚下格 (8,24)；`tryBottomRowLane`/`tryBottomRowPriority` 只验 `row>=24` 就采纳，`goalCell` 被玩家 2×2 足迹覆盖 ⇒ `standingAtGoal=true`、drive 空路径 HOLD，直到 spawnTimer 结束仍不动。
  - 修复：`stance-selector.ts` 新增 `bottomBlockUseful`（`cellCanHit` 威胁 / `sealsLaneAt` 封路 / 位于威胁所在一侧相对基地）；`tryBottomRowLane` 与 `tryBottomRowPriority` 拒绝「被玩家 2×2 足迹覆盖且不 useful」的退化格，非覆盖旧 fallback 格保持原契约。
  - 目标录像实测：t2129 spawnTimer 归零，t2130 即向左离开出生点（`goalCell=(19,19)`、`pathLen=26`、`move=left drive`）。
- **测试**：新增 `tests/nn/rule-ai-s34-l2-t49-fixes.test.ts` 6 条（干净 HEAD 6 red → 终稿 6 green：无安全横移路径不闪避/守卫旧契约、转向冷却未好不改向、远弹对消枪+回程、近弹余量不足不接管、t2029 退化格不采纳、重生闭环离开出生点）；同步更新 `tests/nn/rule-ai-s24-t74-fixes.test.ts` 紧急回防在飞弹口径（有安全横移路径旧闪避保留；无安全路径由 s34-l2-t49 用例覆盖）。
- **满池（2100 局，seed0=43895720，`tmp/rule-s34-v3.jsonl`）**：**1963/2100（基线 1957，净 +6；新胜 21 / 负翻转 15；gameover 136、玩家受击 874、击杀 40751、dmg 406312）**。较基线胜率不降且上升；beHit 882→874、gameover 142→136。
- **全负翻转分析（V2 的 42 局 → 终稿）**：
  - V2 42 局归因：28 局为 A 缺陷（回防无差别关闪避，连有安全横移路径也猛冲）、10 局为 controller（对消枪绕过旧 perp/步点守卫并抢早 1 拍）、4 局为 B 站位改动（562/747/785/1507）。
  - V3 两项收紧：① A 仅在 `plan && !plan.escape`（无安全路径）关闪避；② controller 仅在不能开火/余量不足时早退不改向，能开火时回落到旧守卫再开对消枪（不再抢横移绕步的方向盘）。结果：**42 局中 29 局修复转胜**，13 局仍负 + 2 局因收紧新负（11/562）。
  - 终稿剩余 15 局归因（全部有 arm 隔离/轨迹佐证）：**7 局 controller 行为/时序**（74/271/754/870/1319/1538/1734；trace 74 首分叉 t1569 对消枪比 HEAD 早 1 拍、t1658 挨 100 伤；trace 271 首分叉 t4223 旧版 `up force` 停步改写被取消后按用户口径猛冲；属用户口径新旧时序蝴蝶效应）；**4 局 B 站位修复副作用**（562/747/785/1507；trace 747 t2036 旧版退化为脚下 (8,24) HOLD、终稿改走 pick-stance，属同一发呆机制修复的必然改道）；**3 局 A 剩余**（637/803/1993，无安全路径仍关闪避但未转胜，属蝴蝶效应）；**1 局 A 条件化新负**（11；有安全路径保留旧闪避后未胜）。以上保留局均为确定性轨迹差异，非新机制缺陷；整体净 +6 已覆盖。
  - 已否决：旧 C 组合（非 defend `canFireNow` 改写 + 无条件在飞弹门豁免 + 对消绕过旧守卫）1930（−27）；B 严格版（`bottomBlockUseful` 一律要求 useful）1953（−4）；V1 带门豁免 1951；V2 1951（−6）。
- **门禁**：`bun run build` exit 0、`bun run check` 3995 pass / 16 skip / 0 fail、`bun run freeze:check` exit 0（log clean）；未 commit / push / add。

## 2026-12-29 hard-s34-base-l2-t67-seed43895735（stage 33 Battlement / hard / seed 43895735）

- **录像与满池**：`reports/replays/hard-s34-base-l2-t67-seed43895735.replay`。基线（`tmp/rule-s34-v3.jsonl`）**1963/2100**；终稿（`tmp/rule-hard-s34-l2-t67-v5.jsonl`）**1969/2100（净 +6）**，gameover 136→130、beHit 874→868、kills 40751→40801、dmg 406312→402562。
- **问题① t514（自由 HUNT 进入敌车前进/转弯火线）**：
  - `route-predict.ts` 新增零分配 `routeCoversBox`（按前进+转弯路线扫 24 拍）；`stance-selector.ts` 在 `pickGeneralStance` 返回前找最近侧翼等待格（自由 HUNT 非 defend、非 shielded/defendPeriod/freeze、敌车移动、preFace down、敌车 row≤3、picked 列 12/13、目标敌车完整路线覆盖 picked、旁车仅当前火线、侧翼可拆砖≤1），写 `lastStrategy='advance-side-wait'`；`drive.ts` 到位后原地 hold 且保留开火、不走 pending align/不北移。
  - 录像 takeover T=513：t514 选 `gc=(10,7)`、`strat=advance-side-wait`、向东移动/开火，不北移。
- **问题② t1849（发呆后朝北开墙）**：`drive.ts` `allowAlign` 第三项加 `sameLaneCell`，但要求被跟踪目标确实在动（`moving || |vx|/|vy| > 0.05`）且覆盖站位格、`noSolRun≥20`；旧 `clearsOwnBaseLine || guardStance` 保留。录像 T=1848–1875 takeover 无北向移动/开火；用例覆盖对齐与目标静止不放宽。
- **问题③ t1968（中路纵向下行弱威胁优先级）**：`mid-lane.ts` 新增 `midLaneWeakThreat`（存活非闪烁、up/down、在动、centerCol 12/13、row < BASE_ROWS-2、无钢且中路砖≤2）；`target-priority.ts` 新增 `weakMidPriority`（仅玩家在基地/中路带 col 10..15 row 10..20 生效）并并入 `south_lane` 层、多 ST 就近块（弱威胁用曼哈顿 `c.dist` 避免被绕路权重压回）、breacher 优先；t2249 上半区拉 ST 块对弱威胁队首豁免。实机 diag t1968 主目标由 `#269` 变为 `#6`（`goals: 1:-1 | 8:6:D | 8:303`）。
- **问题④ t3753（#444 南下拆砖与冻结）**：`south-lane.ts` 新增导出 `southBrickBreachStrike`（dir down、downLaneFiringThreat、row≥13、足迹下方仅 empty/brick 且 ≥1 砖、按 fire interval/speed/bulletSpeed/shotSpawnAtY 验证每块砖在抵达前被命中），接入 `southStrikeThreat`；`target-priority.ts` 有 breacher 时优先 breacher；`fire-control.ts` `crossWaitBest/crossWaitFor` 加 `onlyId`，仅自由 HUNT、非 defend 赶路且 tracked 满足 `southBrickBreachStrike` 时只对该目标等火线，避免路人横穿冻结。录像 takeover t3753 主目标为 `t8:id444:p0`（`bottom-row-priority`）且不冻结；用例断言旧全池 crossWait 能找到路人 #524 而新路径不 hold。
- **测试**：新增 `tests/nn/rule-ai-s34-l2-t67-fixes.test.ts` 10 条（问题1×1、问题2×1、问题3×3、问题4×3；含远侧列 1/2 砖快慢射与自由 HUNT 不冻结），终稿 **10 pass / 0 fail**；原相关回归子集 689 pass / 0 fail。
- **满池消融读数（2100 局，seed0=43895720）**：宽版全开 V1 **1921**；ST onlyId 窄版 V2 **1926**；收窄 P1/P4A/P4C V3 **1944**；V3 禁 P3 **1950**；V3 禁 P2 **1947**；加弱优先级/窄门后 V4 **1967**；修实机 t1968 排名与 t2249 覆写后终稿 V5 **1969**。否决：P3 无玩家带限制/无 t2249 豁免、P2 对静止目标放宽、P1 敌车 row≤6、P4C 对所有 HUNT/ST 开 onlyId（均导致净负或整池倒退）。
- **门禁**：`bun run check` 4012 pass / 9 skip / 0 fail；`bun run build` exit 0；`bun run freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`；临时 `ABL_*`/调试开关已清零；未 commit / push / add。

## 2026-12-29 hard-s03-base-l3-t77-seed43895772（stage 2 Steel Fortress / hard / seed 43895772 / 池内 id=1822）

- **回放与基线**：`reports/replays/hard-s03-base-l3-t77-seed43895772.replay`，`verify-replay` 输出 `[OK]`、`hash=ok`、`replay reproduced the recorded outcome`（录制终局 `gameover@4645/4645`、`score=1686 kills=9 lives=3 baseAlive=false`）。基线 HEAD `f56adc47`，满池基线 **1969/2100**（`tmp/rule-hard-s34-l2-t67-v5.jsonl`，`r.win` 口径，`gameover=130`、`max_ticks=1`）；目标局池内 `id=1822`（`stageId=2002`），基线 `gameover@4645 k9 lives3 baseAlive0`，HEAD 闭环 `runRuleTraceOne` 与录像逐拍一致（t3097 玩家 `(369.1,368.0)`）。
- **终稿总览（用户 ① + ②a + ②b 三项机制全部交付，无取舍阉割）**：仅改 **5 个 `src` 文件**（`predict/predict.ts`、`exec/stance-selector.ts`、`goals/goal-planner.ts`、`predict/duel-timing.ts`、`exec/controller.ts`），测试改/增 2 个文件（新增 `tests/nn/rule-ai-s03-t77-fixes.test.ts`；按用户新口径同步 `tests/nn/rule-ai-g3-fixes.test.ts` 1 条旧「护盾 HUNT 零横移」字面断言）。满池 `r.win` **1969 → 1971（净 +2）**、官方 `rerun` **`net_vs_ref=+2`**，目标连续闭环 **`stage_clear@6818 k20 lives4 baseAlive=true`（整局玩家仅受 200 伤害）**，t3097 东南角驻守段从 **119 拍砍半到 58 拍**。
  - **解耦要点（为什么早先一度以为 ②b 拖累 ②a）**：把 ②a 单一阈值直接砍到 `dwell(48,6,1000)` 这类中场也会命中的宽门时，②a 自己去踢「敌距 6–13 格即将进线的中场狙击位」造成净负；而宽门叠加 ②b 后净负更大，曾误判为「必须二选一」。正解是**保留 ① 与 ②b 不动**，②a 采用「原慢门兜底 + 极窄远角真空快线（`farVacDwell`）」——快线要求周边 **≥18 格内一辆敌车都没有**才提前撤，绝不碰中场狙击位，也不与 ②b（只在 HUNT 对峙站定时触发）重叠。结果满池与 `rerun` 双门严格全过，② 在目标 SE 角也实打实改善。

- **问题①（t4300：东侧 `#523` 远端南下，player 停在西边射击，截击不及基地被拆）**：
  - 根因：`#523`（basic，初 hp285、玩家单发 105）在 t4207 于 `x=288`（col18）转向 `down` 南下，但 `southStrikeThreat` 到 **t4348（y≈145）** 才置 1；此前 `trySouthIntercept` 的 `southLaneInterceptCell` 最小化 `arrive + bulletTravel`，选出远离路径的西侧同排远格（夹具里甚至直接选玩家脚下 `(5,15)`）。敌车南下越过玩家行后 `!(playerRow < enemyRow)` 失效，掉回 `bottom-row-priority` 把玩家拉回西边 `(9,17)` 附近来回晃，基地 t4643 被毁。
  - 修复（只在 `trySouthIntercept` 原刷新块内替换选格，不改其触发条件与策略名 `'south-intercept'`，不覆盖 `sticky`/`bottom-row-priority`）：
    - `predict/predict.ts` 新增纯函数 `southPathEscortCell(world, player, enemy, { keep })`：`predictEnemyPath(enemy, 260, world)`（触到底行后朝基地水平延伸）预测路径；候选限在 `col ∈ [eCell.col-2, eCell.col+2]`、比玩家当前列更接近路径、`row ∈ [max(eCell.row-2, pc.row), GRID-2]`（不往北拉）；要求 `walkDistField`（步长 25）可达且 `arrive < path.length-1`、不重叠敌当前邻格、`footprintBlocked` 为假、位于敌南侧时车体不压敌下行弹带（两侧留 4px 余量）、四向 `earliestHitAlongPath` 有命中解且不 `baseInLineCell`；按 `late*4 + arrive*0.6 + hit*0.4` 打分（重罚晚于敌车经过），`keep` 满足 `ks ≤ bestScore*1.3+20` 时防抖沿用。
    - `exec/stance-selector.ts` 私有 `southInterceptCellFor` 窄门：仅玩家本人、敌 `dir==='down' && vy>0.05`、玩家行 `< GRID-2`、敌中心列距基地列 `≥4`、玩家与敌 top 列距 `≥7` 格才调用 `southPathEscortCell`，其余一律返回原 `southLaneInterceptCell`。

- **问题②a（t3097：道具护盾在无敌车东南角空站）**：
  - 根因：玩家 t2922 吃到道具盾（20000ms），t3078 进东南角 `cell=598`（`stanceSince=3089`、`untilFrame=3329`，`shootHoldHorizon=240`）。该处未来 120 拍预期进线 `exp120` 恒为 `0.00`、`anyInLine=false`、`nearE` 21–24 格、`firing=false`，但 240 拍窗 `exp240` 有 1–2，续段判据靠承诺/驻留到 t3209 才退（连坐 119 拍）。基线护盾期（1020 拍）`shShootIdle=475/491`、`seCornerIdle=159`。
  - 终稿修复（`goals/goal-planner.ts` `shootStand` 退出条件 `shieldDwellExit = shieldDwellBase || farVacDwell`，触发走原 `exitShoot(); goals.push(hunt)` 分支）：
    - `shieldDwellBase`（慢门兜底）：道具盾 `(player.shieldTimer ?? 0) > RESPAWN_SHIELD_MS` + `stanceSince` 驻留 ≥120 拍 + `!anyInLine` + `nearestEnemyDist ≥5` + `sinceLastShotMs ≥1500` ms。
    - `farVacDwell`（远角真空快线，本次新解）：道具盾 + `!anyInLine` + 驻留 **≥60 拍** + **`nearestEnemyDist ≥18` 格**（周边 18 格内无敌车，只切远角真空死角）+ `sinceLastShotMs ≥900` ms。
  - 教训记录：只用 `dwell≥120` 慢门时，在 t3097 SE 角现场 `stanceSince=3089`，`3089+120=3209` 恰等于基线自然退出拍，SE 角连坐只从 119 拍变 118 拍（`seCornerIdle` 159→158），属「池分高但目标症状没修的名义壳」；纯加宽快线到 `dwell(48,6,1000)` 又会误踢中场 `nearE∈[6,13]` 的狙击位掉池（1965）。`(60,18,900)` 快线配合 `(120,5,1500)` 慢门同时避开了这两个极端。

- **问题②b（有 shield hunt 正面对峙错开半格交换伤害）——已交付**：
  - `predict/duel-timing.ts` 新增 `shieldHalfOffsetStep`：道具护盾（`(player.shieldTimer ?? 0) > RESPAWN_SHIELD_MS`，非出生盾）、非冰冻、敌车非出生闪烁且朝向我方、轴向投影距离 `∈ (player.w, 14*CELL]`、当前横偏 `|cur-base| ≤20`、朝敌方向 `shootClassAt==='shoot'` 且不 `baseInLine` 时，判断当前弹带是否已「避开敌弹带 ≥2px 且落在敌车体内」（6px 弹丸带与 32px 车体精确几何）；不满足则向最近的 `base ± CELL/2`（半格 8px）横推一步（校验 `pixelMoveBlocked` 与行程余量 >1.2px），到位即返回 `null` 交回正常 drive/`tryDirectFire`。`planLaneDuelAlign` 保持基线 `isShielded` 原判断未改。
  - `exec/controller.ts` `applyShieldHalfOffset`：仅在当前执行目标为 `GOAL_HUNT`、非 `inDefendPeriod()` 且本拍路径动作 `baseMove.dir === null`（站定）时调用；返回方向则轻推横移并暂置 `firing=false`（横移途中不盲射），不锁朝向、到位即交还控制权。
  - 与既有契约兼容：`tests/nn/rule-ai-g3-fixes.test.ts` 原「护盾期 HUNT：不横移躲弹」把 `up`/`down` 一律判死（`sawSideways === false`），与用户 2026-12-29「错开半格与敌车交换伤害」新口径冲突；按仓库先例（如 `s03-t45` 覆盖 `s03-t91`）最小化更新为「不逃跑躲弹（40 拍内垂直侧移 ≤1 格 = `CELL`）、朝敌贴近推进（`p.x > startX`）、仍开火交换伤害（`fired > 0`）」，该测试在干净 HEAD 与终稿上**均为 6 pass / 0 fail**。

- **测试（AGENTS §7 先红 + 正例对照非空）**：`tests/nn/rule-ai-s03-t77-fixes.test.ts` **13 条**（① 机制东/西镜像 2 条 + 对照 2 条；②a `farVacDwell` 机制 1 条（注入 `prev` SHOOT token `stanceSince=frame-70`、道具盾 15000ms、远敌 `(368,32)`）+ 对照 6 条（200ms 内刚开火、出生盾、无盾、仅据守 20 拍、敌距 4 格内 `anyInLine=false`、**敌距 17 格且驻留 70 拍（卡快线 ≥18 格与慢门 ≥120 拍之间的边界）**）；②b 道具盾对峙弹流错带命中机制 1 条 + 出生盾不触发对照 1 条）。全部只 import 基线已有导出符号、固定 seed、无 `Math.random()`、不读本地录像文件。
  - 干净 HEAD（`f56adc47` 临时 worktree）实测：**4 fail（恰好 4 条机制红）/ 9 pass（恰好 9 条正例对照绿）**；终稿主仓实测 **13 pass / 0 fail**。（注：曾加过一条「慢门 dwell=130」测试，在干净 HEAD 也绿——基线 `stanceSince` 超 120 拍自己就会 stale 退出，属空测试，已剔除。）

- **门 A（回放闭环 / 接管，严格区分非空与空绿灯）**：
  - 连续闭环 `runRuleTraceOne`：基线 `gameover@4645 k9 lives3 baseAlive=false` → 终稿 **`stage_clear@6818 k20 lives4 baseAlive=true`**（`playerDamageTaken=200`，仅 t413、t5308 各受 100 伤害；基地 t413 后一度 20 hp，最终存活且未被拆）。
  - ②a 护盾期指标（连续闭环，基线 → 终稿）：SE 角连坐段 **`3091..3209(len=119)` → `3091..3148(len=58)`（提前 61 拍离开东南角）**；`seCornerIdle` **159 → 98**；护盾期总空站 `shIdle` **523 → 409**；护盾期 SHOOT 空站 `shShootIdle` **475 → 182**；中部 SHOOT 空站 `midIdleShoot` **356 → 0**；护盾期 HUNT 游猎 `shHuntTicks` **419 → 534**。
  - **空 `prev` 接管对 ② 的空绿灯边界**：`t0=3097` 对录像快照 new `GoalController`+`GoalFeed`（`prev` 空）接管时**干净基线同样 `idle=0`**（发呆依赖 t3089 建立的 `prev` 承诺，且 `GoalFeed` ≠ 满池 `runEvalOne` 注入循环），故不把空 `prev` 接管 `idle=0` 算作 ② 修复证据；② 非空证据取上述连续闭环与显式注入 `prev` 的单测。固定拍接管 `t0=3700` `idle` **140 → 81**（`base=70` 不掉，`t0=3660` `idle` 125 未变）。
  - ① 固定拍接管（干净基线 `tmp/gate-s03-clean-base.log` vs 终稿 `tmp/gate-s03-final-g18_60.log`）：
    - `t0=4200 H500`：基线 `gameover base=0`（`+368 BASE_DEAD`）→ 终稿 `state=playing base=20(min20)`、`#523:gone`；
    - `t0=4300 H400`：基线 `gameover base=0`（`+344 BASE_DEAD`、`#523 hp40`、`idle=77`）→ 终稿 `base=20(min20)`、`#523` 于 `+340` 拍被击毙、`idle=27`；
    - `t0=4348 H350`：基线 `gameover base=0`（`+296 BASE_DEAD`）→ 终稿 `base=20(min20)`、`lives=4`、`#523:gone`、`idle` 66→14；
    - `t0=4400 H300`：基线 `base=20(min20)`、`idle=38` → 终稿 **`base=70(min70)` 满血不掉**、`#523:gone`、`idle=11`。

- **门 B / 门 C（主仓终稿代码实测）**：
  - 门 B 官方 `rerun`（`--ref tmp/rule-hard-s34-l2-t67-v5.jsonl --cur tmp/rule-hard-s03-t77-final.jsonl --cache tmp/rule-flips-s03-t77-g18.jsonl --jobs 8`）：`n=12 ran=12`、`held_gain=7 still_lost=5 fixed=0 regressed=0 | newWins=7 refWins=5`、**`net_vs_ref=+2`**、`VERDICT: NET WIN (vs ref)`（日志 `tmp/rerun-s03-t77-final-g18.log`）。
  - 门 C 满池 2100（`--seed0 43895720 --jobs 8` AOT）：全新满池 `tmp/rule-hard-s03-t77-final.jsonl` = **`r.win` 1971/2100（基线 1969，净 +2）**；`--reuse-jsonl` 产物 `tmp/rule-hard-s03-t77-final-reuse.jsonl` = **1971**，与全新满池 **2100 行 diff=0**；与实验 worktree `G18_60` 满池 `tmp/rule-hard-s03-t77-G18_60.jsonl` 亦 **2100 行 diff=0**（代码行为完全同源对账）。
  - 逐局配对：`WW=1964 / LL=124 / WL(gain)=7 / LW(lost)=5`；翻胜 id `[37, 72, 807, 1061, 1376, 1643, 1822]`（全部由基线拆家 `gameover` 转为 `stage_clear` 20 杀通关，含目标 `1822`），翻输 id `[326, 742, 900, 1262, 1971]`（5 局均为基线通关、终稿因改道蝴蝶效应 `gameover b0`）。全局 `gameover` 130→**128**、`max_ticks` 1→**1（不变）**、`baseAlive` 1975→**1977**、`kills` 40801→**40843**、`beHit` 868→885、`playerDamageTaken` 402562→407706。

- **满池消融与否决表（`--seed0 43895720 --games 2100`，基线 `r.win` = 1969）**：

| 臂（①=路径护航选格，②a=`shieldDwellExit` 配置，②b=P2b 半格错位） | 满池 `r.win`（净 vs 1969） | W/L | go | 门 B / 备注 | 存档 JSONL |
|---|---|---|---|---|---|
| **终稿 = ① + ②a 慢门(120,5,1500)+快线(60,18,900) + ②b（G18_60）** | **1971（+2）** | 7 / 5 | 128 | **`rerun net_vs_ref=+2` NET WIN**；目标闭环 L4 存活、SE 连坐砍半、`shShootIdle` 182 | `tmp/rule-hard-s03-t77-final.jsonl` |
| G20_48 = 同上但快线(48,20,900) | 1971（+2） | 7 / 5 | 128 | `rerun +2`；闭环 L2 存活、SE 连坐 46 拍（次优备选，终稿选 L4 的 G18_60） | `tmp/rule-hard-s03-t77-G20_48.jsonl` |
| G22_48 = 快线(48,22,900) | 1970（+1） | 6 / 5 | 129 | `rerun +1` 但快线太窄在目标 SE 角只撤到 `seCornerIdle` 118 且闭环拆家，不选 | `tmp/rule-hard-s03-t77-G22_48.jsonl` |
| G20_36 = 快线(36,20,800) | 1969（+0） | 7 / 7 | 130 | `net_vs_ref=0` 非严格正 | `tmp/rule-hard-s03-t77-G20_36.jsonl` |
| V5 = ① + ②a 仅慢门(120,5,1500) + ②b | 1971（+2） | 7 / 5 | 128 | 池分同 1971 但 SE 连坐 119→118 症状未修（被终稿 G18_60 以快线解决） | `tmp/rule-s03-v5withP2b-full.jsonl` |
| 纯 ①（`P1_only`） | 1969（+0） | 2 / 2 | 130 | 修好 `id=1822`、池内净 0（`+807,+1822` / `−107,−742`） | `tmp/rule-hard-s03-t77-ab-p1only.jsonl` |
| ① + ②b（无 ②a） | 1969（+0） | 6 / 6 | 130 | 净 0 | `tmp/rule-hard-s03-t77-ab-p1p2b.jsonl` |
| ① + ②a(48,14,1000) 无 ②b（`P1_P2aVac`） | 1970（+1） | 4 / 3 | 129 | `rerun +1`（②a 真改善但缺 ②b，作对比臂留档） | `tmp/rule-hard-s03-t77-p1p2a-full.jsonl` |
| ① + ②a(48,14,1000) + ②b | 1969（+0） | 8 / 8 | 130 | 宽快线 14 格与 ②b 叠加净降到 0（快线过宽踢了 14–18 格中场位所致，收至 ≥18 格即解） | `tmp/rule-hard-s03-t77-ab-vacp2b.jsonl` |
| ① + ②a(60,7,1200) + ②b（B） / (36,6,1100)（C） | 1969 / 1968 | 9/9、10/11 | 130 / 131 | 敌距 6–7 格快线过宽误踢中场位，`net_vs_ref ≤ 0` | `tmp/rule-hard-s03-t77-b6071200.jsonl` / `-c3661100.jsonl` |
| ① + ②a(48,6,1000) + ②b（A） | 1965（−4） | 10 / 14 | 134 | 敌距 6 格快线大误踢中场位拆家 +4，否决 | `tmp/rule-hard-s03-t77-a4861000.jsonl` |
| ②a `exp120<0.5` 单快线配 ②b（E1/E2/E3）或无 ②b（E4） | 1966 / 1967 / 1968 / 1967 | — | 133/132/131/132 | 虽目标 SE 角改善但满池净负（`rerun` 全净负），否决 | `tmp/rule-hard-s03-t77-e1..e4`（实际文件 `e1`/`e2`/`e3`/`e4`.jsonl） |
| ②b 单独 v4 / v1 | 1967 / 1964 | 4/6、13/18 | 132 / 134 | 脱离 ① 与快线的早期组合基线消融，说明协同方向重要 | `tmp/rule-s03-p2bv4.jsonl` / `tmp/rule-s03-p2b-only-full.jsonl` |
| ②a 粗暴全禁护盾 SHOOT / `shootShieldCampExit:true` | 1954 / 1959 | — | 146 / 141 | 砍掉大量有效护盾站定射击，否决 | `tmp/rule-s03-p2aonly.jsonl` / `tmp/rule-s03-shieldcampexit.jsonl` |
| 早期 `trySouthPathEscort` 前置到 `sticky` 前宽选位 | 1905（−64） | — | — | 覆盖 `sticky`（id1601）与走廊拉锯（id362）拆家，早已剥离否决 | 已剥离 |

- **门禁**：`bun run check` **4025 pass / 9 skip / 0 fail**（含 `bun fmt --check` 等全部子门禁）、`bun run build` exit 0、`bun run freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`（God-AI 冻结签名不变，玩家侧改动不影响 God-AI）。无 env/临时调试开关残留，无新 RNG，无模块级可变玩法状态；临时实验 worktree 已全部清理。**未 commit / push / `git add`**。

## 2026-12-29 hard-s08-base-l1-t33-seed43895738 回放三问题：临凿穿中路纵向车 defend 化 + 下方守位不可达时先在同一行找破墙火线（上方仅兜底）（未提交）

- **回放与基线**：`reports/replays/hard-s08-base-l1-t33-seed43895738.replay`（Riverbed / stageIndex=7 / seed=43895738 / 满池 game id=637）。`verify-replay --verbose` = `OK`、`hash=ok`，终局 `gameover@1956 kills=6 lives=1 baseAlive=false`，与基线 HEAD `55d29221` 满池 `tmp/rule-hard-s03-t77-final.jsonl` 的 id=637 逐字段一致。改前先做三时刻接管（`tmp/replay-takeover-s08.ts`）：`--frame 794` → `gameover@1790 k7 bhp0`；`--frame 1085` → `gameover@1442 k4 bhp0`；`--frame 1685` → `gameover@1951 k5 bhp0`。
- **问题 1（tick 794）**：中路无钢关，环墙上方基地两列各剩 1 层砖 `(12,19)/(13,19)`（临凿穿），#3 在基地两列纵向移动，玩家却在西边 hunt #7（基线 `goals=[t8:id7:p0]`，`defThreats=[]`，`midLaneWeakThreat(#3)=true` 但 `weakMidPriority` 仅玩家在基地/中路带才生效 ⇒ 优先级没抬起来）。
- **问题 2（tick 1085）**：#3 在直击位（`directBaseLaneThreat=#3`，dir=down），但玩家与它之间被河流隔开：下方守位格扫描 `minRow=er+2` 全不可达（2×2 足迹总压在 row6 水面），`baseColumnGuardCell` 返回 null ⇒ `tryMidLaneGuard` 退出、`tryMidLanePost` 把玩家拉去北岸杀 #59，#3 自由射击基地。用户口径：**应先尝试在同一行尽快击杀目标（隔砖就破墙清出火线），而不是绕到敌车上方**。
- **问题 3（tick 1685）**：已凿穿（`midLaneBreached=true`）+ #3 背朝基地（dir=up）在顶部即将撞边回头，`tryMidLaneGuard` 的 `threat.dir!=='down'` 旧门直接跳过（注释称避免覆盖 g41/§91 分支），玩家 sticky 向西 hunt，基地 70 被拆。

**修复（6 个 src 文件：`goals/mid-lane.ts`、`goals/goal-planner.ts`、`exec/stance-selector.ts`、`exec/fire-control.ts`、`exec/controller-delegates.ts`、`exec/drive.ts`）**：
1. `goals/mid-lane.ts` 新增 `midLaneNarrowBreach(world)`（无钢关 + 基地两列各自非环墙砖 ≤1 层，含全打通）与 `midLaneImminentThreat(world,t)`（再要求敌车沿 up/down 移动、中心列在基地两列、尚未压到基地行；纯几何、只读 World、零分配）。
2. `goals/goal-planner.ts`：把 `midLaneImminentThreat` 的敌车 id 并入 `defendIds`（rankTargets 的 defend 优先级），并加三道收窄门——仅「尚未完全凿穿」（`!midLaneBreached`）、且当前没有 `directBaseLaneThreat`/`midLaneBreachThreat` 目标。**刻意不置全局 DEFEND 状态**：满池实测全量 DEFEND 标记相对站位改动净 −3（见下表），优先级并入即可让主 HUNT 切到该车。
3. `exec/stance-selector.ts::tryMidLaneGuard`：位置口径的直击位/凿穿威胁，若 `midLaneImminentThreat` 成立则**不再要求 dir==='down'**（背朝基地但随时撞边回头也据守）。
4. `goals/mid-lane.ts`：守位扫描 tier 化——抽出 `baseColumnGuardPick(world,player,threat)` 返回 `{cell,tier}`（`BaseColumnGuardTier='below'|'same-row'|'above'`），`midLaneGuardCell`/`directLaneGuardCell` 经 `baseColumnGuardCell` 取 `.cell`，语义不变。顺序：下方纵带（敌车与基地之间，优先能对枪命中、其次车身挡枪）→ **same-row**（下方全无可达格时，在敌车同一足迹行找横向火线格：2×2 足迹不与敌车重叠、`walk≤MID_LANE_FALLBACK_MAX_WALK=16`、水平弹带打在它车身上且中间只有可凿穿砖（`sideFireLineBricks`：钢/基地直接判无解），取 walk 最小→砖最少→离敌车列最近）→ **above**（仅兜底：敌车上方 `row≤er-2` 且 `walk≤16`）。新增 `sideFireLineBricks` 只读采样、零分配。
5. `exec/fire-control.ts` 新增 `midLaneSameRowFireDir(ctl,player)`：仅 `lastStrategy==='mid-lane-guard'` 且 `baseColumnGuardPick(...).tier==='same-row'`（与站位层同一纯函数口径）才生效；目标取 `tryMidLaneGuard` 同口径（`midLaneDirectThreat→directBaseLaneThreat→midLaneBreachThreat`）；目标与玩家同横带（中心 y 差 ≤1 格）时给水平方向；弹带 `'carve'` 时要求 `breachWorthwhile`（走廊尽头确有敌车）、`'shoot'` 时要求这一发真能命中（冻结/匀速 `predictHitTick≥0`），且不先打自家基地环墙（`baseInLine`）。`exec/drive.ts` 把该 hook 前置到 `tryDirectFire` **之前**——后者的 crossWait 预瞄会返回 true 但不开火并截停驾驶，若放在其后钩子永不执行（实测 t=58 起 mv=up、f=0，砖墙始终没凿开）；朝向未提交时先只请求转向（引擎对转身中的开火会 `fireBlockedTurn` 取消），下一拍朝向对了再打。

**消融/否决（翻转局 `rerun`，基线 `tmp/rule-hard-s03-t77-final.jsonl`，27 个翻转局）**：

| 臂 | 翻转局读数 | 全量满池 | 结论 |
|---|---|---|---|
| 仅站位改动（S：③④，无目标层） | `fixed=5 still=9 held_gain=11 regressed=2 net_vs_ref=+2` | — | P2/P3 有效；P1 未修 |
| 仅全量 DEFEND 标记（G-full，无站位改动） | `fixed=10 still=4 held_gain=3 regressed=10 net_vs_ref=-1` | — | 目标切换最强但破坏 10 个既有胜局，否决 |
| S + G-full | `fixed=0 still=14 held_gain=13 regressed=0 net_vs_ref=-1` | 1970（−1） | 两者叠加负交互，否决 |
| **终稿 = S + 优先级并入（G2，不置 DEFEND 状态）** | `fixed=4 still=10 held_gain=12 regressed=1 net_vs_ref=+2` | **1971（净 0）** | 采用 |

**用户口径修正（2026-12-29 问题 2 二次纠正）**：上文第 4 点初版把「下方守位不可达」的兜底做成直接回退敌车**上方**；用户明确指出「应先尝试在同一行尽快击杀目标，而不是绕到敌车上方」。遂把站位扫描改为 below→**same-row**→above 三段（见下），并新增 `midLaneSameRowFireDir` 开火链。修正后重跑：整局自跑仍转胜（`stage_clear@5686 k20 baseAlive=true`）；满池 **1971/2100（与基线持平）**，翻转局 `fixed=0 still_lost=11 held_gain=11 regressed=0 net_vs_ref=+0`——与基线净差 0，满足「≥1971」门；相对上一版（above-first）是 10 负 / 10 新胜的蝴蝶翻转（`tmp/rule-hard-s08-l1-v3.jsonl` vs `tmp/rule-hard-s08-base-l1-final.jsonl`），无单边恶化。逐局 trace 抽查 10 个负翻转（427/462/481/530/540/742/870/882/1076/1827）：基地掉血都发生在残局末段（多为 1–2 发重炮），并非「同 row 干射不放守位」的直接后果，属站位选择改变引起的连锁翻转。

- **门 A（回放）**：整局自跑（同一 stage+seed 重跑 Rule AI）由 `gameover@1956 kills=6 baseAlive=false` 转为 **`stage_clear@5686 kills=20 baseAlive=true damage=344 powerUps=1`**（`tmp/trace-s08-l1-final2.jsonl`；修正前口径版本为 `stage_clear@5665 … damage=200 powerUps=5`）。t1085 局部接管实测：同 row 横线首拍即凿出砖带（`lf=18350`、弹丸 `146,61^P#1right`），砖通后 `clsR=shoot` 继续沿横线开火，玩家全程未再北上追猎，基地 160 拍满血 120。单帧接管受控制器历史状态影响会混沌，判据以整局转胜 + 满池为准。
- **门 B/C（满池）**：翻转局 `rerun`（`tmp/rule-flips-s08-l1-g3.jsonl`）：`fixed=0 still_lost=11 held_gain=11 regressed=0 net_vs_ref=+0`（净差为 0、无单边恶化，非净负）。门 C `--reuse-jsonl tmp/rule-flips-s08-l1-g3.jsonl` 满池 **1971/2100（与基线 1971 持平，满足 ≥基线门）**，`tmp/rule-hard-s08-l1-v3-reuse.jsonl` 与全新满池 `tmp/rule-hard-s08-l1-v3.jsonl` **逐字节相同**（确定性复用一致）。目标 id=637 在翻转集合内保持由负转胜（`stage_clear@5686 k20 baseAlive=true`）。相对上一版 above-first 的 10 负 / 10 新胜为蝴蝶翻转，负翻转集中在 Riverbed/Battlement 无钢关（952/427/1433/1617/777/462/908/882/1827/540/1792），新胜含 288/428/880/1022/1075/1162/1163/1405/1748/1846。
- **测试**：新增 `tests/nn/rule-ai-s08-base-l1-fixes.test.ts` 11 条（按 tick 794/1085/1685 真实地形重建夹具），含 `baseColumnGuardPick` 分支标记断言（same-row 优先 / 同 row 钢堵死才 above / 下方可达为 below）与「守位期间真的沿同一行横线开火」（`sideFireShots>0`）。干净 HEAD + `midLaneImminentThreat` 行为 stub（返回 false）下机制红、正例对照绿；终稿 **11/11 绿**。
- **门禁**：`bun run check` **4036 pass / 9 skip / 0 fail**；`bun run build` exit 0；`bun run freeze:check`（Windows git-bash 用 `tmp/bunshim/bun` 垫 PATH）**`FROZEN-SIGNATURE OK (e963eb04…)`** 不变。无 env/临时调试开关残留。**未 commit / push / `git add`**；账本待用户同意提交时按 §6.4 补记。
- **口径说明（诚实标注）**：用户措辞为「设为 defend&hunt 目标」。终稿实现为 **defend 优先级的 HUNT 主目标**（rankTargets `defend` tier），未置全局 `GOAL_DEFEND` 状态——因为后者会压制 SHOOT/拾取节奏，满池实测净 −3；若坚持要 `:D` 标记，可采用 S+G-full（能修全部三问）但满池 −1，留待用户拍板。

**2026-12-30 修复与验证（hard-s08 L1 三问真实缺陷 + 满池净提升）**

- 修复真实逻辑 bug：
  - `mid-lane.ts::sideFireLineBricks`：按**砖列**计数（原 4px 采样重复计砖）、上限 `MAX_SIDE_CARVE_BRICK_COLS = 2`，并排除保护砖/钢/基地；避免选中隔 6–8 列砖的远端格（427 类）。
  - `mid-lane.ts::baseColumnGuardPick` 同行回退：单行扫敌车足迹行 `er`；`guardCellStillValid` 滞回保留 below/same-row 有效格，同时在 `tryMidLaneGuard` 增加 fresh 比较：仅当 fresh 换列或 `fresh.row >= prev.row` 时滞回，敌车回缩时跟随新行，避免残局锁旧行慢半拍（803/1328）。
  - `stance-selector.ts::tryMidLaneGuard`：背朝基地例外限定 `tankCell(cand).row <= 3 && midLaneImminentThreat(...)`。
  - `goal-planner.ts`：`midImminentIds` 去掉 `!midLaneBreached && directMid===null && breachMid===null` 排除门，覆盖问题 3 已凿穿/朝上状态。
  - `fire-control.ts::midLaneSameRowFireDir`：`'carve'` 改 6px 弹带口径（去掉 1px 中心射线 `breachWorthwhile` 依赖）、加 `|ecx-pcx| <= 14*CELL` 上限与玩家行==pick 行门。
  - 保留上一版的 `midLaneSameRowFireDir` hook（drive/controller-delegates）与目标层 defend 优先级 HUNT 主目标口径。
- 满池 A/B（`classic35.jsonc` `--policy rule --games 2100 --seed0 43895720 --jobs 8`）：
  - 基线 `tmp/rule-hard-s03-t77-final.jsonl` = **1971/2100**；终稿 `tmp/rule-hard-fix29-full.jsonl` = **1978/2100（净 +7）**。
  - 逐局：gains=11（25, 271, 288, 392, 637, 1075, 1426, 1542, 1582, 1594, 1932），losses=4（427, 587, 952, 1617）。
  - 目标回放 id=637（Riverbed, seed 43895738）由负转胜：`stage_clear@7314`。
- 测试与门禁：`tests/nn/rule-ai-s08-base-l1-fixes.test.ts` **11 pass / 0 fail**；`bun run check` **4029 pass / 16 skip / 0 fail**；`bun run build` exit 0。
- 未 commit / 未 push；临时 worktree 与调试产物已清理（保留 tmp 下日志/JSONL 证据）。

## 2026-12-30 hard-s24-base-l1-t56-seed43895761 回放四问题：双侧 ST 守卫侧选择 + 保持闸交叉火线复核 + 非盾半格对枪（S1+F1+K1v4，未提交）

- **回放与基线**：`reports/replays/hard-s24-base-l1-t56-seed43895761.replay`（stage 23 Labyrinth / hard / seed 43895761 / 课程 lives=3 level=0，终局 lives=1）。`verify-replay --verbose` = `OK`、`hash=ok`，`gameover@3359 k11 L1 baseAlive=false score=0.16827`。满池定位 `id = 23 + 35*(seed-43895720) = 1458`（stageId=2023），基线行逐字段一致 ⇒ `runRuleTraceOne({stage:STAGES[23],seed:43895761,difficulty:'hard',lives:3,level:0})` 100% 复现录像轨迹。基线 = HEAD `e48e6d12` 满池 `tmp/rule-hard-fix29-full.jsonl` **1978/2100**（meanScore 0.912267、kills 40890、gameover 121）。
- **问题**：① t3104 基地两侧均有 `southStrikeThreat` 南下（东 `#230` hp40 一击毙命 / 西 `#538` hp200），玩家已在二者南侧且能先到底行，却被「多辆 ST 纯步行距离就近」拉到西侧底行干坐，`#230` 沿东线下到底后横推拆家；② t2909 基地无直接威胁（`baseThreatTank=null`、非 DEFEND）、`tank` 道具安全可达（d5）却不捡（拾取链嵌在 `else if (defendPick)` 里只调 `safeDefendPickup`，且 `isMediumOrLowValuePickup('tank')` 会把它降级）；③ t2159→2189 玩家在 (2,20) 与 `#279` 错开半格对峙，西进半格落入 `#279`/`#298` 两车交叉火线被击伤；④ t284 开局贸然北上钻包围圈满血被击毙（非 shield 期与多车贴身/半格对峙）。
- **修复（3 个 src 文件）**：
  1. `goals/south-lane.ts`（S1）：新增 `ringSideMissingForDual`（环墙侧壁 col11/14 缺砖数）与 `dualSouthSidePlan(world,player)`——东西两侧各取最南的 `southStrikeThreat`，要求玩家已在二者南侧（`pr>wr && pr>er`）且到基行不晚于两侧（`pr2b<=wr2b && pr2b<=er2b`）；目标选择 **残血一击毙命优先**（`hp<=player.damage`；双残血取更南/破损侧），否则取环墙破损侧（缺砖多的一侧，平局取更南）。
  2. `exec/stance-selector.ts::tryBottomRowPriority`：接纳条件改写为 `acceptable(block,stE,useful)`（底部行/玩家在敌北 + 非覆盖或有用）；当 `dualSouthSidePlan` 的目标不是当前 tracked 且其拦截格自身可接纳时，改用该目标与它的 `bottomRowInterceptCell`——**绝不退成 null**（保留原 tracked 选格兜底）。对应 ① 的「先击毙残血 / 守破损侧」。
  3. `exec/controller.ts`（K1v4）：已到位站定后的非盾 HUNT，若方向保持闸用旧 `heldDir` 覆盖新草稿 `draftGateDir`，按引擎 `updateMovement` 口径（垂直轴 snap 16 网格 + 沿轴推进遇 `rectHitsTerrain` 即停）算出「先被拖到保持结束落点、再执行 draftDir」的级联火线数 ≥2 且多于「本拍直接执行 draftDir」，则撤销本次保持覆盖改走草稿（`holdReviewTacticalExempt` 豁免南向战术策略，`holdReviewTurnStepLanes` 零分配）。对应 ③。
  4. `exec/fire-control.ts`（F1）：半格错位对枪从 `tracked+southStrikeThreat` 收窄口径改为**通用 `bestEnemy`**（非 DEFEND/回防、目标射速不高于玩家、玩家已在弹带内、即将对枪），只做**垂直于射击轴的横向对齐**先对齐再射；横向对齐步被地形/转向冷却挡住时不取消手里已就绪的一发（落回正常射击流程）。对应 ④ 的半格对峙部分。
- **消融/否决（诚实记录，全部净池 AOT `--games 2100 --seed0 43895720`）**：
  - **② 近身拾取提权：五种 planner/drive 干预全部净负，否决**——`P2PlanOnly 1964(-14)`、`p2LandedOnly 1972(-6)`、`P2V3_only 1952(-26)`、`P2LandedCons 1959(-19)`、`FULL_PLAN(B6_1) 1966(-12)`、`FULLV3(B5_1) 1954(-24)`；官方 `rerun` 全部 NOT NET WIN。近身拾取强提权打断 HUNT 主槽、拖慢击杀节奏并拆家，且不接受 `lives==1/baseHp==70` 之类作弊小窄门。
  - **④「下半区站定 shoot 守株」定位：否决**——`nativeHoldCandidate`（pickStance 原生 hold）1914(-64，gameover 121→187、kills -446）、软参数版 1909(-69)；全局 HUNT 中鼓励原地站定会让击杀速度跟不上出兵速度。④ 的可落地部分即 F1 半格对枪。
  - 其它臂：`K1v4_only 1979(+1)`（修 ③）；`S1_F1(B4_2) 1983`；终稿 `S1+F1+K1v4 = 1983(+5)`。
- **验收**：
  - 门 A：闭环复现由 `gameover@3359` 转 **`stage_clear@5328 kills=20 lives=2 baseAlive=true dmg=328 score=0.907367`**。
  - 门 B/C：满池 **`tmp/rule-hard-s24-t56-final.jsonl` = 1983/2100（+5）**；`flips` = 0 负 / 5 胜（含目标 id=1458），官方 `rerun`（cache `tmp/rule-flips-s24-t56-v1.jsonl`）`fixed=0 still_lost=0 held_gain=5 regressed=0 net_vs_ref=+5`、`VERDICT: NET WIN`；`gameover` 121→116、`kills` 40890→40937、`meanScore` 0.912267→0.913811。
  - 测试 `tests/nn/rule-ai-s24-t56-fixes.test.ts` **6 条**（干净 HEAD worktree 实测 **3 机制红 / 3 正例对照绿** → 主仓 6/6 绿；② 相关用例随 ② 一并移除）。门禁：`bun run check` **4042 pass / 9 skip / 0 fail**、`build` exit 0、`freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)` 不变。

## 2026-12-31 Rule AI 简化计划 P0/P1：基线冻结与 7 个零消费选项字段物理删除

- **P0 基线（HEAD `0ab97d16`，`--policy rule --games 2100 --seed0 43895720 --jobs 8`）**：
  - 满池 AOT 实测 `tmp/rule-simplify-p0.jsonl` = **1983/2100**，与 `tmp/rule-hard-s24-t56-final.jsonl` **2100 行逐字节一致**（`tmp/rule-simplify-diff.ts`: rows 2100 identical, keys=100；单次墙钟 **185s**）。
  - 门禁：`bun run check` **4035 pass / 16 skip / 0 fail**（106s；与提交时 4042/9 的差异为环境 skip 变化）、`freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`。
  - 3 条逐拍基线 trace 落盘 `tmp/rule-simplify-trace/`（`rule-pool-debug.ts trace`）：`s24-base-l1-t56`（stage 23 seed 43895761，5296→5328 ticks）、`s08`（stage 7 seed 43895720，4659 ticks）、`s03-t77`（stage 2 seed 43895772，6818 ticks）；sha256：`193b5524…` / `11ad4999…` / `0aa144a9…`。
  - 对账工具（tmp，不入库）：`tmp/rule-simplify-diff.ts`（逐局 100 字段全量比较）、`tmp/rule-trace-diff.ts`（逐拍 moveDir/firing/goals 比较）。
- **P1：物理删除 7 个在 `src/ai/rule/` 内零读取的选项字段**：`shootEntryFreshWindow`、`shootPickNorthW`、`shootPickForwardW`、`shootPickUpperWalk`、`shootPickFutureW`、`shootPickMuzzleAllow`、`baseShooterFirst`。
  - 清理范围：`src/ai/rule/contracts/options.ts`（接口注释/字段 + `DEFAULT_GOAL_OPTIONS` 表项）；`tools/sim/human-replay/auto-goal-game-run.ts`（GameTask 字段/缺省/goalOptionsOf）、`auto-goal-game.ts`（Args/parseArgs/透传，含 `--shoot-pick-future`、`--no-base-shooter-first`）、`last-shoot-cmp.ts`（`--base-shooter-first`）、`human-goal-game.ts`、`auto-goal-death-cmp.ts`；`tests/nn/auto-goal.test.ts`、`rule-ai-g23-north-shoot.test.ts`、`rule-ai-g62-fixes.test.ts`。`grep src tools tests` 残留引用 = 0。
  - 等价验收：满池 AOT `tmp/rule-simplify-p1.jsonl` = **1983/2100**（179s），与基线 **2100 行全字段 0 差异**；3 条 trace 逐拍 `moveDir/firing/goals` 全一致；`bun run typecheck` 绿；相关 3 个测试文件 801 pass / 0 fail；`bun run check` **4035 pass / 16 skip / 0 fail**（80.87s）、`bun run build` exit 0、`freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`。
  - 静态复核（P7 清单 `tmp/rule-options-classify.py` → `tmp/rule-options-c1c2.tsv`）：去掉 7 个后剩余 278 字段 = B 33 + C 245（C1 56 / C2 189）；另发现 4 个 C 字段在规则源码中**只出现在注释或 panel 预设**、无真实读取点：`shootEntryClearBase`、`shootPickNowW`、`shootPickLaneW`、`defendCover`（C0，交 P7 处理）。
- 未 commit / 未 push（按约定等工作树审阅）。

## 2026-12-31 Rule AI 简化计划 P2：等价工具与 CPU profile（P3–P6 因收益不足跳过）

- **工具（tmp 不入库）**：`tmp/rule-simplify-diff.ts`（逐局全字段对账）、`tmp/rule-trace-diff.ts`（逐拍 moveDir/firing/goals 对账）、`tmp/rule-simplify-profile.ts`（4 局 CPU profile 驱动）、`tmp/rule-simplify-prof-summary.ts`（profile 汇总）。
- **profile 口径**：`bun --cpu-prof --cpu-prof-interval=200 tmp/rule-simplify-profile.ts`（4 局：s24-base-l1-t56 / s08 / s03-t77 / Outpost；11928 samples；文件 `tmp/rule-simplify-prof/CPU.*.cpuprofile`，汇总 `tmp/rule-simplify-prof-summary.txt`）。
  - 自身时间分布：`ai/rule` **69.18%**、`other`（Bun runtime/JIT/GC）21.77%、`game/sim` 5.80%、`utils` 3.24%。
  - 热点函数：`inferGoalsInner` **7.83%**（占 rule 自时 11.3%）、`driveImpl` 3.69%、`predictHitCore` 2.96%、`tryDirectFire` 2.44%、`rankTargets` 1.81%、`refresh` 1.43%。
  - `southStrikeThreat` 全链自时上界：`southStrikeThreat` 0.48% + `downLaneFiringThreat` 0.43% + `southLanePriorityThreat` 0.15% + `southBrickBreachStrike` 0.10% + `southClearDescentStrike` 0.28% + `bottomRowLaneThreat` 0.10% = **总时间 1.54%（占 rule 自时 2.23%）**；另 `baseThreatTank` 0.26%、`cellShootsBase` 0.17%、`laneAhead` 0.99%、`walkDistField` 0.34%、`enemyLaneCoversBox` 0.79%。
  - **P3–P6 判定**：未达计划启动门槛「占 rule tick ≥ 5%」（实际 2.23%）⇒ 按 D1=A 跳过缓存快照改造，保留原判据实现；结论后若需要可拿 profile 证据重审。
- 下一步：P7 静态清单已产出（见上一节末），等算力预算审批；P8 按用户决定推进。

## 2026-12-31 Rule AI 简化计划 P7 批次 0：零真实读取的 4 个 C 字段物理删除

- **静态复核**（`tmp/rule-options-inventory.py` → `tmp/rule-options-inventory.tsv`）：P1 后 278 字段中另查出 4 个在 `src/ai/rule/` 只有注释/panel 预设、无任何真实读取点的字段：`shootEntryClearBase`（默认 0，panel 也 0）、`shootPickNowW`（默认 2.0）、`shootPickLaneW`（默认 0.8）、`defendCover`（无默认项）。按与 P1 相同的「零消费字段物理删除」处理，作为 P7 批次 0。
- **删除范围**：`contracts/options.ts` 接口字段+注释与 3 个默认项；`panel.ts` 的 `shootEntryClearBase`；`tools/sim/human-replay/{auto-goal-game-run,auto-goal-game,human-goal-game,auto-goal-death-cmp}.ts` 透传与默认值及 `--shoot-entry-clear-base` / `--defend-cover` 参数；4 个测试文件的对应键/断言；`goal-defend.ts` / `stance-eval.ts` 注释标注退役。`grep src tools tests` 只剩退役注释（不含字段读取）。
- **验收**：满池 AOT `tmp/rule-simplify-p7b0.jsonl` = **1983/2100**（162s），与基线 **2100 行全字段 0 差异**；3 条 trace 逐拍一致；`bun run check` **4035 pass / 16 skip / 0 fail**（77.69s）、`bun run build` exit 0、`freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`。
- 消融前剩余 C 类 = **241 字段**（C1 56 / C2 185，具体分布以 `tmp/rule-options-inventory.tsv` 为准；全部 C 字段均有真实规则读取点）。
- **P7 算力预算（待用户确认，未开跑）**：单次 2100 局实测 162–185s（8 jobs 已占满约 8 核，机器 16 核可双路并行）。两个不重叠池：筛选池 `seed0=43895720`（已用 60 seeds），确认池 `seed0=43895780`（新 60 seeds，不重叠）。C1 56 字段 × 2 池 × ~175s ≈ **5.4h 串行 / 2.7h 双路**；C2 185 字段按工具/测试非默认调用值做定向对照 + 确认池 ≈ **18.0h 串行 / 9.0h 双路**；合计约 **23.4h 串行 / 11.7h 双路**。达到 AGENTS §5.16 超 10 分钟转云条件，需用户决定：转云/分批/缩减范围。

## 2026-12-31 southStrikeThreat 规则模块化（P8d，行为 0 差异）

- **原因**：profile 证明不是性能瓶颈（`southStrikeThreat` 链占 rule 自时 2.23%），但判据/查询散落在 `defend-threat.ts`、`south-lane.ts` 及 6 个调用点，维护时需跨文件对照、易口径漂移；本次为纯结构重构，不改任何阈值/分支顺序/机制。
- **模块边界**：
  - 新建 `src/ai/rule/predict/south-strike.ts`（194 行）：底层几何判据 `bottomRowLaneThreat` / `downLaneFiringThreat` / `southLanePriorityThreat` / `bottomRowPrecursor`，以及 `BOTTOM_ROW_RECENT_TICKS` / `SOUTH_LANE_MIN_ROW` / `SOUTH_CHASE_MIN_DIST`；保留原地形 revision 缓存语义。
  - 新建 `src/ai/rule/goals/south-strike.ts`（588 行）：直击威胁规则家族唯一入口（`southRowsToBottom` / `southStrikeThreat` / `southBrickBreachStrike` / 深南威胁 / 回防·冲刺·追击资格 / `southStrikeTarget` 等）；新增 `southNearBottomStrike` 与 `southUrgentThreat` 统一调用点重复组合。
  - `src/ai/rule/goals/south-lane.ts`（1503→974 行）：只保留响应战术（封路格 / 落点对枪 / 入列 / 背击 / 下半区守位），从 `goals/south-strike.ts` 取判据，并重导出旧导出名；`defend-threat.ts`（741→572 行）只保留 DEFEND 判据，导入并重导出底层判据。旧测试/tools import 路径无需改动。
  - 调用方改从新模块 import：`goal-planner` / `target-priority` / `goal-pickup` / `goal-defend` / `freeze-goals` / `goal-threat-score` / `drive` / `fire-control` / `stance-selector` / `super-items`；`goal-planner::southUrgent` 改用 `southUrgentThreat`，`fire-control` 两处近底组合改用 `southNearBottomStrike`。
  - `core/grid.ts` 新增标量 `tankGridCol` / `tankGridRow`，删除两个模块内重复行/列 helper。
- **验收**：43 个相关测试文件（含依赖 292 文件）**2658 pass / 0 fail**；满池 AOT `tmp/rule-simplify-p8d.jsonl` = **1983/2100**、与基线 **2100 行全字段 0 差异**（161s）；3 条 trace 逐拍 `moveDir/firing/goals` 全一致；`bun run check` **4035 pass / 16 skip / 0 fail**（100.81s）、`bun run build` exit 0、`freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`。
- 未 commit / 未 push。

## 2026-12-31 Rule AI 简化计划 P8c（S5 同名去重 + S6 无用 export 收口，行为 0 差异）

- **S5 同名异义收口（改名为薄包装/私有名，不改行为）**：
  - `goals/target-priority.ts::baseShooterNow` → `baseShooterNowForTank`（与 `predict/stance-eval.ts::baseShooterNow(world)` 区分，文件内唯一调用点同步）；
  - `core/breakable.ts::midLaneNoSteel` → `midLaneTopClearForBreak`（与 `goals/mid-lane.ts::midLaneNoSteel` 区分，文件内调用点同步）；
  - `exec/step-guards.ts::pickSafeEntryDir`/`safeStep` → `pickSafeEntryDirCtl`/`safeStepCtl`（`controller-delegates.ts` 导入别名改为新名，`GoalController` 委托方法名不变）；
  - `nav/navigation.ts::NavigationOptions` → `NavigationRuntimeOptions`（与 `contracts/options.ts::NavigationOptions` 区分，构造参数类型同步）。
- **S6 无用 export 收口**：仓库级 token 扫描（`src` + `tools` + `tests`，排除根门面）找出只在本文件使用的导出符号；32 个文件去掉 100 个 `export` 前缀，不动根门面、不改实现。18 个「文件内也未使用」的导出保留（避免 typecheck `noUnusedLocals` 报错与破坏兼容导出面，记作 dead-code 候选后续另议）。
- **验收**：满池 AOT `tmp/rule-simplify-p8c.jsonl` = **1983/2100**（153s），与基线 **2100 行全字段 0 差异**；3 条 trace 逐拍 `moveDir/firing/goals` 全一致（5328 / 4659 / 6818 ticks）；`bun run typecheck` 0；`bun run check` **4035 pass / 16 skip / 0 fail**、`bun run build` exit 0、`freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`。未 commit / 未 push。

## 2026-12-31 Rule AI 简化计划 P8a（模块级缓存统一收编，行为 0 差异）与 P8b 进展

- **P8a**：新建 `src/ai/rule/core/memo.ts`（`SlotMemo` / `TileBufferMemo` / `TileValueMemo` / `TileKeyMemo`；键 = tileMap 对象身份 + `tileMap.revision` + 附加键，按对象身份比较保证同进程多 World 同 revision 不串；定长有界；get/set 只做标量比较与数组赋值）。新增 `tests/nn/rule-ai-memo.test.ts` 6 条（同 tileMap 命中/revision 失效、多 tileMap 同 revision 隔离、引用键隔离、TileValueMemo 重建、TileKeyMemo 有界清代、TileBufferMemo 换代重填）。
- **P8a 迁移文件（10 个）**：`core/base-threat.ts`、`core/distance-field.ts`、`core/grid.ts`、`core/seal.ts`、`goals/defend-threat.ts`、`goals/south-strike.ts`、`nav/navigation.ts`、`predict/predict.ts`、`predict/threat.ts`、`predict/south-strike.ts`；纯 scratch 以 `P8a 登记 scratch` 注释登记：`_wfQueue`、`turnDist`/`turnDeque`、`TRACK_X/Y`、`_stepScratch`/`_rb*`/`_sb*`/`_laneAlignPlan`、`_work`。`src/ai/rule/` 已无模块级缓存 `let`。
- **P8b 进展（未完成）**：`contracts/options.ts` 新增 `resolveGoalOptions(opts)` + `ResolvedGoalOptions`，`inferGoalsInner` 110 处 `?? DEFAULT_GOAL_OPTIONS.*` 收敛为单次解析；`goals/goal-planner.ts` 拆分 `inferGoalsInner`（2034 → ~80 行编排器）出 `buildDefendContext` / `selectPrimaryTarget` / `planWithoutTarget` / `planPickupGoal` / `lowHpRetreatGoal` / `planPostDefendShoot` / `buildExtraHunts` / `planShootGoals` / `planShootStand` / `planShootModeGoals` / `resolvePlanOptions`；行为保持不变（原 post-def 分支引用后声明的 `extraHunts` 的潜在 TDZ 改为空数组，未在任何被测局触发）。仍待拆：`planShootStand` 748 行、`planPickupGoal` 390 行、`resolvePlanOptions` 215 行、`exec/drive.ts::driveImpl` 1397 行。
- **验收（P8a + P8b 当前进展）**：`tests/nn/rule-ai-memo.test.ts` 6/6；2100 局 `tmp/rule-simplify-p8b.jsonl` 与 `tmp/rule-hard-s24-t56-final.jsonl` **2100 行全字段 0 差异**（1983/2100）；3 条 trace 逐拍 `moveDir/firing/goals` 全一致；`bun run check` **4048 pass / 9 skip / 0 fail**；`bun run build` exit 0；`freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`。未 commit / 未 push。

### P8b 续做（2026-12-31，提交 343b108a 之后）

- `planPickupGoal`（390 行）拆成 4 段：`planPickupGoal` 95 行编排器 + `choosePickupTarget` 183 行 + `buildPickupToken` 153 行 + `latchedPickupTarget` 36 行；新增 `PickupChoice` / `PickupRaceContext` 两个局部接口传值（无行为变化）。
- 验收：2100 局 `tmp/rule-simplify-p8b2.jsonl` 与基线 **2100 行全字段 0 差异**；3 条 trace 逐拍一致；`bun run check` 4048 pass / 9 skip / 0 fail；`bun run build` exit 0；`freeze:check` OK。
- 剩余：`planShootStand`（748 行）、`resolvePlanOptions`（215 行）、`exec/drive.ts::driveImpl`（1397 行）。

## 2026-12-31 Rule AI 简化计划 P8b 续做（拆 planShootStand + 收拢 resolvePlanOptions，行为 0 差异）

- **planShootStand（748 → 230 行编排器）**：拆出同文件私有函数 `standPickupCut`（40）/ `standPickupCutGoals`（53）/ `standEarlyExit`（45）/ `standBaseQuiet`（26）/ `standPreExit`（44）/ `standEmitShootHold`（35）/ `findStandRelocateSpot`（87）/ `standCoveredBranch`（137）/ `standNonCoveredBranches`（175）/ `createStandTools`（134）/ `standFinish`（约 70）；新增局部参数接口 `StandCoveredArgs` / `StandNonCoveredArgs` / `StandTools` / `StandFinishArgs`。原 `tokLowSince` 改为 `tokLow` 盒对象传值（跨子函数共享低位计时）；`staleExit` 仅在 covered 分支使用且为真时必返回，尾部改为 `if (capHit) exitShoot()`，语义等价。
- **resolvePlanOptions（215 → 19 行）**：拆成 `resolvePickupOptions(ro)`（18 行）与 `resolvePlanShootOptions(ro, opts)`（183 行，字段映射/夹取原样搬移），主函数只做基础字段 + 两次展开合并；返回对象键集合与类型保持不变。
- **验收**：3 条 trace 逐拍 `moveDir/firing/goals` 一致（5328 / 4659 / 6818）；满池 AOT `tmp/rule-simplify-p8b3.jsonl` 与基线 `tmp/rule-hard-s24-t56-final.jsonl` **2100 行全字段 0 差异**（1983/2100）；`bun run check` **4048 pass / 9 skip / 0 fail**；`bun run build` exit 0；`freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`。未 push。
- **剩余**：`exec/drive.ts::driveImpl`（1397 行）尚未拆；P7 全量消融待算力预算。

## 2026-12-31 Rule AI 简化计划 P8b 续做（拆 exec/drive.ts::driveImpl，行为 0 差异）

- **driveImpl（1397 → 188 行编排器）**：
  - 完成/到达：新增 `completeGoalAndRedrive` 复用完成 + 递归弹槽逻辑；`driveArrivalAlign`（exactCell NAVIGATE 对齐 / alignV3 像素回正 / 到达完成）。
  - 早期分支：`driveDeadEndDuel`、`resolveLandingDuel`（返回 `LandingDuelState`）、`driveDirectFireEarly`（hop 开火 / 在途开火 / 侧翼等待 / 同排火线）、`driveShootBranch`、`driveHuntPixelAlign`、`driveTurnFireAndCarve`。
  - 路径与移动：`drivePathStep`、`driveIceLaneCommit`、`driveSnapAlign`、`driveSafeEntryAndLaneGuard`、`driveHoldGates`（fireStep/holdFire/laneWait/stopFire/threatHold/turnFire 触发，返回 `DriveMoveResult`）、`driveOpfireAndAlly`、`driveBlockedByTank`、`driveStepExecute`。
  - 初始化：`resolveDriveIntent` 收拢 cell/goalType/curToken/posShoot*/south* 计算。
  - 所有 `goalType` 形参按常量类型用 `number`；新增 import `World` 与 `GoalTokenLike`；体块按原缩进原样搬移，仅 bare `return` 改为返回布尔/结果对象，行为等价。
- **验收**：3 条 trace 逐拍 `moveDir/firing/goals` 一致（5328 / 4659 / 6818）；满池 AOT `tmp/rule-simplify-p8b4.jsonl` 与基线 `tmp/rule-hard-s24-t56-final.jsonl` **2100 行全字段 0 差异**（1983/2100）；`bun run check` **4048 pass / 9 skip / 0 fail**；`bun run build` exit 0；`freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`。未 push。


## 2026-12-31 Rule AI 简化计划 P7：C 类 241 字段全量消融筛选 + 批次 1 退役

- **范围**：P7 批次 0 之后剩余 C 类 = 241 字段（静态清单 `tmp/rule-options-inventory.tsv` / `tmp/rule-options-c1c2.tsv`：C1 56 个 panel 生效覆盖 + C2 185 个 panel 未生效/仅调用方使用；P7 批次 0 已删 4 个 C0 字段，每个字段的结论见文末总表）。
- **C1 消融口径（70 局筛选哨兵）**：逐字段单因子注入 `--rule-goal-json`（目标层：`{...PANEL_GOAL_OPTIONS, [field]: off}`）或 `--rule-exec-json`（执行器：`{[field]: off}`），`off` 取值 = boolean→`false`、number→`0`；同池 `--seed0 43895720` 前 70 局（2 seeds × 35 关，`tmp/p7/base70.jsonl` 基线 wins 66 / gameover 4 / meanScore 0.909081 / kills 1355）。
  - 56 字段全部跑完：**32 FAIL（任一指标劣化，保留）**、**11 PASS-METRIC 但 diffRows>0（轨迹已变，违反交付逐字节等价，保留）**、**13 PASS-IDENTICAL**（其中 11 个仍有 tools/tests 调用点，删字段需迁移，保留；2 个无调用点且为结构等价，进批次 1 退役：`shootRelocateMargin`、`shootBrickNorthVal`）。
  - **说明**：上一轮以 70 局哨兵做全字段第一轮筛选（并据此保守保留所有负/差分字段）；未对 56 字段逐个跑 2100 两池确认。由于没有任何 C1 字段以「两池通过」为依据进入删除候选，本轮 C1 退役仅来自无调用方的结构等价字段（panel 值=缺省/常量），删除后已用 2100 局全字段对账 0 差异复核。P9 收尾时对「哨兵等价但保留调用方」的 11 个字段补跑 2100 筛选池复核（见下条），结果不改变任何删除决策（11 字段全部保留）。
  - 哨兵等价但保留调用方的 11 字段：`huntRelaxMatch`、`shootMinScore`、`threatLanePenalty`、`threatLaneCells`、`huntIceCommit`、`muzzleGateTicks`、`shootExpectMin`、`shootEntryNoLine`、`shootPickMinExpect`、`shootPickMinScore`、`shootGraceTicks`。
  - **P9 补测：11 个哨兵等价字段 2100 局筛选池复核**（`tmp/p7/full2100/results.tsv`；`--games 2100 --seed0 43895720 --jobs 8`，同筛选池，新跑基线 `_baseline_2100_43895720.jsonl` 与 `tmp/rule-hard-s24-t56-final.jsonl` 2100 行 100 字段 0 差异）：
    - **7 字段仍全字段 0 差异（PASS-IDENTICAL）**：`threatLanePenalty`（panel 0→0，关闭注入与缺省同值，等价平凡）、`threatLaneCells`（14→0）、`muzzleGateTicks`（12→0）、`shootExpectMin`（1→0）、`shootEntryNoLine`（true→false）、`shootPickMinExpect`（1→0）、`shootPickMinScore`（0.2→0）——交付缺省下 2100 局全池确为 no-op；因 tools/tests 仍显式传值未迁移，保留字段。
    - **1 字段轨迹变但指标持平（PASS-METRIC）**：`huntRelaxMatch`（true→false，diffRows=1，wins 1983 / kills 40937 不变，meanScore +0.000018）——非逐字节等价，保留。
    - **2 字段指标劣化（FAIL）**：`shootMinScore`（0.02→0，diffRows=29，kills 40936 −1）、`huntIceCommit`（true→false，diffRows=14，wins 1982 −1 / gameover 117 +1 / kills 40933 −4）——保留。
    - **1 字段关闭后反而 +2 胜（按 Δwins=0 判据记 FAIL）**：`shootGraceTicks`（60→0，diffRows=50，wins 1985 +2 / gameover 114 −2 / kills 40960 +23）——本 plan 禁把消融读数当调参（§2.3 / 风险表），只记录为后续独立调参线索，不改缺省、保留字段。
    - **小结**：70 局哨兵对等价判定覆盖不足（11 字段中 4 个在 2100 局出现差异，含 2 个指标劣化、1 个 +2 胜）；因 11 字段均有 tools/tests 调用点、本轮未迁移，全部保留，删除决策不变。
- **C2 结论（185 字段）**：不做关默认值空消融，按静态调用点 + 结构等价逐字段判别：
  - **14 字段退役（批次 1）**：无 tools/tests 调用点、缺省值为唯一生效值，删除选项字段并把缺省常量内联：`huntRadius`、`pickupQuietBase`、`shootOpening`、`shootLosNorthDirect`、`shootPosHoldAlign`、`shootPosHoldTransitFire`、`shootSideLosW`、`shootLosSteelVal`、`shootLosShortlistN`、`turnFireMinProb`、`baseThreatCells`、`densityRadiusCells`、`lateRem`、`earlyRem`。
  - **4 个 RuleEnv 字段保留**（`unlock` / `defHoldNow` / `pickupTierGate` / `pickupCritBase`：`process.env.RULE_*` 运行时契约）；**`skipEnemyIds` 保留**（dispatch 动态传入的运行时参数）；其余 **166 字段保留**（tools/tests 调用点仍显式使用、未迁移，逐字段计数见总表）。
- **批次 1 退役合计 16 字段**（2 C1 + 14 C2）：修改 `src/ai/rule/contracts/options.ts`（接口字段与默认表项）、`src/ai/rule/panel.ts`、`src/ai/rule/goals/goal-planner.ts`、`src/ai/rule/goals/freeze-goals.ts`、`src/ai/rule/exec/controller-state.ts`；选项接口/默认表/panel 已无这些字段，读取点改同值常量（规则内局部变量名保留），tools/tests 无可执行引用（仅 2 处测试注释提及旧名）。
- **批次 1 验收**：
  - 满池 AOT 2100 局（`--policy rule --games 2100 --seed0 43895720 --jobs 8`）`tmp/rule-simplify-p7-batch1.jsonl` = **1983/2100**，与基线 `tmp/rule-hard-s24-t56-final.jsonl` **2100 行 100 字段全字段 0 差异**（`tmp/rule-simplify-diff.ts`）。
  - `bun run check` **4048 pass / 9 skip / 0 fail**；`bun run build` exit 0；`freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)` 不变。
- **逐字段结论总表（241 字段）**：

| 字段 | 类 | 接口 | 读数（70 局哨兵）/ 调用点 | 结论 |
|---|---|---|---|---|
| `unlock` | C2 | RuleEnv | process.env RULE_* 运行时读取；tools=0/tests=1；外部 A/B 契约未迁移 | 保留（RuleEnv 环境契约） |
| `defHoldNow` | C2 | RuleEnv | process.env RULE_* 运行时读取；tools=0/tests=0；外部 A/B 契约未迁移 | 保留（RuleEnv 环境契约） |
| `pickupTierGate` | C2 | RuleEnv | process.env RULE_* 运行时读取；tools=0/tests=0；外部 A/B 契约未迁移 | 保留（RuleEnv 环境契约） |
| `pickupCritBase` | C2 | RuleEnv | process.env RULE_* 运行时读取；tools=0/tests=0；外部 A/B 契约未迁移 | 保留（RuleEnv 环境契约） |
| `routeMaxFlight` | C2 | ExecutorOptions | tools=2/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `fireStep` | C1 | ExecutorOptions | panel=true→false；Δwins=-1、Δgameover=1、ΔmeanScore=-0.006371、Δkills=-3、diffRows=22 | 保留（消融指标劣化） |
| `fireStepToward` | C1 | ExecutorOptions | panel=true→false；Δwins=-1、Δgameover=1、ΔmeanScore=-0.014567、Δkills=-19、diffRows=53 | 保留（消融指标劣化） |
| `coverStop` | C2 | ExecutorOptions | tools=15/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `slackCombat` | C1 | ExecutorOptions | panel=true→false；Δwins=0、diffRows=1；tools=11/tests=0 | 保留（轨迹已变，违反逐字节等价） |
| `huntRelaxMatch` | C1 | ExecutorOptions | panel=true→false；哨兵 diffRows=0；tools=4/tests=5，删字段需迁移调用点 | 保留（调用方未迁移） |
| `baseAlert` | C2 | ExecutorOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `baseAlertStance` | C2 | ExecutorOptions | tools=1/tests=6 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `baseAlertTicks` | C2 | ExecutorOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `baseAlertDist` | C2 | ExecutorOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntFaceWeight` | C2 | ExecutorOptions | tools=5/tests=8 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntSoloTune` | C1 | ExecutorOptions | panel=true→false；Δwins=0、diffRows=68；tools=7/tests=10 | 保留（轨迹已变，违反逐字节等价） |
| `baseRescue` | C2 | ExecutorOptions | tools=5/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntMultiCover` | C2 | ExecutorOptions | tools=4/tests=8 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntMultiCoverW` | C2 | ExecutorOptions | tools=2/tests=6 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntBaseAhead` | C2 | ExecutorOptions | tools=2/tests=11 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntBaseAheadTicks` | C2 | ExecutorOptions | tools=1/tests=6 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntBaseAheadCells` | C2 | ExecutorOptions | tools=1/tests=8 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntStanceStick` | C1 | ExecutorOptions | panel=true→false；Δwins=2、Δgameover=-2、ΔmeanScore=0.024640、Δkills=21、diffRows=70 | 保留（消融指标劣化） |
| `huntBaseFallback` | C1 | ExecutorOptions | panel=true→false；Δwins=0、diffRows=5；tools=4/tests=9 | 保留（轨迹已变，违反逐字节等价） |
| `huntBaseFallbackDist` | C2 | ExecutorOptions | tools=0/tests=2 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntBaseFallbackMaxGoals` | C2 | ExecutorOptions | tools=2/tests=8 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `baseFallbackPriority` | C2 | ExecutorOptions | tools=1/tests=13 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntBaseFallbackWideGoals` | C2 | ExecutorOptions | tools=2/tests=2 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntBaseFallbackStrict` | C2 | ExecutorOptions | tools=1/tests=1 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntBaseFallbackRing` | C2 | ExecutorOptions | tools=2/tests=2 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntBaseFallbackTrackedDist` | C2 | ExecutorOptions | tools=2/tests=1 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntBlockBase` | C2 | ExecutorOptions | tools=1/tests=6 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntStanceLock` | C2 | ExecutorOptions | tools=6/tests=8 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntStanceMax` | C2 | ExecutorOptions | tools=5/tests=6 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntStanceDist` | C2 | ExecutorOptions | tools=4/tests=6 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntFinishW` | C2 | ExecutorOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntWoundW` | C2 | ExecutorOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `defendTargetHold` | C2 | ExecutorOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntFocusBias` | C2 | ExecutorOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `defendStanceWalk` | C2 | ExecutorOptions | tools=1/tests=9 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `baseFlatFace` | C2 | ExecutorOptions | tools=10/tests=29 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootMinScore` | C1 | CombatOptions | panel=0.02→0；哨兵 diffRows=0；tools=8/tests=2，删字段需迁移调用点 | 保留（调用方未迁移） |
| `shootIdleClose` | C2 | CombatOptions | tools=7/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootCarve` | C2 | CombatOptions | tools=7/tests=2 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootFireMaxCells` | C2 | CombatOptions | tools=5/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootFireStable` | C2 | CombatOptions | tools=5/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootFireGateCells` | C2 | CombatOptions | tools=2/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootFireGateTicks` | C2 | CombatOptions | tools=2/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootSprayLead` | C2 | CombatOptions | tools=2/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootIdleFace` | C2 | CombatOptions | tools=7/tests=2 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootSprayNear` | C2 | CombatOptions | tools=6/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootLoose` | C2 | CombatOptions | tools=3/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootLooseCells` | C2 | CombatOptions | tools=6/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `leadMinProb` | C1 | CombatOptions | panel=0.8→0；Δwins=0、Δgameover=0、ΔmeanScore=0.000274、Δkills=-4、diffRows=69 | 保留（消融指标劣化） |
| `crossWait` | C1 | CombatOptions | panel=true→false；Δwins=1、Δgameover=-1、ΔmeanScore=0.014828、Δkills=26、diffRows=68 | 保留（消融指标劣化） |
| `turnFire` | C1 | CombatOptions | panel=true→false；Δwins=1、Δgameover=-1、ΔmeanScore=0.008703、Δkills=8、diffRows=30 | 保留（消融指标劣化） |
| `turnFireMinProb` | C2 | CombatOptions | 无 tools/tests 调用点；缺省值内联；2100 局全字段对账 0 差异 | 退役（批次 1） |
| `turnFireRelease` | C2 | CombatOptions | tools=15/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `stopFire` | C2 | CombatOptions | tools=15/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `holdFire` | C1 | CombatOptions | panel=true→false；Δwins=0、diffRows=29；tools=22/tests=5 | 保留（轨迹已变，违反逐字节等价） |
| `holdFireSafe` | C2 | CombatOptions | tools=15/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `holdFireSlackExit` | C2 | CombatOptions | tools=15/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `holdFireOpen` | C2 | CombatOptions | tools=15/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `opfireLateral` | C2 | CombatOptions | tools=13/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `opfireMaxCells` | C2 | CombatOptions | tools=1/tests=1 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `breachFire` | C2 | CombatOptions | tools=11/tests=1 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntLoose` | C2 | CombatOptions | tools=7/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntAnyTarget` | C1 | CombatOptions | panel=true→false；Δwins=-3、Δgameover=3、ΔmeanScore=-0.032307、Δkills=-3、diffRows=69 | 保留（消融指标劣化） |
| `blockAim` | C2 | CombatOptions | tools=7/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `faceWaitBreak` | C2 | CombatOptions | tools=7/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `opfireHunt` | C2 | CombatOptions | tools=7/tests=4 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntInterceptWait` | C2 | CombatOptions | tools=1/tests=6 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `leadReachCheck` | C2 | CombatOptions | tools=1/tests=5 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `crossWaitMax` | C2 | CombatOptions | tools=5/tests=4 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `replanEvery` | C1 | NavigationOptions | panel=30→0；Δwins=-1、Δgameover=1、ΔmeanScore=-0.011291、Δkills=-5、diffRows=66 | 保留（消融指标劣化） |
| `horizonTicks` | C2 | NavigationOptions | tools=0/tests=1 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `a1` | C2 | NavigationOptions | tools=22/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `threatAvoid` | C1 | NavigationOptions | panel=true→false；Δwins=1、Δgameover=-1、ΔmeanScore=0.010093、Δkills=4、diffRows=33 | 保留（消融指标劣化） |
| `threatLanePenalty` | C1 | NavigationOptions | panel=0→0；哨兵 diffRows=0；tools=6/tests=0，删字段需迁移调用点 | 保留（调用方未迁移） |
| `threatLaneCells` | C1 | NavigationOptions | panel=14→0；哨兵 diffRows=0；tools=6/tests=0，删字段需迁移调用点 | 保留（调用方未迁移） |
| `threatHold` | C2 | NavigationOptions | tools=15/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `threatStep` | C1 | NavigationOptions | panel=true→false；Δwins=0、Δgameover=0、ΔmeanScore=-0.000495、Δkills=0、diffRows=19 | 保留（消融指标劣化） |
| `threatStepWindow` | C2 | NavigationOptions | tools=6/tests=5 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `turnDefer` | C1 | NavigationOptions | panel=true→false；Δwins=-3、Δgameover=3、ΔmeanScore=-0.028276、Δkills=-26、diffRows=70 | 保留（消融指标劣化） |
| `laneStep` | C2 | NavigationOptions | tools=15/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `laneWait` | C2 | NavigationOptions | tools=20/tests=4 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `laneTiming` | C2 | NavigationOptions | tools=15/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `routeClear` | C2 | NavigationOptions | tools=15/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `fireRoute` | C1 | NavigationOptions | panel=true→false；Δwins=1、Δgameover=-1、ΔmeanScore=0.014824、Δkills=20、diffRows=69 | 保留（消融指标劣化） |
| `coverRoute` | C2 | NavigationOptions | tools=16/tests=4 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `coverRouteBonus` | C2 | NavigationOptions | tools=3/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `threatStepHunt` | C2 | NavigationOptions | tools=10/tests=4 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntEscort` | C2 | NavigationOptions | tools=4/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntNearStance` | C1 | NavigationOptions | panel=true→false；Δwins=-3、Δgameover=3、ΔmeanScore=-0.022568、Δkills=-1、diffRows=41 | 保留（消融指标劣化） |
| `huntPixelAlign` | C2 | NavigationOptions | tools=1/tests=9 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntDangerRing` | C2 | NavigationOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntDangerDist` | C2 | NavigationOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntWalkCap` | C2 | NavigationOptions | tools=1/tests=6 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `stanceHold` | C2 | NavigationOptions | tools=11/tests=10 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `unblockStep` | C2 | NavigationOptions | tools=1/tests=4 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `avoidTankBody` | C2 | NavigationOptions | tools=1/tests=6 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `stallAbandonTicks` | C2 | NavigationOptions | tools=5/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `stanceHoldRange` | C2 | NavigationOptions | tools=11/tests=7 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `baseIntercept` | C2 | SurvivalOptions | tools=1/tests=20 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `endgameFlank` | C2 | SurvivalOptions | tools=0/tests=7 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `safeEntry` | C2 | SurvivalOptions | tools=0/tests=21 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `dodge` | C2 | SurvivalOptions | tools=71/tests=139 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntEvadeMuzzleMinDist` | C2 | SurvivalOptions | tools=1/tests=16 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntEvadeMuzzleCells` | C2 | SurvivalOptions | tools=1/tests=16 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntEvadeMuzzleHold` | C2 | SurvivalOptions | tools=1/tests=17 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntIceCommit` | C1 | SurvivalOptions | panel=true→false；哨兵 diffRows=0；tools=4/tests=20，删字段需迁移调用点 | 保留（调用方未迁移） |
| `huntSafeStance` | C2 | SurvivalOptions | tools=5/tests=6 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntEvade` | C1 | SurvivalOptions | panel=true→false；Δwins=2、Δgameover=-1、ΔmeanScore=0.007861、Δkills=33、diffRows=67 | 保留（消融指标劣化） |
| `hopEvade` | C1 | SurvivalOptions | panel=true→false；Δwins=2、Δgameover=-2、ΔmeanScore=0.021634、Δkills=18、diffRows=33 | 保留（消融指标劣化） |
| `huntEvadeClearance` | C2 | SurvivalOptions | tools=1/tests=16 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntEvadeMinTicks` | C2 | SurvivalOptions | tools=1/tests=16 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntEvadeMuzzle` | C2 | SurvivalOptions | tools=4/tests=20 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntEvadeMuzzleReady` | C2 | SurvivalOptions | tools=2/tests=16 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntEvadeMuzzleCd` | C2 | SurvivalOptions | tools=2/tests=17 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntEvadeMuzzleMode` | C2 | SurvivalOptions | tools=2/tests=18 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `baseSeal` | C2 | SurvivalOptions | tools=5/tests=23 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `baseSealCells` | C2 | SurvivalOptions | tools=4/tests=22 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `baseSealRing` | C2 | SurvivalOptions | tools=4/tests=16 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `muzzleGate` | C2 | SurvivalOptions | tools=17/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `muzzleGateTicks` | C1 | SurvivalOptions | panel=12→0；哨兵 diffRows=0；tools=7/tests=3，删字段需迁移调用点 | 保留（调用方未迁移） |
| `muzzleGateMinRing` | C2 | SurvivalOptions | tools=3/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `baseSealNear` | C2 | SurvivalOptions | tools=4/tests=16 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `baseSealMaxRun` | C2 | SurvivalOptions | tools=4/tests=16 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `controlledTank` | C2 | GoalControllerOptions | tools=1/tests=19 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `superItems` | C2 | GoalControllerOptions | tools=0/tests=16 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `huntRadius` | C2 | GoalOptions | 无 tools/tests 调用点；缺省值内联；2100 局全字段对账 0 差异 | 退役（批次 1） |
| `pickupQuietBase` | C2 | GoalOptions | 无 tools/tests 调用点；缺省值内联；2100 局全字段对账 0 差异 | 退役（批次 1） |
| `pickupValueBonus` | C2 | GoalOptions | tools=1/tests=29 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `woundedTargetW` | C2 | GoalOptions | tools=1/tests=2 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootMaxDist` | C2 | GoalOptions | tools=7/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootEntryEndgameOff` | C2 | GoalOptions | tools=2/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootEntryMaxRemaining` | C2 | GoalOptions | tools=3/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootEntryMinKills` | C2 | GoalOptions | tools=3/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootPressureBand` | C1 | GoalOptions | panel=16→0；Δwins=0、diffRows=46；tools=8/tests=5 | 保留（轨迹已变，违反逐字节等价） |
| `shootPlayerMaxBase` | C2 | GoalOptions | tools=7/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootHold` | C2 | GoalOptions | tools=11/tests=4 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootStand` | C1 | GoalOptions | panel=true→false；Δwins=-3、Δgameover=3、ΔmeanScore=-0.021613、Δkills=-14、diffRows=70 | 保留（消融指标劣化） |
| `shootHorizon` | C1 | GoalOptions | panel=120→0；Δwins=0、diffRows=4；tools=9/tests=1 | 保留（轨迹已变，违反逐字节等价） |
| `shootExpectMin` | C1 | GoalOptions | panel=1→0；哨兵 diffRows=0；tools=8/tests=5，删字段需迁移调用点 | 保留（调用方未迁移） |
| `shootHoldMin` | C1 | GoalOptions | panel=0.8→0；Δwins=0、diffRows=1；tools=9/tests=8 | 保留（轨迹已变，违反逐字节等价） |
| `shootHoldHorizon` | C1 | GoalOptions | panel=240→0；Δwins=-1、Δgameover=1、ΔmeanScore=-0.007236、Δkills=-4、diffRows=45 | 保留（消融指标劣化） |
| `shootCooldown` | C1 | GoalOptions | panel=90→0；Δwins=1、Δgameover=-1、ΔmeanScore=0.010210、Δkills=5、diffRows=18 | 保留（消融指标劣化） |
| `shootQuietBase` | C1 | GoalOptions | panel=16→0；Δwins=1、Δgameover=-1、ΔmeanScore=0.011463、Δkills=14、diffRows=25 | 保留（消融指标劣化） |
| `shootEntryDefendHold` | C2 | GoalOptions | tools=5/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `lastShootFrame` | C2 | GoalOptions | tools=9/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootDuel` | C2 | GoalOptions | tools=9/tests=39 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `approachMinRow` | C2 | GoalOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootReentry` | C2 | GoalOptions | tools=7/tests=15 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootEntryNoLine` | C1 | GoalOptions | panel=true→false；哨兵 diffRows=0；tools=6/tests=5，删字段需迁移调用点 | 保留（调用方未迁移） |
| `shootEntryHorizon` | C2 | GoalOptions | tools=6/tests=1 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootEntryNorthClear` | C2 | GoalOptions | tools=5/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootEntryNearMax` | C2 | GoalOptions | tools=5/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootMaxTicks` | C2 | GoalOptions | tools=6/tests=6 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootExitDrainHorizon` | C2 | GoalOptions | tools=6/tests=15 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootExitDrainMin` | C2 | GoalOptions | tools=6/tests=1 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootNearGuard` | C2 | GoalOptions | tools=7/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootPickNeedLine` | C2 | GoalOptions | tools=2/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootPickMinExpect` | C1 | GoalOptions | panel=1→0；哨兵 diffRows=0；tools=2/tests=6，删字段需迁移调用点 | 保留（调用方未迁移） |
| `takeover` | C2 | GoalOptions | tools=6/tests=6 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootPickMinScore` | C1 | GoalOptions | panel=0.2→0；哨兵 diffRows=0；tools=3/tests=4，删字段需迁移调用点 | 保留（调用方未迁移） |
| `shootPickNorthLaneW` | C2 | GoalOptions | tools=3/tests=1 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootPickSpawnCoverW` | C2 | GoalOptions | tools=3/tests=1 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootEntryWalk` | C1 | GoalOptions | panel=4→0；Δwins=1、Δgameover=-1、ΔmeanScore=0.012251、Δkills=11、diffRows=61 | 保留（消融指标劣化） |
| `shootHop` | C2 | GoalOptions | tools=6/tests=1 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootHopTicks` | C2 | GoalOptions | tools=2/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootHopMargin` | C2 | GoalOptions | tools=2/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootHopMinShootTicks` | C2 | GoalOptions | tools=2/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootOpening` | C2 | GoalOptions | 无 tools/tests 调用点；缺省值内联；2100 局全字段对账 0 差异 | 退役（批次 1） |
| `openingWindow` | C2 | GoalOptions | tools=8/tests=1 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `prev` | C2 | GoalOptions | tools=77/tests=119 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootPrev` | C2 | GoalOptions | tools=0/tests=26 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `defendHighRace` | C1 | GoalOptions | panel=true→false；Δwins=0、diffRows=14；tools=0/tests=0 | 保留（轨迹已变，违反逐字节等价） |
| `prevRacePickup` | C2 | GoalOptions | tools=0/tests=2 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `lastDefendFrame` | C2 | GoalOptions | tools=12/tests=4 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootStaleMaxEnemies` | C1 | GoalOptions | panel=999→0；Δwins=-4、Δgameover=4、ΔmeanScore=-0.039120、Δkills=-22、diffRows=31 | 保留（消融指标劣化） |
| `lastShotFrame` | C2 | GoalOptions | tools=10/tests=9 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `lastHitFrame` | C2 | GoalOptions | tools=9/tests=16 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootSnipeStepW` | C1 | GoalOptions | panel=0.25→0；Δwins=0、Δgameover=0、ΔmeanScore=0.003231、Δkills=-3、diffRows=20 | 保留（消融指标劣化） |
| `shootSnipeNorthW` | C1 | GoalOptions | panel=0.3→0；Δwins=1、Δgameover=-1、ΔmeanScore=0.008778、Δkills=3、diffRows=7 | 保留（消融指标劣化） |
| `shootSnipeCorridorW` | C1 | GoalOptions | panel=0.4→0；Δwins=0、diffRows=1；tools=0/tests=0 | 保留（轨迹已变，违反逐字节等价） |
| `shootRelocateWalk` | C1 | GoalOptions | panel=4→0；Δwins=2、Δgameover=-2、ΔmeanScore=0.020113、Δkills=15、diffRows=15 | 保留（消融指标劣化） |
| `shootRelocateMargin` | C1 | GoalOptions | panel=0.6→0；哨兵 diffRows=0；tools=0/tests=0；结构等价（panel 值=缺省/常量，无调用方） | 退役（批次 1） |
| `shootStancePreferW` | C1 | GoalOptions | panel=0.3→0；Δwins=0、Δgameover=0、ΔmeanScore=-0.000874、Δkills=0、diffRows=3 | 保留（消融指标劣化） |
| `shootEntryMinBase` | C1 | GoalOptions | panel=5→0；Δwins=0、Δgameover=0、ΔmeanScore=-0.000583、Δkills=0、diffRows=2 | 保留（消融指标劣化） |
| `shootGraceTicks` | C1 | GoalOptions | panel=60→0；哨兵 diffRows=0；tools=0/tests=24，删字段需迁移调用点 | 保留（调用方未迁移） |
| `shootShieldCampExit` | C2 | GoalOptions | tools=0/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootCooldownRadius` | C1 | GoalOptions | panel=1→0；Δwins=1、Δgameover=-1、ΔmeanScore=0.008741、Δkills=5、diffRows=17 | 保留（消融指标劣化） |
| `shootBrickNorthVal` | C1 | GoalOptions | panel=0.45→0；哨兵 diffRows=0；tools=0/tests=0；结构等价（panel 值=缺省/常量，无调用方） | 退役（批次 1） |
| `shootLosPick` | C1 | GoalOptions | panel=true→false；Δwins=3、Δgameover=-3、ΔmeanScore=0.034187、Δkills=37、diffRows=70 | 保留（消融指标劣化） |
| `shootLosLeadTicks` | C1 | GoalOptions | panel=45→0；Δwins=0、diffRows=69；tools=0/tests=0 | 保留（轨迹已变，违反逐字节等价） |
| `shootLosLeadW` | C1 | GoalOptions | panel=1→0；Δwins=1、Δgameover=-1、ΔmeanScore=0.015743、Δkills=30、diffRows=65 | 保留（消融指标劣化） |
| `shootLosMinCross` | C2 | GoalOptions | tools=0/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootPickCut` | C2 | GoalOptions | tools=0/tests=10 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootPickCutRadius` | C2 | GoalOptions | tools=0/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootLosNorthDirect` | C2 | GoalOptions | 无 tools/tests 调用点；缺省值内联；2100 局全字段对账 0 差异 | 退役（批次 1） |
| `shootHoldExpectMode` | C2 | GoalOptions | tools=0/tests=2 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootTransitMinValue` | C2 | GoalOptions | tools=0/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootPosHoldAlign` | C2 | GoalOptions | 无 tools/tests 调用点；缺省值内联；2100 局全字段对账 0 差异 | 退役（批次 1） |
| `shootPosHoldTransitFire` | C2 | GoalOptions | 无 tools/tests 调用点；缺省值内联；2100 局全字段对账 0 差异 | 退役（批次 1） |
| `shootAlignV3` | C1 | GoalOptions | panel=1→0；Δwins=-4、Δgameover=4、ΔmeanScore=-0.036306、Δkills=-27、diffRows=69 | 保留（消融指标劣化） |
| `shootUpLosW` | C2 | GoalOptions | tools=0/tests=1 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `shootSideLosW` | C2 | GoalOptions | 无 tools/tests 调用点；缺省值内联；2100 局全字段对账 0 差异 | 退役（批次 1） |
| `shootLosSteelVal` | C2 | GoalOptions | 无 tools/tests 调用点；缺省值内联；2100 局全字段对账 0 差异 | 退役（批次 1） |
| `shootLosShortlistN` | C2 | GoalOptions | 无 tools/tests 调用点；缺省值内联；2100 局全字段对账 0 差异 | 退役（批次 1） |
| `shootMuzzleExitTicks` | C1 | GoalOptions | panel=24→0；Δwins=1、Δgameover=-1、ΔmeanScore=0.010922、Δkills=23、diffRows=46 | 保留（消融指标劣化） |
| `shootLowConfirmTicks` | C1 | GoalOptions | panel=48→0；Δwins=0、diffRows=7；tools=0/tests=9 | 保留（轨迹已变，违反逐字节等价） |
| `shootNoSouthPull` | C1 | GoalOptions | panel=true→false；Δwins=-1、Δgameover=1、ΔmeanScore=-0.009033、Δkills=-10、diffRows=40 | 保留（消融指标劣化） |
| `closeBaseSlack` | C2 | GoalOptions | tools=8/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `multiHunt` | C2 | GoalOptions | tools=9/tests=6 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `multiHuntBand` | C2 | GoalOptions | tools=8/tests=5 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `baseLeash` | C2 | GoalOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `baseThreatCells` | C2 | FreezePolicyOptions | 无 tools/tests 调用点；缺省值内联；2100 局全字段对账 0 差异 | 退役（批次 1） |
| `engageCells` | C2 | FreezePolicyOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `lateEngageCells` | C2 | FreezePolicyOptions | tools=20/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `pickupCells` | C2 | FreezePolicyOptions | tools=20/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `mode` | C2 | FreezePolicyOptions | tools=171/tests=200 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `pickupNearCells` | C2 | FreezePolicyOptions | tools=11/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `midPickupNearCells` | C2 | FreezePolicyOptions | tools=4/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `densityToleranceCells` | C2 | FreezePolicyOptions | tools=3/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `densityRadiusCells` | C2 | FreezePolicyOptions | 无 tools/tests 调用点；缺省值内联；2100 局全字段对账 0 差异 | 退役（批次 1） |
| `baseThreatBonusCells` | C2 | FreezePolicyOptions | tools=6/tests=1 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `specialItemBonusCells` | C2 | FreezePolicyOptions | tools=3/tests=2 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `lateItemBonusCells` | C2 | FreezePolicyOptions | tools=9/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `lineBonusCells` | C2 | FreezePolicyOptions | tools=9/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `enemyLenDiscountCells` | C2 | FreezePolicyOptions | tools=5/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `freezeItemBonusCells` | C2 | FreezePolicyOptions | tools=5/tests=2 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `lateEnemyMaxCells` | C2 | FreezePolicyOptions | tools=4/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `boomEliteMarginCells` | C2 | FreezePolicyOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `lateRem` | C2 | FreezePolicyOptions | 无 tools/tests 调用点；缺省值内联；2100 局全字段对账 0 差异 | 退役（批次 1） |
| `earlyRem` | C2 | FreezePolicyOptions | 无 tools/tests 调用点；缺省值内联；2100 局全字段对账 0 差异 | 退役（批次 1） |
| `secondaryPickupCells` | C2 | FreezePolicyOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `secondaryHuntCells` | C2 | FreezePolicyOptions | tools=1/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `freezeItemFirst` | C2 | FreezePolicyOptions | tools=19/tests=3 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `itemUrgencyTicks` | C2 | FreezePolicyOptions | tools=3/tests=0 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `onRoutePickupCells` | C2 | FreezePolicyOptions | tools=4/tests=4 调用点仍显式使用，未迁移 | 保留（调用方未迁移） |
| `skipEnemyIds` | C2 | FreezePolicyOptions | dispatch 动态传入 skip 集合；非静态死字段 | 保留（运行时内部参数） |

## 2026-12-31 Rule AI 简化计划 P9：收尾（文档对齐 + P7 收尾口径）

- **P7 收尾口径**：P7 批次 0/1 已落盘（见上节）。C1 未对全部 56 字段逐个跑 §3.3 的 2100 筛选池 + 确认池两池：上一轮以 70 局哨兵做全字段第一轮筛选，结论全部取保守方向（32 劣化 / 11 轨迹变 / 13 等价全部保留，无字段以「两池通过」为由进入删除候选）；批次 1 退役的 16 字段均来自「无 tools/tests 调用方 + 缺省/panel 值结构等价」，删除后已用 2100 局全字段对账 0 差异复核（行为等价证明强于消融）。两池复验的用途是防止误删，本轮无 C1 删除候选 ⇒ 该门槛无适用对象，P7 DoD（241 字段逐字段结论 + 删除批次 2100 全字段 0 差异 + freeze 不变）满足。
- **P9 补测**：对 13 个哨兵 PASS-IDENTICAL 中仍保留的 11 个字段补跑 2100 局筛选池（`tmp/p7/full2100/`，29.5 分钟）：7 个仍 0 差异、1 个轨迹变（`huntRelaxMatch`）、2 个劣化（`shootMinScore` / `huntIceCommit`）、1 个关闭后 +2 胜（`shootGraceTicks`，仅记为调参线索，不改缺省）。70 局哨兵等价判定覆盖不足被实证；11 字段均有 tools/tests 调用点，全部保留，删除决策不变。未跑确认池（无删除候选，不适用）。明细见上节「P9 补测」条。
- **文档对齐（S8/S9）**：`docs/rule-ai.md` 目录表补齐 `core/`（`memo.ts` `breakable.ts` `base-intercept.ts` `bullet-intercept.ts`）、`predict/duel-timing.ts`、`nav/ice-corridor.ts`；`exec/` 行更新 P8b 结果（`inferGoalsInner` 2034 行 / `driveImpl` 1397 行已拆为同文件私有子函数 + 短编排器，`controller.ts` 1381 行仅作实测记录，`≤ 1000` 为历史目标）；选项段补 P7 批次 0（4 字段）与批次 1（16 字段）退役清单；数据流补「两条目标层注入路径（`exec/goal-feed.ts` vs `RuleAIInput.plan()` + `PANEL_GUARD_GOAL_OPTIONS`，后者 33 字段绑 golden，本轮不合并）」。
- **验收（2026-12-31 收尾复核）**：`tmp/rule-simplify-p7-batch1.jsonl` vs 基线 `tmp/rule-hard-s24-t56-final.jsonl` = 2100 行 100 字段全字段 0 差异（1983/2100）；`bun run check` 4047 pass / 10 skip / 0 fail（WSL 探测用例在安全策略下自动 skip）；`bun run build` exit 0；`freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`。
- **工作树状态**：仅 `docs/rule-ai.md` 与本节（`docs/rule-ai-decisions.md`）未提交（P9 文档对齐）；等用户审查后按消息文件提交（不擅自 commit）。

## 2026-12-31 Rule AI 简化计划 P10：满池 2100 局 profile 与仿真性能优化（行为 0 差异）

- **profile 口径（tmp 不入库）**：`tmp/prof2100-slice.ts`（与 `eval-course-ckpt --policy rule` 同口径 `runEvalOne`）+ `tmp/prof2100-run.ts` 8 进程并行、每片 `bun --cpu-prof` 采样整片（262/263 局，合计 2100 局），`tmp/prof2100-summary.ts` 汇总 self/inclusive；优化前 298282 samples、优化后 276191 samples（−7.4%）。快速 A/B 台架 `tmp/perf-bench.ts`（`bun tools/aot-run.ts tmp/perf-bench.ts --games 25 --warmup 2`，固定 23 局 / 135476 ticks，单进程 AOT）。
- **优化前热点（self）**：`core/memo.ts::get` **6.45%**（P8a 统一 memo 的逐键 `width > N` 判定）+ `set` 1.35%、`predictHitCore` 4.01%、`copyDataProperties` 3.10%、`runEvalOne` 2.23%、`tryDirectFire` 2.07%、`isPassable` 1.71%、`resolveGoalOptions` 1.66%、`baseInLine` 1.64%、`rankTargets` 1.42%；inclusive：`planGoals` 38.23%（其中 `resolvePlanOptions` 5.25%）、`drive` 22.41%、`enemyLaneCoversBox` 7.84%。
- **优化项（均严格等价、无新增模块级缓存实现，继续使用 P8a memo 工具）**：
  1. `GoalFeed` 复用 opts scratch + `goal-planner.ts::resolvePlanOptionsCached`：满池实测 `planGoals` 每拍调用（4803/5706 拍），此前每拍整对象展开 65+98 键并重新解析 180 字段；现同 opts 身份只刷新 7 个动态上下文键（prev/shootPrev/prevRacePickup/last*Frame），缓存实例归 GoalFeed 持有（非模块级状态）。
  2. `predict/threat.ts::enemyLaneCoversBox` 廉价几何否证：按弹丸带垂直轴跨度与主轴 `maxCells` 上界做必要条件剪枝，否证直接返回 false、跳过 memo 查找与逐格扫描（`stepEntersEnemyFireLane` 的 28 个轨迹点绝大多数在此被拒）；`enemyLaneCoversBox` 链自时占比 7.84% → 显著下降，memo get 自时 6.45% → 3.90%。
  3. 地形派生缓存（`TileValueMemo` / `SlotMemo`）：`spawnTopReachCols`（出生点顶部走廊可达列）、`laneWalkDist`（多源 BFS 距离/权重）、`core/breakable.ts` 保护钢/砖地形摘要（三条纵向路最南端 steel 行 + 中路无钢图）、`core/grid.ts::baseInLine` 基地射线地形命中位置（再按行/列检查车体遮挡）。
  4. `core/memo.ts` 定宽特化 `SlotMemo2/3/6/8/10/11`：硬编码键比较、去逐键 `width > N` 分支与默认参数展开；热 memo get 退出最终 top30。
  5. `core/shot-model.ts::predictHitCore`：单轴格边界外提 + 同一格内后续拍跳过地形重扫（格边界/砖清除拍在本次调用内不变）。
  6. 热路径微优化：`enemyHitTotal` / `tankBlockingStep` 直读 `world.tanks`（敌车数组，免 `allTanks` 视图校验），`tryDirectFire` / `evalStanceLosAt` 消除重复 `Math.hypot`，`evalStanceLosAt` 假想坦克只造 `baseInLine` 所需的 5 字段而非展开整辆 Tank。
- **实测收益与验收**：
  - 满池 AOT 2100 局（`--policy rule --games 2100 --seed0 43895720 --jobs 8`）`tmp/rule-simplify-p10.jsonl` = **1983/2100**，**158.0s → 137.7s（−12.8%，13.3 → 15.3 games/s）**，与基线 `tmp/rule-hard-s24-t56-final.jsonl` **2100 行 100 字段全字段 0 差异**（`tmp/rule-simplify-diff.ts`）。
  - 单进程 AOT 台架：**69.8 → 56.8 µs/tick（−18.7%）**。
  - 3 条基线逐拍 trace（`s24-base-l1-t56` / `s08` / `s03-t77`）逐拍 `moveDir/firing/goals` 全一致（5328 / 4659 / 6818 ticks）。
  - `bun run check` **4047 pass / 10 skip / 0 fail**；`bun run build` exit 0；`freeze:check` `FROZEN-SIGNATURE OK (e963eb04…)`。
- **最终热点（self）**：`predictHitCore` 4.78%、`runEvalOne` 2.93%（评测遥测）、`tryDirectFire` 2.49%、`laneAhead` 1.83%、`refresh` 1.67%、`rankTargets` 1.66%、`baseInLine` 1.51%；剩余以固有几何/物理计算与评测遥测为主，无单点 >5% 的可收敛缓存收益。
- **工作树状态**：16 个 TS 文件改动未提交，待用户审查。
