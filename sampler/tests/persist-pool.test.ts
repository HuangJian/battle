import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO_ROOT } from '../codehash-files'
import {
  PERSIST_DISABLE_STREAK,
  PERSIST_MODE_BY_ENTRY,
  PERSIST_REARM_MS,
  PERSIST_SERVE_ENTRY,
  armTaskTimeout,
  newPersistBreaker,
  notePersistAttempt,
  persistModeFor,
  persistSpawningAllowed,
  reapPlan,
  type PersistBreaker,
} from '../persist-pool'

/**
 * 长驻池的**纯策略 + 接线钉子**。
 *
 * 这里有两条互相独立的保障：
 *   1. **熔断语义**（`notePersistAttempt` / `persistSpawningAllowed`）：只停补位、不通停整池。
 *   2. **同质入口**（`PERSIST_SERVE_ENTRY` + `PERSIST_MODE_BY_ENTRY` / `persistModeFor`）：池里
 *      没有「腿」，所以「预热猜错腿」（a95 实测 3.0s/局 vs 对腿 1.39s/局）与「换腿退役重补」
 *      （一次 ~39s）这一整类问题在结构上不存在。**被删掉的那套策略不许悄悄回来**——源级钉子
 *      就钉这个。
 * 分派本身的等价性（同一进程交替跑两种 mode、产物逐字节一致）在 `tests/serve-any.test.ts`。
 */

describe('persist 熔断状态机（只停补位，不通停整池）', () => {
  const t0 = 1_000_000

  it('新状态：未停、无连败、允许新建', () => {
    const b = newPersistBreaker()
    expect(b).toEqual({ streak: 0, stopped: false, stoppedAtMs: 0 })
    expect(persistSpawningAllowed(b, t0)).toBe(true)
  })

  it('busy / skipped / taskErr 不改账（背压、未启用、任务级错误都不是池的健康信号）', () => {
    const b: PersistBreaker = { streak: 2, stopped: false, stoppedAtMs: 0 }
    expect(notePersistAttempt(b, 'busy', t0)).toBe(b)
    expect(notePersistAttempt(b, 'skipped', t0)).toBe(b)
    // taskErr = worker 报「这一局错了」而 worker 自己健康（serve-loop 仍在等下一行）。
    // 该不该算池的账由调用方看一次性兜底结果定（两路都挂 = 任务/数据问题）。
    expect(notePersistAttempt(b, 'taskErr', t0)).toBe(b)
    // 回归钉子：旧实现把「池满」也算失败 ⇒ 3 连就永久关池
    const busyFive = Array.from({ length: 5 }).reduce<PersistBreaker>(
      (s) => notePersistAttempt(s, 'busy', t0),
      newPersistBreaker(),
    )
    expect(busyFive.stopped).toBe(false)
    expect(busyFive.streak).toBe(0)
  })

  it(`连败 ${PERSIST_DISABLE_STREAK} 次 ⇒ 停补位；冷却前不放行、冷却后放行（半开）`, () => {
    let b = newPersistBreaker()
    for (let i = 1; i < PERSIST_DISABLE_STREAK; i++) {
      b = notePersistAttempt(b, 'failed', t0 + i)
      expect(b.stopped).toBe(false)
      expect(b.streak).toBe(i)
    }
    b = notePersistAttempt(b, 'failed', t0 + PERSIST_DISABLE_STREAK)
    expect(b.stopped).toBe(true)
    expect(b.stoppedAtMs).toBe(t0 + PERSIST_DISABLE_STREAK)
    // 冷却窗内：不允许新建（暖 worker 仍能服务 —— 本函数只管 spawn）
    expect(persistSpawningAllowed(b, t0 + PERSIST_REARM_MS)).toBe(false)
    expect(persistSpawningAllowed(b, t0 + PERSIST_DISABLE_STREAK + PERSIST_REARM_MS - 1)).toBe(
      false,
    )
    expect(persistSpawningAllowed(b, t0 + PERSIST_DISABLE_STREAK + PERSIST_REARM_MS)).toBe(true)
  })

  it('半开探针再失败 ⇒ 只重计时（不叠惩罚、不额外升格）', () => {
    const stopped: PersistBreaker = { streak: 3, stopped: true, stoppedAtMs: t0 }
    const after = notePersistAttempt(stopped, 'failed', t0 + PERSIST_REARM_MS + 5)
    expect(after.stopped).toBe(true)
    expect(after.streak).toBe(3)
    expect(after.stoppedAtMs).toBe(t0 + PERSIST_REARM_MS + 5)
    expect(persistSpawningAllowed(after, t0 + PERSIST_REARM_MS + 6)).toBe(false)
  })

  it('一次成功 ⇒ 连败与停补位一起复位（半开探针成功即恢复）', () => {
    const b: PersistBreaker = { streak: 7, stopped: true, stoppedAtMs: t0 }
    expect(notePersistAttempt(b, 'ok', t0 + 1)).toEqual(newPersistBreaker())
  })

  it('纯函数：不改入参', () => {
    const b = Object.freeze({ streak: 2, stopped: false, stoppedAtMs: 0 })
    notePersistAttempt(b, 'failed', t0)
    notePersistAttempt(b, 'ok', t0)
    expect(b).toEqual({ streak: 2, stopped: false, stoppedAtMs: 0 })
  })
})

describe('同质入口（mode token 取代「腿」）', () => {
  it('入口只有一个：所有导出器类任务都送给 PERSIST_SERVE_ENTRY', () => {
    expect(PERSIST_SERVE_ENTRY).toBe('tools/sim/serve-any.ts')
  })

  it('mode 表的值域 = 七个导出器，且 persistModeFor 对表外条目给 null', () => {
    expect(Object.keys(PERSIST_MODE_BY_ENTRY).sort()).toEqual([
      'tools/sim/export-eval-game.ts',
      'tools/sim/export-goal-rollout.ts',
      'tools/sim/export-godai-bc.ts',
      'tools/sim/export-intent-rollout.ts',
      'tools/sim/export-option-low-gate.ts',
      'tools/sim/export-option-low-rollout.ts',
      'tools/sim/export-rl-rollout.ts',
    ])
    expect(new Set(Object.values(PERSIST_MODE_BY_ENTRY)).size).toBe(7)
    expect(persistModeFor('tools/sim/export-eval-game.ts')).toBe('eval')
    expect(persistModeFor('tools/sim/export-godai-bc.ts')).toBe('bc')
    expect(persistModeFor('tools/sim/export-option-low-gate.ts')).toBe('eval-gate')
  })
})

describe('空闲回收（floor + 长阈值，2026-10-04）', () => {
  const now = 10_000_000

  it('只收「闲够久」的；在飞（null）与未到期的一律不收', () => {
    expect(
      reapPlan(
        [{ idleSinceMs: now - 40_000 }, { idleSinceMs: null }, { idleSinceMs: now - 5_000 }],
        { floor: 1, idleMs: 30_000, nowMs: now },
      ),
    ).toEqual([0])
  })

  it('回收后不小于 floor，且先收最久空闲的', () => {
    const cs = Array.from({ length: 6 }, (_, i) => ({ idleSinceMs: now - 100_000 - i }))
    const plan = reapPlan(cs, { floor: 4, idleMs: 30_000, nowMs: now })
    // 6 个全到期、预算 2（6-4）⇒ 收最久的两个：i=5（now-100005）先于 i=4
    expect([...plan].sort((a, b) => a - b)).toEqual([4, 5])
  })

  it('池不超 floor / 阈值关闭（idleMs<=0）⇒ 不收', () => {
    const cs = [{ idleSinceMs: now - 10 * 60_000 }]
    expect(reapPlan(cs, { floor: 4, idleMs: 30_000, nowMs: now })).toEqual([])
    expect(reapPlan(cs, { floor: 1, idleMs: 0, nowMs: now })).toEqual([])
  })

  it('floor ≤ 0 也至少留 1（把池收空 = 下一局无条件冷启）', () => {
    const cs = [{ idleSinceMs: now - 60_000 }, { idleSinceMs: now - 60_000 }]
    expect(reapPlan(cs, { floor: 0, idleMs: 30_000, nowMs: now })).toEqual([0])
  })
})

describe('单任务超时控制器（settle 后必须 cancel —— 2026-10-04 误杀回归）', () => {
  it('cancel 后不再触发；不 cancel 会在超时后触发', async () => {
    let fired = 0
    const t = armTaskTimeout(25, () => {
      fired++
    })
    t.cancel()
    await Bun.sleep(70)
    expect(fired).toBe(0)
    // 正控：同一实现、同一时间预算，不 cancel 就会触发
    armTaskTimeout(25, () => {
      fired++
    })
    await Bun.sleep(70)
    expect(fired).toBe(1)
  })
})

describe('sampler-agent 接线（源级钉子）', () => {
  const src = readFileSync(join(REPO_ROOT, 'sampler', 'sampler-agent.ts'), 'utf8')
  const runtimeSrc = readFileSync(join(REPO_ROOT, 'sampler', 'agent', 'persist-runtime.ts'), 'utf8')
  const taskRunSrc = readFileSync(join(REPO_ROOT, 'sampler', 'agent', 'task-run.ts'), 'utf8')
  const configSrc = readFileSync(join(REPO_ROOT, 'sampler', 'agent', 'config.ts'), 'utf8')

  it('池子只 spawn 同质入口，且每行带 mode token', () => {
    // 池 worker 的 spawn 只在两处：启动预热 + 缺位时的按需新建。两处都必须经 launch(入口, [入口])
    // ——launch 对 bun 臂**直接透传 argv**，传 [] 会 spawn 出 `bun undefined --serve`
    //（2026-09-28 首次上机：4 个 worker 立刻 code=1 退出）。
    // W3b 后 spawn 单点在 runtime；入口只给启动计划（预热/按需共用同一个 launch）。
    expect(src.split('launch(PERSIST_SERVE_ENTRY, [PERSIST_SERVE_ENTRY])').length - 1).toBe(1)
    expect(runtimeSrc.split('spawnFn(plan.cmd').length - 1).toBe(1)
    // 送进 stdin 的是 `[mode, ...args.slice(1)]`：与 serve-any.dispatch 同规
    expect(runtimeSrc.includes("JSON.stringify([mode, ...args.slice(1)]) + '\\n'")).toBe(true)
    // 准入 = persistModeFor（表外 ⇒ null ⇒ 一次性 spawn）
    expect(taskRunSrc.includes('persistModeFor(entryTs)')).toBe(true)
  })

  it('池按「当前 generation 的空闲 worker」挑，不再按 key 找「对腿的那个」', () => {
    expect(runtimeSrc.includes('!x.busy && !x.retire && x.generation === code.generation')).toBe(
      true,
    )
    // 旧形态：persistPool.find((x) => !x.busy && x.key === key)
    expect(runtimeSrc.includes('!x.busy && x.key === key')).toBe(false)
  })

  it('腿部对齐那一套策略已被删掉（不许悄悄回来）', () => {
    for (const gone of [
      'prewarmEntryPlan', // 按盘上 mtime 猜主腿
      'retireSurplusPlan', // 换腿腾位
      'KindRecency',
      'recentWeightKindsOnDisk',
      'queuePersistTopUp', // 权重 POST 后补位换腿
      'topUpChain',
      'PERSIST_ENTRY_BY_KIND',
      'PERSIST_SERVE_ENTRIES',
      'poolKeyFor',
    ]) {
      expect(src.includes(gone)).toBe(false)
    }
  })

  it('熔断：连败只在「worker 挂 + 一次性跑通」时记，且不再停用整池', () => {
    expect(runtimeSrc.includes("notePersistAttempt(ctx.breaker.value, 'failed'")).toBe(true)
    // 旧实现：非 ok 一律 ++persistFailStreak 且 persistEnabled = false
    expect(runtimeSrc.includes('++persistFailStreak')).toBe(false)
    expect(runtimeSrc.includes('→ 熔断，改回一次性 spawn')).toBe(false)
  })

  it('池满 / 停补位冷却走 busy（不计失败），新建前查 persistSpawningAllowed', () => {
    expect(
      runtimeSrc.includes(
        'pool.filter((x) => x.generation === code.generation && !x.retire).length >= opts.workers',
      ),
    ).toBe(true)
    expect(runtimeSrc.includes('persistSpawningAllowed(breaker.value')).toBe(true)
  })

  it('--workers 缺省与上报 cpus 都 = 物理核（单一口径 CPUS；池上限 = 内存纪律）', () => {
    // 2026-10-04 用户指令（同日两次）：① 缺省 workers 按物理核；② 上报 cpus 也收成物理核。
    // 池里每个 worker 是 ~75–100MB 的重型常驻进程（native 卷积库 + 权重装载；wasm 仅
    // attestation 参考/回退），按 HT 逻辑核预铺/放行只是把常驻内存翻倍（教义 runtime-opt §23.6/§31）。
    expect(src.includes('const CPUS = physicalCores()')).toBe(true)
    // CLI 缺省值仍只来自 CPUS；解析后冻结成 const（W3a 清掉模块级 let）。
    expect(src.includes('workers: CPUS,')).toBe(true)
    // 解析后从冻结的 CLI_CONFIG 解构成 const（W3a 清掉模块级 let）。
    expect(src.includes('} = CLI_CONFIG')).toBe(true)
    expect(/\n {2}workers,\n {2}poolIdleMs,/.test(src)).toBe(true)
    expect(src.includes("import { physicalCores } from '../tools/lib/cores'")).toBe(true)
    // 两处口径已统一为物理核：effectiveCores 不再出现在 agent 里
    expect(src.includes('effectiveCores')).toBe(false)
  })

  it('空闲回收接线：CLI 开关 + 节拍 + 状态字段', () => {
    expect(configSrc.includes("'--pool-idle-ms'")).toBe(true)
    expect(configSrc.includes("'--pool-floor'")).toBe(true)
    expect(src.includes('persistRuntime.startReapTicker()')).toBe(true)
    expect(runtimeSrc.includes('reapIdle = (nowMs?: number)')).toBe(true)
    expect(runtimeSrc.includes('reapPool(ctx, recycle, nowMs)')).toBe(true)
    expect(src.includes('persistFloor: Math.min(poolFloor, workers)')).toBe(true)
  })

  it('任务超时定时器在结算后撤销（旧定时器误杀忙 worker 的回归）', () => {
    // 旧实现：executor 里裸 setTimeout + 只 unref，任务完成后不 clearTimeout ⇒ 600s 后旧定时器
    // 撞上新任务时把健康 worker 回收（live 日志每 ~10min 一批 closed SIGTERM busy=true）。
    const awaitAt = runtimeSrc.indexOf('const settled = await result')
    const cancelAt = runtimeSrc.indexOf('taskTimer.cancel()', awaitAt)
    expect(awaitAt).toBeGreaterThan(0)
    expect(cancelAt).toBeGreaterThan(awaitAt)
    expect(runtimeSrc.includes('armTaskTimeout(PERSIST_TASK_TIMEOUT_MS')).toBe(true)
    expect(runtimeSrc.includes(';(timer as ReturnType<typeof setTimeout>).unref?.()')).toBe(false)
  })

  it('__SERVE_ERR__ 只算「这一局错」，不当场杀 worker', () => {
    // 2026-09-28：以前 `__SERVE_ERR__` 就地 recycle（杀 + 摘），于是一条任务级错误就白付
    // 一次冷启（a95 实测 7–8s/条 vs 热池 1.4s/条）；serve-loop 捕了 main 的异常继续收行，
    // 这个 worker 的下一个任务可以马上发。
    expect(runtimeSrc.includes("settle('taskErr', line.slice('__SERVE_ERR__'.length)")).toBe(true)
    expect(runtimeSrc.includes("return { outcome: 'taskErr', worker: w }")).toBe(true)
  })

  it('回收 worker 只在「两路结论不一致」时（一次性跑通而 worker 报错）', () => {
    const fail = taskRunSrc.indexOf('if (rc !== 0) {')
    expect(fail).toBeGreaterThan(0)
    const afterFail = taskRunSrc.indexOf('if (attempt ===', fail)
    // 一次性也挂（rc≠0）那段里**不得**回收：那才是任务/数据问题，池无责、worker 留用。
    expect(taskRunSrc.slice(fail, afterFail).includes('recycle')).toBe(false)
    // 只有「一次性跑通」之后的分歧分支才回收
    expect(taskRunSrc.slice(afterFail).includes('deps.persist.recycle(errWorker)')).toBe(true)
  })

  it('池的连败只经 notePoolFailure（唯一入口，且只在兜底跑通之后可达）', () => {
    const callSites = taskRunSrc
      .split('\n')
      .filter((l) => l.trim() === 'deps.persist.notePoolFailure()').length
    expect(callSites).toBe(2) // failed 分支 + taskErr 分歧分支
    expect(runtimeSrc.split("notePersistAttempt(ctx.breaker.value, 'failed'").length - 1).toBe(1)
  })

  it('启动预热已接线且有开关', () => {
    expect(src.includes('await persistRuntime.prewarm()')).toBe(true)
    expect(configSrc.includes("'--no-prewarm'")).toBe(true)
  })

  it('预热在 bind 之前 await（先上线再预热 = 对着协调器探针失踪 ~50s）', () => {
    // 回归钉子（2026-09-28 第三轮上机）：a95/proot 上 fork 本身阻塞事件循环 ~7s/次
    // （spawn('/bin/true') 亦然），7 槽连发 = 50s 全程失联，而协调器 node_ping 超时 3s
    // ⇒ 先 bind 再预热 = 上线即被判 ping failed — excluded（账本 2029 次的同一机制）。
    const prewarmAt = src.indexOf('await persistRuntime.prewarm()')
    expect(prewarmAt).toBeGreaterThan(0)
    expect(prewarmAt).toBeLessThan(src.indexOf('listening on 0.0.0.0:${port}'))
    expect(prewarmAt).toBeLessThan(src.indexOf('serveWithRetry(port,'))
  })

  it('预热逐个 spawn 并等 __SERVE_READY__（连发会把慢机的事件循环饿死）', () => {
    expect(runtimeSrc.includes('__SERVE_READY__')).toBe(true)
    expect(runtimeSrc.includes('await waitForReady(w)')).toBe(true)
    // 坏 worker / 慢机不把上线无限期拖住
    expect(runtimeSrc.includes('PREWARM_BUDGET_MS')).toBe(true)
    expect(runtimeSrc.includes('PREWARM_READY_TIMEOUT_MS')).toBe(true)
  })

  it('入口坏（worker 生出来就死）时预热自行中止，不把启动预算烧在重试上', () => {
    // 2026-09-28 上机实测：推上去的 export-rl-rollout.ts 引了设备上不存在的模块 ⇒ 每个 worker
    // 活 ~7.5s 就 code=1，重试把 180s 预算耗光才 bind（那段时间既没上线也没预热）。
    expect(runtimeSrc.includes('PREWARM_DRY_LIMIT')).toBe(true)
    expect(runtimeSrc.includes('persist prewarm 中止')).toBe(true)
    expect(runtimeSrc.includes('} else dry++')).toBe(true)
  })
})

describe('长驻池 IO 卫生（2026-11-14，最佳实践；不以墙钟收益为判据）', () => {
  const src = readFileSync(join(REPO_ROOT, 'sampler', 'agent', 'persist-runtime.ts'), 'utf8')

  it('stderr 管道必须有人消费（写满 64KB 会把 worker 永久堵在 write 上）', () => {
    expect(src.includes("stdio: ['pipe', 'pipe', 'pipe']")).toBe(true)
    expect(src.includes('child.stderr?.on(')).toBe(true)
    expect(src.includes('errTail')).toBe(true)
  })

  it('stdout 按 chunk 一次切行，不逐行 slice 整个缓冲（O(N²) 复制）', () => {
    expect(src.includes('data.lastIndexOf')).toBe(true)
    expect(src.includes('w.buf = w.buf.slice(nl + 1)')).toBe(false)
  })

  it('runGame 生命周期不做同步 FS（单线程服务不阻塞事件循环）', () => {
    const agentSrc = readFileSync(join(REPO_ROOT, 'sampler', 'agent', 'task-run.ts'), 'utf8')
    const from = agentSrc.indexOf('async function runGame(')
    const runGame = agentSrc.slice(from, agentSrc.indexOf('/** 一局任务的依赖注入单点', from))
    for (const bad of [
      'mkdirSync(gameDir',
      'readFileSync(packFile)',
      'rmSync(gameDir',
      'existsSync(packFile)',
    ]) {
      expect(runGame.includes(bad)).toBe(false)
    }
    expect(runGame.includes('fs.promises.mkdir')).toBe(true)
    expect(runGame.includes('fs.promises.readFile')).toBe(true)
    expect(runGame.includes('fs.promises.rm')).toBe(true)
  })
})
