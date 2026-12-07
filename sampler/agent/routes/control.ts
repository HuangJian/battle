/**
 * 运维控制路由（W4-1）：`/v1/cancel`、`/v1/update`、`/v1/restart`。
 *
 * 三者的顺序/状态码/日志与旧 `handleRest` 逐字节一致：
 *  - cancel 404 表示已结束/过期；重复 cancel 仍 200（`already`）。
 *  - update 只 pull，**不作废** codeHash/gitShort memo（F2；本进程仍跑旧代码）。
 *  - restart 先应答 202，再停监听 → 交接 child / supervisor → 退出；受监护模式不 spawn。
 */
import { spawn as nodeSpawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { jsonResponse } from '../http'
import type { RouteHandler } from '../router'
import type { AgentRuntime } from '../runtime'
import {
  RESTART_GRACE_MS,
  SUPERVISED_ENV,
  SUPERVISED_RESTART_EXIT_CODE,
  shouldAcceptRestart,
} from '../../restart-guard'
import { HANDOFF_BOOTID_ENV, HANDOFF_ENV } from '../../single-instance'
import { applyPullResult } from '../update'
import type { CancelVerdict } from '../task-state'

export interface PullResult {
  branch: string
  oldSha: string
  newSha: string
  changed: boolean
}

function git(repoRoot: string, args: string[]): string {
  const r = spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  })
  if (r.status !== 0) {
    throw new Error(
      `git ${args.join(' ')} rc=${r.status}: ${(r.stderr ?? '').trim().slice(0, 300)}`,
    )
  }
  return (r.stdout ?? '').trim()
}

/** 拉取指定 branch（缺省 = 当前分支）最新代码：fetch + reset --hard origin/<branch>。 */
export function createGitPull(repoRoot: string): (branch?: string) => PullResult {
  return (branch) => {
    const oldSha = git(repoRoot, ['rev-parse', 'HEAD'])
    const cur =
      git(repoRoot, ['branch', '--show-current']) ||
      git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])
    const b = branch && branch !== '.' ? branch : cur
    // 用户指令（2026-08-30）：节点同步 = `git fetch` → `git checkout <branch>` →
    // `git pull`（ff-only）——**按分支同步，禁止 checkout/reset 到 hash**；分叉且
    // 工作区干净时才硬回齐（确定性节点契约）。工作区脏（有人手改）→ 拒绝破坏性
    // 同步并保持旧代码继续服务（此前曾把手动更新+重启中的节点打断）。
    const dirty = git(repoRoot, ['status', '--porcelain']).trim().length > 0
    if (dirty) {
      throw new Error('working tree dirty — refusing destructive sync (manual state present)')
    }
    git(repoRoot, ['fetch', 'origin', b])
    if (cur !== b) {
      git(repoRoot, ['checkout', '-B', b, `origin/${b}`])
    } else {
      const ff = spawnSync('git', ['pull', '--ff-only', 'origin', b], {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true,
      })
      if (ff.status !== 0) {
        git(repoRoot, ['reset', '--hard', `origin/${b}`]) // 分叉回齐（仅限干净树，见上）
      }
    }
    const newSha = git(repoRoot, ['rev-parse', 'HEAD'])
    return { branch: b, oldSha, newSha, changed: oldSha !== newSha }
  }
}

export interface ControlRouteDeps {
  runtime: AgentRuntime
  cancelTask: (key: string) => CancelVerdict
  runGitPull: (branch?: string) => PullResult
  log: (line: string) => void
  logErr: (line: string) => void
  killPersistPool: () => void
  removeInstanceLock: () => void
  writeInstanceLock: () => void
  /** `/v1/restart` 重新拉起时原样透传的脚本与参数（全局 argv 只在 config 读）。 */
  restartArgv: { script: string; args: string[] }
  repoRoot: string
  workDir: string
  /** 测试注入；生产缺省 node:child_process.spawn。 */
  spawnFn?: typeof nodeSpawn
  env?: NodeJS.ProcessEnv
  execPath?: string
}

interface ControlContext extends ControlRouteDeps {
  spawnFn: typeof nodeSpawn
  env: NodeJS.ProcessEnv
  execPath: string
}

async function cancelResponse(deps: ControlContext, req: Request, url: URL): Promise<Response> {
  // 取消在飞任务（2026-11-10）：分配超时后 trainer 先断本端连接，再按 taskKey 要求
  // 节点停算。key 走 JSON body（含 ':' 等字符，不依赖 query 转义）；也接受 ?key=。
  let key = url.searchParams.get('key') ?? ''
  if (!key) {
    try {
      const body: unknown = await req.json()
      if (
        body !== null &&
        typeof body === 'object' &&
        typeof (body as { key?: unknown }).key === 'string'
      )
        key = (body as { key: string }).key
    } catch {
      /* malformed JSON -> 400 below */
    }
  }
  if (!key) return jsonResponse({ error: 'missing key' }, 400)
  const verdict = deps.cancelTask(key)
  if (verdict === 'not-found') return jsonResponse({ error: 'unknown task', key }, 404)
  return jsonResponse({ status: verdict, key })
}

async function updateResponse(deps: ControlContext, req: Request): Promise<Response> {
  let branch: string | undefined
  try {
    const body = JSON.parse(await req.text()) as { branch?: string }
    if (body?.branch) branch = body.branch
  } catch {
    /* 空 body = 用当前分支 */
  }
  if (deps.runtime.updating) return jsonResponse({ error: 'update already in progress' }, 409)
  deps.runtime.updating = true
  try {
    const r = deps.runGitPull(branch)
    // F2（2026-09-19 审计）：pull **不作废** codeHash/gitShort memo。本进程执行的代码没有
    // 变，/v1/ping 必须继续报那份代码的 hash——否则刚 pull 的节点会以「新 hash」通过
    // codeHash 门、静默跑旧代码（旧实现正是如此：门被反向绕过）。盘上新代码只在**重启**
    // 后生效（POST /v1/restart，可带 pullBranch），故这里只响亮提示。
    applyPullResult(r, deps.log)
    return jsonResponse({ ok: true, ...r }, 200)
  } catch (e) {
    return jsonResponse(
      { error: `pull failed: ${e instanceof Error ? e.message : String(e)}` },
      500,
    )
  } finally {
    deps.runtime.updating = false
  }
}

async function restartResponse(deps: ControlContext, req: Request): Promise<Response> {
  // 防循环护栏（2026-09-01）：本代进程启动 grace 窗口内的重启请求是「协调器重扫
  // 回声」（它尚未观察到本代新 codeHash）——拒绝 409，协调器下轮 rescan 再试
  //（request_upgrade 对非 200/202 记为失败、不写去重状态，故稍后必然重试）。
  if (!shouldAcceptRestart(Date.now(), deps.runtime.startedAt)) {
    return jsonResponse(
      { ok: false, error: 'restart-grace-period', graceMs: RESTART_GRACE_MS },
      409,
    )
  }
  let pullBranch: string | undefined
  let delayMs = 500
  try {
    const body = JSON.parse(await req.text()) as { pullBranch?: string; delayMs?: number }
    if (body?.pullBranch) pullBranch = body.pullBranch
    if (typeof body?.delayMs === 'number' && body.delayMs > 0 && body.delayMs <= 5000)
      delayMs = body.delayMs
  } catch {
    /* 空 body 合法 */
  }
  // 单飞护栏：多个训练流的升级请求并发到达时，只有第一个触发重启
  //（此前曾出现两个 child 竞速抢端口、输家 EADDRINUSE 崩溃——2026-08-30）。
  if (deps.runtime.restartPending) {
    return jsonResponse(
      { ok: true, restarting: true, dedup: true, pullBranch: pullBranch ?? null },
      200,
    )
  }
  deps.runtime.restartPending = true
  try {
    if (pullBranch) {
      const r = deps.runGitPull(pullBranch)
      if (r.changed)
        deps.log(
          `[sampler-agent] restart-pull ${r.branch} ${r.oldSha.slice(0, 8)} -> ${r.newSha.slice(0, 8)}`,
        )
    }
    const self = deps.restartArgv.script
    const args = deps.restartArgv.args
    const supervised = deps.env[SUPERVISED_ENV] === '1'
    // 先应答 202，再【停监听 → spawn 新实例 / 交给 supervisor → 退出】：端口先释放，
    // child 立即绑定成功，消除"child 先起、parent 未退"的 EADDRINUSE 竞速窗口。
    setImmediate(() => {
      handoff(deps, { self, args, supervised, delayMs })
    })
    return jsonResponse(
      { ok: true, restarting: true, delayMs, pullBranch: pullBranch ?? null },
      202,
    )
  } catch (e) {
    return jsonResponse(
      { error: `restart failed: ${e instanceof Error ? e.message : String(e)}` },
      500,
    )
  }
}

/** 停监听 → 交接（supervisor 或 detached child）→ 收池 → 退出。 */
function handoff(
  deps: ControlContext,
  opts: { self: string; args: string[]; supervised: boolean; delayMs: number },
): void {
  const { self, args, supervised, delayMs } = opts
  try {
    deps.runtime.activeServer?.stop(true)
  } catch {
    /* best effort */
  }
  // 单实例锁交还（§3.2）：端口已释放、父进程即将退出——锁必须先删，child 才能 'wx' 抢到；
  // child 用 SAMPLER_HANDOFF（+父的 bootId）向判定表证明「我是合法接班人」。
  deps.removeInstanceLock()
  if (supervised) {
    // notebook 的 rollout_node 是外部 supervisor：它会在本进程退出后重新拉起。
    // 这里绝不能再 spawn detached child，否则 child 与 supervisor 的新进程会抢端口/锁。
    deps.killPersistPool()
    setTimeout(() => {
      deps.log(`[sampler-agent] restarting under supervisor (exit ${SUPERVISED_RESTART_EXIT_CODE})`)
      process.exit(SUPERVISED_RESTART_EXIT_CODE)
    }, delayMs)
    return
  }
  try {
    const child = deps.spawnFn(deps.execPath, [self, ...args], {
      cwd: deps.repoRoot,
      detached: true,
      stdio: 'inherit',
      windowsHide: true,
      env: { ...deps.env, [HANDOFF_ENV]: '1', [HANDOFF_BOOTID_ENV]: deps.runtime.bootId },
    })
    child.unref()
    deps.runtime.pendingChildPid = child.pid ?? null
    // pidfile：彻底停止服务时 kill 这个 PID（detached 子进程不随父进程退出，
    // 手动 kill 父进程后它会接管端口——2026-08-30 运维教训）。
    try {
      fs.writeFileSync(path.join(deps.workDir, 'agent.pid'), String(process.pid))
      fs.writeFileSync(path.join(deps.workDir, 'agent-child.pid'), String(child.pid ?? -1))
    } catch {
      /* best effort */
    }
    deps.log(
      `[sampler-agent] restart: parent pid ${process.pid} -> child pid ${child.pid} ` +
        `(彻底停止请 kill ${child.pid}，或 kill \`cat ${path.join(deps.workDir, 'agent-child.pid')}\`)`,
    )
  } catch (e) {
    deps.logErr(
      `[sampler-agent] restart spawn failed: ${e instanceof Error ? e.message : String(e)}`,
    )
    deps.runtime.restartPending = false // 不退出，保持旧实例存活
    deps.writeInstanceLock() // 父仍在服务 ⇒ 把锁写回（§3.2）
    return
  }
  // 长驻 worker 池是靠 stdin EOF 自灭的（export-rl-rollout.ts: stdin `end` → exit），
  // 但**忙** worker 要跑完当前那局才回到事件循环 ⇒ 重启后它会顶着旧代码继续算一段、
  // 并把没人消费的 game-* 目录留在盘上。这里显式收池：重启语义 = 旧代码立即退场。
  deps.killPersistPool()
  setTimeout(() => {
    deps.log(`[sampler-agent] restarting (exit)`)
    process.exit(0)
  }, delayMs)
}

export function createControlRoute(deps: ControlRouteDeps): RouteHandler {
  const ctx: ControlContext = {
    ...deps,
    spawnFn: deps.spawnFn ?? nodeSpawn,
    env: deps.env ?? process.env,
    execPath: deps.execPath ?? process.execPath,
  }

  return async (req, url) => {
    if (req.method === 'POST' && url.pathname === '/v1/cancel') return cancelResponse(ctx, req, url)
    if (req.method === 'POST' && url.pathname === '/v1/update') return updateResponse(ctx, req)
    if (req.method === 'POST' && url.pathname === '/v1/restart') return restartResponse(ctx, req)
    return jsonResponse({ error: 'not found' }, 404)
  }
}
