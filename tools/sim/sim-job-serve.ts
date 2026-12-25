#!/usr/bin/env bun
/**
 * sim-job-serve.ts — ad-hoc 作业的单局 worker 外壳（节点侧，随 bundle 分发）。
 *
 * 入口只导出 `runOne(task)`；结果若是对象，可带 `backend: 'native'|'wasm'|'ts'`
 * （旧导出器的 `feat` 兼容）；dist-job 会把它写进每行结果，缺失记 `unknown`。
 * 本文件负责协议：
 *   cwd = bundle 根；env `SIM_JOB_ENTRY` = 仓库相对入口路径；
 *   stdin 每行 `{"task":{...}}`；
 *   stdout：`__SERVE_READY__` → 每局 `__JOB_RESULT__ <json>` + `__SERVE_OK__`；
 *   入口 import 失败/没有 runOne → `--check` 打 `__ENTRY_MISSING__` + exit 1。
 *
 * 一局抛错不退出进程（与 serve-loop 同规）：回 `{id, ok:false, error}`，下一行继续。
 * 入口契约（`runOne`）是唯一的执行面；没有它不会退化成“按 argv 跑旧 CLI”——否则每个
 * 节点会按各自 argv 跑出不可比的结果。
 */
import path from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

type RunOne = (task: unknown) => unknown

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function safeJson(value: unknown): string {
  const seen = new WeakSet<object>()
  try {
    return JSON.stringify(value, (_key, v: unknown) => {
      if (typeof v === 'bigint') return `${v}n`
      if (v && typeof v === 'object') {
        if (seen.has(v)) return '[circular]'
        seen.add(v)
      }
      return v
    })
  } catch (e) {
    return JSON.stringify({
      ok: false,
      error: `result is not JSON-serializable: ${errorMessage(e)}`,
    })
  }
}

async function loadRunOne(): Promise<RunOne> {
  const entryRel = process.env.SIM_JOB_ENTRY ?? ''
  if (!entryRel) throw new Error('entry-contract: SIM_JOB_ENTRY is not set')
  const abs = path.resolve(process.cwd(), entryRel)
  let mod: Record<string, unknown>
  try {
    mod = (await import(pathToFileURL(abs).href)) as Record<string, unknown>
  } catch (e) {
    throw new Error(`entry-contract: cannot import ${entryRel}: ${errorMessage(e)}`, { cause: e })
  }
  const runOne = mod.runOne
  if (typeof runOne !== 'function')
    throw new Error(
      `entry-contract: ${entryRel} must export runOne(task); ` +
        'see plan/ad-hoc-sim-jobs.plan.md §3',
    )
  return runOne as RunOne
}

const once = process.argv.includes('--once')

if (process.argv.includes('--check')) {
  try {
    await loadRunOne()
    process.stdout.write('__ENTRY_OK__\n')
    process.exit(0)
  } catch (e) {
    process.stderr.write(`__ENTRY_MISSING__ ${errorMessage(e)}\n`)
    process.exit(1)
  }
}

let runOne: RunOne
try {
  runOne = await loadRunOne()
} catch (e) {
  process.stderr.write(`__SERVE_ERR__ ${errorMessage(e)}\n`)
  process.exit(1)
}

process.stdout.write('__SERVE_READY__\n')

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of rl) {
  if (!line.trim()) continue
  let task: unknown
  try {
    const parsed = JSON.parse(line) as { task?: unknown }
    task = parsed && typeof parsed === 'object' && 'task' in parsed ? parsed.task : parsed
  } catch (e) {
    process.stdout.write(
      `__JOB_RESULT__ ${JSON.stringify({ id: null, ok: false, error: `bad task line: ${errorMessage(e)}` })}\n`,
    )
    process.stdout.write('__SERVE_OK__\n')
    if (once) break
    continue
  }

  const id =
    task && typeof task === 'object' && typeof (task as { id?: unknown }).id === 'number'
      ? (task as { id: number }).id
      : null
  let payload: unknown
  try {
    payload = { id, ok: true, result: await runOne(task) }
  } catch (e) {
    payload = { id, ok: false, error: errorMessage(e) }
  }
  process.stdout.write(`__JOB_RESULT__ ${safeJson(payload)}\n`)
  process.stdout.write('__SERVE_OK__\n')
  if (once) break
}
