/**
 * audit-duplication.ts — DoD：两角色（host / single）重复段（≥8 行）必须为 0。
 *
 * 归一化：去首尾空白、跳过空行 / 注释 / import 行；任取连续 8 行在对方文件里出现即算重复。
 * 退出码 1 表示发现重复（打印首行与来源位置）；0 表示通过。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const FILES = [
  ['host', join(ROOT, 'src/notebook-companion/app/roles/host.ts')],
  ['single', join(ROOT, 'src/notebook-companion/app/roles/single.ts')],
] as const

const BLOCK = 8

function normalize(path: string): string[] {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line !== '' &&
        !line.startsWith('//') &&
        !line.startsWith('*') &&
        !line.startsWith('/*') &&
        !line.startsWith('import ') &&
        !line.startsWith('} from'),
    )
}

const [a, b] = FILES.map(([, path]) => normalize(path))
const bBlocks = new Set<string>()
for (let i = 0; i + BLOCK <= b.length; i++) {
  bBlocks.add(b.slice(i, i + BLOCK).join('\n'))
}
const hits: string[] = []
for (let i = 0; i + BLOCK <= a.length; i++) {
  const key = a.slice(i, i + BLOCK).join('\n')
  if (bBlocks.has(key)) hits.push(`${FILES[0][0]}:${i + 1} ↔ ${FILES[1][0]} :: ${a[i]}`)
}

if (hits.length > 0) {
  console.error(`[audit-duplication] 发现 ${hits.length} 段 ≥${BLOCK} 行重复：`)
  for (const h of hits.slice(0, 10)) console.error(`  ${h}`)
  process.exit(1)
}
console.log(`[audit-duplication] ok：host/single 无 ≥${BLOCK} 行重复段`)
