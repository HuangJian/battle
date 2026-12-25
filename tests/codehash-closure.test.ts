import { describe, expect, it } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { collectCodeHashEntries } from '../sampler/codehash-files'
import { scanEntryClosure } from '../tools/lib/code-bundle'

/**
 * P0：exporter 的相对 import 闭包必须 ⊆ codeHash 清单。
 *
 * 这张门禁暴露的是「改了文件但 codeHash 不变 ⇒ 节点不升级」的漏网：
 * `src/constants.ts`、`src/replay/**`、`src/snapshot/**` 都曾被漏掉。
 * 只从真正产出节点任务的入口出发（BC/gate 也包含），诊断工具不算。
 */
const ENTRIES = [
  'tools/sim/export-rl-rollout.ts',
  'tools/sim/export-eval-game.ts',
  'tools/sim/export-goal-rollout.ts',
  'tools/sim/export-intent-rollout.ts',
  'tools/sim/export-option-low-rollout.ts',
  'tools/sim/export-godai-bc.ts',
  'tools/sim/export-option-low-gate.ts',
  'tools/sim/serve-any.ts',
]

/** 纯表现层：不影响采样/评估产物（音频、i18n 文本）。 */
const ALLOW_PREFIXES = ['src/audio/', 'src/i18n/']

/**
 * 已知的“被 import 但不参与该入口输出语义”的文件。
 * 新增必须写理由；不允许用通配符（否则门禁会退化成永远绿）。
 */
const ALLOW_UNHASHED = new Set<string>([
  // export-option-low-gate 只从 eval-course-ckpt 取 courseStagesOf/parseCourseJsonc；
  // 下面这些是该 CLI 的本地分派/参数/升级/worker 管道，不进入 gate 行。
  'tools/lib/cli.ts',
  'tools/lib/cores.ts',
  'tools/lib/dist-node-gate.ts',
  'tools/lib/node-upgrade.ts',
  'tools/lib/stage-spec.ts',
  'tools/lib/worker-pool.ts',
  'tools/sim/eval-course-ckpt-worker.ts',
])

describe('codeHash import closure', () => {
  it('每个 exporter 的闭包都在 codehash-files.txt 展开集里', () => {
    const hashed = new Set(collectCodeHashEntries().map((e) => e.relPath.replace(/\\/g, '/')))
    // 8 个 exporter 闭包大量重叠；合并成一个临时入口只扫一遍（UNC/慢盘上逐入口重扫会超时）。
    const tmpDir = join(import.meta.dir, '..', 'tmp')
    mkdirSync(tmpDir, { recursive: true })
    const probe = join(tmpDir, `codehash-closure-probe-${process.pid}-${Date.now()}.ts`)
    writeFileSync(
      probe,
      ENTRIES.map((entry) => `import '../${entry.replace(/\.ts$/, '')}'`).join('\n'),
    )
    try {
      const probeRel = `tmp/${basename(probe)}`
      const missing: string[] = []
      for (const file of scanEntryClosure(probeRel)) {
        if (file === probeRel) continue
        if (ALLOW_UNHASHED.has(file)) continue
        if (ALLOW_PREFIXES.some((prefix) => file.startsWith(prefix))) continue
        if (!hashed.has(file)) missing.push(file)
      }
      expect([...new Set(missing)].sort()).toEqual([])
    } finally {
      rmSync(probe, { force: true })
    }
  }, 120_000)
})
