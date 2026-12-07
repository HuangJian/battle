/** 结果容器 shard 文件集（v4，plan/policy-spatial-head.plan.md S0-b）。 */
export const SHARD_FILES = [
  'obs.npy',
  'scalars.npy',
  // v4（plan/policy-spatial-head.plan.md S0-b）：POLICY_EXTRA(9) f4。
  'extra.npy',
  'a_move.npy',
  'a_fire.npy',
  'lp_move.npy',
  'lp_fire.npy',
  'value.npy',
  // per-tick RL shard（export-rl-rollout.ts 产物）；plan §4.2：奖励改由 Python
  // 公式引擎按 metrics.npy（[N+1,21] f8）计算，TS 不再落 reward.npy。
  'metrics.npy',
  'done.npy',
  'mask.npy',
] as const
