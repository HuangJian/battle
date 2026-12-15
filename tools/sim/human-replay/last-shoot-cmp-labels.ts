/** last-shoot-cmp-labels.ts — 从 v2 标签文件取 SHOOT 段（与 `tmp/shoot-seg-takeover-run.ts` 同口径）。 */
import { readFileSync } from 'node:fs'

export function shootSegmentsOf(
  labelsFile: string,
  maxTick: number,
): { start: number; end: number }[] {
  let text = ''
  try {
    text = readFileSync(labelsFile, 'utf8')
  } catch {
    return []
  }
  const ticks: number[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line.length < 10 || !line.includes('"type":6')) continue
    const m = /"tick":(\d+)/.exec(line)
    if (!m) continue
    const t = Number(m[1])
    if (t > maxTick) break
    // 人类标签严格互斥：同一拍同时有 DEFEND 与 SHOOT 时，去掉 SHOOT。
    if (line.includes('"type":3')) {
      try {
        const o = JSON.parse(line) as { labels?: Array<{ type?: number }> }
        if (o.labels?.some((l) => l.type === 3)) continue
      } catch {
        continue
      }
    }
    ticks.push(t)
  }
  const out: { start: number; end: number }[] = []
  let start = -1
  let last = -1
  for (const t of ticks) {
    if (start < 0) start = t
    else if (t - last - 1 > 2) {
      out.push({ start, end: last })
      start = t
    }
    last = t
  }
  if (start >= 0) out.push({ start, end: last })
  return out.filter((s) => s.start >= 60 && s.end - s.start >= 20)
}
