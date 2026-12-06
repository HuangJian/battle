/**
 * 进程生命周期内的 codeHash memo（F2）：启动/首次调用算一次，**永不因 git pull 失效**。
 *
 * 每次 /v1/ping /v1/status 都对 src/nn/** 全量 statSync + readFileSync + sha256 会把
 * proot/eMMC 弱机拖到秒级。POST /v1/update 只 pull 不重启：本进程仍跑启动时那份代码，
 * 所以 memo 必须继续报「运行中代码」的 hash；要换 hash 只能重启。
 */
import { computeCodeHash } from '../codehash-files'

let codeHashMemo: string | null = null

export function memoizedCodeHash(): string {
  if (codeHashMemo === null) codeHashMemo = computeCodeHash()
  return codeHashMemo
}
