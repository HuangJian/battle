/**
 * last100-cmp-config.ts — pure CLI/config helpers for `last100-cmp.ts`.
 *
 * Kept in a separate module so the panel's argument generalization can be
 * unit-tested without importing the top-level worker-running script.
 */

/** `--games` 的原始正整数值（用于推断未显式给出的录像文件路径）；无效/缺省 = undefined。 */
export function requestedGameCount(argv: readonly string[]): number | undefined {
  const i = argv.indexOf('--games')
  if (i < 0) return undefined
  const raw = Number(argv[i + 1])
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : undefined
}

/** 未显式给出 ndjson 时按 `--games` 推断录像集；无 --games 沿用 x202 历史缺省。 */
export function defaultReplaysPath(requested: number | undefined): string {
  return requested
    ? `nn-demo/human-classic35-hard-x${requested}.ndjson`
    : 'nn-demo/human-classic35-hard-x202.ndjson'
}

/** `--games` accepts any positive count; absent = whole replay file, above available = clamped. */
export function parseGameCount(argv: readonly string[], available: number): number {
  const n = Math.max(1, Math.floor(available))
  const i = argv.indexOf('--games')
  if (i < 0) return n
  const raw = Number(argv[i + 1])
  if (!Number.isFinite(raw)) return n
  return Math.max(1, Math.min(n, Math.floor(raw)))
}

/** Replay-set tag from `human-classic35-hard-x222.ndjson` → `x222`; `''` when absent. */
export function replaySetTag(path: string): string {
  const m = /(?:^|[-_/])x(\d+)\.ndjson$/.exec(path)
  return m ? `x${m[1]}` : ''
}

/** Default human-label directory, inferred from the replay file's set tag. */
export function defaultLabelDir(replays: string, available: number): string {
  return `tmp/human-goal-labels-${replaySetTag(replays) || `x${Math.max(1, Math.floor(available))}`}`
}
