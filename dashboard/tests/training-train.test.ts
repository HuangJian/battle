import { describe, expect, it } from 'bun:test'
import {
  containerSmoke,
  rlConfigSmoke,
  weightsSmoke,
  summarizeSmoke,
  type SmokeItem,
} from '../src/stack/smoke'
import { resolveTorchThreads, torchThreadEnv } from '../src/core/venv'
import {
  decideTempRoute,
  isTempMode,
  parseCli,
  resolveTrainScript,
  type TrainOptions,
} from '../src/launch/cli'
import { aggregateNodeHistory, emptyHistory, poolStatus } from '../src/server/pool-history'
import { readIterMetrics } from '../src/server/iters'
import { stripIsoPrefix } from '../src/web/view'
import { TRAINING_LOOP_ENTRY, trainingLoopSpec } from '../src/stack/specs'
import { writeFileSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { REPO_ROOT } from '../src/core/paths'
import path from 'path'

describe('training smoke suite (dashboard/src/smoke.ts)', () => {
  it('BCV2 container roundtrip passes (gzip + magic + manifest)', () => {
    const r = containerSmoke()
    expect(r.passed).toBe(true)
    expect(r.fatal).toBe(true)
  })

  it('rl-config smoke rejects empty config', () => {
    const bad = rlConfigSmoke({ version: 1, nodes: [], rl: {} as never })
    expect(bad.passed).toBe(false)
    expect(bad.fatal).toBe(true)
  })

  it('weights smoke: missing optional file skips, corrupt file fails', () => {
    const skip = weightsSmoke('definitely/not/here.json', false)
    expect(skip.passed).toBe(true)
    expect(skip.fatal).toBe(false)
    const req = weightsSmoke('definitely/not/here.json', true)
    expect(req.passed).toBe(false)
    expect(req.fatal).toBe(true)
  })

  it('summarizeSmoke fails only on fatal failures', () => {
    const pass: SmokeItem = { name: 'a', passed: true, fatal: true }
    const soft: SmokeItem = { name: 'b', passed: false, fatal: false }
    const hard: SmokeItem = { name: 'c', passed: false, fatal: true }
    expect(summarizeSmoke([pass])).toBe(true)
    expect(summarizeSmoke([pass, soft])).toBe(true)
    expect(summarizeSmoke([pass, hard])).toBe(false)
  })
})

describe('training venv helpers (dashboard/src/venv.ts)', () => {
  it('torch threads: CLI > config > clamped CPU count', () => {
    expect(resolveTorchThreads(4, 8)).toBe(4)
    expect(resolveTorchThreads(0, 8)).toBe(8)
    const n = resolveTorchThreads(0, undefined)
    expect(n).toBeGreaterThanOrEqual(1)
    expect(n).toBeLessThanOrEqual(12)
  })

  it('torch thread env sets OMP_PROC_BIND only at low thread counts (§17)', () => {
    expect(torchThreadEnv(8).OMP_PROC_BIND).toBe('CLOSE')
    expect(torchThreadEnv(12).OMP_PROC_BIND).toBeUndefined()
    expect(torchThreadEnv(4).OMP_NUM_THREADS).toBe('4')
  })
})

describe('train script resolution (dashboard/src/launch/cli.ts, DECISIONS §324)', () => {
  it('resolves legacy flat aliases', () => {
    expect(resolveTrainScript('train_bc.py')).toBe('worker/train/bc.py')
    expect(resolveTrainScript('train_rl.py')).toBe('trainer/run_rl.py')
  })
  it('passes through subpackage paths that exist', () => {
    expect(resolveTrainScript('tools/smoke_test.py')).toBe('tools/smoke_test.py')
  })
  it('空 --script 必填报错（不再替操作员猜；默认值是已退役入口）', () => {
    let code = 0
    const origExit = process.exit.bind(process)
    process.exit = ((c: number) => {
      code = c
      throw new Error('exit')
    }) as typeof process.exit
    try {
      resolveTrainScript('')
      expect.unreachable()
    } catch {
      /* expected */
    } finally {
      process.exit = origExit
    }
    expect(code).toBe(2)
  })

  it('rejects traversal / absolute / drive paths with exit 2', () => {
    for (const bad of ['../evil.py', 'C:\\evil.py', '/abs/evil.py', 'a/../b.py']) {
      let code = 0
      const origExit = process.exit.bind(process)
      process.exit = ((c: number) => {
        code = c
        throw new Error('exit')
      }) as typeof process.exit
      try {
        resolveTrainScript(bad)
        expect.unreachable()
      } catch {
        /* expected */
      } finally {
        process.exit = origExit
      }
      expect(code).toBe(2)
    }
  })
})

describe('pool data layers (dashboard/src/server/pool-history + iters)', () => {
  it('poolStatus thresholds: nodata → healthy ≥90% / warn ≥70% / bad', () => {
    expect(poolStatus(emptyHistory())).toBe('nodata')
    expect(
      poolStatus({
        ...emptyHistory(),
        recent: [true, true, true, true, true, true, true, true, true, true],
      }),
    ).toBe('healthy')
    expect(
      poolStatus({
        ...emptyHistory(),
        recent: [true, true, true, false, false, true, true, true, true, true],
      }),
    ).toBe('warn')
    expect(poolStatus({ ...emptyHistory(), recent: [false, false] })).toBe('bad')
  })
  it('lastError 剥离 sampler-agent 的 UTC ISO 前缀（GLM-U3）', () => {
    expect(stripIsoPrefix('2026-09-07T02:03:04.567Z link timeout')).toBe('link timeout')
    expect(stripIsoPrefix('2026-09-07T02:03:04Z s5/seed1: boom')).toBe('s5/seed1: boom')
    expect(stripIsoPrefix('normal error')).toBe('normal error')
  })
  it('aggregateNodeHistory returns empty aggregate without tmp data', () => {
    // 仓库 tmp/ 总存在；聚合不抛错即可（数据多少无关正确性）。
    // ★ 2026-09-26：agg 现在是逐日分桶（byDay）+ 最新完成轮 lastContrib（无 it 展示口径）。
    const agg = aggregateNodeHistory()
    expect(agg.byDay).toBeInstanceOf(Map)
    expect(agg.lastContrib).toBeInstanceOf(Map)
    expect(Array.isArray(agg.sources)).toBe(true)
    expect(agg.epochMs).toBeGreaterThanOrEqual(0)
  })
  it('readIterMetrics tolerates missing traj dir', () => {
    const { rows } = readIterMetrics(join(tmpdir(), 'definitely-missing-traj'))
    expect(rows).toEqual([])
  })
  it('iteration events decode into rows with eval join', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pool-test-'))
    try {
      writeFileSync(
        join(dir, 'training_log.jsonl'),
        JSON.stringify({
          event: 'iteration',
          iter: 7,
          time: '2026-09-06 10:00:00',
          winRate: 0.4,
          score_mean: 1.5,
          score_std: 0.2,
          samples: 150,
          rollout_sec: 100,
          ppo_sec: 50,
          kl: 0.01,
          entropy: 0.3,
          policy: 0.02,
          value: 0.03,
          mean_ret: 1.1,
          lr: 0.00015,
          expectedGames: 150,
          ticks: 150000,
          halted: false,
          dim_means: { accuracy: 0.6, loot: 0.2, progress: 0.5 },
        }) + '\n',
      )
      writeFileSync(
        join(dir, 'eval_log.jsonl'),
        JSON.stringify({
          event: 'eval',
          iter: 7,
          wver: 'w1',
          ticks: 1000,
          kills: 10,
          powerUpsCollected: 2,
          score: 1.0,
        }) +
          '\n' +
          JSON.stringify({
            event: 'eval_summary',
            iter: 7,
            time: '2026-09-06 10:05:00',
            games: 10,
            wins: 4,
            winRate: 0.4,
            clears: 1,
            clearRate: 0.1,
            dropped: 0,
            sec: 60,
            wver: 'w1',
            outcomes: { win: 4, loss: 6 },
          }) +
          '\n',
      )
      const { rows } = readIterMetrics(dir)
      expect(rows).toHaveLength(1)
      const r = rows[0]!
      expect(r.iter).toBe(7)
      expect(r.winRate).toBe(0.4)
      expect(r.avgTicks).toBe(1000)
      expect(r.kills).toBe(10)
      expect(r.evalData).not.toBeNull()
      expect(r.evalData!.wins).toBe(4)
      expect(r.evalData!.scoreMean).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('training path constants', () => {
  it('repo root resolves from module location', () => {
    expect(path.basename(REPO_ROOT)).not.toBe('training')
    expect(
      REPO_ROOT.endsWith('battle2') || REPO_ROOT.includes(':') || REPO_ROOT.includes('/'),
    ).toBe(true)
  })
})

describe('ProcSpec path semantics (dashboard/src/specs.ts, DECISIONS §349 regression)', () => {
  it('trainingLoop cmd points at an existing file (entry is repo-relative, not doubled)', () => {
    // 回归：entry 曾被 join(NN_TRAINING) 再拼一次 → nn-training/nn-training/run_rl.py（当时它还住顶层）
    // python 秒退 "can't open file"，预演空烧 180s。cmd[2] 必须真实存在。
    const cfg = {
      version: 1,
      nodes: [],
      rl: { hub_port: 8787, agent_port: 8443, remote_token: 't' },
    }
    const spec = trainingLoopSpec(cfg, {
      course: 'spec-path-test',
      venv: { python: 'python', sitePackages: '' },
    })
    expect(spec.cmd[2]).toBe(join(REPO_ROOT, 'nn-training', 'trainer/run_rl.py'))
    const { existsSync } = require('fs') as { existsSync: (p: string) => boolean }
    expect(existsSync(spec.cmd[2]!)).toBe(true)
    expect(TRAINING_LOOP_ENTRY).toBe('nn-training/trainer/run_rl.py')
  })
})

describe('train CLI arg parsing (dashboard/src/launch/cli.ts, DECISIONS §349)', () => {
  // 纯参数解析：不 spawn、不碰 venv/torch。
  // 历史教训（2026-09-08，详见 train.ts parseCli 上方注释）：这两条分支曾用
  // 「spawn 真实 CLI」来测，pre-commit 门禁 fallback 全量时命中它们 →
  // ensureVenv() 委派 tools/bootstrap.py 联网装 torch，单用例 40s+ 且 exit 4。
  // 参数解析是纯函数，就该纯函数测；只有真要起训练的路径才允许碰 torch。
  it('--check / --echo 标志被识别，互不串台', () => {
    expect(parseCli(['--check']).opts.check).toBe(true)
    expect(parseCli(['--check']).opts.echo).toBe(false)
    expect(parseCli(['--echo']).opts.echo).toBe(true)
    expect(parseCli(['--echo']).opts.check).toBe(false)
    expect(parseCli([]).opts).toMatchObject({ check: false, echo: false })
  })

  it('--script 取值，其余参数按序进 scriptArgs', () => {
    const { opts } = parseCli(['--script', 'worker/ppo/bench.py', '--iters', '1', '--foo', 'bar'])
    expect(opts.script).toBe('worker/ppo/bench.py')
    expect(opts.scriptArgs).toEqual(['--iters', '1', '--foo', 'bar'])
  })

  it('别名与数值参数：非法数值回落默认 0', () => {
    expect(parseCli(['--kill-previous']).opts.killPrevious).toBe(true)
    expect(parseCli(['--killprevious']).opts.killPrevious).toBe(true)
    expect(parseCli(['--torch-threads', '7']).opts.torchThreads).toBe(7)
    expect(parseCli(['--torch-threads', 'abc']).opts.torchThreads).toBe(0)
    expect(parseCli(['--force']).opts.force).toBe(true)
    expect(parseCli(['--detach']).opts.detach).toBe(true)
  })

  it('未知参数进 scriptArgs，不吞掉后续 flag', () => {
    const { opts } = parseCli(['x.py', '--echo', '--detach'])
    expect(opts.scriptArgs).toEqual(['x.py'])
    expect(opts.echo).toBe(true)
    expect(opts.detach).toBe(true)
  })

  it('--help / -h 返回 help 标记，不留 scriptArgs', () => {
    expect(parseCli(['--help']).help).toBe(true)
    expect(parseCli(['-h']).help).toBe(true)
    expect(parseCli(['--help']).opts.scriptArgs).toEqual([])
  })

  // ---- 临时 job 旗标（plan/temp-training-jobs.plan.md §4.5，2026-12-07）----
  it('临时旗标被解析；裸 --script 不进临时模式', () => {
    const bare = parseCli(['--script', 'worker/ppo/bench.py'])
    expect(bare.opts.remote).toBe('')
    expect(isTempMode(bare.opts)).toBe(false)

    const t = parseCli([
      '--script',
      'probes/x.py',
      '--remote',
      'auto',
      '--input',
      'tmp/corpus',
      '--artifact',
      'tmp/out/*.json',
      '--timeout',
      '600',
      '--est-min',
      '3',
      '--max-local-min',
      '5',
      '--follow',
      '--restore-inplace',
      '--allow-single',
    ])
    expect(t.opts.remote).toBe('auto')
    expect(t.opts.inputs).toEqual(['tmp/corpus'])
    expect(t.opts.artifacts).toEqual(['tmp/out/*.json'])
    expect(t.opts.timeoutSec).toBe(600)
    expect(t.opts.estMin).toBe(3)
    expect(t.opts.maxLocalMin).toBe(5)
    expect(t.opts.follow).toBe(true)
    expect(t.opts.restoreInplace).toBe(true)
    expect(t.opts.allowSingle).toBe(true)
    // 双生脚本（2026-12-07）：给了就透传；不给时为空串（是否放行由 temp_submit 判）。
    expect(t.opts.scriptPaddle).toBe('')
    expect(parseCli(['--script-paddle', 'probes/x_paddle.py']).opts.scriptPaddle).toBe(
      'probes/x_paddle.py',
    )
    expect(isTempMode(t.opts)).toBe(true)
    expect(parseCli(['--remote', 'cloud']).opts.remote).toBe('cloud')
    expect(parseCli(['--cancel']).opts.cancel).toBe(true)
    expect(parseCli(['--rerun']).opts.rerun).toBe(true)
    // `--max-local-min` 单独出现也必须算临时模式（旧实现漏了这一项 ⇒ 静默忽略）
    expect(isTempMode(parseCli(['--max-local-min', '5']).opts)).toBe(true)
    // 缺省不显式给 ⇒ 0（由 `launchTempJob` 回落 10），否则 `--max-local-min` 会把
    // "有没有给" 和 "给了多少" 混成一个数。
    expect(parseCli(['--script', 'x.py']).opts.maxLocalMin).toBe(0)
    expect(parseCli(['--timeout', '3600']).opts.timeoutSec).toBe(3600)
  })

  it('10 分钟闸分流：显式 > 估时 > probes/ 默认云 > 其它本机', () => {
    const base: TrainOptions = {
      script: 'probes/x.py',
      scriptArgs: [],
      force: false,
      killPrevious: false,
      echo: false,
      check: false,
      detach: false,
      torchThreads: 0,
      remote: '',
      inputs: [],
      artifacts: [],
      timeoutSec: 0,
      estMin: 0,
      maxLocalMin: 0,
      follow: false,
      cancel: false,
      rerun: false,
      restoreInplace: false,
      allowSingle: false,
      scriptPaddle: '',
      hubRoot: '',
      hubJsonl: '',
    }
    expect(decideTempRoute({ ...base, remote: 'local' }, 'probes/x.py').mode).toBe('local')
    expect(decideTempRoute({ ...base, remote: 'cloud' }, 'tools/y.py').mode).toBe('cloud')
    expect(decideTempRoute({ ...base, estMin: 11 }, 'tools/y.py').mode).toBe('cloud')
    expect(decideTempRoute(base, 'probes/x.py').mode).toBe('cloud') // probes/ 无历史默认云
    expect(decideTempRoute(base, 'tools/y.py').mode).toBe('local')
  })

  // 唯一保留的 spawn：端到端守住「--echo 不碰 venv/torch」这条回归线。
  // 超时 60s → 15s 是护栏：一旦 --echo 又被挪到 ensureVenv() 之后，它会去联网
  // 装 torch，必然超时变红（而不是悄悄慢下来）。
  it('--echo 端到端：只打印命令、不触发 torch 引导', () => {
    const r = Bun.spawnSync(
      [
        'bun',
        'dashboard/src/launch/cli.ts',
        '--echo',
        '--script',
        'worker/ppo/bench.py',
        '--iters',
        '1',
      ],
      {
        cwd: REPO_ROOT,
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    expect(r.exitCode).toBe(0)
    const out = r.stdout.toString()
    // Windows 下路径以 JSON 转义形式打印（ppo\\bench.py）——按文件名断言，平台无关。
    expect(out).toContain('bench.py')
    expect(out).toContain('--iters')
  }, 15000)

  // 2026-12-07 回归：云路径一度只提交 `--script/--input/--artifact`，把 scriptArgs 全丢了
  // ⇒ 云端用脚本默认参数跑，实验等于没提交。`--argv` 之后必须原样带上全部脚本参数。
  it('--echo 临时 job：远程命令带 --argv 与全部脚本参数', () => {
    const r = Bun.spawnSync(
      [
        'bun',
        'dashboard/src/launch/cli.ts',
        '--echo',
        '--script',
        'probes/p1c_v2_goal_action.py',
        '--remote',
        'cloud',
        '--input',
        'tmp/goal-corpus-v2-x104',
        '--artifact',
        'tmp/p1c-x104-a/report.json',
        '--timeout',
        '3600',
        '--hub-root',
        'tmp/p1c-x104/remote-jobs',
        '--hub-jsonl',
        'tmp/p1c-x104/training_log.jsonl',
        '--corpus',
        'tmp/goal-corpus-v2-x104',
        '--seed',
        '20261207',
        '--epochs',
        '6',
      ],
      { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
    )
    expect(r.exitCode).toBe(0)
    const out = r.stdout.toString()
    const remote = out.split(/\r?\n/).find((l) => l.startsWith('remote:')) ?? ''
    expect(remote).toContain('"--argv"')
    expect(remote).toContain('"--corpus" "tmp/goal-corpus-v2-x104"')
    expect(remote).toContain('"--seed" "20261207"')
    expect(remote).toContain('"--epochs" "6"')
  }, 15000)

  // 双生（2026-12-07）：P1d 的两个 job 曾用 `--allow-single` 只交 torch 腿。CLI 现在必须
  // 能把 `--script-paddle` 透传下去，且默认**不**带逃生阀——否则「双生是缺省要求」只是口号。
  it('--echo 临时 job：--script-paddle 进远程命令且不带 --allow-single', () => {
    const r = Bun.spawnSync(
      [
        'bun',
        'dashboard/src/launch/cli.ts',
        '--echo',
        '--script',
        'probes/p1c_v2_goal_action.py',
        '--script-paddle',
        'probes/p1c_v2_goal_action_paddle.py',
        '--remote',
        'cloud',
        '--input',
        'tmp/goal-corpus-v2-x104',
        '--artifact',
        'tmp/p1d-x/report.json',
        '--timeout',
        '3600',
        '--hub-root',
        'tmp/p1d-x/remote-jobs',
        '--hub-jsonl',
        'tmp/p1d-x/training_log.jsonl',
        // 故意带上 shell 终止符 `--`：它**不是**脚本参数，带进 argv 会让脚本的 argparse
        // 把后面的旗标全判成 unrecognized（2026-12-07 实测退出 2）。
        '--',
        '--epochs',
        '6',
      ],
      { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
    )
    expect(r.exitCode).toBe(0)
    const remote =
      r.stdout
        .toString()
        .split(/\r?\n/)
        .find((l) => l.startsWith('remote:')) ?? ''
    expect(remote).toContain('"--script-paddle" "probes/p1c_v2_goal_action_paddle.py"')
    expect(remote).not.toContain('--allow-single')
    expect(remote).toContain('"--argv" "--epochs" "6"')
  }, 15000)

  it('--echo 临时 job：未给 hub 旗标时用 tmp/_temp-jobs 默认工作根', () => {
    const r = Bun.spawnSync(
      [
        'bun',
        'dashboard/src/launch/cli.ts',
        '--echo',
        '--script',
        'probes/p1c_v2_goal_action.py',
        '--remote',
        'cloud',
        '--limit',
        '2',
      ],
      { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
    )
    expect(r.exitCode).toBe(0)
    const remote =
      r.stdout
        .toString()
        .split(/\r?\n/)
        .find((l) => l.startsWith('remote:')) ?? ''
    expect(remote).toContain('_temp-jobs')
    expect(remote).toContain('"--argv" "--limit" "2"')
  }, 15000)

  it('--help exits 0 with usage', () => {
    const r = Bun.spawnSync(['bun', 'dashboard/src/launch/cli.ts', '--help'], {
      cwd: REPO_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(r.exitCode).toBe(0)
    expect(r.stdout.toString()).toContain('用法')
  }, 15000)

  // `--cancel` 的「最近一份」曾经按 `<jid>.json` 文件名排序取最后一份 —— jid 是内容 hash，
  // 字典序与提交时间无关，于是会取消一份随机的活（2026-12-07 评审 P2）。
  it('latestTempRecord 按记录 ts 取最新，不按 jid 字典序', async () => {
    const { latestTempRecord } = await import('../src/launch/cli')
    const dir = mkdtempSync(join(tmpdir(), 'tempjobs-'))
    try {
      // 旧 jid 字典序更大（ff…），但提交时间更早；新 jid 字典序更小（00…）。
      writeFileSync(
        join(dir, 'ffffffffffffffff.json'),
        JSON.stringify({ jid: 'ffffffffffffffff', ts: 100 }),
      )
      writeFileSync(
        join(dir, '0000000000000000.json'),
        JSON.stringify({ jid: '0000000000000000', ts: 200 }),
      )
      const rec = latestTempRecord(dir)
      expect(rec?.jid).toBe('0000000000000000')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('supervisor sentinel fingerprint', () => {
  it('detects sentinel changes via mtime', async () => {
    const { sentinelsChangedSince, sentinelStamp, lastMonitorChange, monitorTouch } =
      await import('../src/core/sentinels')
    const tmpRel = 'tmp/training-start-sentinel-test.tmp'
    const abs = join(REPO_ROOT, tmpRel)
    // 显式 1990 基线（"进程启动时刻"的替身）：写入后必然晚于它。
    const launchMs = new Date('1990-01-01T00:00:00Z').getTime()
    writeFileSync(abs, 'v1')
    expect(await sentinelsChangedSince([tmpRel], launchMs)).toBe(true)
    // 未来基线 = 未变更。
    expect(await sentinelsChangedSince([tmpRel], Date.now() + 3_600_000)).toBe(false)
    const stamp = await sentinelStamp([tmpRel])
    expect(stamp).toContain('training-start-sentinel-test.tmp:')
    rmSync(abs, { force: true })
    // monitor touchpoint roundtrip
    const before = lastMonitorChange()
    monitorTouch()
    expect(lastMonitorChange()).toBeGreaterThanOrEqual(before)
  })
})
