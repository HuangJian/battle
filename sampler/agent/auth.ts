/**
 * 进程身份（W4 收尾）：git 短 hash 缓存 + authKey 惰性加载/迁移。
 *
 * 从入口搬出，保证 `import.meta.main` 之外没有副作用：authKey 只在首次真正需要
 * （鉴权/探活）时生成并写盘，诊断工具 import 本模块不会产生秘密文件。
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { REPO_ROOT } from '../codehash-files'
import { AGENT_AUTH_PATH, LEGACY_AGENT_AUTH_PATH } from './paths'

const gitShortMemo: { value: string | null } = { value: null }

function gitShortHash(): string {
  const r = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
  })
  return r.status === 0 ? r.stdout.trim() : 'unknown'
}

/** 本进程代码的短 hash（memo：pull 不作废——本进程仍跑旧代码，F2）。 */
export function cachedGitShortHash(): string {
  if (gitShortMemo.value === null) gitShortMemo.value = gitShortHash()
  return gitShortMemo.value
}

/**
 * authKey 惰性加载：`sampler/agent.auth` 存在则读；一次性迁移旧 `tools/agent/agent.auth`；
 * 都没有才生成并打印一次。**不在模块顶层调用**（单测/诊断 import 不该写秘密文件）。
 */
export function createAuthKey(
  log: (line: string) => void,
  logErr: (line: string) => void,
): () => string {
  let key: string | null = null
  const loadOrCreate = (): string => {
    if (fs.existsSync(AGENT_AUTH_PATH)) {
      const existing = fs.readFileSync(AGENT_AUTH_PATH, 'utf8').trim()
      if (existing) return existing
    }
    // 一次性兼容：把迁移前的 tools/agent/agent.auth 搬过来（copy+rm 而非 rename：
    // 节点上两份路径可能跨挂载点）。失败不阻塞起服，但必须响亮——下一步就是 401。
    try {
      if (fs.existsSync(LEGACY_AGENT_AUTH_PATH)) {
        fs.copyFileSync(LEGACY_AGENT_AUTH_PATH, AGENT_AUTH_PATH, fs.constants.COPYFILE_EXCL)
        fs.chmodSync(AGENT_AUTH_PATH, 0o600)
        fs.rmSync(LEGACY_AGENT_AUTH_PATH, { force: true })
        const migrated = fs.readFileSync(AGENT_AUTH_PATH, 'utf8').trim()
        if (migrated) {
          log(`[sampler-agent] authKey migrated -> ${AGENT_AUTH_PATH}`)
          return migrated
        }
      }
    } catch (e) {
      logErr(
        `[sampler-agent] WARN: authKey 迁移失败（${String(e)}）——回退为新密钥，需同步 rl-config`,
      )
    }
    const generated = randomBytes(32).toString('base64url')
    fs.writeFileSync(AGENT_AUTH_PATH, generated + '\n', { mode: 0o600 })
    log(
      `[sampler-agent] authKey generated -> ${AGENT_AUTH_PATH}\n[sampler-agent] authKey=${generated}`,
    )
    return generated
  }
  return () => {
    key ??= loadOrCreate()
    return key
  }
}
