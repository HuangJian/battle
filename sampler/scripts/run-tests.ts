/**
 * run-tests.ts — sampler 门禁（`bun run test`）的启动器。
 *
 * 与 `dashboard/scripts/run-tests.ts` 同规：`--parallel=<物理核数>` 必须显式给。
 * `bun test --parallel` 的裸缺省 = 运行时眼里的 CPU（含超线程），Windows 上会把
 * 提交上限顶穿 ⇒ worker 崩 + 兄弟 worker 连环 abort 的**假红**（口径唯一实现 =
 * 仓根 `tools/lib/cores.ts::physicalCores`）。
 *
 * positional 参数原样转交（`bun run test tests/foo.test.ts`）；给了就不再追加 `tests`，
 * 否则 Bun 的「路径含子串」会把范围放大回全量。
 */
import { spawnSync } from 'node:child_process'

import { physicalCores } from '../../tools/lib/cores'

const extra = process.argv.slice(2)
const hasPositional = extra.some((a) => !a.startsWith('-'))
const args = [
  'test',
  `--parallel=${physicalCores()}`,
  '--timeout=50000',
  ...(hasPositional ? [] : ['tests']),
  ...extra,
]
console.log(`[gate] bun ${args.join(' ')}`)
const r = spawnSync('bun', args, { stdio: 'inherit' })
process.exit(r.status ?? 1)
