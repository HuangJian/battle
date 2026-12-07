/**
 * F2：一次 git pull 的结果落到进程状态 —— **只记日志，绝不动 codeHash/gitShort memo**。
 *
 * 抽成导出函数的唯一目的：让单测能钉住「/v1/update 不得使已算出的 codeHash 失效」这条
 * 不变量（HTTP 分支只调它，不再自己改 memo）。返回是否发生了代码变更（日志用）。
 */
export function applyPullResult(
  r: { changed: boolean; branch: string; oldSha: string; newSha: string },
  log: (line: string) => void = console.log,
): boolean {
  if (!r.changed) return false
  log(
    `[sampler-agent] pulled ${r.branch} ${r.oldSha.slice(0, 8)} -> ${r.newSha.slice(0, 8)}` +
      ` — 仍在跑启动时那份代码（codeHash 不变）；重启后生效`,
  )
  return true
}
