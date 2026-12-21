/**
 * sampler 的路径单一来源。
 *
 * 只做字符串拼接，不建目录、不读盘——import 本模块必须零副作用（见
 * `tests/sampler-import-side-effects.test.ts`）。`SAMPLER_WORK_DIR` 仍只用于单测/诊断重定向。
 */
import path from 'node:path'
import { REPO_ROOT } from '../codehash-files'
import { LOCK_NAME } from '../single-instance'

/** 首启 authKey 文件：仍是 `sampler/agent.auth`（节点上是 gitignored 的秘密文件）。
 *  用 REPO_ROOT 而不是 import.meta.dir：AOT 独立可执行里后者在只读虚拟盘上，写不了。 */
export const AGENT_AUTH_PATH = path.join(REPO_ROOT, 'sampler', 'agent.auth')

/** 迁移前的位置（一次性兼容；下个版本删，plan/sampler-subproject.plan.md §5-B1-2）。 */
export const LEGACY_AGENT_AUTH_PATH = path.join(REPO_ROOT, 'tools', 'agent', 'agent.auth')

/** 工作目录（权重 / 结果缓存文件 / 单实例锁 / 在飞局目录）。 */
export const WORK_DIR =
  process.env.SAMPLER_WORK_DIR?.trim() || path.join(REPO_ROOT, 'tmp', 'dist-agent')

/** 单实例锁：`<WORK_DIR>/agent.lock`。 */
export const LOCK_PATH = path.join(WORK_DIR, LOCK_NAME)

/** node 引擎的预打包目录（rollout-runner 与启动清理共用同一路径）。 */
export const BUNDLE_DIR = path.join(WORK_DIR, 'node-bundle')
