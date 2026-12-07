/** view/ — 训练控制台共享视图层（客户端安全：禁 import node: / fs / Bun 与服务端 api、actions 层）。
 *
 *  单一事实源：视图类型（ConsoleStateView / PoolView / IterRow …）与全部纯函数
 *  （sparkPoints / fmtTs / fmtPct / sortRows / filterGroups / shouldFollow …）。
 *  服务端（server 下的 api、iters、pool-history）与浏览器组件都从本目录 import。
 *
 *  分层纪律：
 *    - 本目录内**只允许**类型与纯函数：无 IO、无 node: 模块、无 Bun 全局（有禁词断言兜底）；
 *    - 调用方一律 import 本目录（`../web/view` 或 `../../view`），**不得直连内部文件**——
 *      内部拆分可自由演进，只由 index.ts 的再导出面兜底；
 *    - 依赖方向单向：web/app/** 与 server/** 可 import 本目录，反向禁止。
 *
 *  模块地图（按数据来源分组）：
 *    console-types  控制台整页视图  |  metric-types / bc-types  训练指标与 BC 账本行
    rotation       采样子集（窗口）与分关采集账的展示纯函数（两处渲染器共用一份文案）
 *    component-groups 组件卡分组（服务 vs 课程）|  component-roles  服务角色名与用途释义
 *    pool-types     节点池视图      |  eval-types / eval-export  评估板
 *    log-view       日志页          |  cards  卡片注册表
 *    error-types    组件错误登记表契约（类型 + 上限常量；**指纹不在这里** —— 它要服务端专有的
 *                   hash（客户端无此能力），住在服务端 api 层的 `error-fingerprint.ts`）
 *    loop-queue     调度器每课队列视图（单例卡片的读面）
 *    course-status  课程状态**单一派生**（pill 与矩阵同源；P1-10）
 *    format / spark / series / phase / rows / interaction  纯函数工具
 *    legacy-keys    浏览器本地键迁移
 *    course-overview 多课程并行总览（hub 侧）/ push worker 登记
 *    course-matrix  课程矩阵：并行总览 × 训练调度器的 outer join（问题 C5）
 *    course-admin   课程管理页（`/courses`）：全部课程 + 封存区 + 每行的下一步动作
 *    course-filter  侧栏课程选择器的过滤（系列名 / 多词 AND；当前课不被滤走）
 *    alerts         告警坞条目（严重度排序 + 折叠 + ack 可见性，问题 C4）
 *    routes         控制台路由（路径 ↔ 页面键、导航项、激活判定）
 *    gate-halt      门禁停机平台开关的展示件（时长档 + 两栏文案；契约在 stack/gate-halt.ts）
 */

// ── 内部模块（唯一对外出口；调用方一律 import 本目录，不直连内部文件）──
export * from './console-types'
export * from './error-types'
export * from './error-hints'
export * from './gate-halt'
export * from './component-groups'
export * from './component-roles'
export * from './bc-types'
export * from './bc-trend'
export * from './log-view'
export * from './metric-types'
export * from './behavior-metrics'
export * from './rotation'
export * from './pool-types'
export * from './eval-types'
export * from './eval-export'
export * from './format'
export * from './spark'
export * from './series'
export * from './compare-trends'
export * from './home-compare'
export * from './phase'
export * from './rows'
export * from './interaction'
export * from './legacy-keys'
export * from './cards'
export * from './course-overview'
export * from './contribution'
export * from './loop-queue'
export * from './course-status'
export * from './course-matrix'
export * from './course-admin'
export * from './course-filter'
export * from './alerts'
export * from './routes'
export * from './metric-columns'
export * from './col-order'
export * from './formula-metrics'
export * from './eval-a-banner'
export * from './temp-jobs'
